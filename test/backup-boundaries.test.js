'use strict';
// 備份邊界：目標在提交前被動過（同名檔出現、目錄被換掉、symlink 指到外面、卷宗無法確認）。
// 只驗證「不覆寫、不越界寫入、不誤記成功」，資料全在隔離暫存目錄。
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { openIndex } = require('../core/indexdb');
const { scanWithMeta } = require('../core/scanner');
const { runBackup } = require('../core/backup');
const { DEFAULT_TEMPLATE } = require('../core/rule');
const fsutil = require('../core/fsutil');
const { buildJpeg } = require('./helpers/fixture');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');

const A_SEGMENTS = ['2006', '2006-12-25', 'SONY ILCE-7'];

async function setup() {
  const base = await makeTempDir('pb-bounds-');
  const src = path.join(base, 'src');
  const dest = path.join(base, 'dest');
  await fsp.mkdir(path.join(src, 'trip'), { recursive: true });
  await fsp.mkdir(dest, { recursive: true });

  await fsp.writeFile(
    path.join(src, 'trip', 'a.jpg'),
    buildJpeg({ dateTimeOriginal: '2006:12:25 10:30:00', make: 'SONY', model: 'ILCE-7' }),
  );
  await fsp.writeFile(
    path.join(src, 'b.jpg'),
    buildJpeg({ dateTimeOriginal: '2021:03:05 08:00:00', make: 'Canon', model: 'EOS R5' }),
  );
  await fsp.writeFile(path.join(src, 'VID_20211231_235959.mov'), Buffer.alloc(32, 1));

  const db = openIndex(path.join(base, 'index.db'));
  const source = db.upsertSource({ kind: 'folder', path: src, label: '邊界' });
  const assets = await scanWithMeta(src, { sourceLabel: '邊界' });
  return { base, src, dest, db, source, assets };
}

async function listNames(dir) {
  try {
    return (await fsp.readdir(dir)).sort();
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

test('備份：提交前才出現的同名檔要保留，正確副本另存', async (t) => {
  const ctx = await setup();
  try {
    const asset = ctx.assets.find(a => a.filename === 'a.jpg');
    const sourceBytes = await fsp.readFile(asset.path);
    const destDir = path.join(ctx.dest, ...A_SEGMENTS);
    const keep = Buffer.from('KEEP: 使用者自己的同名檔');
    const original = fsutil.copyFileAtomic;
    let injected = false;
    // uniqueTargetPath 之後、改名之前才出現的同名檔，模擬別的程序同時寫入。
    // 一律用 ...args 透傳，未來 copyFileAtomic 多收 sha256／guard 等參數也不會被吞掉。
    t.mock.method(fsutil, 'copyFileAtomic', async (...args) => {
      if (!injected) {
        injected = true;
        await fsp.mkdir(path.dirname(args[1]), { recursive: true });
        await fsp.writeFile(args[1], keep);
      }
      return original(...args);
    });

    const summary = await runBackup({
      db: ctx.db, source: ctx.source, assets: [asset], root: ctx.dest, template: DEFAULT_TEMPLATE,
    });
    assert.equal(summary.copied, 1);
    // 原檔不能被覆寫，正確副本要換名存在同一目錄。
    assert.deepEqual(await fsp.readFile(path.join(destDir, 'a.jpg')), keep);
    assert.deepEqual(await fsp.readFile(path.join(destDir, 'a (1).jpg')), sourceBytes);
    const row = ctx.db.findBySourcePath(ctx.source.id, asset.path);
    assert.equal(row.backup_status, 'done');
    assert.deepEqual(await fsp.readFile(row.dest_path), sourceBytes);
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});

test('備份：年份目錄被換成指向外部的 symlink 時不寫入外部、不記成功', async () => {
  const ctx = await setup();
  try {
    const asset = ctx.assets.find(a => a.filename === 'a.jpg');
    const outside = path.join(ctx.base, 'outside');
    await fsp.mkdir(outside, { recursive: true });
    await fsp.symlink(outside, path.join(ctx.dest, ...A_SEGMENTS.slice(0, 1)));

    const summary = await runBackup({
      db: ctx.db, source: ctx.source, assets: [asset], root: ctx.dest, template: DEFAULT_TEMPLATE,
    });
    assert.deepEqual(await listNames(outside), []);
    assert.equal(summary.copied, 0);
    const row = ctx.db.findBySourcePath(ctx.source.id, asset.path);
    assert.notEqual(row?.backup_status, 'done');
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});

test('備份：提交前目標根目錄被換成同名空目錄時停止且不寫入新目錄', async (t) => {
  const ctx = await setup();
  try {
    const asset = ctx.assets.find(a => a.filename === 'a.jpg');
    const original = fsutil.copyFileAtomic;
    const moved = ctx.dest + '.moved';
    let swapped = false;
    t.mock.method(fsutil, 'copyFileAtomic', async (...args) => {
      if (!swapped) {
        swapped = true;
        await fsp.rename(ctx.dest, moved);
        await fsp.mkdir(ctx.dest, { recursive: true });
      }
      return original(...args);
    });

    const summary = await runBackup({
      db: ctx.db, source: ctx.source, assets: [asset], root: ctx.dest, template: DEFAULT_TEMPLATE,
    });
    assert.equal(summary.interrupted, true);
    assert.equal(summary.copied, 0);
    assert.deepEqual(await listNames(ctx.dest), []);
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});

test('備份：已綁定卷宗但目標回報沒有 UUID 時拒絕啟動', async () => {
  const ctx = await setup();
  try {
    const events = [];
    await assert.rejects(
      () => runBackup({
        db: ctx.db,
        source: ctx.source,
        assets: ctx.assets,
        root: ctx.dest,
        template: DEFAULT_TEMPLATE,
        expectedVolumeUuid: 'UUID-BOUND',
        ensureTarget: async () => ({ ok: true, mounted: true, info: { uuid: null } }),
        onEvent: (e) => events.push(e),
      }),
      (err) => err.code === 'uuid_mismatch',
    );
    assert.equal(events.at(-1).type, 'target_error');
    assert.deepEqual(await listNames(ctx.dest), []);
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});
