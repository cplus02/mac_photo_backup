'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { openIndex } = require('../core/indexdb');
const { clearBackupData } = require('../core/cleanup');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');

test('clearBackupData：只刪備份根目錄內、且有記錄的檔案，並改回待備份', async () => {
  const dir = await makeTempDir('pb-clear-');
  const db = openIndex(path.join(dir, 'index.db'));
  try {
    const root = path.join(dir, 'target');
    const outside = path.join(dir, 'outside');
    await fsp.mkdir(path.join(root, '2022', '2022-01-01', 'CAM'), { recursive: true });
    await fsp.mkdir(outside, { recursive: true });
    const inRoot = path.join(root, '2022', '2022-01-01', 'CAM', 'a.jpg');
    const notTracked = path.join(root, 'keep-me.jpg');
    const outRoot = path.join(outside, 'b.jpg');
    await fsp.writeFile(inRoot, 'aaaa');
    await fsp.writeFile(notTracked, 'keep');
    await fsp.writeFile(outRoot, 'bbbb');

    const src = db.upsertSource({ kind: 'folder', path: '/src', label: 'S' });
    db.upsertAsset({ source_id: src.id, source_path: '/src/a.jpg', filename: 'a.jpg', size: 4, dest_path: inRoot, backup_status: 'done' });
    db.upsertAsset({ source_id: src.id, source_path: '/src/b.jpg', filename: 'b.jpg', size: 4, dest_path: outRoot, backup_status: 'done' });

    const deleted = [];
    const res = await clearBackupData({
      db,
      root,
      deleteFn: async (f) => {
        deleted.push(f);
        await fsp.unlink(f);
      },
    });

    // 只刪根目錄內且有記錄的那一個
    assert.deepEqual(deleted, [inRoot]);
    assert.equal(res.files, 1);
    assert.equal(res.bytes, 4);
    await assert.rejects(() => fsp.stat(inRoot));
    // 未記錄的檔案、根目錄外的檔案都要保留
    await fsp.access(notTracked);
    await fsp.access(outRoot);
    // 記錄改回待備份
    assert.equal(db.getAsset(1).backup_status, 'pending');
    assert.equal(db.getAsset(2).backup_status, 'done');
    // 空目錄被清掉，但根目錄還在
    await assert.rejects(() => fsp.stat(path.join(root, '2022')));
    await fsp.access(root);
  } finally {
    db.close();
    await cleanup(dir);
  }
});

test('clearBackupData：共用同一個備份檔的多筆資產只刪一次', async () => {
  const dir = await makeTempDir('pb-clear2-');
  const db = openIndex(path.join(dir, 'index.db'));
  try {
    const root = path.join(dir, 'target');
    await fsp.mkdir(root, { recursive: true });
    const file = path.join(root, 'shared.jpg');
    await fsp.writeFile(file, 'abcd');

    const src = db.upsertSource({ kind: 'folder', path: '/src', label: 'S' });
    db.upsertAsset({ source_id: src.id, source_path: '/src/one.jpg', filename: 'one.jpg', size: 4, dest_path: file, backup_status: 'done' });
    db.upsertAsset({ source_id: src.id, source_path: '/src/two.jpg', filename: 'two.jpg', size: 4, dest_path: file, backup_status: 'done' });

    let calls = 0;
    const res = await clearBackupData({
      db,
      root,
      deleteFn: async (f) => {
        calls += 1;
        await fsp.unlink(f);
      },
    });
    assert.equal(calls, 1);
    assert.equal(res.files, 1);
    assert.equal(db.getAsset(1).backup_status, 'pending');
    assert.equal(db.getAsset(2).backup_status, 'pending');
  } finally {
    db.close();
    await cleanup(dir);
  }
});

test('resetData：清掉資產/重複/runs，來源與設定可選擇保留', async () => {
  const dir = await makeTempDir('pb-reset-');
  const db = openIndex(path.join(dir, 'index.db'));
  try {
    const src = db.upsertSource({ kind: 'folder', path: '/r', label: 'R' });
    db.upsertAsset({ source_id: src.id, source_path: '/r/a.jpg', filename: 'a.jpg', size: 1, backup_status: 'done' });
    db.replaceDuplicateGroups([{ kind: 'exact', ids: [1, 1] }]);
    db.startRun(src.id, 1);
    db.setSetting('backupRoot', '/Volumes/X');

    const before = db.resetData({ keepSources: false, keepSettings: true });
    assert.equal(before.assets, 1);
    assert.equal(db.stats().total, 0);
    assert.equal(db.listSources().length, 0);
    assert.equal(db.listRuns().length, 0);
    assert.equal(db.getSetting('backupRoot'), '/Volumes/X', '設定要保留');
  } finally {
    db.close();
    await cleanup(dir);
  }
});
