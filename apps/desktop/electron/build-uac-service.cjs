'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

if (process.platform !== 'win32') process.exit(0);
if (process.arch !== 'x64') {
  throw new Error('Cove UAC service requires Windows x64');
}

const args = process.argv.slice(2);
const projectDir = path.resolve(__dirname, '..');
let output = path.join(projectDir, 'build', 'cove-uac-service.exe');
let selfTest = false;
for (let i = 0; i < args.length; ++i) {
  if (args[i] === '--output' && args[i + 1]) output = path.resolve(args[++i]);
  else if (args[i] === '--self-test') selfTest = true;
  else throw new Error('Expected optional --output PATH and/or --self-test');
}

const compiler = process.env.COVE_NATIVE_CAPTURE_CXX || 'C:\\Strawberry\\c\\bin\\g++.exe';
if (!fs.existsSync(compiler)) {
  throw new Error(`未找到 x64 MinGW C++ 编译器（${compiler}），无法构建 Cove UAC 服务`);
}
const target = spawnSync(compiler, ['-dumpmachine'], { encoding: 'utf8', windowsHide: true });
if (target.error || target.status !== 0 || !/^x86_64-.*mingw32$/.test(target.stdout.trim())) {
  throw new Error('Cove UAC service requires the x86_64-w64-mingw32 compiler');
}

fs.mkdirSync(path.dirname(output), { recursive: true });
const source = path.join(__dirname, 'cove-uac-service.cpp');
const result = spawnSync(compiler, [
  '-std=c++17', '-O2', '-Wall', '-Wextra', '-Werror', '-static', '-s',
  '-static-libgcc', '-static-libstdc++',
  source, '-o', output,
  '-ld3d11', '-ldxgi', '-lgdi32', '-luser32', '-lkernel32',
  '-ladvapi32', '-lshell32', '-lole32', '-luuid', '-lwtsapi32', '-lbcrypt',
], { stdio: 'inherit', windowsHide: true });
if (result.error || result.status !== 0) {
  throw new Error(`cove-uac-service 构建失败（${result.error?.message ?? result.status}）`);
}

// If the workspace inherited a Low Mandatory Integrity label (e.g. sandboxed
// worktree), restore Medium integrity on the compiled binary on a best-effort
// basis so Windows does not drop it to Low integrity when probing the service
// Named Pipe or elevating via ShellExecuteEx("runas").
spawnSync('icacls', [output, '/setintegritylevel', 'M'], { stdio: 'ignore', windowsHide: true });

if (selfTest) {
  const check = spawnSync(output, ['--self-test'], { stdio: 'inherit', windowsHide: true });
  if (check.error || check.status !== 0) {
    throw new Error('cove-uac-service CPU self-test failed');
  }
}

const bytes = fs.readFileSync(output);
console.log(JSON.stringify({
  output,
  sourceSha256: crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex'),
  bytes: bytes.length,
  sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
}));
