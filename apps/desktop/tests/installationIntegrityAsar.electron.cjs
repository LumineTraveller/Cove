// Real Electron ASAR regression test: proves installation-integrity uses
// original-fs so packaged .asar files are verified and repaired as regular files
// even while Electron's patched node:fs exposes them as virtual directories.
const { app } = require('electron');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const originalFs = require('original-fs');
const os = require('node:os');
const path = require('node:path');
const { createInstallationIntegrityController } = require('../dist-electron/installation-integrity.js');

app.disableHardwareAcceleration();
const watchdog = setTimeout(() => { console.error('Integrity ASAR Electron test timed out'); app.exit(1); }, 30_000);

app.whenReady().then(async () => {
  const tempRoot = originalFs.realpathSync.native(os.tmpdir());
  const root = originalFs.mkdtempSync(path.join(tempRoot, 'cove-asar-electron-'));
  try {
    const asarSource = path.join(process.resourcesPath, 'default_app.asar');
    const asarBytes = originalFs.readFileSync(asarSource);
    const installRoot = path.join(root, 'install');
    const userDataDir = path.join(root, 'userdata');
    const cacheRoot = path.join(root, 'cache');
    originalFs.mkdirSync(path.join(installRoot, 'resources'), { recursive: true });
    originalFs.mkdirSync(userDataDir, { recursive: true });
    const exeBytes = Buffer.from('electron asar fixture exe');
    const appAsar = path.join(installRoot, 'resources', 'app.asar');
    const defaultAsar = path.join(installRoot, 'resources', 'default_app.asar');
    originalFs.writeFileSync(path.join(installRoot, 'Cove.exe'), exeBytes);
    originalFs.writeFileSync(appAsar, asarBytes);
    originalFs.writeFileSync(defaultAsar, asarBytes);

    // Confirm Electron's default node:fs virtualizes .asar as a directory.
    // Check on Electron's own default_app.asar so Electron does not cache an open
    // ASAR handle against the temporary sandbox directory.
    assert.equal(fs.lstatSync(asarSource).isFile(), false, 'Electron node:fs must virtualize .asar in this test');
    assert.equal(fs.lstatSync(asarSource).isDirectory(), true);

    const version = '2.2.7';
    const sha256 = data => createHash('sha256').update(data).digest('hex');
    const sha512 = data => createHash('sha512').update(data).digest('base64');
    const installerBytes = Buffer.from('inert electron repair installer fixture');
    const manifestBytes = Buffer.from(JSON.stringify({
      schemaVersion: 1, version, platform: 'win32', arch: 'x64',
      files: [
        { path: 'Cove.exe', size: exeBytes.length, sha256: sha256(exeBytes) },
        { path: 'resources/app.asar', size: asarBytes.length, sha256: sha256(asarBytes) },
        { path: 'resources/default_app.asar', size: asarBytes.length, sha256: sha256(asarBytes) },
      ],
    }));
    const yml = [
      `version: ${version}`,
      'files:',
      `  - url: Cove-Setup-${version}.exe`,
      `    sha512: ${sha512(installerBytes)}`,
      `    size: ${installerBytes.length}`,
      `path: Cove-Setup-${version}.exe`,
      `sha512: ${sha512(installerBytes)}`,
      '',
    ].join('\n');
    const serverBase = 'https://cove.luxe';
    let opens = 0;
    let quits = 0;
    const controller = createInstallationIntegrityController({
      isPackaged: true, platform: 'win32', arch: 'x64', version, installRoot, userDataDir, cacheRoot,
      getUpdateServerUrl: () => serverBase,
      publishState: () => {},
      isExternalBusy: () => false,
      confirmInstall: async () => true,
      openInstaller: async () => { opens++; return true; },
      quit: () => { quits++; },
      fetchImpl: async input => {
        const url = String(input);
        if (url === `${serverBase}/releases/v${version}/Cove-Integrity-${version}-win32-x64.json`) return new Response(manifestBytes, { status: 200 });
        if (url === `${serverBase}/releases/v${version}/latest.yml`) return new Response(yml, { status: 200 });
        if (url === `${serverBase}/releases/v${version}/Cove-Setup-${version}.exe`) return new Response(installerBytes, { status: 200 });
        return new Response(null, { status: 404 });
      },
    });
    try {
      const healthy = await controller.checkNow();
      assert.equal(healthy.status, 'healthy', `real .asar check failed: ${JSON.stringify(healthy)}`);
      assert.equal(healthy.checkedFiles, 3);
      assert.equal(healthy.issueCount, 0);
      assert.equal(healthy.repairAvailable, true);

      // Modify 1 byte of app.asar: must report modified (repairable), never unsafe.
      const damagedAsar = Buffer.from(asarBytes);
      damagedAsar[damagedAsar.length - 1] ^= 0xff;
      originalFs.writeFileSync(appAsar, damagedAsar);
      const damaged = await controller.checkNow();
      assert.equal(damaged.status, 'damaged');
      assert.equal(damaged.repairAvailable, true, 'modified .asar must remain repairable');
      assert.deepEqual(damaged.issues, [{ path: 'resources/app.asar', kind: 'modified' }]);

      // Repair preflight & launch guard must also inspect real .asar files via original-fs.
      const downloaded = await controller.downloadRepair();
      assert.equal(downloaded.status, 'downloaded', `repair preflight failed on .asar: ${JSON.stringify(downloaded)}`);
      assert.equal(await controller.launchRepair(), true);
      assert.equal(opens, 1);
      assert.equal(quits, 1);
    } finally {
      controller.dispose();
    }
    console.log('Integrity ASAR Electron test: PASS (real .asar healthy check, modified detection, repair preflight, MOTW & launch guard)');
    originalFs.rmSync(root, { recursive: true, force: true });
    clearTimeout(watchdog);
    app.exit(0);
  } catch (error) {
    console.error('Integrity ASAR Electron test: FAIL', error);
    try { originalFs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
    clearTimeout(watchdog);
    app.exit(1);
  }
});
