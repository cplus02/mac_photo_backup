'use strict';
// 回歸測試：雜湊算完到登記完成之間，來源檔被等長改寫時不得記成備份成功（舊版會誤報 done），
// 且此時目標位置若已被外部程式換成別的檔案，也不得為了清掉失敗副本而誤刪它。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');

// backup.js 在載入時就解構 sha256File，因此必須先換掉再 require('../core/backup')。
const hashMod = require('../core/hash');
const realSha256File = hashMod.sha256File;
let afterHashHook = null;
hashMod.sha256File = async (file) => {
  const digest = await realSha256File(file);
  const hook = afterHashHook;
  if (hook) {
    afterHashHook = null;
    await hook(file);
  }
  return digest;
};

const fsutil = require('../core/fsutil');
const { openIndex } = require('../core/indexdb');
const { scanWithMeta } = require('../core/scanner');
const { runBackup } = require('../core/backup');
const { DEFAULT_TEMPLATE } = require('../core/rule');
const { buildJpeg } = require('./helpers/fixture');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');

const realCopyFileAtomic = fsutil.copyFileAtomic;

/**
 * 等長改寫來源：只翻轉一個位元組，大小不變，必須靠 dev/ino/size/mtime/ctime 的比對才抓得到。
 * 同時強制 mtime 變動（不同檔案系統 mtime 解析度不同）。
 */
async function rewriteSource(file) {
  const original = await fsp.readFile(file);
  const changed = Buffer.from(original);
  changed[0] ^= 0xff;
  await fsp.writeFile(file, changed);
  const future = new Date(Date.now() + 5000);
  await fsp.utimes(file, future, future);
}

async function setup() {
  const base = await makeTempDir('pb-backup-integrity-');
  const src = path.join(base, 'src');
  const dest = path.join(base, 'dest');
  await fsp.mkdir(src, { recursive: true });
  await fsp.mkdir(dest, { recursive: true });
  await fsp.writeFile(
    path.join(src, 'a.jpg'),
    buildJpeg({ dateTimeOriginal: '2006:12:25 10:30:00', make: 'SONY', model: 'ILCE-7' }),
  );
  await fsp.writeFile(
    path.join(src, 'b.jpg'),
    buildJpeg({ dateTimeOriginal: '2021:03:05 08:00:00', make: 'Canon', model: 'EOS R5' }),
  );
  return { base, src, dest };
}

async function openSource(base, src) {
  const db = openIndex(path.join(base, `index-${Date.now()}-${Math.random().toString(16).slice(2)}.db`));
  const source = db.upsertSource({ kind: 'folder', path: src, label: '測試' });
  const assets = await scanWithMeta(src, { sourceLabel: '測試' });
  return { db, source, assets };
}

test('防雜湊後來源變更：複製期間來源被等長改寫，不得記成 done，也不得誤刪外部換上的目標檔', async (t) => {
  const ctx = await setup();
  const { db, source, assets } = await openSource(ctx.base, ctx.src);
  const srcFile = path.join(ctx.src, 'a.jpg');
  const target = assets.filter((asset) => asset.path === srcFile);
  assert.equal(target.length, 1);

  const keep = Buffer.from('KEEP：外部程式在 copy 之後換上的檔案');
  let destPath = null;
  // 一律用 ...args 透傳（含第五個參數），copyFileAtomic 日後多收 guard 等參數也不會被吞掉。
  t.mock.method(fsutil, 'copyFileAtomic', async (...args) => {
    const result = await realCopyFileAtomic(...args);
    destPath = result.path;
    // 複製完成後：外部先把剛建立的目標換成自己的檔案，再等長改寫來源，模擬來源在登記前變更。
    await fsp.writeFile(destPath, keep);
    await rewriteSource(args[0]);
    return result;
  });

  try {
    const summary = await runBackup({ db, source, assets: target, root: ctx.dest, template: DEFAULT_TEMPLATE });
    assert.equal(summary.copied, 0, '來源已變更，不應計為成功複製');
    assert.equal(summary.totalFailed, 1);
    assert.equal(db.stats().done, 0, '不得登記為已備份');
    assert.ok(destPath, 'mock 應觀察到實際寫入的目標路徑');
    assert.ok(await fsutil.exists(destPath), '外部換上的目標檔不得被刪除');
    assert.deepEqual(await fsp.readFile(destPath), keep, '外部換上的目標檔不得被覆寫');
  } finally {
    db.close();
    await cleanup(ctx.base);
  }
});

test('防雜湊後來源變更：最終副本 sha256 之後才等長改寫來源，不得記成 done', async (t) => {
  const ctx = await setup();
  const { db, source, assets } = await openSource(ctx.base, ctx.src);
  const srcFile = path.join(ctx.src, 'a.jpg');
  const target = assets.filter((asset) => asset.path === srcFile);
  assert.equal(target.length, 1);

  let destPath = null;
  let hooked = 0;
  // 複製完成後才裝鉤子：之後第一個 sha256File 是「最終副本」的內容核對，
  // 等它算完才等長改寫來源，模擬大檔核對耗時數分鐘期間來源變更。
  t.mock.method(fsutil, 'copyFileAtomic', async (...args) => {
    const result = await realCopyFileAtomic(...args);
    destPath = result.path;
    afterHashHook = async (file) => {
      hooked += 1;
      assert.equal(file, destPath, '鉤子必須在最終副本 sha256 之後觸發，而非來源雜湊');
      await rewriteSource(srcFile);
    };
    return result;
  });

  try {
    const summary = await runBackup({ db, source, assets: target, root: ctx.dest, template: DEFAULT_TEMPLATE });
    assert.equal(hooked, 1, '鉤子應在最終副本 sha256 後觸發一次');
    assert.ok(destPath, 'mock 應觀察到實際寫入的目標路徑');
    assert.equal(summary.copied, 0, '來源已變更，不得計為成功複製');
    assert.equal(summary.totalFailed, 1);
    assert.equal(db.stats().done, 0, '不得登記為已備份');
  } finally {
    afterHashHook = null;
    db.close();
    await cleanup(ctx.base);
  }
});

test('防雜湊後來源變更：重用目標既有副本前也要核對來源', async () => {
  const ctx = await setup();
  const first = await openSource(ctx.base, ctx.src);
  let destPath = null;
  try {
    await runBackup({
      db: first.db, source: first.source, assets: first.assets, root: ctx.dest, template: DEFAULT_TEMPLATE,
      onEvent: (event) => {
        if (event.type === 'file' && event.asset === path.join(ctx.src, 'a.jpg')) destPath = event.dest;
      },
    });
    assert.ok(destPath, '第一次備份應產生目標檔');
  } finally {
    first.db.close();
  }

  // 換一個乾淨索引，讓同名同內容的目標檔走「目標已有相同內容」的重用路徑。
  const second = await openSource(ctx.base, ctx.src);
  afterHashHook = (file) => rewriteSource(file);
  try {
    const summary = await runBackup({
      db: second.db, source: second.source, assets: second.assets.filter((a) => a.path === path.join(ctx.src, 'a.jpg')),
      root: ctx.dest, template: DEFAULT_TEMPLATE,
    });
    assert.equal(summary.skipped, 0, '來源已變更，不得算成沿用成功');
    assert.equal(summary.totalFailed, 1);
    assert.equal(second.db.stats().done, 0);
  } finally {
    afterHashHook = null;
    second.db.close();
    await cleanup(ctx.base);
  }
});

test('正常情況：來源不變時照常備份，且把來源 SHA-256 交給 copyFileAtomic 核對', async (t) => {
  const ctx = await setup();
  const { db, source, assets } = await openSource(ctx.base, ctx.src);
  const calls = [];
  t.mock.method(fsutil, 'copyFileAtomic', async (...args) => {
    calls.push(args);
    return realCopyFileAtomic(...args);
  });
  try {
    const summary = await runBackup({ db, source, assets, root: ctx.dest, template: DEFAULT_TEMPLATE });
    assert.equal(summary.copied, 2);
    assert.equal(summary.totalFailed, 0);
    assert.equal(calls.length, 2);
    for (const [src, , size, sha256] of calls) {
      assert.equal(size, (await fsp.stat(src)).size);
      assert.equal(sha256, crypto.createHash('sha256').update(await fsp.readFile(src)).digest('hex'));
    }
    assert.equal(db.stats().done, 2);
  } finally {
    db.close();
    await cleanup(ctx.base);
  }
});
