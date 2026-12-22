'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { openIndex } = require('../core/indexdb');
const { rebuildFromTarget } = require('../core/rebuild');
const { runBackup } = require('../core/backup');
const { scanWithMeta } = require('../core/scanner');
const { DEFAULT_TEMPLATE } = require('../core/rule');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');

test('重建不加入全部備份、不混用單次備份，也不覆寫同路徑的使用者來源', async t => {
  const root = await makeTempDir('pb-rebuild-');
  const db = openIndex(':memory:');
  t.after(() => db.close());
  t.after(() => cleanup(root));
  await fsp.writeFile(path.join(root, 'a.jpg'), 'photo');
  const rebuild = () => rebuildFromTarget({ db, root, readMeta: false });
  const { sourceId } = await rebuild();
  assert.deepEqual(db.listSources().filter(s => s.enabled), []);
  assert.equal(db.getSource(sourceId).enabled, 0);
  const once = db.getOrCreateHiddenSource();
  assert.notEqual(once.id, sourceId);
  const user = db.upsertSource({ kind: 'folder', path: root, label: '原檔' });
  assert.notEqual(user.id, sourceId);
  assert.equal((await rebuild()).sourceId, sourceId);
  assert.deepEqual(db.listSources(), [user]);
  assert.equal(db.getOrCreateHiddenSource().id, once.id);
  assert.equal(db.findBySourcePath(user.id, path.join(root, 'a.jpg')), null);
});

test('舊重建來源依跨目標自指紀錄遷移，保留同名真實來源', async t => {
  const base = await makeTempDir('pb-legacy-');
  const file = path.join(base, 'index.db');
  let db = openIndex(file);
  t.after(() => db.close());
  t.after(() => cleanup(base));
  const root = path.join(base, 'target');
  const register = p => db.upsertSource({ kind: 'folder', path: p, label: '備份目標（重建）' });
  const old = register(root);
  const user = register(path.join(base, 'user'));
  const empty = register(path.join(base, 'empty'));
  const scannedId = register(path.join(base, 'scanned')).id;
  db.touchSourceScan(scannedId);
  const scanned = db.getSource(scannedId);
  db.activateTarget(root, 'A');
  for (const s of [old, user, scanned]) {
    if (s === scanned) db.activateTarget(s.path, 'A');
    db.upsertAsset({ source_id: s.id, source_path: path.join(s.path, 'a.jpg'), filename: 'a.jpg',
      size: 1, mtime: 1, kind: 'photo', dest_path: path.join(s === scanned ? s.path : root, 'a.jpg'), backup_status: 'done' });
  }
  db.activateTarget(base, 'B');
  db.close();
  db = openIndex(file);
  assert.deepEqual(db.listSources(), [user, empty, scanned]);
  assert.equal(db.getSource(old.id).enabled, 0);
  db.activateTarget(root, 'A');
  assert.equal(db.findBySourcePath(old.id, path.join(root, 'a.jpg')).backup_status, 'done');
  await fsp.mkdir(root);
  assert.equal((await rebuildFromTarget({ db, root })).sourceId, old.id);
});

test('重建索引：掃描備份目標後可查到已備份記錄', async () => {
  const base = await makeTempDir('pb-rebuild-');
  const db = openIndex(path.join(base, 'index.db'));
  try {
    const target = path.join(base, 'target');
    await fsp.mkdir(path.join(target, '2022', '2022-01-20', 'SONY A7'), { recursive: true });
    await fsp.writeFile(path.join(target, '2022', '2022-01-20', 'SONY A7', 'a.jpg'), 'content-a');
    await fsp.writeFile(path.join(target, '2022', '2022-01-20', 'SONY A7', 'b.jpg'), 'content-b');

    const res = await rebuildFromTarget({ db, root: target, computeHash: false });
    assert.equal(res.total, 2);
    assert.equal(res.done, 2);

    const destA = path.join(target, '2022', '2022-01-20', 'SONY A7', 'a.jpg');
    const row = db.findDoneByDestPath(destA);
    assert.ok(row, '應該能依目標路徑查到記錄');
    assert.equal(row.backup_status, 'done');
    assert.equal(row.dest_path, destA);
  } finally {
    db.close();
    await cleanup(base);
  }
});

test('換電腦情境：索引重建後再跑備份，不會重複複製成 (1)', async () => {
  const base = await makeTempDir('pb-migrate-');
  const db = openIndex(path.join(base, 'index.db'));
  try {
    const src = path.join(base, '新電腦的照片');
    const target = path.join(base, 'target');
    await fsp.mkdir(src, { recursive: true });
    await fsp.mkdir(target, { recursive: true });
    const content = 'same-photo-content';
    await fsp.writeFile(path.join(src, 'IMG_0001.jpg'), content);

    // 舊電腦留下來的備份結果（模擬既有目標）
    const destDir = path.join(target, '2022', '2022-01-20', 'SONY A7');
    await fsp.mkdir(destDir, { recursive: true });
    await fsp.writeFile(path.join(destDir, 'IMG_0001.jpg'), content);

    // 新電腦：重建索引 → 再備份同一張
    await rebuildFromTarget({ db, root: target, computeHash: false });
    const source = db.upsertSource({ kind: 'folder', path: src, label: '新電腦' });
    const assets = await scanWithMeta(src, { sourceLabel: '新電腦' });
    // 讓規則產生與既有目標相同的路徑
    assets.forEach((a) => {
      a.date = '2022-01-20';
      a.camera = 'SONY A7';
    });
    const summary = await runBackup({
      db,
      source,
      assets,
      root: target,
      template: DEFAULT_TEMPLATE,
    });
    assert.equal(summary.copied, 0, '不應該再複製');
    assert.equal(summary.skipped, 1);
    const names = await fsp.readdir(destDir);
    assert.deepEqual(names.sort(), ['IMG_0001.jpg'], '不應出現 IMG_0001 (1).jpg');
  } finally {
    db.close();
    await cleanup(base);
  }
});

test('relinkPaths：移機時改寫 /Users/old → /Users/new', async () => {
  const base = await makeTempDir('pb-relink-');
  const db = openIndex(path.join(base, 'index.db'));
  try {
    const source = db.upsertSource({ kind: 'folder', path: '/Users/old/Pictures/DCIM', label: '舊機' });
    db.upsertAsset({
      source_id: source.id,
      source_path: '/Users/old/Pictures/DCIM/IMG_1.jpg',
      filename: 'IMG_1.jpg',
      size: 10,
      backup_status: 'done',
      dest_path: '/Volumes/BACKUP/2022/IMG_1.jpg',
    });
    db.upsertAsset({
      source_id: source.id,
      source_path: 'photos://ABC-123',
      filename: 'IMG_2.HEIC',
      size: 10,
      backup_status: 'done',
      dest_path: '/Volumes/BACKUP/2022/IMG_2.HEIC',
    });

    const changed = db.relinkPaths({ from: '/Users/old', to: '/Users/new' });
    assert.ok(changed >= 2, 'changed=' + changed);
    assert.equal(db.listSources()[0].path, '/Users/new/Pictures/DCIM');
    assert.equal(db.findBySourcePath(source.id, '/Users/new/Pictures/DCIM/IMG_1.jpg').filename, 'IMG_1.jpg');
    // photos:// 身分不能被改寫
    assert.ok(db.findBySourcePath(source.id, 'photos://ABC-123'));
  } finally {
    db.close();
    await cleanup(base);
  }
});

test('重建索引會讀 EXIF：日期、機種、尺寸都要補上', async () => {
  const base = await makeTempDir('pb-rebuild-meta-');
  const db = openIndex(path.join(base, 'index.db'));
  try {
    const target = path.join(base, 'target');
    await fsp.mkdir(path.join(target, '2020', '2020-12-06', 'SONY ILCE-9M2'), { recursive: true });
    const { buildRealJpeg } = require('./helpers/realJpeg');
    const file = path.join(target, '2020', '2020-12-06', 'SONY ILCE-9M2', 'DSC_0001.JPG');
    await fsp.writeFile(file, await buildRealJpeg({ dateTimeOriginal: '2020:12:06 09:30:00', make: 'SONY', model: 'ILCE-9M2' }, { seed: 91 }));

    const res = await rebuildFromTarget({ db, root: target, computeHash: false, readMeta: true });
    assert.equal(res.done, 1);
    const row = db.findBySourcePath(res.sourceId, file);
    assert.equal(row.captured_at, '2020-12-06');
    assert.equal(row.date_source, 'exif');
    assert.equal(row.camera_model, 'SONY ILCE-9M2');
    assert.equal(row.backup_status, 'done');
    const tree = db.treeCounts({});
    assert.deepEqual(tree.rows.map((r) => r.year), ['2020']);
    assert.deepEqual(tree.rows.map((r) => r.camera), ['SONY ILCE-9M2']);
  } finally {
    db.close();
    await cleanup(base);
  }
});
