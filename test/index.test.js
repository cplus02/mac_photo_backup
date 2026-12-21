'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { openIndex } = require('../core/indexdb');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');

test('index：來源與資產寫入、查詢、統計', async () => {
  const dir = await makeTempDir();
  const db = openIndex(path.join(dir, 'index.db'));
  try {
    const src = db.upsertSource({ kind: 'folder', path: '/tmp/photos', label: '測試來源' });
    assert.ok(src.id > 0);
    assert.equal(db.upsertSource({ kind: 'folder', path: '/tmp/photos', label: '改名' }).label, '改名');

    const asset = db.upsertAsset({
      source_id: src.id,
      source_path: '/tmp/photos/a.jpg',
      filename: 'a.jpg',
      size: 100,
      mtime: 1,
      captured_at: '2022-01-20',
      date_source: 'exif',
      camera_model: 'SONY A7',
      kind: 'photo',
      backup_status: 'done',
      dest_path: '/dest/2022/2022-01-20/SONY A7/a.jpg',
    });
    assert.equal(asset.backup_status, 'done');

    // 同一來源路徑重寫入不應產生重複列
    db.upsertAsset({
      source_id: src.id,
      source_path: '/tmp/photos/a.jpg',
      filename: 'a.jpg',
      size: 100,
      captured_at: '2022-01-20',
      camera_model: 'SONY A7',
      kind: 'photo',
      backup_status: 'done',
    });
    assert.equal(db.stats().total, 1);

    const list = db.listAssets({ search: 'SONY' });
    assert.equal(list.total, 1);
    assert.equal(list.rows[0].filename, 'a.jpg');

    assert.equal(db.listAssets({ year: '2022' }).total, 1);
    assert.equal(db.listAssets({ year: '2023' }).total, 0);
    assert.equal(db.listAssets({ kind: 'video' }).total, 0);

    // 樹狀側欄的 UNKNOWN_* 佔位值要對回 NULL，否則點進去會是空的
    db.upsertAsset({
      source_id: src.id,
      source_path: '/tmp/photos/b.jpg',
      filename: 'b.jpg',
      size: 200,
      captured_at: null,
      camera_model: null,
      kind: 'photo',
      backup_status: 'pending',
    });
    const tree = db.treeCounts({});
    assert.ok(tree.rows.some((r) => r.camera === 'UNKNOWN_CAMERA'), '樹上要有 UNKNOWN_CAMERA 節點');
    assert.equal(db.listAssets({ camera: 'UNKNOWN_CAMERA' }).total, 1, '點 UNKNOWN_CAMERA 要看得到照片');
    assert.equal(db.listAssets({ camera: 'UNKNOWN_CAMERA' }).rows[0].filename, 'b.jpg');
    assert.equal(db.listAssets({ year: 'UNKNOWN_YEAR' }).total, 1);
    assert.equal(db.listAssets({ date: 'UNKNOWN_DATE' }).total, 1);
    assert.equal(db.listAssets({ camera: 'SONY A7' }).total, 1);

    db.setFavorite(asset.id, true);
    assert.equal(db.listAssets({}).rows[0].favorite, 1);

    const runId = db.startRun(src.id, 1);
    db.finishRun(runId, { copied: 1 });
    const runs = db.listRuns();
    assert.equal(runs.length, 1);
    assert.equal(runs[0].copied, 1);

    db.setSetting('backupRoot', { path: '/Volumes/BACKUP/photo_backup' });
    assert.deepEqual(db.getSetting('backupRoot'), { path: '/Volumes/BACKUP/photo_backup' });
    assert.equal(db.getSetting('missing', 'x'), 'x');
  } finally {
    db.close();
    await cleanup(dir);
  }
});

test('index：每來源統計與重複組', async () => {
  const dir = await makeTempDir();
  const db = openIndex(path.join(dir, 'index.db'));
  try {
    const a = db.upsertSource({ kind: 'folder', path: '/tmp/a', label: 'A' });
    const b = db.upsertSource({ kind: 'photos', path: '/tmp/lib.photoslibrary', label: 'Photos' });
    const mk = (srcId, name, status) =>
      db.upsertAsset({
        source_id: srcId,
        source_path: '/tmp/' + name,
        filename: name,
        size: 10,
        captured_at: '2022-01-01',
        kind: 'photo',
        backup_status: status,
      });
    const a1 = mk(a.id, 'a1.jpg', 'done');
    const a2 = mk(a.id, 'a2.jpg', 'pending');
    mk(b.id, 'b1.jpg', 'done');

    const bySource = db.statsBySource();
    const sa = bySource.find((s) => s.source_id === a.id);
    assert.equal(sa.total, 2);
    assert.equal(sa.done, 1);
    assert.equal(sa.pending, 1);

    // phash 回寫
    db.setPhash(a1.id, '0123456789abcdef');
    assert.equal(db.getAsset(a1.id).phash, '0123456789abcdef');

    // 重複組：exact 一組（a1、a2）、similar 一組（a1、b1 內容不同）
    const groups = db.replaceDuplicateGroups([
      { kind: 'exact', ids: [a1.id, a2.id], distance: null },
      { kind: 'similar', ids: [a1.id, 3], distance: 4 },
    ]);
    assert.equal(groups, 2);
    const listed = db.listDuplicateGroups();
    assert.equal(listed.length, 2);
    assert.equal(db.duplicateStats().groups, 2);

    // 篩選：重複 / 最愛 / 已備份
    assert.equal(db.listAssets({ status: 'duplicate' }).total, 3);
    db.setFavorite(a2.id, true);
    assert.equal(db.listAssets({ status: 'favorite' }).total, 1);
    assert.equal(db.listAssets({ status: 'done' }).total, 2);

    db.setDuplicateDecision(a1.id, 'keep');
    db.replaceDuplicateGroups([]);
    assert.equal(db.listAssets({ status: 'duplicate' }).total, 0);
  } finally {
    db.close();
    await cleanup(dir);
  }
});
