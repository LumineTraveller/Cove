const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

if (process.platform !== 'win32') process.exit(0);

const projectDir = path.resolve(__dirname, '..');
const windowsDir = process.env.WINDIR || 'C:\\Windows';
const candidates = [
  path.join(windowsDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  path.join(windowsDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
];
const compiler = candidates.find(fs.existsSync);
if (!compiler) throw new Error('未找到 Windows C# 编译器，无法构建远程输入辅助程序');

const outputDir = process.argv[2] ? path.resolve(process.argv[2]) : path.join(projectDir, 'build');
fs.mkdirSync(outputDir, { recursive: true });
for (const [name, references] of [
  ['remote-input-helper', ['System.Web.Extensions.dll', 'System.Windows.Forms.dll']],
  ['remote-shortcut-helper', []],
]) {
  const result = spawnSync(compiler, [
    '/nologo', '/target:exe', '/optimize+', '/platform:x64',
    `/out:${path.join(outputDir, name + '.exe')}`,
    ...references.map(reference => `/reference:${reference}`),
    path.join(__dirname, name + '.cs'),
  ], { stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) throw new Error(`${name} 构建失败（${result.error?.message ?? result.status}）`);
}
