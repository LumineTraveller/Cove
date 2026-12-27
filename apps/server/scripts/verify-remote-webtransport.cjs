'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function verifyRemoteWebTransport(file = path.join(__dirname, '..', 'dist', 'remote-webtransport',
  process.platform + '-' + process.arch, 'cove-remote-webtransport' + (process.platform === 'win32' ? '.exe' : ''))) {
  if (!fs.lstatSync(file).isFile()) throw new Error('Expected a regular WebTransport executable');
  fs.accessSync(file, fs.constants.X_OK);
  // A successful build can still be for a different CPU or libc. Bind only
  // an ephemeral loopback port and close the private input pipe immediately.
  const result = spawnSync(file, ['127.0.0.1:0'], {
    input: '', encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 16384,
  });
  if (result.error) throw result.error;
  const hello = /^H([1-9]\d{0,4}) [a-f0-9]{64}$/.exec(result.stdout.trim());
  if (result.status !== 0 || !hello || Number(hello[1]) > 65535) {
    throw new Error('WebTransport helper failed the loopback handshake on ' + process.platform + '-' + process.arch);
  }
}

module.exports = { verifyRemoteWebTransport };
if (require.main === module) {
  verifyRemoteWebTransport();
  console.log('WebTransport helper ready on ' + process.platform + '-' + process.arch);
}
