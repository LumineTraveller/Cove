import { compareSemanticVersions } from '@cove/contracts';
import { UPDATE_DOWNLOAD_BASE_URL } from './update-config';
import { normalizeUpdateServerUrl } from './update-settings';
import { safeUpdateError } from './update-diagnostics';
import type { LoggerLike } from './updater-core';

// Discover the configured HTTPS download server first and GitHub as fallback.
export type UpdateSourceId = 'github' | 'cloud';

export interface UpdateSourceCandidate {
  id: UpdateSourceId;
  label: 'GitHub' | 'Cove 服务器' | '当前服务器' | '更新服务器';
  version: string;
  feedUrl: string;
  latencyMs: number;
}

interface SourceDefinition {
  id: UpdateSourceId;
  label: UpdateSourceCandidate['label'];
  apiUrl: string;
  releaseBaseUrl: string;
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const GITHUB_SOURCE: SourceDefinition = {
  id: 'github',
  label: 'GitHub',
  apiUrl: 'https://api.github.com/repos/LumineTraveller/Cove/releases/latest',
  releaseBaseUrl: 'https://github.com/LumineTraveller/Cove/releases/download/',
};

/** Automatic update metadata requires a valid HTTPS download-server URL. */
export function getServerUpdateBaseUrl(serverUrl: string): string | null {
  const normalized = normalizeUpdateServerUrl(serverUrl);
  return normalized || null;
}

function createServerSource(serverUrl: string): SourceDefinition | null {
  const baseUrl = getServerUpdateBaseUrl(serverUrl);
  if (!baseUrl) return null;
  return {
    id: 'cloud',
    label: '更新服务器',
    apiUrl: `${baseUrl}/releases/latest.json`,
    releaseBaseUrl: `${baseUrl}/releases/`,
  };
}

export function compareReleaseVersions(left: string, right: string): number {
  return compareSemanticVersions(left.replace(/^v/i, ''), right.replace(/^v/i, '')) ?? 0;
}

function isStableTag(value: unknown): value is string {
  if (typeof value !== 'string' || !/^v?\d+\.\d+\.\d+(?:\+[0-9A-Za-z.-]+)?$/.test(value)) return false;
  const version = value.replace(/^v/, '');
  return compareSemanticVersions(version, version) !== null;
}

/** A stale/unavailable index need not mean that the versioned files are missing.
 * Only the version comes from the release API. The host and prefix belong to
 * the user's saved HTTPS server, never to a URL supplied by a remote release. */
export function serverReleaseForVersion(serverUrl: string, version: string): UpdateSourceCandidate | null {
  const server = createServerSource(serverUrl);
  if (!server || !isStableTag(version) || version.startsWith('v')) return null;
  return { id: server.id, label: server.label, version, latencyMs: 0,
    feedUrl: server.releaseBaseUrl + 'v' + encodeURIComponent(version) + '/' };
}

async function discoverSource(
  source: SourceDefinition,
  fetchImpl: FetchLike,
  timeoutMs: number,
  now: () => number,
  signal?: AbortSignal,
): Promise<UpdateSourceCandidate> {
  const startedAt = now();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const timeout = setTimeout(cancel, timeoutMs);
  timeout.unref?.();
  try {
    controller.signal.throwIfAborted();
    const response = await fetchImpl(source.apiUrl, {
      headers: { Accept: 'application/json', 'User-Agent': 'Cove-Updater', 'Cache-Control': 'no-cache' },
      signal: controller.signal,
      redirect: 'error',
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`${source.label} Release API 返回 HTTP ${response.status}`);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Empty release metadata');
    const chunks: Uint8Array[] = [];
    let received = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > 64 * 1024) throw new Error('Release metadata is too large');
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => undefined); }
    controller.signal.throwIfAborted();
    const release = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tag_name?: unknown; prerelease?: unknown; draft?: unknown };
    if (release.draft === true || release.prerelease === true || !isStableTag(release.tag_name)) {
      throw new Error(`${source.label} 没有可用的正式版本`);
    }
    const tag = release.tag_name;
    return {
      id: source.id,
      label: source.label,
      version: tag.replace(/^v/i, ''),
      feedUrl: `${source.releaseBaseUrl}${encodeURIComponent(tag)}/`,
      latencyMs: Math.max(0, now() - startedAt),
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
  }
}

/**
 * 先按固定顺序探测更新源，再优先返回版本较新的正式发行版。
 *
 * 更新服务器和 GitHub 使用同一份 electron-builder 更新清单和校验值。
 * 同版本时更新服务器优先；如果镜像落后，则先用 GitHub，避免可访问但
 * 尚未同步的镜像把新版本隐藏掉。
 */
export async function discoverUpdateSources(
  serverUrl = UPDATE_DOWNLOAD_BASE_URL,
  fetchImpl: FetchLike = fetch,
  timeoutMs = 6_000,
  now: () => number = Date.now,
  options: { signal?: AbortSignal; currentVersion?: string; logger?: Pick<LoggerLike, 'info' | 'warn'> } = {},
): Promise<UpdateSourceCandidate[]> {
  const sources = [createServerSource(serverUrl), GITHUB_SOURCE].filter(
    (source): source is SourceDefinition => source !== null,
  );
  const discovered: UpdateSourceCandidate[] = [];
  for (const source of sources) {
    options.signal?.throwIfAborted();
    options.logger?.info('[updater] 请求版本索引', { source: source.id, origin: new URL(source.apiUrl).origin });
    try {
      const candidate = await discoverSource(source, fetchImpl, timeoutMs, now, options.signal);
      options.logger?.info('[updater] 版本索引已返回', {
        source: source.id, version: candidate.version, latencyMs: candidate.latencyMs,
      });
      if (source.id === 'cloud' && options.currentVersion !== undefined) {
        // Validate an equal-version mirror too. Its successful check remains
        // useful even if the optional probe for a newer GitHub release fails.
        if (compareReleaseVersions(candidate.version, options.currentVersion) >= 0) return [candidate];
        options.logger?.warn('[updater] 更新服务器版本低于当前客户端，继续检查 GitHub');
        continue;
      }
      discovered.push(candidate);
    } catch (cause) {
      options.signal?.throwIfAborted();
      const error = cause instanceof Error ? cause : new Error('版本索引请求失败');
      const code = (error as Error & { cause?: NodeJS.ErrnoException }).cause?.code;
      options.logger?.warn('[updater] 版本索引请求失败', {
        source: source.id,
        ...safeUpdateError(error instanceof SyntaxError ? new Error('版本索引不是有效的 JSON') : error),
        ...(error.name === 'AbortError' ? { code: 'TIMEOUT' } : typeof code === 'string' ? { code } : {}),
      });
    }
  }
  return discovered
    .map((source, order) => ({ source, order }))
    .sort((left, right) => compareReleaseVersions(right.source.version, left.source.version) || left.order - right.order)
    .map(({ source }) => source);
}
