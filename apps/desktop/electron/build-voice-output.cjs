'use strict';
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
if (process.platform !== 'win32' || process.arch !== 'x64') return;

const compiler = process.env.COVE_VOICE_CXX || process.env.COVE_NATIVE_CAPTURE_CXX ||
  'C:\\Strawberry\\c\\bin\\g++.exe';
const dest = path.resolve(__dirname, '../build/voice-output-helper.exe');
fs.mkdirSync(path.dirname(dest), { recursive: true });
const result = spawnSync(compiler, [
  '-std=c++17', '-O2', '-Wall', '-Wextra', '-Werror', '-static', '-s',
  path.join(__dirname, 'voice-output.cpp'), '-o', dest, '-lole32', '-luuid', '-lavrt',
], { stdio: 'inherit', windowsHide: true });
if (result.error) throw result.error;
if (result.status !== 0) throw new Error('Cove voice output compilation failed');
