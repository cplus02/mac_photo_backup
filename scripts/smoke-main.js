'use strict';
// Playwright 專用入口：在載入 main 與任何服務前，隔離 macOS 邊界。
const { app, shell } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const base = require('node:os').homedir();
assert.match(base, /^\/private\/tmp\/pb-e2e-[a-zA-Z0-9]+$/);
assert.equal(fs.realpathSync(base), base);
const profile = path.join(base, 'userData');
assert.equal(process.env.PHOTO_BACKUP_USER_DATA, profile);
for (const [key, dir] of Object.entries({ home: base, pictures: path.join(base, 'Pictures'), appData: base, userData: profile, sessionData: profile })) {
  app.setPath(key, dir);
  assert.equal(app.getPath(key), dir);
}
const shellCalls = [];
Object.defineProperty(app, 'smokeShellCalls', { value: shellCalls });
for (const method of ['showItemInFolder', 'openPath']) {
  const intercept = target => {
    assert.ok(typeof target === 'string' && target.startsWith(base + '/'));
    assert.equal(fs.realpathSync(target), target);
    shellCalls.push({ method, target });
    if (method === 'openPath') return Promise.resolve('');
  };
  shell[method] = intercept;
  assert.equal(shell[method], intercept);
}
const trash = async file => {
  const real = await fsp.realpath(file);
  assert.ok(real.startsWith(base + '/') && real === file);
  await fsp.rename(file, path.join(base, 'Trash', require('node:crypto').randomUUID()));
};
shell.trashItem = trash;
assert.equal(shell.trashItem, trash);

// 保留 core/volume.js 的掛載、建立、UUID、等待與重試判斷，只轉址檔案系統與 df。
function local(p) {
  if (typeof p !== 'string' || !/^\/Volumes(?:\/|$)/.test(p)) return p;
  const mapped = path.join(base, p);
  assert.ok(mapped.startsWith(base + '/Volumes'));
  return mapped;
}
for (const [api, names] of [[fsp, ['stat', 'access', 'mkdir', 'readdir']], [fs, ['statfsSync']]]) {
  for (const name of names) {
    const original = api[name];
    api[name] = (p, ...args) => original(local(p), ...args);
  }
}
const child = require('node:child_process');
const execFile = child.execFile;
child.execFile = (file, args, ...rest) => {
  assert.notEqual(path.basename(file), 'osascript');
  return execFile(file, args.map(local), ...rest);
};
require('../electron/main');
