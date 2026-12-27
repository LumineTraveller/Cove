import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isCoveDocument, previousCoveExited, RemoteAdministration } from '../electron/remote-administrator';

function fixture() {
  const actions: string[] = [];
  const state = {
    consent: true, valid: true, controlled: false, updating: false,
    access: 'standard', launch: 'started', stopped: Promise.resolve(),
  };
  const deps = {
    supported: true,
    controlled: () => state.controlled,
    updating: () => state.updating,
    waitForStop: () => state.stopped,
    confirm: async () => { actions.push('confirm'); return state.consent; },
    run: async (action: 'status' | 'reopen') => {
      actions.push(action);
      return action === 'status' ? state.access : state.launch;
    },
    suspendInstall: () => { actions.push('suspend'); return () => { actions.push('restore'); }; },
    quit: () => { actions.push('quit'); },
  };
  const instance = new RemoteAdministration(deps);
  return { actions, state, deps, instance, open: () => instance.reopen(() => state.valid) };
}

test('only the packaged local document and its hash routes match the administrator entry', () => {
  const file = path.resolve('测试 用户', 'resources', 'app.asar', 'dist', 'index.html');
  const url = pathToFileURL(file).href;
  assert.equal(isCoveDocument(url + '#/room/abc', file), true);
  if (process.platform === 'win32') assert.equal(isCoveDocument(url, file.toUpperCase()), true);
  for (const other of ['', 'about:blank', 'https://cove.example/index.html', url + '?url=x',
      url.replace('index.html', 'other.html'), 'file://host/share/index.html']) {
    assert.equal(isCoveDocument(other, file), false);
  }
});

test('the parent stays open for either cancellation, exceptions and unknown native replies', async () => {
  const cancel = fixture();
  cancel.state.consent = false;
  assert.deepEqual(await cancel.open(), { ok: false });
  assert.deepEqual(cancel.actions, ['status', 'confirm']);
  assert.equal(cancel.instance.busy, false);
  for (const outcome of ['cancelled', 'failed', 'true', 'unavailable', 'reject']) {
    const h = fixture();
    h.state.launch = outcome;
    if (outcome === 'reject') {
      await h.instance.access();
      h.deps.run = async () => { h.actions.push('reopen'); throw new Error('missing'); };
    }
    const result = await h.open();
    assert.equal(result.ok, false);
    if (outcome === 'cancelled') assert.deepEqual(result, { ok: false });
    assert.deepEqual(h.actions, ['status', 'confirm', 'suspend', 'reopen', 'restore']);
    assert.equal(h.instance.busy, false);
  }
});

test('no launch while controlled, updating, already elevated, unsupported or after the window changes', async () => {
  for (const block of [
    { controlled: true }, { updating: true }, { valid: false }, { access: 'administrator' },
    { access: 'missing' }, { access: 'started' },
  ]) {
    const h = fixture();
    Object.assign(h.state, block);
    assert.equal((await h.open()).ok, false);
    assert.ok(h.actions.every(item => item === 'status'));
  }
  const unsupported = fixture();
  unsupported.deps.supported = false;
  assert.equal(await unsupported.instance.access(), 'unsupported');
  assert.equal((await unsupported.open()).ok, false);
  assert.deepEqual(unsupported.actions, []);
  for (const invalidation of [{ valid: false }, { controlled: true }, { updating: true }]) {
    const h = fixture();
    h.deps.confirm = async () => { Object.assign(h.state, invalidation); return true; };
    assert.equal((await h.open()).ok, false);
    assert.deepEqual(h.actions, ['status']);
  }
});

test('drain old helper before prompting; reject concurrent relaunch and resume updates only on failure', async () => {
  const h = fixture();
  let stopped!: () => void;
  h.state.stopped = new Promise(resolve => { stopped = resolve; });
  const first = h.open();
  assert.equal(h.instance.busy, true);
  assert.equal((await h.open()).ok, false);
  assert.deepEqual(h.actions, []);
  stopped();
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(h.actions, ['status', 'confirm', 'suspend', 'reopen', 'quit']);
  assert.equal((await h.open()).ok, false);
  assert.equal(h.actions.filter(a => a === 'quit').length, 1);
});

test('Windows access probes are shared and a failed probe can be retried', async () => {
  const h = fixture();
  h.state.access = 'broken';
  assert.deepEqual(await Promise.all([h.instance.access(), h.instance.access()]), ['unavailable', 'unavailable']);
  h.state.access = 'administrator';
  assert.equal(await h.instance.access(), 'administrator');
  assert.equal(await h.instance.access(), 'administrator');
  assert.deepEqual(h.actions, ['status', 'status']);
});

test('handoff waits for old Cove to exit and never treats a stuck predecessor as closed', async () => {
  let attempts = 0;
  const pid = String(process.pid + 1);
  const tick = async () => { attempts++; };
  assert.equal(await previousCoveExited(pid, () => attempts < 3, tick), true);
  assert.equal(attempts, 3);
  assert.equal(await previousCoveExited(pid, () => true, tick), false);
  for (const invalid of ['', '0', '-1', '123x', '100000000000', String(process.pid)]) {
    assert.equal(await previousCoveExited(invalid, () => assert.fail('bad pid polled'), tick), true);
  }
});

test('native local mode binds the packaged Cove owner and a fixed target, with the OS launch replaced', {
  skip: process.platform !== 'win32', timeout: 20000,
}, t => {
  // Windows runners can expose TEMP as an 8.3 alias, while MainModule returns the long path.
  const target = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'cove-restart-test-'));
  const resources = path.join(target, 'resources');
  fs.mkdirSync(resources);
  const owner = path.join(target, 'Cove.exe');
  const other = path.join(target, 'Other.exe');
  const child = path.join(resources, 'remote-input-helper.exe');
  const manifest = path.join(resources, 'app.asar');
  const source = path.join(target, 'stub.cs');
  const driver = path.join(target, 'owner.cs');
  t.after(() => {
    for (const file of [source, driver, manifest, child, owner, other]) fs.rmSync(file, { force: true });
    fs.rmdirSync(resources);
    fs.rmdirSync(target);
  });
  const native = fs.readFileSync(fileURLToPath(new URL('../electron/remote-input-helper.cs', import.meta.url)), 'utf8');
  // This fixture must never launch an elevated program. Its only child is a
  // normal same-user process compiled below, with the runas boundary removed.
  const stub = native.replace('Process.Start(start)', 'FakeLaunch(start)')
    .replace('private static string LocalCoveAction', `
    private static Process FakeLaunch(ProcessStartInfo start) {
        var file = System.IO.Path.GetFullPath(System.IO.Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "Cove.exe"));
        if (!String.Equals(file, start.FileName, StringComparison.OrdinalIgnoreCase) ||
            start.WorkingDirectory != System.IO.Path.GetDirectoryName(file) || !start.UseShellExecute ||
            start.Verb != "runas" || start.Arguments != "--cove-wait-for-process=" + Environment.GetEnvironmentVariable("FIXTURE_OWNER"))
            throw new InvalidOperationException("invalid launch");
        throw new Win32Exception(1223);
    }
    private static string LocalCoveAction`)
    .replace('CoveAccess() != "standard"', 'false');
  assert.doesNotMatch(stub, /Process\.Start\s*\(|ShellExecute(Ex)?W?\s*\(/);
  assert.match(stub, /FakeLaunch\(start\)/);
  fs.writeFileSync(source, stub);
  fs.writeFileSync(driver, `using System;
using System.Diagnostics;
class Owner {
  public static void Main() {
    string id = Process.GetCurrentProcess().Id.ToString();
    var psi = new ProcessStartInfo {
        FileName = System.IO.Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"resources","remote-input-helper.exe"),
        UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true,
        Arguments = "--cove-admin-reopen " + id
    };
    psi.EnvironmentVariables["FIXTURE_OWNER"] = id;
    using (Process p = Process.Start(psi)) { Console.Write(p.StandardOutput.ReadToEnd()); p.WaitForExit(); }
  }
}`);
  const compiler = path.join(process.env.WINDIR!, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const run = (command: string, args: string[]) => {
    const result = spawnSync(command, args, { encoding: 'utf8', timeout: 8000, windowsHide: true });
    assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
    return result.stdout.trim();
  };
  run(compiler, ['/nologo', '/platform:x64', '/reference:System.Web.Extensions.dll',
    '/reference:System.Windows.Forms.dll', '/out:' + child, source]);
  run(compiler, ['/nologo', '/platform:x64', '/out:' + owner, driver]);
  assert.match(run(child, ['--cove-admin-status']), /^(standard|administrator)$/);
  assert.equal(run(owner, []), 'unavailable', 'missing app.asar');
  fs.writeFileSync(manifest, '');
  // Use a live fixture parent so the check reaches the executable comparison
  // even on hosts where a child cannot query the Node test runner.
  fs.copyFileSync(owner, other);
  assert.equal(run(other, []), 'unavailable', 'wrong owner');
  assert.equal(run(child, ['--cove-admin-reopen', String(process.pid), 'something.exe']), 'unavailable');
  assert.equal(run(owner, []), 'cancelled', 'user cancelled native launch');
});
