'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');
const { openIndex, SCHEMA } = require('../core/indexdb');

const asset = { source_id: 1, source_path: '/src/a', filename: 'a', size: 4, mtime: 10 };
const done = { ...asset, sha256: 'hash', phash: 'p', favorite: true, backup_status: 'done', dest_path: '/A/a', dest_volume_uuid: 'disk' };
function setup(t) {
  const db = openIndex(':memory:');
  t.after(() => db.close());
  db.upsertSource({ path: '/src', kind: 'folder' });
  return db;
}

test('目標由 UUID 與根目錄共同識別，缺檔及清理只影響當前副本', t => {
  const db = setup(t);
  db.activateTarget('/A/', 'disk');
  const { id } = db.upsertAsset(done);
  db.activateTarget('/A', 'other');
  assert.throws(() => db.upsertAsset(done), /target mismatch/);
  assert.equal(db.findDoneBySha('hash'), null);
  db.activateTarget('/B', 'disk');
  assert.equal(db.listDone().length, 0);
  db.upsertAsset({ ...done, favorite: false, dest_path: '/B/a' });
  db.activateTarget('/A', 'disk');
  assert.equal(db.findDoneBySha('hash').dest_path, '/A/a');
  assert.equal(db.getAsset(id).favorite, 1);
  db.markMissing(id);
  db.activateTarget('/B', 'disk');
  assert.equal(db.missingCount(), 0);
  assert.equal(db.listDone()[0].dest_path, '/B/a');
  db.markPendingByDestPath('/B/a');
  db.activateTarget('/A', 'disk');
  assert.equal(db.missingCount(), 1);
  db.activateTarget('/B', 'disk');
  assert.equal(db.listDone().length, 0);
  db.resetData();
  db.activateTarget('/A', 'disk');
  assert.equal(db.stats().total, 0);
});

for (const change of [{ size: 5 }, { mtime: 11 }]) {
  test(`同路徑變更 ${Object.keys(change)} 後舊副本不得套用新版`, t => {
    const db = setup(t);
    db.activateTarget('/A', 'disk');
    const { id } = db.upsertAsset(done);
    db.setPhash2(id, 'q');
    const row = db.doneSourceVersions(1).get(asset.source_path);
    assert.equal(db.isDoneVersion(row, { size: 4, mtimeMs: 10 }), true);
    assert.equal(db.isDoneVersion(row, { ...asset, ...change }), false);
    assert.equal(db.registerAsset(asset).backup_status, 'done');
    db.activateTarget('/B', 'disk');
    const updated = db.registerAsset({ ...asset, ...change });
    assert.equal(updated.favorite, 1);
    for (const field of ['sha256', 'phash', 'phash2', 'dest_path']) assert.equal(updated[field], null);
    db.activateTarget('/A', 'disk');
    assert.equal(db.getAsset(id).backup_status, 'pending');
    assert.equal(db.findDoneBySha('hash'), null);
  });
}

test('舊紀錄只認領根目錄內且 UUID 相符的副本', t => {
  const db = setup(t);
  db.upsertAsset(done);
  db.upsertAsset({ ...done, source_path: '/src/b', dest_path: '/AA/b' });
  db.upsertAsset({ ...done, source_path: '/src/c', dest_volume_uuid: null });
  db.activateTarget('/A', 'other');
  assert.equal(db.listDone().length, 0);
  db.activateTarget('/A', 'disk');
  assert.deepEqual(db.listDone().map(a => a.dest_path), ['/A/a']);
  db.activateTarget('/AA', 'disk');
  assert.deepEqual(db.listDone().map(a => a.dest_path), ['/AA/b']);
});

test('Photos 暫存時間與未知大小不改變版本', t => {
  const db = setup(t);
  const source_path = 'photos://abc';
  db.upsertAsset({ ...done, source_path });
  const row = db.doneSourceVersions(1).get(source_path);
  assert.equal(db.isDoneVersion(row, { path: source_path, size: 0, mtimeMs: 200 }), true);
  const kept = db.registerAsset({ ...asset, source_path, size: 0, mtime: 300 });
  assert.equal(kept.backup_status, 'done');
  assert.equal(kept.size, 4);
  assert.equal(db.registerAsset({ ...asset, source_path, size: 7 }).backup_status, 'pending');
});

test('v4 遷移失敗會回滾，成功後重開仍保有不同版本的副本與收藏', async t => {
  const dir = await makeTempDir('pb-copies-');
  t.after(() => cleanup(dir));
  const file = path.join(dir, 'index.db');
  const legacy = new DatabaseSync(file);
  legacy.exec(SCHEMA);
  legacy.exec(`PRAGMA user_version=4;
    INSERT INTO assets(source_id, source_path, filename, size, mtime, sha256, dest_path, dest_volume_uuid, backup_status, favorite)
    VALUES (1, '/src/a', 'a', 4, 10, 'hash', '/A/a', 'disk', 'done', 1);
    CREATE TABLE active_target (invalid INTEGER)`);
  legacy.close();
  assert.throws(() => openIndex(file), /active_target/);
  const check = new DatabaseSync(file);
  assert.equal(check.prepare('PRAGMA user_version').get().user_version, 4);
  assert.ok(!check.prepare('PRAGMA table_info(assets)').all().some(c => c.name === 'source_version'));
  check.exec('DROP TABLE active_target');
  check.close();
  const first = openIndex(file);
  first.activateTarget('/A', 'disk');
  assert.equal(first.findDoneBySha('hash').favorite, 1);
  first.upsertAsset({ ...done, size: 6, sha256: 'new', dest_path: '/A/new' });
  first.close();
  const db = openIndex(file);
  t.after(() => db.close());
  db.activateTarget('/B', 'disk');
  db.activateTarget('/A', 'disk');
  assert.equal(db.findDoneBySha('new').dest_path, '/A/new');
  assert.deepEqual(db.db.prepare('SELECT sha256 FROM asset_copies ORDER BY source_version').all().map(r => r.sha256), ['hash', 'new']);
  db.removeSource(1);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM asset_copies').get().n, 0);
});
