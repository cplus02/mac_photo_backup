'use strict';
// fsutil.copyFileAtomic 的提交語意：不覆寫、原子提交、ExFAT 回退、重讀驗證、中斷與清理範圍。
// 全部在隔離暫存目錄，不碰私人資料、不需要 GUI 或外接碟。
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const fsutil = require('../core/fsutil');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function setup(t, bytes = Buffer.from('photo-bytes-0123456789')) {
  const base = await makeTempDir('pb-fsutil-');
  t.after(() => cleanup(base));
  const src = path.join(base, 'src.jpg');
  await fsp.writeFile(src, bytes);
  const out = path.join(base, 'out');
  await fsp.mkdir(out);
  return { base, src, out, bytes, size: bytes.length, hash: sha256(bytes) };
}

const names = async (dir) => (await fsp.readdir(dir)).sort();

const codeIs = (code) => (err) => {
  assert.equal(err.code, code);
  return true;
};

// 實機 ExFAT 行為：空檔 fstat 的 ino 是暫定值（實測 -329n），寫入並 sync 後同一 fd 才回定案值。
// 這裡包住 fsp.open 的 handle：sync 前的 stat 一律回報 -329n，sync 後才回真實值。
function driftInodeBeforeSync(t) {
  const realOpen = fsp.open;
  const seen = { before: 0, after: 0, sync: 0 };
  t.mock.method(fsp, 'open', async (...args) => {
    const handle = await realOpen.apply(fsp, args);
    const realSync = handle.sync.bind(handle);
    const realStat = handle.stat.bind(handle);
    let synced = false;
    handle.sync = async () => {
      await realSync();
      synced = true;
      seen.sync += 1;
    };
    handle.stat = async (options) => {
      const st = await realStat(options);
      if (synced) {
        seen.after += 1;
        return st;
      }
      seen.before += 1;
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: -329n });
    };
    return handle;
  });
  return seen;
}

test('成功：硬連結原子提交，回傳 path 與大小，只留下目標檔', async (t) => {
  const { src, out, bytes, size, hash } = await setup(t);
  const dest = path.join(out, 'a.jpg');
  let guards = 0;
  const result = await fsutil.copyFileAtomic(src, dest, size, hash, { guard: () => { guards += 1; } });
  assert.deepEqual(result, { path: dest, size });
  assert.deepEqual(await fsp.readFile(dest), bytes);
  assert.deepEqual(await names(out), ['a.jpg']);
  // 開暫存、提交、成功清暫存都各確認一次
  assert.equal(guards, 3);
});

test('既有同名檔不被覆寫：EEXIST 原樣傳出，原檔與目錄都乾淨', async (t) => {
  const { src, out, bytes } = await setup(t);
  const dest = path.join(out, 'a.jpg');
  const keep = Buffer.from('KEEP: 使用者自己的同名檔');
  await fsp.writeFile(dest, keep);
  await assert.rejects(fsutil.copyFileAtomic(src, dest, undefined, undefined), codeIs('EEXIST'));
  assert.deepEqual(await fsp.readFile(dest), keep);
  assert.notDeepEqual(await fsp.readFile(dest), bytes);
  assert.deepEqual(await names(out), ['a.jpg']);
});

test('模擬 ExFAT 不支援硬連結：回退成排他建立最終檔並重驗內容', async (t) => {
  const { src, out, bytes, size, hash } = await setup(t);
  const dest = path.join(out, 'b.jpg');
  const link = t.mock.method(fsp, 'link', async () => {
    throw Object.assign(new Error('hard link not supported'), { code: 'ENOTSUP' });
  });
  const result = await fsutil.copyFileAtomic(src, dest, size, hash);
  assert.deepEqual(result, { path: dest, size });
  assert.deepEqual(await fsp.readFile(dest), bytes);
  assert.deepEqual(await names(out), ['b.jpg']);
  assert.equal(link.mock.callCount(), 1);
});

// 迴歸：舊版把 sync 前的 inode 快照當憑據，ExFAT 上每個檔都誤報 temp file replaced。
test('ExFAT：sync 前的 fstat ino 不同，暫存仍以 sync 後的憑據成功提交', async (t) => {
  const { src, out, bytes, size, hash } = await setup(t);
  const dest = path.join(out, 'n.jpg');
  const drift = driftInodeBeforeSync(t);
  const result = await fsutil.copyFileAtomic(src, dest, size, hash);
  assert.deepEqual(result, { path: dest, size });
  assert.deepEqual(await fsp.readFile(dest), bytes);
  assert.deepEqual(await names(out), ['n.jpg']);
  assert.equal(drift.sync, 1);
  assert.ok(drift.before >= 1, 'sync 前一定要取過一次快照才有迴歸意義');
  assert.ok(drift.after >= 1, 'close 前必須重取定案後的 dev/ino');
});

test('ExFAT 且不支援硬連結：最終檔以 sync 後的 dev/ino 提交，不留殘檔', async (t) => {
  const { src, out, bytes, size, hash } = await setup(t);
  const dest = path.join(out, 'o.jpg');
  const drift = driftInodeBeforeSync(t);
  t.mock.method(fsp, 'link', async () => {
    throw Object.assign(new Error('hard link not supported'), { code: 'ENOTSUP' });
  });
  const result = await fsutil.copyFileAtomic(src, dest, size, hash);
  assert.deepEqual(result, { path: dest, size });
  assert.deepEqual(await fsp.readFile(dest), bytes);
  assert.deepEqual(await names(out), ['o.jpg']);
  assert.equal(drift.sync, 2, '暫存與最終檔都要 sync');
  assert.ok(drift.before >= 2, '兩個 handle 都要先取過 sync 前快照');
  assert.ok(drift.after >= 2, '兩個 handle 關閉前都要重取 dev/ino');
});

test('模擬 ExFAT 且目標已存在：仍以 EEXIST 拒絕，不覆寫', async (t) => {
  const { src, out } = await setup(t);
  const dest = path.join(out, 'c.jpg');
  const keep = Buffer.from('KEEP');
  await fsp.writeFile(dest, keep);
  t.mock.method(fsp, 'link', async () => {
    throw Object.assign(new Error('hard link not supported'), { code: 'EPERM' });
  });
  await assert.rejects(fsutil.copyFileAtomic(src, dest), codeIs('EEXIST'));
  assert.deepEqual(await fsp.readFile(dest), keep);
  assert.deepEqual(await names(out), ['c.jpg']);
});

test('暫存雜湊不符預期就拒絕，且不產出目標檔', async (t) => {
  const { src, out, size } = await setup(t);
  const dest = path.join(out, 'd.jpg');
  await assert.rejects(
    fsutil.copyFileAtomic(src, dest, size, sha256(Buffer.from('other'))),
    /sha256 mismatch/,
  );
  assert.deepEqual(await names(out), []);
});

test('大小不符預期就拒絕，且不產出目標檔', async (t) => {
  const { src, out, size } = await setup(t);
  const dest = path.join(out, 'e.jpg');
  await assert.rejects(fsutil.copyFileAtomic(src, dest, size + 1), /size mismatch/);
  assert.deepEqual(await names(out), []);
});

test('guard 在開暫存前先跑：失敗就不建立任何檔案', async (t) => {
  const { src, out } = await setup(t);
  const dest = path.join(out, 'f.jpg');
  let guards = 0;
  await assert.rejects(
    fsutil.copyFileAtomic(src, dest, undefined, undefined, {
      guard: () => { guards += 1; throw new Error('target_changed'); },
    }),
    /target_changed/,
  );
  assert.equal(guards, 1);
  assert.deepEqual(await names(out), []);
});

test('提交前 guard 失敗：不產出目標檔，guard 未通過就不清自己的暫存', async (t) => {
  const { src, out } = await setup(t);
  const dest = path.join(out, 'g.jpg');
  let guards = 0;
  await assert.rejects(
    fsutil.copyFileAtomic(src, dest, undefined, undefined, {
      guard: () => {
        guards += 1;
        if (guards >= 2) throw new Error('root_replaced');
      },
    }),
    /root_replaced/,
  );
  assert.equal(guards, 3);
  const left = await names(out);
  assert.equal(left.length, 1);
  assert.match(left[0], /^\.pb\.part-[0-9a-f]{32}$/);
});

test('中斷（signal 已中止）不會開始複製', async (t) => {
  const { src, out } = await setup(t);
  const dest = path.join(out, 'h.jpg');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(fsutil.copyFileAtomic(src, dest, undefined, undefined, { signal: controller.signal }), codeIs('ABORT_ERR'));
  assert.deepEqual(await names(out), []);
});

test('複製途中被中止：不產出目標檔並清掉自己的暫存', async (t) => {
  const big = Buffer.alloc(8 * 1024 * 1024, 7);
  const { src, out } = await setup(t, big);
  const dest = path.join(out, 'i.jpg');
  const controller = new AbortController();
  const pending = fsutil.copyFileAtomic(src, dest, big.length, undefined, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, codeIs('ABORT_ERR'));
  assert.deepEqual(await names(out), []);
});

test('只清自己建立的暫存：別人的 .part 不動', async (t) => {
  const { src, out, bytes, size, hash } = await setup(t);
  const other = path.join(out, '.z.jpg.part-1-2');
  await fsp.writeFile(other, '別人的暫存');
  const dest = path.join(out, 'z.jpg');
  await fsutil.copyFileAtomic(src, dest, size, hash);
  assert.deepEqual(await fsp.readFile(dest), bytes);
  assert.deepEqual(await names(out), ['.z.jpg.part-1-2', 'z.jpg']);
});

test('目標檔名很長也不影響暫存：250 字元檔名仍能原子提交', async (t) => {
  const { src, out, bytes, size, hash } = await setup(t);
  const longName = `${'x'.repeat(246)}.jpg`; // 250 字元：暫存若帶 basename 就會超過 NAME_MAX
  const dest = path.join(out, longName);
  const result = await fsutil.copyFileAtomic(src, dest, size, hash);
  assert.deepEqual(result, { path: dest, size });
  assert.deepEqual(await fsp.readFile(dest), bytes);
  assert.deepEqual(await names(out), [longName]);
});

test('guard 把暫存移走換成假檔：拒絕提交，且不刪別人的檔', async (t) => {
  const { src, out, bytes, size, hash } = await setup(t);
  const dest = path.join(out, 'k.jpg');
  const moved = path.join(out, 'moved-real-tmp');
  const fake = Buffer.from('別人的檔');
  let guards = 0;
  let swapped = null;
  const guard = async () => {
    guards += 1;
    if (guards !== 2) return; // 只在提交前那一輪動手
    const entries = await fsp.readdir(out);
    swapped = entries;
    const tmp = path.join(out, entries.find((name) => name.startsWith('.pb.part-')));
    await fsp.rename(tmp, moved);
    await fsp.writeFile(tmp, fake);
  };
  await assert.rejects(fsutil.copyFileAtomic(src, dest, size, hash, { guard }), /temp file replaced/);
  assert.equal(swapped.length, 1, '換檔前目錄應該只有本次暫存');
  assert.deepEqual(await fsp.readFile(moved), bytes, '真的暫存只能被移走，不能被當成別人的檔刪掉');
  assert.deepEqual(await fsp.readFile(path.join(out, swapped[0])), fake, '假檔不是我們的，不得刪除');
  await assert.rejects(fsp.lstat(dest), codeIs('ENOENT'));
});

test('不補建目錄：目的目錄不存在就 ENOENT，也不會順手建立', async (t) => {
  const { base, src } = await setup(t);
  const dir = path.join(base, 'missing');
  await assert.rejects(fsutil.copyFileAtomic(src, path.join(dir, 'j.jpg')), codeIs('ENOENT'));
  await assert.rejects(fsp.lstat(dir), codeIs('ENOENT'));
});

test('斷鏈 symlink 算被佔用：uniqueTargetPath 加上尾碼', async (t) => {
  const { base } = await setup(t);
  const dangling = path.join(base, 'IMG_0001.jpg');
  await fsp.symlink(path.join(base, 'does-not-exist.jpg'), dangling);
  assert.equal(await fsutil.uniqueTargetPath(base, 'IMG_0001.jpg'), path.join(base, 'IMG_0001 (1).jpg'));
});

test('uniqueTargetPath 遇到 ENOENT 以外的錯誤要往外丟', async (t) => {
  const { base } = await setup(t);
  t.mock.method(fsp, 'lstat', async () => {
    throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
  });
  await assert.rejects(fsutil.uniqueTargetPath(base, 'a.jpg'), codeIs('EACCES'));
});
