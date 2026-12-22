#!/usr/bin/env node
'use strict';

const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { lstat, readFile } = require('node:fs/promises');
const path = require('node:path');
const { version, build } = require('../package.json');

async function verify(args) {
  const [mode, directory] = args;
  if (!((mode === '--preflight' && args.length === 1) || (mode === '--verify' && args.length === 2 && directory))) {
    throw Error('用法：node scripts/verify-release.js --preflight | --verify <成品目錄>');
  }
  if (!/^\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(version) || build.mac.identity !== null ||
      build.mac.hardenedRuntime !== true || build.artifactName !== 'PhotoBackup-${version}-${arch}.${ext}' ||
      !['dmg', 'zip'].every(ext => build.mac.target.includes(ext))) {
    throw Error('請核對版本、未簽章預設、Hardened Runtime、檔名與輸出格式');
  }
  const names = ['dmg', 'zip'].map(ext => `PhotoBackup-${version}-arm64.${ext}`);
  if (mode === '--preflight') {
    console.log(`設定預檢通過（未驗證憑證、簽章、公證或成品）：v${version}`, ...names);
    return;
  }
  const manifest = await readFile(path.join(directory, 'SHA256SUMS.txt'), 'utf8');
  const lines = manifest.replace(/\n$/, '').split('\n');
  if (lines.length !== names.length) throw Error('校驗清單應恰有兩行');
  for (const name of names) {
    const file = path.join(directory, name);
    const stat = await lstat(file);
    if (!stat.isFile() || !stat.size) throw Error(`不是非空一般檔案：${name}`);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    if (!lines.includes(`${hash.digest('hex')}  ${name}`)) throw Error(`校驗碼或清單格式不符：${name}`);
  }
  console.log('DMG、ZIP 與清單一致（不代表已簽章或公證）');
}

verify(process.argv.slice(2)).catch(error => {
  console.error(error.code || error.message);
  process.exitCode = 1;
});
