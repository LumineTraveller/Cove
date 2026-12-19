const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

test('Windows process loopback respects gaps, actual sample positions and stalled reads', {
  skip: process.platform !== 'win32',
}, () => {
  const csc = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-screen-clock-'));
  const fixture = path.join(dir, 'clock.exe');
  function run(exe, args) {
    const result = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  try {
    run(csc, ['/nologo', '/target:exe', '/platform:x64', '/main:ScreenAudioClockTests', '/out:' + fixture,
      path.resolve(__dirname, '../electron/screen-audio-loopback.cs'),
      path.join(__dirname, 'screenAudioClock.cs')]);
    run(fixture, []);
  } finally {
    if (fs.existsSync(fixture)) fs.unlinkSync(fixture);
    fs.rmdirSync(dir);
  }
});
