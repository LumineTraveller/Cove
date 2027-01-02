import { constants } from 'node:fs';
import type * as nodeFsSync from 'node:fs';
import type * as nodeFsPromises from 'node:fs/promises';
import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { InstallationIntegrityIssue, InstallationIntegrityState } from './integrity-state';
import {
  MAX_BLOCKMAP_BYTES,
  MAX_LATEST_YML_BYTES,
  parseBlockmapBuffer,
  parseContentRange,
  parseUpdateServerInstaller,
  planDifferentialDownload,
  resolveConfiguredUpdateServer,
  type AssetDigest,
  type ConfiguredUpdateServer,
  type ParsedBlockmap,
} from './installation-integrity-source';

function loadRawFs(): { sync: typeof nodeFsSync; promises: typeof nodeFsPromises } {
  try {
    // Electron patches node:fs so .asar archives look like virtual directories.
    // original-fs inspects and hashes the real on-disk archive file without ASAR virtualization.
    const originalFs = require('original-fs') as typeof nodeFsSync & { promises: typeof nodeFsPromises };
    if (originalFs && typeof originalFs.lstatSync === 'function' && originalFs.promises) {
      return { sync: originalFs, promises: originalFs.promises };
    }
  } catch {
    // Plain Node.js (unit tests) has no ASAR virtualization or original-fs module.
  }
  return {
    sync: require('node:fs') as typeof nodeFsSync,
    promises: require('node:fs/promises') as typeof nodeFsPromises,
  };
}

const rawFs = loadRawFs();
const fsSync = rawFs.sync;
const fs = rawFs.promises;

const REPOSITORY = 'LumineTraveller/Cove';
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_INSTALLER_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_FILE_BYTES = 16 * 1024 * 1024 * 1024;
const MAX_INSTALL_BYTES = 64 * 1024 * 1024 * 1024;
const MAX_FILES = 25000;
const MAX_ISSUES = 100;
const METADATA_TIMEOUT_MS = 30000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const TRUSTED_HOSTS = new Set(['api.github.com', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
const DIGEST = /^sha256:([a-fA-F0-9]{64})$/;
const VERSION = /^\d{1,8}\.\d{1,8}\.\d{1,8}$/;
const INTERNET_ZONE_MARKER = '[ZoneTransfer]\r\nZoneId=3\r\n';
const RUNTIME_DIRECTORIES = new Set(['userdata', 'user-data', 'user_data', 'data', 'runtime', 'sessions', 'logs', 'cache', 'caches',
  'crashpad', 'local storage', 'session storage', 'indexeddb', 'service worker', 'gpucache', 'code cache',
  'downloads', 'backups', 'credentials', 'cookies', 'login data', 'network', 'preferences', 'local state',
  '.git', '.aws', '.codex', '.agents', '.cove', 'appdata', 'config', 'accounts', 'settings', 'chats', 'chat',
  'voicepacks', 'soundpacks', 'sound-packs', 'dawngraphitecache', 'dawnwebgpucache', 'blob_storage', 'databases']);
const RUNTIME_FILES = /^(?:uninstall.*\.exe|.*\.lnk|.*\.(?:log|sqlite|sqlite3|db)|(?:accounts?|settings|chats?|credentials)\.json|\.env(?:\..*)?|\.npmrc|\.pypirc)$/i;
const FALLBACK_ELIGIBLE_CODES = new Set([
  'NETWORK', 'TIMEOUT', 'RELEASE_UNAVAILABLE', 'INVALID_RELEASE', 'INVALID_MANIFEST',
  'MANIFEST_DIGEST_MISMATCH', 'MANIFEST_UNAVAILABLE', 'REPAIR_PREFLIGHT_UNAVAILABLE',
  'INSTALLER_UNAVAILABLE', 'SIZE_MISMATCH', 'INSTALLER_DIGEST_MISMATCH', 'UNTRUSTED_URL',
]);

export interface InstallationIntegrityOptions {
  isPackaged: boolean;
  platform: string;
  arch: string;
  version: string;
  installRoot: string;
  userDataDir: string;
  /** A dedicated cache, preferably under the OS temporary directory. */
  cacheRoot: string;
  /** Optional configured HTTPS update server URL (empty = GitHub only). */
  getUpdateServerUrl?: () => string;
  /** Optional read-only updater cache dir for verified local baseline / blockmap diff. */
  updaterCacheDir?: string;
  publishState(state: InstallationIntegrityState): void;
  isExternalBusy(): boolean;
  confirmInstall(): Promise<boolean>;
  openInstaller(file: string): Promise<boolean>;
  quit(): void;
  fetchImpl?: typeof fetch;
  /** Tests may replace Windows Attachment Manager's Internet-zone marking. */
  markDownloadedFile?(file: string): Promise<void>;
  /** Synchronous test companion; production always rechecks the Internet zone. */
  verifyDownloadedFile?(file: string): boolean;
}

interface ManifestFile { path: string; size: number; sha256: string }
interface OfficialAsset { name: string; size: number; digest: AssetDigest; url: string; allowedOrigin?: string }
interface OptionalRemoteAsset { name: string; url: string; size?: number; digest?: AssetDigest; allowedOrigin?: string }
interface OfficialRelease { manifest?: OfficialAsset; installer?: OfficialAsset; blockmap?: OptionalRemoteAsset }
interface ResolvedReleaseData {
  source: 'update-server' | 'github';
  inventory: ManifestFile[];
  installer?: OfficialAsset;
  blockmap?: OptionalRemoteAsset;
}
type RepairAcquisition =
  | { mode: 'local-cache' }
  | { mode: 'differential'; downloadBytes: number }
  | { mode: 'full' };
interface Operation { controller: AbortController; previous: InstallationIntegrityState; confirmationPending?: boolean; committed?: boolean }
interface OwnedDirectory { directory: string; directoryStat: Stats }
interface OwnedDownload extends OwnedDirectory {
  file: string; fileStat: Stats; asset: OfficialAsset; inventory: ManifestFile[]; installRootStat: Stats;
}

class IntegrityError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function fail(code: string, message: string): never { throw new IntegrityError(code, message); }
function abortIfNeeded(signal: AbortSignal): void {
  if (signal.aborted) fail('CANCELLED', '操作已取消。');
}
function errorCode(error: unknown): string | undefined { return (error as NodeJS.ErrnoException)?.code; }
function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.isFile() === b.isFile() && a.isDirectory() === b.isDirectory();
}
function unchangedFile(a: Stats, b: Stats): boolean {
  return sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.nlink === b.nlink;
}
function folded(value: string): string { return value.normalize('NFC').toLowerCase(); }
function contained(parent: string, target: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(target));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
function snapshot(state: InstallationIntegrityState): InstallationIntegrityState {
  return { ...state, ...(state.issues ? { issues: state.issues.map(issue => ({ ...issue })) } : {}),
    ...(state.progress ? { progress: { ...state.progress } } : {}) };
}
function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
function digestBuffer(bytes: Buffer, digest: AssetDigest): string {
  return createHash(digest.algorithm).update(bytes).digest(digest.encoding);
}
function canFallbackRemoteError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return false;
  return error instanceof IntegrityError && FALLBACK_ELIGIBLE_CODES.has(error.code);
}

/** Windows has more aliases than POSIX. Validate before any filesystem access. */
function validateRelativePath(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value || value.length > 1024 || value !== value.normalize('NFC') ||
      value.includes('\\') || value.startsWith('/') || /[\x00-\x1f\x7f<>:"|?*]/.test(value)) {
    fail('INVALID_MANIFEST', '官方完整性清单包含不安全的文件路径。');
  }
  for (const segment of value.split('/')) {
    if (!segment || segment === '.' || segment === '..' || segment.length > 255 || /[. ]$/.test(segment) ||
        /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment)) {
      fail('INVALID_MANIFEST', '官方完整性清单包含不安全的文件路径。');
    }
  }
  const segments = value.split('/').map(folded);
  const topLevel = segments[0];
  const resourceEntry = topLevel === 'resources' ? segments[1] : undefined;
  if (segments.some(segment => ['.cove', 'userdata', 'user-data', 'user_data'].includes(segment)) ||
      RUNTIME_DIRECTORIES.has(topLevel) || RUNTIME_FILES.test(topLevel) ||
      (resourceEntry !== undefined && (RUNTIME_DIRECTORIES.has(resourceEntry) || RUNTIME_FILES.test(resourceEntry)))) {
    fail('INVALID_MANIFEST', '完整性清单不能包含用户资料或运行时数据目录。');
  }
  if (folded(value) === 'resources/cove-integrity.json') {
    fail('INVALID_MANIFEST', '完整性清单不能包含其自身。');
  }
}

function parseManifest(bytes: Buffer, version: string): ManifestFile[] {
  let value: any;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { fail('INVALID_MANIFEST', '官方完整性清单格式无效。'); }
  if (!value || value.schemaVersion !== 1 || value.version !== version || value.platform !== 'win32' || value.arch !== 'x64' ||
      !Array.isArray(value.files) || value.files.length < 1 || value.files.length > MAX_FILES) {
    fail('INVALID_MANIFEST', '官方完整性清单的版本或架构不匹配。');
  }
  const names = new Set<string>();
  let total = 0;
  return value.files.map((file: any) => {
    if (!file || typeof file !== 'object') fail('INVALID_MANIFEST', '官方完整性清单格式无效。');
    validateRelativePath(file.path);
    const name = folded(file.path);
    if (names.has(name) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_FILE_BYTES ||
        typeof file.sha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(file.sha256)) {
      fail('INVALID_MANIFEST', '官方完整性清单包含重复路径或无效校验值。');
    }
    names.add(name);
    total += file.size;
    if (total > MAX_INSTALL_BYTES) fail('INVALID_MANIFEST', '官方完整性清单超出大小限制。');
    return { path: file.path, size: file.size, sha256: file.sha256.toLowerCase() };
  });
}

function trustedUrl(value: string, allowedOrigin?: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { fail('UNTRUSTED_URL', '官方发布下载地址无效。'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    fail('UNTRUSTED_URL', '已阻止不受信任的发布下载地址。');
  }
  if (allowedOrigin !== undefined) {
    if (url.origin !== allowedOrigin) fail('UNTRUSTED_URL', '已阻止不受信任的发布下载地址。');
  } else if ((url.port && url.port !== '443') || !TRUSTED_HOSTS.has(url.hostname)) {
    fail('UNTRUSTED_URL', '已阻止不受信任的发布下载地址。');
  }
  return url;
}

/** A race is needed even for injected transports that do not implement AbortSignal. */
async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  abortIfNeeded(signal);
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new IntegrityError('CANCELLED', '操作已取消。'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try { return await Promise.race([promise, aborted]); }
  finally { signal.removeEventListener('abort', onAbort); }
}

async function receive(
  fetchImpl: typeof fetch, initialUrl: string, signal: AbortSignal, maximum: number,
  expectedSize?: number, onChunk?: (chunk: Uint8Array, transferred: number) => Promise<void>,
  allowedOrigin?: string,
): Promise<Buffer> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, onChunk ? DOWNLOAD_TIMEOUT_MS : METADATA_TIMEOUT_MS);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const headers: Record<string, string> = allowedOrigin !== undefined
    ? { Accept: '*/*', 'Cache-Control': 'no-cache', 'User-Agent': 'Cove-installation-integrity' }
    : { Accept: 'application/vnd.github+json', 'User-Agent': 'Cove-installation-integrity', 'X-GitHub-Api-Version': '2022-11-28' };
  try {
    abortIfNeeded(signal);
    let url = trustedUrl(initialUrl, allowedOrigin);
    let response: Response | undefined;
    for (let hop = 0; hop <= 5; hop++) {
      response = await abortable(fetchImpl(url.href, {
        method: 'GET', redirect: 'manual', signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer',
        headers,
      }), controller.signal);
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      void response.body?.cancel().catch(() => {});
      const location = response.headers.get('location');
      if (hop === 5 || !location) fail('UNTRUSTED_URL', '官方发布下载重定向无效。');
      // Signed GitHub redirect queries are used only in memory, never persisted or exposed.
      url = trustedUrl(new URL(location, url).href, allowedOrigin);
    }
    if (!response || response.status !== 200) {
      if (response?.status === 404) fail('RELEASE_UNAVAILABLE', '当前版本尚无可核验的官方发布。');
      fail('NETWORK', '无法读取官方发布，请检查网络后重试。');
    }
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximum ||
        (expectedSize !== undefined && Number(length) !== expectedSize))) {
      fail('SIZE_MISMATCH', '官方发布文件大小与元数据不一致。');
    }
    if (!response.body) fail('NETWORK', '官方发布响应没有可读取的内容。');
    reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let received = 0;
    while (true) {
      const { done, value } = await abortable(reader.read(), controller.signal);
      abortIfNeeded(signal);
      if (done) break;
      received += value.byteLength;
      if (received > maximum || (expectedSize !== undefined && received > expectedSize)) {
        fail('SIZE_MISMATCH', '官方发布文件超出预期大小。');
      }
      if (onChunk) await onChunk(value, received);
      else chunks.push(Buffer.from(value));
    }
    if (expectedSize !== undefined && received !== expectedSize) fail('SIZE_MISMATCH', '官方发布文件未完整下载。');
    return onChunk ? Buffer.alloc(0) : Buffer.concat(chunks, received);
  } catch (error) {
    if (timedOut) fail('TIMEOUT', '读取官方发布超时，请稍后重试。');
    if (signal.aborted) fail('CANCELLED', '操作已取消。');
    if (error instanceof IntegrityError) throw error;
    return fail('NETWORK', '无法读取官方发布，请检查网络后重试。');
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
    controller.abort();
    void reader?.cancel().catch(() => {});
  }
}

async function receiveRange(
  fetchImpl: typeof fetch, initialUrl: string, start: number, endInclusive: number, totalSize: number,
  signal: AbortSignal, allowedOrigin: string | undefined, onChunk: (chunk: Uint8Array) => Promise<void>,
): Promise<void> {
  const expectedLength = endInclusive - start + 1;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, DOWNLOAD_TIMEOUT_MS);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const headers: Record<string, string> = {
    Accept: '*/*',
    'Accept-Encoding': 'identity',
    'Cache-Control': 'no-cache',
    'User-Agent': 'Cove-installation-integrity',
    Range: `bytes=${start}-${endInclusive}`,
  };
  try {
    abortIfNeeded(signal);
    let url = trustedUrl(initialUrl, allowedOrigin);
    let response: Response | undefined;
    for (let hop = 0; hop <= 5; hop++) {
      response = await abortable(fetchImpl(url.href, {
        method: 'GET', redirect: 'manual', signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer',
        headers,
      }), controller.signal);
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      void response.body?.cancel().catch(() => {});
      const location = response.headers.get('location');
      if (hop === 5 || !location) fail('DIFFERENTIAL_UNAVAILABLE', '差分下载重定向无效。');
      url = trustedUrl(new URL(location, url).href, allowedOrigin);
    }
    if (!response || response.status !== 206) {
      void response?.body?.cancel().catch(() => {});
      fail('DIFFERENTIAL_UNAVAILABLE', '下载源未返回分段响应。');
    }
    if (!parseContentRange(response.headers.get('content-range'), start, endInclusive, totalSize)) {
      void response.body?.cancel().catch(() => {});
      fail('DIFFERENTIAL_UNAVAILABLE', '分段响应范围与请求不一致。');
    }
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) !== expectedLength)) {
      void response.body?.cancel().catch(() => {});
      fail('DIFFERENTIAL_UNAVAILABLE', '分段响应大小与请求不一致。');
    }
    if (!response.body) fail('DIFFERENTIAL_UNAVAILABLE', '分段响应没有可读取的内容。');
    reader = response.body.getReader();
    let received = 0;
    while (true) {
      const { done, value } = await abortable(reader.read(), controller.signal);
      abortIfNeeded(signal);
      if (done) break;
      received += value.byteLength;
      if (received > expectedLength) fail('DIFFERENTIAL_UNAVAILABLE', '分段响应超出预期大小。');
      await onChunk(value);
    }
    if (received !== expectedLength) fail('DIFFERENTIAL_UNAVAILABLE', '分段响应未完整接收。');
  } catch (error) {
    if (timedOut) fail('DIFFERENTIAL_UNAVAILABLE', '差分下载超时。');
    if (signal.aborted) fail('CANCELLED', '操作已取消。');
    if (error instanceof IntegrityError) throw error;
    fail('DIFFERENTIAL_UNAVAILABLE', '差分下载网络异常。');
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
    controller.abort();
    void reader?.cancel().catch(() => {});
  }
}

async function officialRelease(fetchImpl: typeof fetch, version: string, signal: AbortSignal): Promise<OfficialRelease> {
  const bytes = await receive(fetchImpl, `https://api.github.com/repos/${REPOSITORY}/releases/tags/v${version}`, signal, MAX_JSON_BYTES);
  let release: any;
  try { release = JSON.parse(bytes.toString('utf8')); } catch { fail('INVALID_RELEASE', '官方发布元数据格式无效。'); }
  if (!release || release.tag_name !== `v${version}` || release.draft !== false || release.prerelease !== false ||
      !Array.isArray(release.assets) || release.assets.length > 256) {
    fail('INVALID_RELEASE', '官方发布元数据的版本或发布状态无效。');
  }
  const asset = (name: string, maximum: number, requiredDigest = true): OfficialAsset | undefined => {
    const matches = release.assets.filter((item: any) => item?.name === name);
    if (!matches.length) return undefined;
    if (matches.length !== 1) fail('INVALID_RELEASE', '官方发布包含重复附件。');
    const item = matches[0];
    const digest = typeof item.digest === 'string' ? DIGEST.exec(item.digest) : null;
    const url = `https://github.com/${REPOSITORY}/releases/download/v${version}/${name}`;
    if (item.state !== 'uploaded' || !Number.isSafeInteger(item.id) || item.id <= 0 || !digest ||
        !Number.isSafeInteger(item.size) || item.size <= 0 || item.size > maximum || item.browser_download_url !== url) {
      if (!requiredDigest) return undefined;
      fail('INVALID_RELEASE', '官方发布附件缺少可信 SHA-256 或有效下载元数据。');
    }
    trustedUrl(url);
    return {
      name,
      size: item.size,
      digest: { algorithm: 'sha256', encoding: 'hex', value: digest[1].toLowerCase() },
      url,
    };
  };
  return {
    manifest: asset(`Cove-Integrity-${version}-win32-x64.json`, MAX_JSON_BYTES),
    installer: asset(`Cove-Setup-${version}.exe`, MAX_INSTALLER_BYTES),
    blockmap: asset(`Cove-Setup-${version}.exe.blockmap`, MAX_BLOCKMAP_BYTES, false),
  };
}

async function resolveUpdateServerRelease(
  fetchImpl: typeof fetch, server: ConfiguredUpdateServer, version: string, signal: AbortSignal, requireInstaller: boolean,
): Promise<ResolvedReleaseData> {
  const manifestUrl = `${server.baseUrl}/releases/v${version}/Cove-Integrity-${version}-win32-x64.json`;
  const manifestBytes = await receive(fetchImpl, manifestUrl, signal, MAX_JSON_BYTES, undefined, undefined, server.origin);
  const inventory = parseManifest(manifestBytes, version);
  const latestYmlUrl = `${server.baseUrl}/releases/v${version}/latest.yml`;
  try {
    const ymlBytes = await receive(fetchImpl, latestYmlUrl, signal, MAX_LATEST_YML_BYTES, undefined, undefined, server.origin);
    const parsed = parseUpdateServerInstaller(ymlBytes, server, version, MAX_INSTALLER_BYTES);
    if (!parsed) fail('INVALID_RELEASE', '更新服务器安装包元数据格式或版本无效。');
    trustedUrl(parsed.url, server.origin);
    trustedUrl(parsed.blockmapUrl, server.origin);
    return {
      source: 'update-server',
      inventory,
      installer: { name: parsed.name, size: parsed.size, digest: parsed.digest, url: parsed.url, allowedOrigin: server.origin },
      blockmap: { name: parsed.blockmapName, url: parsed.blockmapUrl, allowedOrigin: server.origin },
    };
  } catch (error) {
    if (signal.aborted || (error instanceof IntegrityError && error.code === 'CANCELLED')) throw error;
    if (requireInstaller) throw error;
    // Manifest succeeded from the configured update server even if latest.yml is missing.
    // Check GitHub only as an optional probe for installer availability without failing the check if offline.
    let installer: OfficialAsset | undefined;
    let blockmap: OptionalRemoteAsset | undefined;
    try {
      const github = await officialRelease(fetchImpl, version, signal);
      installer = github.installer;
      blockmap = github.blockmap;
    } catch (githubError) {
      if (signal.aborted || (githubError instanceof IntegrityError && githubError.code === 'CANCELLED')) throw githubError;
    }
    return { source: 'update-server', inventory, installer, blockmap };
  }
}

async function resolveGithubRelease(
  fetchImpl: typeof fetch, version: string, signal: AbortSignal, mode: 'check' | 'repair',
): Promise<{ release: OfficialRelease; data?: ResolvedReleaseData }> {
  const release = await officialRelease(fetchImpl, version, signal);
  if (!release.manifest) {
    if (mode === 'repair') {
      fail('REPAIR_PREFLIGHT_UNAVAILABLE', '此版本缺少官方完整性清单，无法安全检查覆盖安装路径。请前往官方发布页手动恢复。');
    }
    return { release };
  }
  if (mode === 'repair' && !release.installer) {
    fail('INSTALLER_UNAVAILABLE', '当前版本没有可验证的官方安装器，请前往官方发布页。');
  }
  const bytes = await receive(fetchImpl, release.manifest.url, signal, MAX_JSON_BYTES, release.manifest.size);
  if (digestBuffer(bytes, release.manifest.digest) !== release.manifest.digest.value) {
    fail('MANIFEST_DIGEST_MISMATCH', '官方完整性清单校验失败，请稍后重试。');
  }
  const inventory = parseManifest(bytes, version);
  return { release, data: { source: 'github', inventory, installer: release.installer, blockmap: release.blockmap } };
}

/** Check every component; lstat detects Windows directory junctions as symbolic links. */
async function safeDirectory(directory: string): Promise<Stats> {
  const absolute = path.resolve(directory);
  const root = path.parse(absolute).root;
  let current = root;
  let result = await fs.lstat(root);
  if (result.isSymbolicLink() || !result.isDirectory()) fail('UNSAFE_PATH', '安装或缓存目录不是安全的普通目录。');
  for (const component of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    result = await fs.lstat(current);
    if (result.isSymbolicLink() || !result.isDirectory()) fail('UNSAFE_PATH', '安装或缓存目录包含链接或不安全的目录。');
  }
  if (folded(await fs.realpath(absolute)) !== folded(absolute)) fail('UNSAFE_PATH', '安装或缓存目录指向了其他位置。');
  return result;
}

/** No event-loop reentry between the final path checks and the OS launch request. */
function safeDirectorySync(directory: string): Stats {
  const absolute = path.resolve(directory);
  const root = path.parse(absolute).root;
  let current = root;
  let stat = fsSync.lstatSync(root);
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('UNSAFE_PATH', '目录包含不安全的链接。');
  for (const component of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    stat = fsSync.lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail('UNSAFE_PATH', '目录包含不安全的链接。');
  }
  if (folded(fsSync.realpathSync(absolute)) !== folded(absolute)) fail('UNSAFE_PATH', '目录指向了其他位置。');
  return stat;
}

/** Expand legitimate Windows short names only after checking the original path. */
function canonicalDirectorySpelling(directory: string): string {
  const absolute = path.resolve(directory);
  try {
    const root = path.parse(absolute).root;
    const parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
    const inspected: Array<{ directory: string; stat: Stats }> = [];
    let existing = root;
    let missingAt = parts.length;
    const rootStat = fsSync.lstatSync(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return absolute;
    inspected.push({ directory: root, stat: rootStat });
    for (let index = 0; index < parts.length; index++) {
      const next = path.join(existing, parts[index]);
      let stat: Stats;
      try { stat = fsSync.lstatSync(next); }
      catch (error) {
        if (errorCode(error) !== 'ENOENT') return absolute;
        missingAt = index;
        break;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) return absolute;
      inspected.push({ directory: next, stat });
      existing = next;
    }
    const canonical = fsSync.realpathSync.native(existing);
    if (!sameFile(inspected[inspected.length - 1].stat, safeDirectorySync(canonical))) return absolute;
    for (const entry of inspected) {
      const now = fsSync.lstatSync(entry.directory);
      if (now.isSymbolicLink() || !now.isDirectory() || !sameFile(entry.stat, now)) return absolute;
    }
    return path.join(canonical, ...parts.slice(missingAt));
  } catch { return absolute; } // Preserve unsafe/unreadable paths for normal failure reporting.
}

function regularFile(stat: Stats): void {
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) fail('UNSAFE_PATH', '文件不是安全的单链接普通文件。');
}

async function hashSafeFile(
  file: string, expectedSize: number, signal: AbortSignal, verifyParents: () => Promise<void>,
  digestSpec: { algorithm: 'sha256' | 'sha512'; encoding: 'hex' | 'base64' } = { algorithm: 'sha256', encoding: 'hex' },
): Promise<{ digest: string; sha256: string; stat: Stats }> {
  abortIfNeeded(signal);
  await verifyParents();
  const before = await fs.lstat(file);
  regularFile(before);
  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const opened = await handle.stat();
    regularFile(opened);
    if (!unchangedFile(before, opened)) fail('UNSAFE_PATH', '核验期间文件发生变化，请重试。');
    if (opened.size !== expectedSize) fail('FILE_MODIFIED', '文件大小与官方清单不一致。');
    const hash = createHash(digestSpec.algorithm);
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let transferred = 0;
    while (true) {
      abortIfNeeded(signal);
      const read = await handle.read(buffer, 0, Math.min(buffer.length, expectedSize - transferred + 1), transferred);
      abortIfNeeded(signal);
      if (read.bytesRead === 0) break;
      transferred += read.bytesRead;
      if (transferred > expectedSize) fail('UNSAFE_PATH', '核验期间文件发生变化，请重试。');
      hash.update(buffer.subarray(0, read.bytesRead));
    }
    const after = await handle.stat();
    await verifyParents();
    const named = await fs.lstat(file);
    regularFile(named);
    if (transferred !== expectedSize || !unchangedFile(opened, after) || !unchangedFile(after, named) ||
        folded(await fs.realpath(file)) !== folded(path.resolve(file))) {
      fail('UNSAFE_PATH', '核验期间文件或路径发生变化，请重试。');
    }
    const digest = hash.digest(digestSpec.encoding);
    return { digest, sha256: digestSpec.algorithm === 'sha256' ? digest : '', stat: named };
  } finally { await handle?.close(); }
}

async function readBoundedSafeFile(file: string, maxBytes: number, signal: AbortSignal): Promise<Buffer | null> {
  abortIfNeeded(signal);
  let before: Stats;
  try { before = await fs.lstat(file); } catch { return null; }
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1 || before.size <= 0 || before.size > maxBytes) return null;
  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const opened = await handle.stat();
    if (!unchangedFile(before, opened) || opened.size > maxBytes) return null;
    const buffer = Buffer.allocUnsafe(opened.size);
    let offset = 0;
    while (offset < opened.size) {
      abortIfNeeded(signal);
      const read = await handle.read(buffer, offset, opened.size - offset, offset);
      if (read.bytesRead === 0) return null;
      offset += read.bytesRead;
    }
    const after = await handle.stat();
    const named = await fs.lstat(file);
    if (!unchangedFile(opened, after) || !unchangedFile(after, named)) return null;
    return buffer;
  } catch (error) {
    if (signal.aborted || (error instanceof IntegrityError && error.code === 'CANCELLED')) throw error;
    return null;
  } finally { await handle?.close().catch(() => {}); }
}

async function writeFullAt(handle: FileHandle, chunk: Uint8Array, position: number, signal: AbortSignal): Promise<number> {
  let written = 0;
  while (written < chunk.byteLength) {
    abortIfNeeded(signal);
    const result = await handle.write(chunk, written, chunk.byteLength - written, position + written);
    if (!result.bytesWritten) fail('IO_ERROR', '无法保存修复安装器。');
    written += result.bytesWritten;
  }
  return position + written;
}

async function markInternetDownload(file: string): Promise<void> {
  // No source URL is written: redirected GitHub URLs contain short-lived credentials.
  await fs.writeFile(`${file}:Zone.Identifier`, INTERNET_ZONE_MARKER, { flag: 'wx', mode: 0o600 });
  if (!verifyInternetDownload(file)) throw new Error('MOTW unavailable');
}

function verifyInternetDownload(file: string): boolean {
  let descriptor: number | undefined;
  try {
    descriptor = fsSync.openSync(`${file}:Zone.Identifier`, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const buffer = Buffer.alloc(1025);
    const count = fsSync.readSync(descriptor, buffer, 0, buffer.length, 0);
    return count === Buffer.byteLength(INTERNET_ZONE_MARKER) && buffer.subarray(0, count).toString('utf8') === INTERNET_ZONE_MARKER;
  } catch { return false; }
  finally { if (descriptor !== undefined) fsSync.closeSync(descriptor); }
}

export function createInstallationIntegrityController(options: InstallationIntegrityOptions) {
  const enabled = options.isPackaged && options.platform === 'win32' && options.arch === 'x64' && VERSION.test(options.version);
  if (enabled) {
    let userDataDir = canonicalDirectorySpelling(options.userDataDir);
    // This is an exclusion, so resolve a redirected profile to exclude its target too.
    try { userDataDir = fsSync.realpathSync.native(options.userDataDir); } catch { /* May not exist yet. */ }
    options = { ...options, userDataDir,
      installRoot: canonicalDirectorySpelling(options.installRoot),
      cacheRoot: canonicalDirectorySpelling(options.cacheRoot),
      ...(options.updaterCacheDir ? { updaterCacheDir: canonicalDirectorySpelling(options.updaterCacheDir) } : {}) };
  }
  const base = { version: options.version, platform: options.platform, arch: options.arch };
  let state: InstallationIntegrityState = { ...base, status: enabled ? 'idle' : 'disabled',
    ...(!enabled ? { message: '安装完整性检查仅支持正式发布的 Windows x64 版本。', repairAvailable: false } : {}) };
  const fetchImpl = options.fetchImpl ?? fetch;
  let active: Operation | undefined;
  let handedOff = false;
  let disposed = false;
  let downloaded: OwnedDownload | undefined;
  const getState = () => snapshot(state);
  const current = (op: Operation) => !disposed && active === op && !op.controller.signal.aborted;
  const publish = (next: InstallationIntegrityState) => {
    if (disposed) return;
    state = snapshot(next);
    options.publishState(snapshot(state));
  };
  const begin = (status: 'checking' | 'downloading' | 'confirming'): Operation | undefined => {
    if (!enabled || disposed || active || handedOff) return undefined;
    if (options.isExternalBusy()) {
      publish({ ...state, message: '更新任务正在进行，请完成后重试。', errorCode: 'BUSY' });
      return undefined;
    }
    const op = { controller: new AbortController(), previous: getState() };
    active = op;
    publish({ ...base, status, repairAvailable: state.repairAvailable });
    return op;
  };
  const finish = (op: Operation) => { if (active === op) active = undefined; };
  const report = (op: Operation, error: unknown, status: 'unavailable' | 'error', repairAvailable = false) => {
    if (!current(op)) return;
    const failure = error instanceof IntegrityError ? error : new IntegrityError(
      ['EACCES', 'EPERM', 'EBUSY'].includes(errorCode(error) ?? '') ? 'PERMISSION' : 'IO_ERROR',
      '无法安全读取或保存文件，请检查权限后重试。',
    );
    publish({ ...base, status, errorCode: failure.code, message: failure.message, repairAvailable });
  };
  const verifyOwnedParents = async (record: OwnedDirectory) => {
    const stat = await safeDirectory(record.directory);
    if (!sameFile(record.directoryStat, stat) || !contained(options.cacheRoot, record.directory)) {
      fail('UNSAFE_PATH', '修复安装器的缓存目录已发生变化。');
    }
  };
  const verifyOwnedParentsSync = (record: OwnedDirectory) => {
    const stat = safeDirectorySync(record.directory);
    if (!sameFile(record.directoryStat, stat) || !contained(options.cacheRoot, record.directory)) {
      fail('UNSAFE_PATH', '修复安装器的缓存目录已发生变化。');
    }
  };
  const cleanup = (record: OwnedDownload) => {
    // Never recurse, enumerate, or delete pre-existing cache/user files.
    try {
      verifyOwnedParentsSync(record);
      const stat = fsSync.lstatSync(record.file);
      if (!sameFile(record.fileStat, stat) || !stat.isFile() || stat.isSymbolicLink()) return;
      fsSync.unlinkSync(record.file);
      fsSync.rmdirSync(record.directory);
    } catch { /* A changed path is left untouched. */ }
  };
  const cleanupDirectory = (record: OwnedDirectory) => {
    try { verifyOwnedParentsSync(record); fsSync.rmdirSync(record.directory); }
    catch { /* Only the empty directory created by this operation may be removed. */ }
  };
  const verifyDownloaded = async (record: OwnedDownload, signal: AbortSignal) => {
    const result = await hashSafeFile(record.file, record.asset.size, signal, () => verifyOwnedParents(record), record.asset.digest);
    if (!sameFile(record.fileStat, result.stat) || result.digest !== record.asset.digest.value) {
      fail('INSTALLER_CHANGED', '修复安装器已发生变化，请重新下载。');
    }
    return result.stat;
  };
  const verifyRepairDestination = (inventory: ManifestFile[], expectedRoot?: Stats): Stats => {
    // NSIS writes through existing directory mappings. A signed installer does
    // not make an installation junction or hard link safe to overwrite.
    try {
      const root = path.resolve(options.installRoot);
      if (contained(options.userDataDir, root)) fail('UNSAFE_INSTALL_PATH', '安装目录与用户资料目录重叠。请从官方发布页手动恢复到新的空目录。');
      const rootStat = safeDirectorySync(root);
      if (expectedRoot && !sameFile(expectedRoot, rootStat)) fail('UNSAFE_INSTALL_PATH', '安装目录已发生变化，已阻止覆盖安装。');
      const directories = new Set(['resources', 'locales']);
      for (const file of inventory) {
        const parts = file.path.split('/');
        for (let length = 1; length < parts.length; length++) directories.add(parts.slice(0, length).join('/'));
      }
      for (const directory of directories) {
        const target = path.resolve(root, ...directory.split('/'));
        if (!contained(root, target) || contained(options.userDataDir, target)) fail('UNSAFE_INSTALL_PATH', '安装路径不能指向用户资料目录。');
        try { safeDirectorySync(target); }
        catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
      }
      // NSIS also replaces its own uninstaller, which is not a version payload
      // file and therefore is deliberately absent from the public inventory.
      for (const relative of [...inventory.map(file => file.path), 'Uninstall Cove.exe']) {
        const target = path.resolve(root, ...relative.split('/'));
        if (!contained(root, target) || contained(options.userDataDir, target)) fail('UNSAFE_INSTALL_PATH', '安装路径不能指向用户资料目录。');
        let stat: Stats;
        try { stat = fsSync.lstatSync(target); }
        catch (error) { if (errorCode(error) === 'ENOENT') continue; throw error; }
        regularFile(stat);
      }
      if (!sameFile(rootStat, safeDirectorySync(root))) fail('UNSAFE_INSTALL_PATH', '安装目录已发生变化，已阻止覆盖安装。');
      return rootStat;
    } catch (error) {
      if (error instanceof IntegrityError && ['UNSAFE_PATH', 'UNSAFE_INSTALL_PATH'].includes(error.code)) {
        fail('UNSAFE_INSTALL_PATH', '安装目录包含链接或不安全的文件映射，已阻止覆盖安装。请从官方发布页手动恢复到新的空目录。');
      }
      throw error;
    }
  };
  const verifyLaunchPath = (record: OwnedDownload, verified: Stats) => {
    verifyOwnedParentsSync(record);
    regularFile(fsSync.lstatSync(record.file));
    let marked = false;
    try { marked = (options.verifyDownloadedFile ?? verifyInternetDownload)(record.file); }
    catch { /* Treat all Attachment Manager failures identically. */ }
    if (!marked) fail('MOTW_FAILED', 'Windows 下载安全标记已失效。请在浏览器中前往官方发布页重新下载安装器。');
    // The test callback is also checked before the final, non-reentrant guard.
    verifyRepairDestination(record.inventory, record.installRootStat);
    verifyOwnedParentsSync(record);
    const named = fsSync.lstatSync(record.file);
    regularFile(named);
    if (!unchangedFile(verified, named) || folded(fsSync.realpathSync(record.file)) !== folded(path.resolve(record.file))) {
      fail('INSTALLER_CHANGED', '修复安装器已发生变化，请重新下载。');
    }
  };

  const resolveSafeUpdaterCacheDir = async (signal: AbortSignal): Promise<{ directory: string; stat: Stats } | null> => {
    if (!options.updaterCacheDir) return null;
    abortIfNeeded(signal);
    const directory = path.resolve(options.updaterCacheDir);
    if (contained(options.installRoot, directory) || contained(options.userDataDir, directory) ||
        contained(options.cacheRoot, directory)) {
      return null;
    }
    try {
      const stat = await safeDirectory(directory);
      return { directory, stat };
    } catch (error) {
      if (signal.aborted || (error instanceof IntegrityError && error.code === 'CANCELLED')) throw error;
      return null;
    }
  };

  const tryReuseLocalBaseline = async (
    op: Operation, handle: FileHandle, asset: OfficialAsset, updaterCache: { directory: string; stat: Stats },
  ): Promise<boolean> => {
    const signal = op.controller.signal;
    const candidates: Array<{ parent: string; file: string }> = [
      { parent: updaterCache.directory, file: path.join(updaterCache.directory, 'installer.exe') },
      { parent: path.join(updaterCache.directory, 'pending'), file: path.join(updaterCache.directory, 'pending', asset.name) },
    ];
    for (const candidate of candidates) {
      abortIfNeeded(signal);
      let sourceHandle: FileHandle | undefined;
      let wroteAny = false;
      try {
        const parentStat = await safeDirectory(candidate.parent);
        if (candidate.parent === updaterCache.directory && !sameFile(updaterCache.stat, parentStat)) continue;
        const before = await fs.lstat(candidate.file);
        if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1 || before.size !== asset.size) continue;
        sourceHandle = await fs.open(candidate.file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        const opened = await sourceHandle.stat();
        if (!unchangedFile(before, opened) || opened.size !== asset.size) continue;
        const hash = createHash(asset.digest.algorithm);
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        let transferred = 0;
        let lastProgress = 0;
        while (transferred < asset.size) {
          abortIfNeeded(signal);
          const read = await sourceHandle.read(buffer, 0, Math.min(buffer.length, asset.size - transferred), transferred);
          if (read.bytesRead === 0) break;
          const slice = buffer.subarray(0, read.bytesRead);
          hash.update(slice);
          wroteAny = true;
          await writeFullAt(handle, slice, transferred, signal);
          transferred += read.bytesRead;
          if (current(op) && (Date.now() - lastProgress >= 100 || transferred === asset.size)) {
            lastProgress = Date.now();
            publish({ ...base, status: 'downloading', repairAvailable: true,
              progress: { transferred, total: asset.size, percent: Math.floor(transferred * 100 / asset.size) } });
          }
        }
        const after = await sourceHandle.stat();
        const named = await fs.lstat(candidate.file);
        if (transferred === asset.size && unchangedFile(opened, after) && unchangedFile(after, named) &&
            hash.digest(asset.digest.encoding) === asset.digest.value) {
          return true;
        }
      } catch (error) {
        if (signal.aborted || (error instanceof IntegrityError && error.code === 'CANCELLED')) throw error;
      } finally {
        await sourceHandle?.close().catch(() => {});
      }
      if (wroteAny) await handle.truncate(0);
    }
    return false;
  };

  const readMatchingLocalBlockmap = async (
    updaterCache: { directory: string; stat: Stats }, oldInstallerSize: number, signal: AbortSignal,
  ): Promise<ParsedBlockmap | null> => {
    const orderedCandidates: Array<{ mapFile: string; expectedSha512?: string }> = [];
    for (const [identityFile, mapFile] of [['cove-baseline.json', 'current.blockmap'], ['cove-next-baseline.json', 'cove-next.blockmap']] as const) {
      const data = await readBoundedSafeFile(path.join(updaterCache.directory, identityFile), 16_384, signal);
      if (!data) continue;
      try {
        const record = JSON.parse(data.toString('utf8'));
        if (record?.schema === 1 && record?.size === oldInstallerSize && typeof record?.blockmapSha512 === 'string') {
          orderedCandidates.push({ mapFile, expectedSha512: record.blockmapSha512 });
        }
      } catch { /* Ignore corrupt local baseline identity; try fallback candidates. */ }
    }
    orderedCandidates.push({ mapFile: 'current.blockmap' }, { mapFile: 'cove-next.blockmap' });
    const seen = new Set<string>();
    for (const candidate of orderedCandidates) {
      const key = `${candidate.mapFile}:${candidate.expectedSha512 ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const bytes = await readBoundedSafeFile(path.join(updaterCache.directory, candidate.mapFile), MAX_BLOCKMAP_BYTES, signal);
      if (!bytes) continue;
      if (candidate.expectedSha512 && createHash('sha512').update(bytes).digest('base64') !== candidate.expectedSha512) continue;
      const parsed = parseBlockmapBuffer(bytes, oldInstallerSize);
      if (parsed) return parsed;
    }
    return null;
  };

  const tryDifferentialDownload = async (
    op: Operation, handle: FileHandle, asset: OfficialAsset, blockmap: OptionalRemoteAsset | undefined,
    updaterCache: { directory: string; stat: Stats },
  ): Promise<{ downloadBytes: number } | null> => {
    if (!blockmap) return null;
    const signal = op.controller.signal;
    const oldInstallerPath = path.join(updaterCache.directory, 'installer.exe');
    let oldHandle: FileHandle | undefined;
    let wroteAny = false;
    try {
      const dirStat = await safeDirectory(updaterCache.directory);
      if (!sameFile(updaterCache.stat, dirStat)) return null;
      const before = await fs.lstat(oldInstallerPath);
      if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1 ||
          before.size <= 0 || before.size > MAX_INSTALLER_BYTES) {
        return null;
      }
      const oldMap = await readMatchingLocalBlockmap(updaterCache, before.size, signal);
      if (!oldMap) return null;
      const newMapBytes = await receive(
        fetchImpl, blockmap.url, signal, MAX_BLOCKMAP_BYTES, blockmap.size, undefined, blockmap.allowedOrigin,
      );
      if (blockmap.digest && digestBuffer(newMapBytes, blockmap.digest) !== blockmap.digest.value) return null;
      const newMap = parseBlockmapBuffer(newMapBytes, asset.size);
      if (!newMap) return null;
      const plan = planDifferentialDownload(oldMap, newMap);
      if (!plan) return null;
      oldHandle = await fs.open(oldInstallerPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      const opened = await oldHandle.stat();
      if (!unchangedFile(before, opened) || opened.size !== oldMap.totalSize) return null;
      const hash = createHash(asset.digest.algorithm);
      const copyBuffer = Buffer.allocUnsafe(1024 * 1024);
      let writeOffset = 0;
      let downloadedBytes = 0;
      let lastProgress = 0;
      const reportDiffProgress = (force = false) => {
        if (!current(op) || plan.downloadBytes <= 0) return;
        if (force || Date.now() - lastProgress >= 100 || downloadedBytes === plan.downloadBytes) {
          lastProgress = Date.now();
          publish({ ...base, status: 'downloading', repairAvailable: true,
            progress: { transferred: downloadedBytes, total: plan.downloadBytes,
              percent: Math.floor(downloadedBytes * 100 / plan.downloadBytes) } });
        }
      };
      for (const step of plan.ops) {
        abortIfNeeded(signal);
        if (step.kind === 'copy') {
          let readPos = step.start;
          while (readPos < step.end) {
            abortIfNeeded(signal);
            const read = await oldHandle.read(copyBuffer, 0, Math.min(copyBuffer.length, step.end - readPos), readPos);
            if (read.bytesRead === 0) fail('DIFFERENTIAL_UNAVAILABLE', '本地基准文件读取提前结束。');
            const slice = copyBuffer.subarray(0, read.bytesRead);
            hash.update(slice);
            wroteAny = true;
            writeOffset = await writeFullAt(handle, slice, writeOffset, signal);
            readPos += read.bytesRead;
          }
        } else {
          await receiveRange(fetchImpl, asset.url, step.start, step.end - 1, asset.size, signal, asset.allowedOrigin, async chunk => {
            abortIfNeeded(signal);
            hash.update(chunk);
            wroteAny = true;
            writeOffset = await writeFullAt(handle, chunk, writeOffset, signal);
            downloadedBytes += chunk.byteLength;
            reportDiffProgress();
          });
        }
      }
      const after = await oldHandle.stat();
      const named = await fs.lstat(oldInstallerPath);
      if (writeOffset === asset.size && unchangedFile(opened, after) && unchangedFile(after, named) &&
          hash.digest(asset.digest.encoding) === asset.digest.value) {
        reportDiffProgress(true);
        return { downloadBytes: plan.downloadBytes };
      }
    } catch (error) {
      if (signal.aborted || (error instanceof IntegrityError && error.code === 'CANCELLED')) throw error;
    } finally {
      await oldHandle?.close().catch(() => {});
    }
    if (wroteAny) await handle.truncate(0);
    return null;
  };

  async function checkNow(): Promise<InstallationIntegrityState> {
    const op = begin('checking');
    if (!op) return getState();
    let repairAvailable = false;
    try {
      const server = resolveConfiguredUpdateServer(options.getUpdateServerUrl);
      let resolved: ResolvedReleaseData | undefined;
      if (server) {
        try {
          resolved = await resolveUpdateServerRelease(fetchImpl, server, options.version, op.controller.signal, false);
        } catch (error) {
          if (!canFallbackRemoteError(error, op.controller.signal)) throw error;
        }
      }
      if (!resolved) {
        const github = await resolveGithubRelease(fetchImpl, options.version, op.controller.signal, 'check');
        repairAvailable = !!github.release.installer;
        if (!github.data) {
          if (current(op)) publish({ ...base, status: 'unavailable', repairAvailable: false,
            errorCode: 'MANIFEST_UNAVAILABLE', message: '此版本未发布官方完整性清单，无法核验或安全启动覆盖安装。请前往官方发布页手动恢复。' });
          return getState();
        }
        resolved = github.data;
      }
      repairAvailable = !!resolved.installer;
      const files = resolved.inventory;
      const root = path.resolve(options.installRoot);
      if (contained(options.userDataDir, root)) fail('UNSAFE_PATH', '安装目录与用户数据目录重叠，无法安全核验。');
      const rootStat = await safeDirectory(root);
      const issues: InstallationIntegrityIssue[] = [];
      let issueCount = 0;
      let damaged = false;
      let unreadable = false;
      for (let index = 0; index < files.length; index++) {
        abortIfNeeded(op.controller.signal);
        const file = files[index];
        const target = path.resolve(root, ...file.path.split('/'));
        let kind: InstallationIntegrityIssue['kind'] | undefined;
        try {
          if (!contained(root, target) || contained(options.userDataDir, target)) fail('UNSAFE_PATH', '清单路径不能指向用户数据目录。');
          const verifyParents = async () => {
            const now = await safeDirectory(root);
            if (!sameFile(rootStat, now)) fail('UNSAFE_PATH', '安装目录在核验期间发生变化。');
            await safeDirectory(path.dirname(target));
          };
          const result = await hashSafeFile(target, file.size, op.controller.signal, verifyParents);
          if (result.sha256 !== file.sha256) kind = 'modified';
        } catch (error) {
          if (error instanceof IntegrityError && error.code === 'CANCELLED') throw error;
          kind = error instanceof IntegrityError && error.code === 'UNSAFE_PATH' ? 'unsafe'
            : error instanceof IntegrityError && error.code === 'FILE_MODIFIED' ? 'modified'
              : errorCode(error) === 'ENOENT' ? 'missing' : 'unreadable';
        }
        if (kind) {
          issueCount++;
          if (issues.length < MAX_ISSUES) issues.push({ path: file.path, kind });
          if (kind === 'unreadable') unreadable = true; else damaged = true;
          if (kind === 'unsafe') repairAvailable = false;
        }
        if (current(op)) publish({ ...base, status: 'checking', repairAvailable, checkedFiles: index + 1, totalFiles: files.length, issueCount, issues });
      }
      const healthyMessage = resolved.source === 'update-server'
        ? '已通过更新服务器核验，安装文件与当前版本的完整性清单一致。'
        : '安装文件与当前版本的官方完整性清单一致。';
      if (current(op)) publish({ ...base, status: damaged ? 'damaged' : unreadable ? 'unavailable' : 'healthy', repairAvailable,
        checkedAt: Date.now(), checkedFiles: files.length, totalFiles: files.length, issueCount, issues,
        ...(unreadable ? { errorCode: 'UNREADABLE_FILES' } : {}),
        message: damaged ? repairAvailable
          ? '部分安装文件缺失或被修改。可下载同版本官方安装器（优先复用本地缓存或差分补充），退出后覆盖安装。'
          : '安装文件存在异常或不安全的映射，无法自动覆盖安装。请前往官方发布页手动恢复。'
          : unreadable ? '部分安装文件无法读取，尚不能判断安装是否完整。请检查文件权限后重试。'
            : healthyMessage });
    } catch (error) { report(op, error, 'unavailable', repairAvailable && !(error instanceof IntegrityError && error.code === 'UNSAFE_PATH')); }
    finally { finish(op); }
    return getState();
  }

  async function downloadRepair(): Promise<InstallationIntegrityState> {
    const op = begin('downloading');
    if (!op) return getState();
    let repairAvailable = false;
    const server = resolveConfiguredUpdateServer(options.getUpdateServerUrl);
    const attemptSource = async (sourceKind: 'update-server' | 'github'): Promise<void> => {
      let record: OwnedDownload | undefined;
      let ownedDirectory: OwnedDirectory | undefined;
      let handle: FileHandle | undefined;
      let retained = false;
      try {
        const resolved = sourceKind === 'update-server'
          ? await resolveUpdateServerRelease(fetchImpl, server!, options.version, op.controller.signal, true)
          : (await resolveGithubRelease(fetchImpl, options.version, op.controller.signal, 'repair')).data!;
        if (!resolved.installer) fail('INSTALLER_UNAVAILABLE', '当前版本没有可验证的官方安装器，请前往官方发布页。');
        const installer = resolved.installer;
        const inventory = resolved.inventory;
        abortIfNeeded(op.controller.signal);
        const installRootStat = verifyRepairDestination(inventory);
        repairAvailable = true;
        abortIfNeeded(op.controller.signal);
        const cacheRoot = path.resolve(options.cacheRoot);
        if (contained(options.installRoot, cacheRoot) || contained(options.userDataDir, cacheRoot)) {
          fail('UNSAFE_PATH', '修复缓存必须位于安装目录和用户资料目录之外。');
        }
        await safeDirectory(path.dirname(cacheRoot));
        abortIfNeeded(op.controller.signal);
        try { await fs.mkdir(cacheRoot, { mode: 0o700 }); }
        catch (error) { if (errorCode(error) !== 'EEXIST') throw error; }
        abortIfNeeded(op.controller.signal);
        await safeDirectory(cacheRoot);
        abortIfNeeded(op.controller.signal);
        const directory = await fs.mkdtemp(path.join(path.resolve(options.cacheRoot), 'repair-'));
        // Record ownership synchronously before the next cancellable await.
        ownedDirectory = { directory, directoryStat: fsSync.lstatSync(directory) };
        abortIfNeeded(op.controller.signal);
        await verifyOwnedParents(ownedDirectory);
        abortIfNeeded(op.controller.signal);
        const file = path.join(directory, installer.name);
        handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600);
        record = { ...ownedDirectory, file, fileStat: fsSync.fstatSync(handle.fd), asset: installer, inventory, installRootStat };
        abortIfNeeded(op.controller.signal);
        regularFile(record.fileStat);

        let acquisition: RepairAcquisition | undefined;
        const updaterCache = await resolveSafeUpdaterCacheDir(op.controller.signal);
        if (updaterCache && await tryReuseLocalBaseline(op, handle, installer, updaterCache)) {
          acquisition = { mode: 'local-cache' };
        }
        if (!acquisition && updaterCache) {
          const diff = await tryDifferentialDownload(op, handle, installer, resolved.blockmap, updaterCache);
          if (diff) acquisition = { mode: 'differential', downloadBytes: diff.downloadBytes };
        }
        if (!acquisition) {
          const hash = createHash(installer.digest.algorithm);
          let writeOffset = 0;
          let lastProgress = 0;
          await receive(fetchImpl, installer.url, op.controller.signal, MAX_INSTALLER_BYTES, installer.size, async (chunk, transferred) => {
            abortIfNeeded(op.controller.signal);
            hash.update(chunk);
            writeOffset = await writeFullAt(handle!, chunk, writeOffset, op.controller.signal);
            if (current(op) && (Date.now() - lastProgress >= 100 || transferred === installer.size)) {
              lastProgress = Date.now();
              publish({ ...base, status: 'downloading', repairAvailable: true,
                progress: { transferred, total: installer.size, percent: Math.floor(transferred * 100 / installer.size) } });
            }
          }, installer.allowedOrigin);
          if (hash.digest(installer.digest.encoding) !== installer.digest.value) {
            fail('INSTALLER_DIGEST_MISMATCH', '官方安装器校验失败，请重新下载。');
          }
          acquisition = { mode: 'full' };
        }

        await handle.sync();
        await handle.close();
        handle = undefined;
        await verifyDownloaded(record, op.controller.signal);
        abortIfNeeded(op.controller.signal);
        try { await (options.markDownloadedFile ?? markInternetDownload)(record.file); }
        catch { fail('MOTW_FAILED', '无法保留 Windows 下载安全标记。请在浏览器中打开官方发布页下载安装器。'); }
        abortIfNeeded(op.controller.signal);
        await verifyDownloaded(record, op.controller.signal);
        abortIfNeeded(op.controller.signal);
        if (current(op)) {
          const previous = downloaded;
          downloaded = record;
          retained = true;
          const message = acquisition.mode === 'local-cache'
            ? '已校验并复用本地缓存的同版本官方安装器（无需重新下载）。覆盖安装前仍需确认，完成后请重启并再次检查。'
            : acquisition.mode === 'differential'
              ? `已通过差分补充完成同版本官方安装器校验（实际下载 ${formatMegabytes(acquisition.downloadBytes)} / 完整包 ${formatMegabytes(installer.size)}）。覆盖安装前仍需确认，完成后请重启并再次检查。`
              : sourceKind === 'update-server'
                ? '已通过更新服务器下载并验证同版本官方安装器。覆盖安装前仍需确认，完成后请重启并再次检查。'
                : '同版本官方安装器已下载并验证。覆盖安装前仍需确认，完成后请重启并再次检查。';
          publish({ ...base, status: 'downloaded', repairAvailable: true, message });
          if (previous) cleanup(previous);
        }
      } finally {
        await handle?.close().catch(() => {});
        if (record && !retained) cleanup(record);
        else if (ownedDirectory && !retained) cleanupDirectory(ownedDirectory);
      }
    };
    try {
      if (server) {
        try {
          await attemptSource('update-server');
          return getState();
        } catch (error) {
          if (!canFallbackRemoteError(error, op.controller.signal)) throw error;
        }
      }
      await attemptSource('github');
    } catch (error) { report(op, error, 'error', repairAvailable); }
    finally { finish(op); }
    return getState();
  }

  async function launchRepair(): Promise<boolean> {
    if (!downloaded) return false;
    const record = downloaded;
    const op = begin('confirming');
    if (!op) return false;
    try {
      await verifyDownloaded(record, op.controller.signal);
      if (!current(op)) return false;
      verifyRepairDestination(record.inventory, record.installRootStat);
      // The native dialog cannot be aborted. Keep the physical maintenance lock
      // until its original promise settles, even after cancellation invalidates it.
      op.confirmationPending = true;
      let confirmed: boolean;
      try { confirmed = await options.confirmInstall(); }
      finally { op.confirmationPending = false; }
      if (!current(op)) return false;
      if (!confirmed) {
        publish({ ...base, status: 'downloaded', repairAvailable: true, message: '已取消启动，验证过的安装器仍已保留。' });
        return false;
      }
      if (options.isExternalBusy()) fail('BUSY', '更新任务正在进行，请完成后重试。');
      const verified = await verifyDownloaded(record, op.controller.signal);
      if (!current(op)) return false;
      if (options.isExternalBusy()) fail('BUSY', '更新任务正在进行，请完成后重试。');
      publish({ ...base, status: 'launching', repairAvailable: true, message: '正在打开官方安装器。安装完成后请重启并再次检查。' });
      if (!current(op)) return false;
      if (options.isExternalBusy()) fail('BUSY', '更新任务正在进行，请完成后重试。');
      // publishState/isExternalBusy are application callbacks. Detect changes
      // they make before committing to the pathname-based OS launch.
      verifyLaunchPath(record, verified);
      op.committed = true;
      const opened = await options.openInstaller(record.file);
      if (!current(op)) return false;
      if (!opened) fail('LAUNCH_FAILED', '无法打开官方安装器，请在浏览器中前往官方发布页。');
      // An accepted OS request cannot be undone if app.quit is delayed or denied.
      handedOff = true;
      try { options.quit(); }
      catch {
        publish({ ...base, status: 'launching', repairAvailable: true, message: '官方安装器已打开。请关闭应用并完成安装，随后重启再次检查。' });
      }
      return true;
    } catch (error) { report(op, error, 'error', !(error instanceof IntegrityError && error.code === 'UNSAFE_INSTALL_PATH')); return false; }
    finally {
      if (!disposed && active === op && op.controller.signal.aborted) {
        publish({ ...op.previous, message: '操作已取消。' });
      }
      finish(op);
    }
  }

  async function cancel(): Promise<InstallationIntegrityState> {
    if (active) {
      const op = active;
      // Once the OS launch request is committed, it cannot safely be undone.
      if (op.committed) return getState();
      if (op.confirmationPending) {
        op.controller.abort();
        publish({ ...state, message: '操作已取消，等待确认窗口关闭。' });
        return getState();
      }
      active = undefined;
      op.controller.abort();
      publish({ ...op.previous, message: '操作已取消。' });
    }
    return getState();
  }
  function dispose(): void {
    disposed = true;
    const op = active;
    active = undefined;
    handedOff = false;
    op?.controller.abort();
  }
  return { getState, checkNow, downloadRepair, cancel, launchRepair, isBusy: () => !!active || handedOff, dispose };
}
