'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openIndex } = require('../core/indexdb');
const { verifyBackup } = require('../core/verify');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');

test('schema 遷移：v1 舊資料庫會自動補上新欄位並升級版本', async () => {
  const dir = await makeTempDir('pb-mig-');
  const dbPath = path.join(dir, 'legacy.db');
  // 建立「舊版」結構（沒有 linked_to / dup_marked / missing_at / phash2，也沒有 user_version）
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`CREATE TABLE sources (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, path TEXT NOT NULL UNIQUE, label TEXT, enabled INTEGER NOT NULL DEFAULT 1, last_scanned_at TEXT);
    CREATE TABLE assets (id INTEGER PRIMARY KEY AUTOINCREMENT, source_id INTEGER NOT NULL, source_path TEXT NOT NULL, filename TEXT NOT NULL, size INTEGER, mtime INTEGER, sha256 TEXT, phash TEXT, width INTEGER, height INTEGER, captured_at TEXT, date_source TEXT, camera_make TEXT, camera_model TEXT, kind TEXT, dest_path TEXT, dest_volume_uuid TEXT, backup_status TEXT NOT NULL DEFAULT 'pending', favorite INTEGER NOT NULL DEFAULT 0, updated_at TEXT, UNIQUE(source_id, source_path));
    INSERT INTO sources (kind, path, label) VALUES ('folder', '/old/DCIM', '舊來源');
    INSERT INTO assets (source_id, source_path, filename, size, backup_status, dest_path) VALUES (1, '/old/DCIM/a.jpg', 'a.jpg', 10, 'done', '/target/a.jpg');`);
  legacy.close();

  const db = openIndex(dbPath);
  try {
    assert.equal(db.version, 5);
    assert.equal(db.migration.migrated, true);
    // 舊資料還在
    const row = db.getAsset(1);
    assert.equal(row.filename, 'a.jpg');
    assert.equal(row.linked_to, null);
    assert.equal(row.dup_marked, 0);
    // 新功能可用
    db.setDupMarked(1, true);
    assert.equal(db.getAsset(1).dup_marked, 1);
    // v3：來源多了 temporary 欄位
    assert.equal(db.listSources()[0].temporary, 0);
  } finally {
    db.close();
    await cleanup(dir);
  }
});

test('verifyBackup：目標檔案被手動刪除／大小不符會改回待備份', async () => {
  const dir = await makeTempDir('pb-verify-');
  const db = openIndex(path.join(dir, 'index.db'));
  try {
    const target = path.join(dir, 'target');
    await fsp.mkdir(target, { recursive: true });
    const keep = path.join(target, 'keep.jpg');
    const gone = path.join(target, 'gone.jpg');
    const wrongSize = path.join(target, 'wrong.jpg');
    await fsp.writeFile(keep, 'abc');
    await fsp.writeFile(wrongSize, 'abcd');

    const src = db.upsertSource({ kind: 'folder', path: target, label: 'T' });
    const add = (name, dest, size) =>
      db.upsertAsset({
        source_id: src.id,
        source_path: dest,
        filename: name,
        size,
        dest_path: dest,
        backup_status: 'done',
      });
    add('keep.jpg', keep, 3);
    add('gone.jpg', gone, 5);
    add('wrong.jpg', wrongSize, 3);

    const res = await verifyBackup({ db });
    assert.equal(res.total, 3);
    assert.equal(res.checked, 3);
    assert.equal(res.missing, 2);
    assert.equal(res.sizeMismatch, 1);
    assert.equal(db.getAsset(1).backup_status, 'done');
    assert.equal(db.getAsset(2).backup_status, 'pending');
    assert.equal(db.getAsset(3).backup_status, 'pending');
    assert.ok(db.missingCount() >= 2);
  } finally {
    db.close();
    await cleanup(dir);
  }
});

test('verifyBackup：指定 root 時只驗該備份碟，其他碟的紀錄不算遺失', async () => {
  const dir = await makeTempDir('pb-verify-root-');
  const db = openIndex(path.join(dir, 'index.db'));
  try {
    const mounted = path.join(dir, 'BACKUP', 'photo_backup');
    await fsp.mkdir(path.join(mounted, '2022'), { recursive: true });
    const okFile = path.join(mounted, '2022', 'ok.jpg');
    await fsp.writeFile(okFile, 'abc');
    const otherDisk = path.join(dir, 'OTHER', 'photo_backup', '2022', 'x.jpg');

    const src = db.upsertSource({ kind: 'folder', path: dir, label: 'T' });
    db.upsertAsset({ source_id: src.id, source_path: okFile, filename: 'ok.jpg', size: 3, dest_path: okFile, backup_status: 'done' });
    db.upsertAsset({ source_id: src.id, source_path: otherDisk, filename: 'x.jpg', size: 3, dest_path: otherDisk, backup_status: 'done' });

    // 沒帶 root：兩筆都驗，另一顆碟的那筆會被判遺失（正是我們要防的情況）
    const all = await verifyBackup({ db });
    assert.equal(all.total, 2);
    assert.equal(all.missing, 1);
    assert.equal(all.skipped, 0);

    // 帶 root：只驗目前這顆碟，另一顆碟的那筆直接略過、狀態不動
    db.upsertAsset({ source_id: src.id, source_path: otherDisk, filename: 'x.jpg', size: 3, dest_path: otherDisk, backup_status: 'done' });
    const scoped = await verifyBackup({ db, root: mounted });
    assert.equal(scoped.total, 1);
    assert.equal(scoped.skipped, 1);
    assert.equal(scoped.missing, 0);
    assert.equal(db.listAssets({ search: 'x.jpg' }).rows[0].backup_status, 'done');
  } finally {
    db.close();
    await cleanup(dir);
  }
});

test('retryFailed：把失敗項目標回待備份', async () => {
  const dir = await makeTempDir('pb-retry-');
  const db = openIndex(path.join(dir, 'index.db'));
  try {
    const src = db.upsertSource({ kind: 'folder', path: '/x', label: 'X' });
    db.upsertAsset({ source_id: src.id, source_path: '/x/a.jpg', filename: 'a.jpg', size: 1, backup_status: 'failed' });
    db.upsertAsset({ source_id: src.id, source_path: '/x/b.jpg', filename: 'b.jpg', size: 1, backup_status: 'failed' });
    db.upsertAsset({ source_id: src.id, source_path: '/x/c.jpg', filename: 'c.jpg', size: 1, backup_status: 'done' });
    assert.equal(db.listFailed().length, 2);
    assert.equal(db.retryFailed(), 2);
    assert.equal(db.listFailed().length, 0);
    assert.equal(db.listAssets({ status: 'pending' }).total, 2);
  } finally {
    db.close();
    await cleanup(dir);
  }
});

test('query：排序、日期區間與隱藏 Live Photo 的 MOV', async () => {
  const dir = await makeTempDir('pb-query-');
  const db = openIndex(path.join(dir, 'index.db'));
  try {
    const src = db.upsertSource({ kind: 'folder', path: '/q', label: 'Q' });
    const mk = (name, date, size, extra = {}) =>
      db.upsertAsset({ source_id: src.id, source_path: '/q/' + name, filename: name, size, captured_at: date, kind: 'photo', backup_status: 'done', ...extra });
    const b = mk('b.jpg', '2020-01-02', 20);
    mk('a.jpg', '2020-01-01', 30);
    const mov = mk('a.mov', '2020-01-01', 10, { kind: 'video' });
    db.setLinkedTo(mov.id, b.id + 1000);

    assert.equal(db.listAssets({ sort: 'name_asc' }).rows[0].filename, 'a.jpg');
    assert.equal(db.listAssets({ sort: 'size_desc' }).rows[0].filename, 'a.jpg');
    assert.equal(db.listAssets({ from: '2020-01-02', to: '2020-01-02' }).total, 1);
    // Live Photo 的 MOV 不列入清單與統計
    assert.equal(db.listAssets({}).total, 2);
    assert.equal(db.listAssets({ includeLinked: true }).total, 3);
    assert.equal(db.stats().total, 2);
  } finally {
    db.close();
    await cleanup(dir);
  }
});

test('registerAsset：新資產與大小變更需備份，同版本保留完成狀態', async () => {
  const dir = await makeTempDir('pb-register-');
  const db = openIndex(path.join(dir, 'index.db'));
  try {
    const src = db.upsertSource({ kind: 'folder', path: '/r', label: 'R' });
    // 已備份的舊資料
    db.upsertAsset({
      source_id: src.id,
      source_path: '/r/done.jpg',
      filename: 'done.jpg',
      size: 10,
      captured_at: '2020-01-01',
      backup_status: 'done',
      dest_path: '/target/done.jpg',
    });
    // 重新掃描登記同一筆（metadata 更新，但狀態要保留）
    db.registerAsset({
      source_id: src.id,
      source_path: '/r/done.jpg',
      filename: 'done.jpg',
      size: 10,
      captured_at: '2020-01-02',
      camera_model: 'X',
      kind: 'photo',
    });
    const kept = db.findBySourcePath(src.id, '/r/done.jpg');
    assert.equal(kept.backup_status, 'done');
    assert.equal(kept.dest_path, '/target/done.jpg');
    assert.equal(kept.size, 10);
    assert.equal(kept.captured_at, '2020-01-02');

    const changed = db.registerAsset({ ...kept, size: 99 });
    assert.equal(changed.backup_status, 'pending');
    assert.equal(changed.dest_path, null);
    assert.equal(changed.size, 99);

    // 新資產
    db.registerAsset({ source_id: src.id, source_path: '/r/new.jpg', filename: 'new.jpg', size: 5, captured_at: '2021-02-03', kind: 'photo' });
    assert.equal(db.findBySourcePath(src.id, '/r/new.jpg').backup_status, 'pending');
    assert.equal(db.stats().pending, 2);
    assert.equal(db.listAssets({ status: 'pending' }).total, 2);
  } finally {
    db.close();
    await cleanup(dir);
  }
});

test('treeCounts：聚合統計不受筆數上限影響，且排除 Live Photo 的 MOV', async () => {
  const dir = await makeTempDir('pb-tree-');
  const db = openIndex(path.join(dir, 'index.db'));
  try {
    const src = db.upsertSource({ kind: 'folder', path: '/t', label: 'T' });
    for (let i = 0; i < 600; i += 1) {
      const day = String((i % 28) + 1).padStart(2, '0');
      db.registerAsset({
        source_id: src.id,
        source_path: '/t/' + i + '.jpg',
        filename: i + '.jpg',
        size: 10,
        captured_at: '2021-01-' + day,
        camera_model: i % 2 === 0 ? 'SONY A7' : 'Canon R5',
        kind: 'photo',
      });
    }
    // 併入照片的 MOV 不列入
    const mov = db.registerAsset({ source_id: src.id, source_path: '/t/x.mov', filename: 'x.mov', size: 5, captured_at: '2021-01-01', kind: 'video' });
    db.setLinkedTo(mov.id, 1);

    const tree = db.treeCounts({});
    assert.equal(tree.total, 600);
    const years = new Set(tree.rows.map((r) => r.year));
    assert.deepEqual([...years], ['2021']);
    const cameras = new Set(tree.rows.map((r) => r.camera));
    assert.deepEqual([...cameras].sort(), ['Canon R5', 'SONY A7']);
    // 樹上的年度總和要等於全部
    const sum = tree.rows.reduce((acc, r) => acc + r.n, 0);
    assert.equal(sum, 600);
  } finally {
    db.close();
    await cleanup(dir);
  }
});

test('listAssets：offset 分頁可以取到 300 筆之後的資料', async () => {
  const dir = await makeTempDir('pb-page-');
  const db = openIndex(path.join(dir, 'index.db'));
  try {
    const src = db.upsertSource({ kind: 'folder', path: '/p', label: 'P' });
    for (let i = 0; i < 350; i += 1) {
      db.registerAsset({
        source_id: src.id,
        source_path: '/p/' + String(i).padStart(3, '0') + '.jpg',
        filename: String(i).padStart(3, '0') + '.jpg',
        size: i,
        captured_at: '2022-02-02',
        kind: 'photo',
      });
    }
    const first = db.listAssets({ limit: 300, offset: 0 });
    const second = db.listAssets({ limit: 300, offset: 300 });
    assert.equal(first.rows.length, 300);
    assert.equal(second.rows.length, 50);
    assert.equal(first.total, 350);
    // 兩頁不能重疊
    const ids = new Set(first.rows.map((r) => r.id));
    assert.equal(second.rows.some((r) => ids.has(r.id)), false);
  } finally {
    db.close();
    await cleanup(dir);
  }
});

test('臨時來源：upsert 標記 temporary，路徑消失且超過期限會自動移除', async () => {
  const dir = await makeTempDir('pb-temp-src-');
  const db = openIndex(path.join(dir, 'index.db'));
  try {
    const src = db.upsertSource({ kind: 'folder', path: '/gone/DCIM', label: '臨時', temporary: true });
    assert.equal(src.temporary, 1);
    db.registerAsset({ source_id: src.id, source_path: '/gone/DCIM/a.jpg', filename: 'a.jpg', size: 1, captured_at: '2020-01-01', kind: 'photo' });

    // 路徑還存在 → 不移除
    assert.equal(db.pruneTemporarySources({ pathExists: () => true }).length, 0);
    // 路徑不存在但剛掃描過 → 也不移除
    db.touchSourceScan(src.id);
    assert.equal(db.pruneTemporarySources({ pathExists: () => false }).length, 0);
    // 超過期限且路徑不存在 → 移除（含索引資料）
    const removed = db.pruneTemporarySources({ pathExists: () => false, olderThanMs: -1 });
    assert.equal(removed.length, 1);
    assert.equal(db.listSources().length, 0);
    assert.equal(db.stats().total, 0);
  } finally {
    db.close();
    await cleanup(dir);
  }
});

test('schema 遷移：v3 舊庫（缺 hidden）會補上欄位，sources 查詢不再爆錯', async () => {
  const dir = await makeTempDir('pb-mig4-');
  const dbPath = path.join(dir, 'v3.db');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`CREATE TABLE sources (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, path TEXT NOT NULL UNIQUE, label TEXT, enabled INTEGER NOT NULL DEFAULT 1, temporary INTEGER NOT NULL DEFAULT 0, last_scanned_at TEXT);
    CREATE TABLE assets (id INTEGER PRIMARY KEY AUTOINCREMENT, source_id INTEGER NOT NULL, source_path TEXT NOT NULL, filename TEXT NOT NULL, size INTEGER, mtime INTEGER, sha256 TEXT, phash TEXT, width INTEGER, height INTEGER, captured_at TEXT, date_source TEXT, camera_make TEXT, camera_model TEXT, kind TEXT, dest_path TEXT, dest_volume_uuid TEXT, backup_status TEXT NOT NULL DEFAULT 'pending', favorite INTEGER NOT NULL DEFAULT 0, linked_to INTEGER, dup_marked INTEGER NOT NULL DEFAULT 0, missing_at TEXT, phash2 TEXT, updated_at TEXT, UNIQUE(source_id, source_path));
    PRAGMA user_version = 3;
    INSERT INTO sources (kind, path, label) VALUES ('folder', '/v3/DCIM', 'v3 來源');`);
  legacy.close();

  const db = openIndex(dbPath);
  try {
    assert.equal(db.version, 5);
    const sources = db.listSources(); // 這行就是舊版會拋「no such column: hidden」的地方
    assert.equal(sources.length, 1);
    assert.equal(sources[0].hidden, 0);
    assert.equal(sources[0].path, '/v3/DCIM');
    // 隱藏來源功能可用
    const hidden = db.getOrCreateHiddenSource();
    assert.equal(hidden.hidden, 1);
    assert.equal(db.listSources().length, 1);
  } finally {
    db.close();
    await cleanup(dir);
  }
});

test('pruneTemporarySources：單次備份的隱藏來源永遠不會被自動清理', async () => {
  const dir = await makeTempDir('pb-prune-');
  const db = openIndex(path.join(dir, 'index.db'));
  try {
    const hidden = db.getOrCreateHiddenSource();
    assert.equal(hidden.temporary, 0);
    db.registerAsset({ source_id: hidden.id, source_path: '/x/a.jpg', filename: 'a.jpg', size: 1, captured_at: '2020-01-01', kind: 'photo' });

    const removed = db.pruneTemporarySources({ pathExists: () => false, olderThanMs: -1 });
    assert.equal(removed.length, 0);
    assert.equal(db.stats().total, 1, '隱藏來源的資產不能被清掉');
  } finally {
    db.close();
    await cleanup(dir);
  }
});
