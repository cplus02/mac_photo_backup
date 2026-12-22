'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openIndex, SCHEMA } = require('../core/indexdb');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');
const { exportIndex, importIndex } = require('../core/index-transfer');

async function fixture(t) {
  const dir = await makeTempDir();
  const live = path.join(dir, 'index.db');
  const file = path.join(dir, 'other.db');
  const db = openIndex(live);
  db.upsertSource({ kind: 'folder', path: '/old' });
  t.after(async () => { db.close(); await cleanup(dir); });
  return { db, live, file };
}

test('讀者卡住 checkpoint 時匯出仍包含 WAL，禁止覆蓋自己與 sidecar', async t => {
  const { db, live, file } = await fixture(t);
  const reader = new DatabaseSync(live);
  try {
    reader.exec('BEGIN; SELECT * FROM sources');
    db.upsertSource({ kind: 'folder', path: '/latest' });
    db.checkpoint();
    assert.ok(exportIndex(db, file).size > 0);
    assert.equal(fs.existsSync(file + '-wal'), false);
    const copy = openIndex(file);
    try { assert.equal(copy.listSources().length, 2); } finally { copy.close(); }
    for (const target of [live, live + '-wal', live + '-shm']) assert.throws(() => exportIndex(db, target));
    assert.throws(() => importIndex(db, file));
    assert.equal(db.listSources().length, 2);
  } finally { reader.close(); }
});

test('匯入未 checkpoint 的舊庫，保留來源及完整 .bak', async t => {
  const { db, live, file } = await fixture(t);
  const source = openIndex(file);
  try {
    source.upsertSource({ kind: 'folder', path: '/new' });
    source.db.exec('ALTER TABLE sources DROP COLUMN hidden; PRAGMA user_version=0');
    const { backupPath } = importIndex(db, file);
    assert.ok(backupPath.startsWith(fs.realpathSync(live) + '.bak-'));
    assert.equal(db.listSources()[0].path, '/new');
    assert.equal(db.listSources()[0].hidden, 0);
    assert.equal(source.db.prepare('PRAGMA user_version').get().user_version, 0);
    const old = openIndex(backupPath);
    try { assert.equal(old.listSources()[0].path, '/old'); } finally { old.close(); }
  } finally { source.close(); }
});

test('拒絕損壞、非本程式、缺欄及未來版本，不改 live', async t => {
  const { db, file } = await fixture(t);
  fs.writeFileSync(file, 'bad database');
  assert.throws(() => importIndex(db, file));
  fs.unlinkSync(file);
  const other = new DatabaseSync(file);
  other.exec('CREATE TABLE unrelated (x)');
  other.close();
  assert.throws(() => importIndex(db, file));
  exportIndex(db, file);
  const bad = new DatabaseSync(file);
  try {
    bad.exec('PRAGMA user_version=99');
    assert.throws(() => importIndex(db, file));
    bad.exec('PRAGMA user_version=4; ALTER TABLE assets DROP COLUMN filename');
    assert.throws(() => importIndex(db, file));
  } finally { bad.close(); }
  assert.equal(db.listSources()[0].path, '/old');
});

for (const version of [0, 1, 2, 3, 4]) {
  test(`匯入 v${version} 無 source_version 的 WAL 舊庫，保留原副本`, async t => {
    const { db, file } = await fixture(t);
    const old = new DatabaseSync(file);
    try {
      old.exec(`PRAGMA journal_mode=WAL; ${SCHEMA} PRAGMA user_version=${version}`);
      if (version < 4) old.exec('ALTER TABLE sources DROP COLUMN hidden');
      if (version < 3) old.exec('ALTER TABLE sources DROP COLUMN temporary');
      if (version < 2) {
        for (const col of ['linked_to', 'dup_marked', 'missing_at', 'phash2']) old.exec(`ALTER TABLE assets DROP COLUMN ${col}`);
      }
      old.exec(`INSERT INTO sources(kind,path) VALUES ('folder','/src');
        INSERT INTO assets(source_id,source_path,filename,dest_path,dest_volume_uuid,backup_status)
        VALUES (1,'/src/a','a','/A/a','disk','done')`);
      importIndex(db, file);
      db.activateTarget('/A', 'disk');
      assert.equal(db.getAsset(1).source_version, 1);
      assert.equal(db.listDone()[0].dest_path, '/A/a');
      assert.equal(old.prepare('PRAGMA user_version').get().user_version, version);
    } finally { old.close(); }
  });
}

for (const sql of ['DROP TABLE asset_copies', 'DELETE FROM active_target', 'ALTER TABLE asset_copies DROP COLUMN missing_at']) {
  test(`拒絕損壞的 v5 副本結構：${sql}`, async t => {
    const { db, file } = await fixture(t);
    exportIndex(db, file);
    const other = new DatabaseSync(file);
    try { other.exec(sql); } finally { other.close(); }
    assert.throws(() => importIndex(db, file));
    assert.equal(db.listSources()[0].path, '/old');
  });
}

test('換檔失敗時已關閉舊連線，原索引重新開啟', async t => {
  const { db, file } = await fixture(t);
  exportIndex(db, file);
  const old = db.db;
  t.mock.method(fs, 'renameSync', () => {
    assert.throws(() => old.prepare('SELECT 1'));
    throw new Error('rename failed');
  });
  assert.throws(() => importIndex(db, file), /rename failed/);
  assert.equal(db.listSources()[0].path, '/old');
  assert.equal(db.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
});

test('換檔後處理失敗，撤回新 WAL 並恢復可寫舊庫', async t => {
  const { db, file, live } = await fixture(t);
  const source = openIndex(file);
  source.close();
  assert.throws(() => importIndex(db, file, next => {
    next.upsertSource({ kind: 'folder', path: '/wrong' });
    throw new Error('relink failed');
  }), /relink failed/);
  assert.deepEqual(db.listSources().map(s => s.path), ['/old']);
  db.upsertSource({ kind: 'folder', path: '/ok' });
  assert.equal(db.listSources().length, 2);
  assert.ok(fs.readdirSync(path.dirname(live)).some(name => name.startsWith('index.db.bak-')));
});
