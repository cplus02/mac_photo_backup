'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { openIndex } = require('../core/indexdb');
const { scanWithMeta } = require('../core/scanner');
const { runBackup } = require('../core/backup');
const { DEFAULT_TEMPLATE } = require('../core/rule');
const { buildJpeg } = require('./helpers/fixture');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');

async function setup() {
  const base = await makeTempDir('pb-backup-');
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
  const source = db.upsertSource({ kind: 'folder', path: src, label: '測試' });
  const assets = await scanWithMeta(src, { sourceLabel: '測試' });
  return { base, src, dest, db, source, assets };
}

test('備份：依預設規則建立 年/日期/機種 目錄並寫入 index', async () => {
  const ctx = await setup();
  try {
    const summary = await runBackup({
      db: ctx.db,
      source: ctx.source,
      assets: ctx.assets,
      root: ctx.dest,
      template: DEFAULT_TEMPLATE,
    });
    assert.equal(summary.total, 3);
    assert.equal(summary.copied, 3);
    assert.equal(summary.failed, 0);

    const a = path.join(ctx.dest, '2006', '2006-12-25', 'SONY ILCE-7', 'a.jpg');
    const b = path.join(ctx.dest, '2021', '2021-03-05', 'Canon EOS R5', 'b.jpg');
    const v = path.join(ctx.dest, '2021', '2021-12-31', 'UNKNOWN_CAMERA', 'VID_20211231_235959.mov');
    await fsp.access(a);
    await fsp.access(b);
    await fsp.access(v);

    const stats = ctx.db.stats();
    assert.equal(stats.total, 3);
    assert.equal(stats.done, 3);
    // 種類與日期來源有寫進 index
    const rows = ctx.db.listAssets({}).rows;
    const video = rows.find((r) => r.filename.endsWith('.mov'));
    assert.equal(video.kind, 'video');
    assert.equal(video.date_source, 'filename');

    // 重跑：全部略過，不重複複製
    const again = await runBackup({
      db: ctx.db,
      source: ctx.source,
      assets: ctx.assets,
      root: ctx.dest,
      template: DEFAULT_TEMPLATE,
    });
    assert.equal(again.skipped, 3);
    assert.equal(again.copied, 0);
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});

test('備份：同名不同內容加尾碼，不覆蓋', async () => {
  const base = await makeTempDir('pb-collide-');
  try {
    const src = path.join(base, 'src');
    const dest = path.join(base, 'dest');
    await fsp.mkdir(path.join(src, 'x'), { recursive: true });
    await fsp.mkdir(path.join(src, 'y'), { recursive: true });
    await fsp.mkdir(dest, { recursive: true });
    await fsp.writeFile(path.join(src, 'x', 'same.jpg'), buildJpeg({ dateTimeOriginal: '2020:01:01 00:00:00', make: 'A', model: 'One' }, { padding: 8 }));
    await fsp.writeFile(path.join(src, 'y', 'same.jpg'), buildJpeg({ dateTimeOriginal: '2020:01:01 00:00:00', make: 'A', model: 'One' }, { padding: 16 }));
    const db = openIndex(path.join(base, 'index.db'));
    const source = db.upsertSource({ kind: 'folder', path: src, label: '碰撞' });
    const assets = await scanWithMeta(src, { sourceLabel: '碰撞' });
    const summary = await runBackup({ db, source, assets, root: dest, template: DEFAULT_TEMPLATE });
    assert.equal(summary.copied, 2);
    const dir = path.join(dest, '2020', '2020-01-01', 'A One');
    const names = (await fsp.readdir(dir)).sort();
    assert.deepEqual(names, ['same (1).jpg', 'same.jpg']);
    db.close();
  } finally {
    await cleanup(base);
  }
});

for (const [label, same, stale, rename] of [
  ['同名等大異內容', false, undefined, false],
  ['無 hash 等大異內容', false, false, false],
  ['無 hash 同內容', true, false, false],
  ['同名舊 hash 誤中', false, true, false],
  ['異名舊 hash 誤中', false, true, true],
]) {
  test(`備份：${label} 依目標實際內容判斷`, async () => {
    const { base, src, dest, db, source, assets } = await setup();
    try {
      const asset = assets.find((a) => a.filename.endsWith('.mov'));
      const opts = { db, source, root: dest, template: DEFAULT_TEMPLATE };
      await runBackup({ ...opts, assets: [asset] });
      const old = db.findBySourcePath(source.id, asset.path);
      const filename = rename ? 'other.mov' : asset.filename;
      const file = path.join(src, 'trip', filename);
      const bytes = Buffer.alloc(asset.size, same ? 1 : 2);
      await fsp.writeFile(file, bytes);
      const sha = await require('../core/hash').sha256File(file);
      if (stale !== undefined) db.setSha256(old.id, stale ? sha : null);
      const result = await runBackup({ ...opts, assets: [{ ...asset, path: file, filename }] });
      assert.equal(result.copied, same ? 0 : 1);
      const row = db.findBySourcePath(source.id, file);
      assert.equal(row.sha256, sha);
      assert.equal(row.dest_path === old.dest_path, same);
      assert.deepEqual(await fsp.readFile(row.dest_path), bytes);
      assert.deepEqual(await fsp.readFile(old.dest_path), Buffer.alloc(asset.size, 1));
    } finally {
      db.close();
      await cleanup(base);
    }
  });
}

test('備份：相同內容只複製一份（dedupe）', async () => {
  const base = await makeTempDir('pb-dedupe-');
  try {
    const src = path.join(base, 'src');
    const dest = path.join(base, 'dest');
    await fsp.mkdir(src, { recursive: true });
    await fsp.mkdir(dest, { recursive: true });
    const jpeg = buildJpeg({ dateTimeOriginal: '2020:02:02 00:00:00', make: 'B', model: 'Two' });
    await fsp.writeFile(path.join(src, 'one.jpg'), jpeg);
    await fsp.writeFile(path.join(src, 'dupe-copy.jpg'), jpeg);
    const db = openIndex(path.join(base, 'index.db'));
    const source = db.upsertSource({ kind: 'folder', path: src, label: '重複' });
    const assets = await scanWithMeta(src, { sourceLabel: '重複' });
    const summary = await runBackup({ db, source, assets, root: dest, template: DEFAULT_TEMPLATE });
    assert.equal(summary.copied, 1);
    assert.equal(summary.deduped, 1);
    const dir = path.join(dest, '2020', '2020-02-02', 'B Two');
    const copied = await fsp.readdir(dir);
    assert.equal(copied.length, 1); // 只留一份，另一份以 dedupe 略過
    db.close();
  } finally {
    await cleanup(base);
  }
});

test('備份：取消後立即停止且標記中斷', async () => {
  const ctx = await setup();
  try {
    const controller = new AbortController();
    controller.abort();
    const summary = await runBackup({
      db: ctx.db,
      source: ctx.source,
      assets: ctx.assets,
      root: ctx.dest,
      template: DEFAULT_TEMPLATE,
      signal: controller.signal,
    });
    assert.equal(summary.interrupted, true);
    assert.equal(summary.copied, 0);
    const runs = ctx.db.listRuns();
    assert.equal(runs[0].note, 'interrupted');
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});

test('備份：目標不存在時擋下並回報 not_mounted', async () => {
  const ctx = await setup();
  try {
    const events = [];
    await assert.rejects(
      () =>
        runBackup({
          db: ctx.db,
          source: ctx.source,
          assets: ctx.assets,
          root: path.join('/Volumes', 'PB_NOT_MOUNTED_' + Date.now(), 'photo_backup'),
          template: DEFAULT_TEMPLATE,
          onEvent: (e) => events.push(e),
        }),
      (err) => err.code === 'not_mounted',
    );
    assert.equal(events.at(-1).type, 'target_error');
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});

test('備份：dryRun 只輸出規劃不寫檔', async () => {
  const ctx = await setup();
  try {
    const plans = [];
    const summary = await runBackup({
      db: ctx.db,
      source: ctx.source,
      assets: ctx.assets,
      root: ctx.dest,
      template: DEFAULT_TEMPLATE,
      dryRun: true,
      onEvent: (e) => {
        if (e.type === 'plan') plans.push(e);
      },
    });
    assert.equal(plans.length, 3);
    assert.equal(summary.copied, 0);
    assert.deepEqual(await fsp.readdir(ctx.dest), []);
    assert.ok(plans.some((p) => p.dest.endsWith(path.join('2006', '2006-12-25', 'SONY ILCE-7', 'a.jpg'))));
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});
