import { statSync } from 'node:fs';
import path from 'node:path';
import * as mediasoup from 'mediasoup';

type Settings = Parameters<typeof mediasoup.createWorker>[0];

export function screenWorkerPath(
  server: string,
  version: string,
  configured: string | undefined,
  platform = process.platform,
  arch = process.arch,
) {
  if (version !== '3.20.0') return;
  const bundled = path.basename(server) === 'app.asar';
  const root = bundled ? server + '.unpacked' : server;
  const exe = platform === 'win32' ? 'mediasoup-worker.exe' : 'mediasoup-worker';
  // An administrator-supplied worker always wins. The Electron bootstrap
  // sets MEDIASOUP_WORKER_BIN to the bundled stock worker as a fallback.
  if (configured && (!bundled || configured !== path.join(root,
    'node_modules', 'mediasoup', 'worker', 'out', 'Release', exe))) return;
  const file = path.join(root, 'dist', 'screen-worker', version, platform + '-' + arch, exe);
  try {
    if (statSync(file).isFile()) return file;
  } catch { /* A stock installation has no optional native build. */ }
}

export async function openScreenWorker(settings: Settings, create = mediasoup.createWorker,
  file = screenWorkerPath(path.resolve(__dirname, '../../..'), mediasoup.version, process.env.MEDIASOUP_WORKER_BIN)) {
  if (file && !settings?.workerBin) {
    try { return await create({ ...settings, workerBin: file }); }
    catch (reason) { console.warn('[mediasoup] 分层转发器启动失败，使用内置转发器', reason); }
  }
  return create(settings);
}
