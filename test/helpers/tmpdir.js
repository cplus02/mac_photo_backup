'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// fixture 可能在進入 try / 註冊 t.after 前就失敗。只追蹤本行程建立的目錄。
const pending = new Map();
const signals = ['SIGINT', 'SIGTERM'];

function cleanup(dir) {
  const fd = pending.get(dir);
  if (fd === undefined) return;
  const original = fs.fstatSync(fd, { bigint: true });
  const current = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  // lstat 不跟隨連結；與父目錄比對裝置，避免清理跨裝置掛載點。
  if (current?.isDirectory() && current.dev === original.dev && current.ino === original.ino &&
      current.dev === fs.statSync(path.dirname(dir), { bigint: true }).dev) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  fs.closeSync(fd);
  pending.delete(dir);
  if (!pending.size) {
    process.off('exit', cleanupPending);
    for (const signal of signals) process.off(signal, interrupt);
  }
}

function cleanupPending() {
  for (const dir of pending.keys()) {
    try { cleanup(dir); } catch (err) {
      console.error(err);
      process.exitCode ||= 1;
    }
  }
}

function interrupt(signal) {
  cleanupPending();
  // once 已解除；若沒有其他處理器，恢復訊號原本的退出行為。
  if (!process.listenerCount(signal)) process.kill(process.pid, signal);
}

async function makeTempDir(prefix = 'pb-test-') {
  if (!prefix || prefix === '.' || prefix === '..' || path.basename(prefix) !== prefix) throw new Error('Invalid temp directory prefix');
  // 同步建立並登記，避免在兩者之間因中斷漏掉目錄。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  // 保留目錄描述符，避免原目錄移除後 inode 被同名新目錄重用。
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (!pending.size) {
    process.once('exit', cleanupPending);
    for (const signal of signals) process.once(signal, interrupt);
  }
  pending.set(dir, fd);
  return dir;
}

module.exports = { makeTempDir, cleanup };
