import { gunzipSync } from 'node:zlib';
import { parseUpdateInfo } from 'electron-updater/out/providers/Provider';
import { normalizeUpdateServerUrl } from './update-settings';

export const MAX_LATEST_YML_BYTES = 128 * 1024;
export const MAX_BLOCKMAP_BYTES = 8 * 1024 * 1024;
const MAX_BLOCKMAP_OUTPUT_BYTES = 32 * 1024 * 1024;
const MAX_BLOCKMAP_CHUNKS = 250_000;
const MAX_COALESCE_GAP_BYTES = 32 * 1024;
const MAX_DIFFERENTIAL_RANGES = 128;
const SHA512_BASE64 = /^[A-Za-z0-9+/]{86}==$/;

export type AssetDigest =
  | { algorithm: 'sha256'; encoding: 'hex'; value: string }
  | { algorithm: 'sha512'; encoding: 'base64'; value: string };

export interface ConfiguredUpdateServer {
  baseUrl: string;
  origin: string;
}

export interface ParsedUpdateServerInstaller {
  name: string;
  size: number;
  digest: { algorithm: 'sha512'; encoding: 'base64'; value: string };
  url: string;
  blockmapName: string;
  blockmapUrl: string;
}

export interface ParsedBlockmap {
  version: '1' | '2';
  fileName: string;
  offset: number;
  sizes: number[];
  checksums: string[];
  totalSize: number;
}

export type DifferentialOp =
  | { kind: 'copy'; start: number; end: number }
  | { kind: 'download'; start: number; end: number };

export interface DifferentialPlan {
  ops: DifferentialOp[];
  copyBytes: number;
  downloadBytes: number;
  downloadRanges: number;
}

export function resolveConfiguredUpdateServer(getUpdateServerUrl?: () => string): ConfiguredUpdateServer | null {
  if (!getUpdateServerUrl) return null;
  let raw: unknown;
  try { raw = getUpdateServerUrl(); } catch { return null; }
  const normalized = normalizeUpdateServerUrl(raw);
  if (!normalized) return null;
  try {
    const url = new URL(normalized);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return null;
    return { baseUrl: normalized, origin: url.origin };
  } catch { return null; }
}

export function parseUpdateServerInstaller(
  bytes: Buffer,
  server: ConfiguredUpdateServer,
  version: string,
  maxInstallerBytes: number,
): ParsedUpdateServerInstaller | null {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_LATEST_YML_BYTES) return null;
  const manifestUrl = new URL(`${server.baseUrl}/releases/v${version}/latest.yml`);
  let info: any;
  try { info = parseUpdateInfo(bytes.toString('utf8'), 'latest.yml', manifestUrl); }
  catch { return null; }
  if (!info || typeof info !== 'object' || info.packages != null || info.version !== version) return null;
  const installerName = `Cove-Setup-${version}.exe`;
  const files = Array.isArray(info.files) && info.files.length <= 32 ? info.files : [];
  const matches = files.filter((entry: any) => entry && typeof entry === 'object' && entry.url === installerName);
  if (matches.length !== 1) return null;
  const entry = matches[0];
  if (typeof entry.sha512 !== 'string' || !SHA512_BASE64.test(entry.sha512) ||
      !Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > maxInstallerBytes) {
    return null;
  }
  if (info.path !== undefined && info.path !== installerName) return null;
  if (info.sha512 !== undefined && info.sha512 !== entry.sha512) return null;
  return {
    name: installerName,
    size: entry.size,
    digest: { algorithm: 'sha512', encoding: 'base64', value: entry.sha512 },
    url: `${server.baseUrl}/releases/v${version}/${installerName}`,
    blockmapName: `${installerName}.blockmap`,
    blockmapUrl: `${server.baseUrl}/releases/v${version}/${installerName}.blockmap`,
  };
}

export function parseBlockmapBuffer(gzBytes: Buffer, expectedInstallerSize: number): ParsedBlockmap | null {
  if (gzBytes.byteLength === 0 || gzBytes.byteLength > MAX_BLOCKMAP_BYTES) return null;
  if (!Number.isSafeInteger(expectedInstallerSize) || expectedInstallerSize <= 0) return null;
  let parsed: any;
  try {
    const raw = gunzipSync(gzBytes, { maxOutputLength: MAX_BLOCKMAP_OUTPUT_BYTES }).toString('utf8');
    parsed = JSON.parse(raw);
  } catch { return null; }
  if (!parsed || (parsed.version !== '1' && parsed.version !== '2') ||
      !Array.isArray(parsed.files) || parsed.files.length !== 1) {
    return null;
  }
  const file = parsed.files[0];
  if (!file || typeof file !== 'object' || typeof file.name !== 'string' || !file.name || file.offset !== 0 ||
      !Array.isArray(file.sizes) || !Array.isArray(file.checksums) ||
      file.sizes.length !== file.checksums.length || file.sizes.length === 0 ||
      file.sizes.length > MAX_BLOCKMAP_CHUNKS) {
    return null;
  }
  let total = 0;
  for (let index = 0; index < file.sizes.length; index++) {
    const size = file.sizes[index];
    const checksum = file.checksums[index];
    if (!Number.isSafeInteger(size) || size <= 0 || typeof checksum !== 'string' || !checksum) return null;
    total += size;
    if (!Number.isSafeInteger(total) || total > expectedInstallerSize) return null;
  }
  if (total !== expectedInstallerSize) return null;
  return {
    version: parsed.version,
    fileName: file.name,
    offset: file.offset,
    sizes: file.sizes,
    checksums: file.checksums,
    totalSize: expectedInstallerSize,
  };
}

export function planDifferentialDownload(oldMap: ParsedBlockmap, newMap: ParsedBlockmap): DifferentialPlan | null {
  if (oldMap.version !== newMap.version || oldMap.fileName !== newMap.fileName ||
      oldMap.offset !== 0 || newMap.offset !== 0) {
    return null;
  }
  const oldBlocks = new Map<string, { offset: number; size: number }>();
  let oldOffset = 0;
  for (let index = 0; index < oldMap.checksums.length; index++) {
    const checksum = oldMap.checksums[index];
    const size = oldMap.sizes[index];
    if (!oldBlocks.has(checksum)) oldBlocks.set(checksum, { offset: oldOffset, size });
    oldOffset += size;
  }
  const raw: DifferentialOp[] = [];
  let newOffset = 0;
  for (let index = 0; index < newMap.checksums.length; index++) {
    const checksum = newMap.checksums[index];
    const size = newMap.sizes[index];
    const match = oldBlocks.get(checksum);
    const last = raw[raw.length - 1];
    if (match && match.size === size) {
      if (last && last.kind === 'copy' && last.end === match.offset) last.end += size;
      else raw.push({ kind: 'copy', start: match.offset, end: match.offset + size });
    } else {
      if (last && last.kind === 'download' && last.end === newOffset) last.end += size;
      else raw.push({ kind: 'download', start: newOffset, end: newOffset + size });
    }
    newOffset += size;
  }
  // Coalesce tiny copied islands between adjacent download spans to avoid excess HTTP Range round-trips.
  const maxGap = Math.min(MAX_COALESCE_GAP_BYTES, Math.floor(newMap.totalSize * 0.01));
  const ops: DifferentialOp[] = [];
  for (let index = 0; index < raw.length; index++) {
    const op = raw[index];
    const previous = ops[ops.length - 1];
    const next = raw[index + 1];
    if (previous?.kind === 'download' && op.kind === 'copy' && next?.kind === 'download') {
      const gap = op.end - op.start;
      if (gap <= maxGap && previous.end + gap === next.start) {
        previous.end = next.end;
        index++;
        continue;
      }
    }
    ops.push({ ...op });
  }
  let copyBytes = 0;
  let downloadBytes = 0;
  let downloadRanges = 0;
  for (const op of ops) {
    const length = op.end - op.start;
    if (op.kind === 'copy') copyBytes += length;
    else { downloadBytes += length; downloadRanges++; }
  }
  if (copyBytes + downloadBytes !== newMap.totalSize) return null;
  if (copyBytes <= 0 || downloadBytes >= newMap.totalSize * 0.9 || downloadRanges > MAX_DIFFERENTIAL_RANGES) {
    return null;
  }
  return { ops, copyBytes, downloadBytes, downloadRanges };
}

export function parseContentRange(header: string | null, start: number, endInclusive: number, totalSize: number): boolean {
  if (!header) return false;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim());
  if (!match) return false;
  return Number(match[1]) === start && Number(match[2]) === endInclusive && Number(match[3]) === totalSize;
}
