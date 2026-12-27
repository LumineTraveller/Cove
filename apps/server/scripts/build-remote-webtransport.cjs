'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { verifyRemoteWebTransport } = require('./verify-remote-webtransport.cjs');

const server = path.join(__dirname, '..');
const crate = path.join(server, 'native', 'remote-webtransport');
const target = process.env.CARGO_TARGET_DIR || path.resolve(server, '../../runtime/remote-webtransport-build');
const cargo = spawnSync('cargo', [
  'build', '--release', '--locked', '--target-dir', target, '--message-format=json-render-diagnostics',
], { cwd: crate, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 8 << 20 });
if (cargo.error) throw cargo.error;
if (cargo.status !== 0) throw new Error('远控 WebTransport 组件编译失败');
const result = cargo.stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
  .find(r => r.reason === 'compiler-artifact' && r.target.name === 'cove-remote-webtransport' && r.executable);
if (!result) throw new Error('Missing WebTransport executable');
const output = path.join(server, 'dist', 'remote-webtransport', process.platform + '-' + process.arch);
fs.mkdirSync(output, { recursive: true });
const binary = path.join(output, path.basename(result.executable));
const temp = binary + '.' + process.pid + '.tmp' + path.extname(binary);
fs.copyFileSync(result.executable, temp, fs.constants.COPYFILE_EXCL);
try {
  fs.chmodSync(temp, 0o755);
  verifyRemoteWebTransport(temp);
  fs.renameSync(temp, binary);
} finally {
  fs.rmSync(temp, { force: true });
}
console.log(binary);
