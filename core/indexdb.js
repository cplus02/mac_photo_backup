'use strict';
// SQLite index（SPEC §5）。使用 Node 內建 node:sqlite，免原生編譯。

const path = require('node:path');
const fsp = require('node:fs/promises');

const SCHEMA_VERSION = 5;

/** 舊資料庫（v1 → v2）新增的欄位；每個都獨立 try 以便重複執行。 */
const MIGRATION_2_TO_3 = ["ALTER TABLE sources ADD COLUMN temporary INTEGER NOT NULL DEFAULT 0"];

const MIGRATION_3_TO_4 = ["ALTER TABLE sources ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0"];

const MIGRATION_1_TO_2 = [
  'ALTER TABLE assets ADD COLUMN linked_to INTEGER',
  "ALTER TABLE assets ADD COLUMN dup_marked INTEGER NOT NULL DEFAULT 0",
  'ALTER TABLE assets ADD COLUMN missing_at TEXT',
  'ALTER TABLE assets ADD COLUMN phash2 TEXT',
  'CREATE INDEX IF NOT EXISTS idx_assets_dest ON assets(dest_path)',
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  label TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  temporary INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  last_scanned_at TEXT
);
CREATE TABLE IF NOT EXISTS assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id INTEGER NOT NULL,
  source_path TEXT NOT NULL,
  filename TEXT NOT NULL,
  size INTEGER,
  mtime INTEGER,
  sha256 TEXT,
  phash TEXT,
  width INTEGER,
  height INTEGER,
  captured_at TEXT,
  date_source TEXT,
  camera_make TEXT,
  camera_model TEXT,
  kind TEXT,
  dest_path TEXT,
  dest_volume_uuid TEXT,
  backup_status TEXT NOT NULL DEFAULT 'pending',
  favorite INTEGER NOT NULL DEFAULT 0,
  linked_to INTEGER,
  dup_marked INTEGER NOT NULL DEFAULT 0,
  missing_at TEXT,
  phash2 TEXT,
  updated_at TEXT,
  UNIQUE(source_id, source_path)
);

CREATE TABLE IF NOT EXISTS duplicates (
  group_id INTEGER NOT NULL,
  asset_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  distance INTEGER,
  decision TEXT
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id INTEGER,
  started_at TEXT,
  finished_at TEXT,
  total INTEGER DEFAULT 0,
  copied INTEGER DEFAULT 0,
  skipped INTEGER DEFAULT 0,
  failed INTEGER DEFAULT 0,
  note TEXT
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
`;

const nowIso = () => new Date().toISOString();

// 索引要在「欄位補齊」之後才建，否則舊資料庫還沒有 linked_to 就會失敗
const SCHEMA_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_assets_captured ON assets(captured_at);
CREATE INDEX IF NOT EXISTS idx_assets_sha ON assets(sha256);
CREATE INDEX IF NOT EXISTS idx_assets_camera ON assets(camera_model);
CREATE INDEX IF NOT EXISTS idx_assets_status ON assets(backup_status);
CREATE INDEX IF NOT EXISTS idx_assets_dest ON assets(dest_path);
CREATE INDEX IF NOT EXISTS idx_assets_linked ON assets(linked_to);
`;

function tableExists(db, name) {
  try {
    return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));
  } catch {
    return false;
  }
}

function schemaVersion(db) {
  try {
    const row = db.prepare('PRAGMA user_version').get();
    return row ? Number(row.user_version) || 0 : 0;
  } catch {
    return 0;
  }
}

/**
 * 建立／升級資料庫結構。舊版（沒有 user_version）視為 v1 並逐版遷移，
 * 之後新增欄位只要往 MIGRATIONS 加一步即可，不會要求使用者重建資料庫。
 */
function migrate(db) {
  const existing = tableExists(db, 'assets');
  db.exec(SCHEMA);
  if (!existing) {
    installCopies(db);
    db.exec(SCHEMA_INDEXES);
    db.exec('PRAGMA user_version = ' + SCHEMA_VERSION);
    return { from: 0, to: SCHEMA_VERSION, migrated: false };
  }
  const from = schemaVersion(db) || 1;
  if (from > SCHEMA_VERSION) throw new Error('不支援的索引版本');
  let version = from;
  if (version < 2) {
    for (const sql of MIGRATION_1_TO_2) {
      try {
        db.exec(sql);
      } catch {
        /* 欄位已存在等情況忽略 */
      }
    }
    version = 2;
  }
  db.exec(SCHEMA_INDEXES);
  if (version < 3) {
    for (const sql of MIGRATION_2_TO_3) {
      try {
        db.exec(sql);
      } catch {
        /* 欄位已存在 */
      }
    }
    version = 3;
  }
  if (version < 4) {
    for (const sql of MIGRATION_3_TO_4) {
      try {
        db.exec(sql);
      } catch {
        /* 欄位已存在 */
      }
    }
    version = 4;
  }
  if (version < 5) {
    installCopies(db);
    version = 5;
  }
  db.exec(SCHEMA_INDEXES);
  migrateRebuildSources(db);
  if (version !== schemaVersion(db)) db.exec('PRAGMA user_version = ' + version);
  return { from: from, to: version, migrated: version > from };
}

// sources.path 唯一；使用非檔案路徑的內部識別，讓同路徑的真實來源可獨立存在。
const rebuildKey = root => `__rebuild__:${path.resolve(root)}`;

function migrateRebuildSources(db) {
  // 舊版沒有專屬標記。只認領未使用過的一般來源，且每筆資產都必須有自指備份。
  // 目標切換後 assets.dest_path 可能是 NULL，必須看各目標的實際紀錄。
  const rows = db.prepare(`SELECT id, path FROM sources s
    WHERE kind='folder' AND label='備份目標（重建）' AND hidden=0 AND temporary=0
      AND last_scanned_at IS NULL AND NOT EXISTS (SELECT 1 FROM runs WHERE source_id=s.id)
      AND EXISTS (SELECT 1 FROM assets WHERE source_id=s.id)
      AND NOT EXISTS (
        SELECT 1 FROM assets a LEFT JOIN asset_copies c ON c.asset_id=a.id AND c.source_version=a.source_version
        WHERE a.source_id=s.id AND (c.dest_path IS NOT a.source_path OR c.backup_status IS NOT 'done'
          OR instr(a.source_path, rtrim(s.path, '/') || '/')<>1 OR (c.root<>'' AND c.root<>rtrim(s.path, '/')))
      )`).all();
  for (const row of rows) {
    if (!path.isAbsolute(row.path)) continue;
    db.prepare(`UPDATE OR IGNORE sources SET kind='rebuild', hidden=2, enabled=0, path=? WHERE id=?`)
      .run(rebuildKey(row.path), row.id);
  }
}

// assets 是目前目標的相容投影。空 root 只用來保留尚未認領的舊紀錄。
function installCopies(db) {
  if (tableExists(db, 'asset_copies')) return;
  db.exec(`
    ALTER TABLE assets ADD COLUMN source_version INTEGER NOT NULL DEFAULT 1;
    CREATE TABLE active_target (singleton INTEGER PRIMARY KEY CHECK(singleton=1), root TEXT NOT NULL, uuid TEXT NOT NULL);
    INSERT INTO active_target VALUES (1, '', '');
    CREATE TABLE asset_copies (
      asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
      source_version INTEGER NOT NULL, root TEXT NOT NULL, uuid TEXT NOT NULL,
      size INTEGER, mtime INTEGER, sha256 TEXT, dest_path TEXT, dest_volume_uuid TEXT,
      backup_status TEXT NOT NULL, missing_at TEXT,
      PRIMARY KEY(asset_id, source_version, root, uuid)
    ) WITHOUT ROWID;
    INSERT INTO asset_copies SELECT id, source_version, '', '', size, mtime, sha256,
      dest_path, dest_volume_uuid, backup_status, missing_at FROM assets
      WHERE dest_path IS NOT NULL OR backup_status <> 'pending' OR missing_at IS NOT NULL;
  `);
}

// 只在本連線安裝，不將執行碼寫進可匯入／匯出的索引。
function installCopyTriggers(db) {
  // 與既有寫入同一交易；切換投影時暫移 active_target，避免回寫到舊目標。
  for (const [name, event] of [
    ['insert', 'INSERT'],
    ['update', 'UPDATE OF source_version, sha256, dest_path, dest_volume_uuid, backup_status, missing_at'],
  ]) {
    db.exec(`CREATE TEMP TRIGGER copy_${name} AFTER ${event} ON assets BEGIN
      SELECT RAISE(ABORT, 'backup target mismatch') FROM active_target
        WHERE root <> '' AND NEW.backup_status='done' AND (
          NEW.dest_path IS NULL OR instr(NEW.dest_path, rtrim(root, '/') || '/') <> 1
          OR instr(NEW.dest_path, '/../') > 0 OR NEW.dest_path LIKE '%/..'
          OR (uuid <> '' AND NEW.dest_volume_uuid IS NOT NULL AND NEW.dest_volume_uuid <> uuid)
        );
      INSERT INTO asset_copies
        SELECT NEW.id, NEW.source_version, root, uuid, NEW.size, NEW.mtime, NEW.sha256,
          NEW.dest_path, NEW.dest_volume_uuid, NEW.backup_status, NEW.missing_at FROM active_target
        WHERE NEW.dest_path IS NOT NULL OR NEW.backup_status <> 'pending' OR NEW.missing_at IS NOT NULL
          OR EXISTS (SELECT 1 FROM asset_copies c WHERE c.asset_id=NEW.id AND c.source_version=NEW.source_version
                     AND c.root=active_target.root AND c.uuid=active_target.uuid)
        ON CONFLICT DO UPDATE SET size=excluded.size, mtime=excluded.mtime, sha256=excluded.sha256,
          dest_path=excluded.dest_path, dest_volume_uuid=excluded.dest_volume_uuid,
          backup_status=excluded.backup_status, missing_at=excluded.missing_at;
    END`);
  }
}

function transaction(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}


function openIndex(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  let migration;
  try {
    migration = transaction(db, () => migrate(db));
  } catch (error) {
    db.close();
    throw error;
  }
  const index = new Index(db);
  index.migration = migration;
  index.version = migration.to;
  return index;
}

// Photos 的匯出暫存檔時間不代表原始版本；缺圖時 0 表示大小未知。
function sourceVersion(asset) {
  const photos = (asset.source_path ?? asset.path)?.startsWith('photos://');
  return {
    size: photos && !asset.size ? null : asset.size ?? null,
    mtime: photos ? null : asset.mtimeMs ?? asset.mtime ?? null,
  };
}

const VERSION_CHANGED = `((excluded.size IS NOT NULL AND excluded.size IS NOT assets.size)
  OR (excluded.mtime IS NOT NULL AND excluded.mtime IS NOT assets.mtime))`;
const VERSION_FIELDS = `source_version = assets.source_version + ${VERSION_CHANGED},
  sha256 = COALESCE(excluded.sha256, CASE WHEN NOT ${VERSION_CHANGED} THEN assets.sha256 END),
  phash = COALESCE(excluded.phash, CASE WHEN NOT ${VERSION_CHANGED} THEN assets.phash END),
  phash2 = CASE WHEN NOT ${VERSION_CHANGED} THEN assets.phash2 END,
  dest_path = COALESCE(excluded.dest_path, CASE WHEN NOT ${VERSION_CHANGED} THEN assets.dest_path END),
  dest_volume_uuid = COALESCE(excluded.dest_volume_uuid, CASE WHEN NOT ${VERSION_CHANGED} THEN assets.dest_volume_uuid END)`;

class Index {
  constructor(db) {
    db.exec('PRAGMA foreign_keys = ON');
    installCopyTriggers(db);
    this.db = db;
  }

  close() {
    this.db.close();
  }

  // ---- sources ----
  upsertSource({ kind, path: sourcePath, label = null, temporary = false }) {
    if (kind === 'rebuild') return this.getOrCreateRebuildSource(sourcePath);
    const stmt = this.db.prepare(
      `INSERT INTO sources (kind, path, label, temporary) VALUES (?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET kind = excluded.kind, label = excluded.label,
         temporary = excluded.temporary
       RETURNING *`,
    );
    return stmt.get(kind, sourcePath, label, temporary ? 1 : 0);
  }

  /**
   * 重置資料庫內容（不刪檔案）。
   * keepSources=false 時連來源一起清；keepSettings=false 時設定也清。
   */
  resetData({ keepSources = true, keepSettings = true } = {}) {
    const before = { assets: this.stats().total, sources: this.listSources().length, runs: this.listRuns(9999).length };
    this.db.exec('DELETE FROM duplicates');
    this.db.exec('DELETE FROM assets');
    this.db.exec('DELETE FROM runs');
    if (!keepSources) this.db.exec('DELETE FROM sources');
    if (!keepSettings) this.db.exec('DELETE FROM settings');
    this.db.exec('VACUUM');
    return before;
  }

  /** 臨時來源：路徑不存在且超過指定時間就自動移除（連同其索引資料）。 */
  pruneTemporarySources({ olderThanMs = 7 * 24 * 60 * 60 * 1000, pathExists = () => true } = {}) {
    // 只處理「使用者加入的臨時來源」；單次備份的隱藏來源與內部識別路徑一律不動
    const rows = this.db.prepare('SELECT * FROM sources WHERE temporary = 1 AND hidden = 0').all();
    const removed = [];
    for (const row of rows) {
      if (!row.path || row.path.startsWith('__')) continue;
      if (pathExists(row.path)) continue;
      const touched = row.last_scanned_at ? new Date(row.last_scanned_at).getTime() : 0;
      if (touched && Date.now() - touched < olderThanMs) continue;
      removed.push({ id: row.id, path: row.path });
    }
    for (const row of removed) this.removeSource(row.id);
    return removed;
  }

  listSources() {
    // hidden=1 是單次備份，2 是重建索引；兩者都不是一般備份來源。
    return this.db.prepare('SELECT * FROM sources WHERE hidden = 0 ORDER BY id').all();
  }

  /** 單次備份用的內部來源（不出現在來源清單）。 */
  getOrCreateHiddenSource({ kind = 'folder', label = '單次備份' } = {}) {
    const existing = this.db.prepare('SELECT * FROM sources WHERE hidden = 1 LIMIT 1').get();
    if (existing) {
      // 舊資料可能把隱藏來源標成 temporary → 會被自動清理誤刪，這裡修正
      if (existing.temporary) this.db.prepare('UPDATE sources SET temporary = 0 WHERE id = ?').run(existing.id);
      return existing;
    }
    return this.db
      .prepare('INSERT INTO sources (kind, path, label, temporary, hidden) VALUES (?, ?, ?, 0, 1) RETURNING *')
      .get(kind, '__oneshot__', label);
  }

  findRebuildSource(root) {
    return this.db.prepare(`SELECT * FROM sources WHERE path=? AND kind='rebuild' AND hidden=2`)
      .get(rebuildKey(root));
  }

  getOrCreateRebuildSource(root) {
    const existing = this.findRebuildSource(root);
    if (existing) return existing;
    return this.db.prepare(`INSERT INTO sources (kind, path, label, enabled, hidden)
      VALUES ('rebuild', ?, '備份目標（重建）', 0, 2) RETURNING *`).get(rebuildKey(root));
  }

  getSource(id) {
    return this.db.prepare('SELECT * FROM sources WHERE id = ?').get(id) || null;
  }

  setSourceEnabled(id, enabled) {
    this.db.prepare('UPDATE sources SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
  }

  touchSourceScan(id) {
    this.db.prepare('UPDATE sources SET last_scanned_at = ? WHERE id = ?').run(nowIso(), id);
  }

  removeSource(id) {
    this.db.prepare('DELETE FROM assets WHERE source_id = ?').run(id);
    this.db.prepare('DELETE FROM sources WHERE id = ?').run(id);
  }

  activateTarget(root, uuid) {
    if (!root || !path.isAbsolute(root)) throw new TypeError('需要絕對目標路徑');
    root = path.resolve(root);
    uuid = uuid || '';
    const db = this.db;
    return transaction(db, () => {
      const previous = db.prepare('SELECT root, uuid FROM active_target').get();
      if (previous.root === root && previous.uuid === uuid) return false;
      // 舊版沒有根目錄，必須同時有卷宗證據與完整路徑邊界，且只能認領一次。
      if (uuid) {
        const prefix = root === '/' ? root : root + '/';
        db.prepare(`UPDATE asset_copies SET root=?, uuid=? WHERE root='' AND dest_volume_uuid=?
          AND substr(dest_path,1,length(?))=? AND instr(dest_path, '/../')=0 AND dest_path NOT LIKE '%/..'`)
          .run(root, uuid, uuid, prefix, prefix);
      }
      db.exec('DELETE FROM active_target');
      db.prepare(`UPDATE assets SET (dest_path, dest_volume_uuid, backup_status, missing_at) = (
        SELECT c.dest_path, c.dest_volume_uuid, COALESCE(c.backup_status,'pending'), c.missing_at
        FROM (SELECT 1) LEFT JOIN asset_copies c ON c.asset_id=assets.id AND c.source_version=assets.source_version
          AND c.root=? AND c.uuid=?
      )`).run(root, uuid);
      db.prepare('INSERT INTO active_target VALUES (1, ?, ?)').run(root, uuid);
      return true;
    });
  }

  doneSourceVersions(sourceId) {
    const rows = this.db.prepare(`SELECT source_path, size, mtime FROM assets
      WHERE source_id=? AND backup_status='done' AND dest_path IS NOT NULL`).all(sourceId);
    return new Map(rows.map(({ source_path, size, mtime }) => [source_path, { size, mtime }]));
  }

  isDoneVersion(row, asset) {
    const { size, mtime } = sourceVersion(asset);
    return !!row && (size == null || row.size === size) && (mtime == null || row.mtime === mtime);
  }

  // ---- assets ----
  upsertAsset(asset) {
    const { size, mtime } = sourceVersion(asset);
    const stmt = this.db.prepare(
      `INSERT INTO assets (source_id, source_path, filename, size, mtime, sha256, phash, width, height,
         captured_at, date_source, camera_make, camera_model, kind, dest_path, dest_volume_uuid,
         backup_status, favorite, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(source_id, source_path) DO UPDATE SET
         filename = excluded.filename,
         size = COALESCE(excluded.size, assets.size),
         mtime = COALESCE(excluded.mtime, assets.mtime),
         ${VERSION_FIELDS},
         width = excluded.width,
         height = excluded.height,
         captured_at = excluded.captured_at,
         date_source = excluded.date_source,
         camera_make = excluded.camera_make,
         camera_model = excluded.camera_model,
         kind = excluded.kind,
         backup_status = excluded.backup_status,
         missing_at = CASE WHEN excluded.backup_status <> 'done' AND NOT ${VERSION_CHANGED} THEN assets.missing_at END,
         favorite = MAX(assets.favorite, excluded.favorite),
         updated_at = excluded.updated_at
       RETURNING *`,
    );
    return stmt.get(
      asset.source_id,
      asset.source_path,
      asset.filename,
      size,
      mtime,
      asset.sha256 ?? null,
      asset.phash ?? null,
      asset.width ?? null,
      asset.height ?? null,
      asset.captured_at ?? null,
      asset.date_source ?? null,
      asset.camera_make ?? null,
      asset.camera_model ?? null,
      asset.kind ?? null,
      asset.dest_path ?? null,
      asset.dest_volume_uuid ?? null,
      asset.backup_status ?? 'pending',
      asset.favorite ? 1 : 0,
      nowIso(),
    );
  }

  /**
   * 掃描同一版本只更新檔案資訊；新版本保留收藏與舊副本，重新待備份。
   * 用途：新加入來源後先把照片列進 index（狀態 pending），瀏覽頁才看得到。
   */
  registerAsset(asset) {
    const { size, mtime } = sourceVersion(asset);
    const stmt = this.db.prepare(
      `INSERT INTO assets (source_id, source_path, filename, size, mtime, width, height,
         captured_at, date_source, camera_make, camera_model, kind, linked_to, backup_status, favorite, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL,'pending',0,?)
       ON CONFLICT(source_id, source_path) DO UPDATE SET
         filename = excluded.filename,
         size = COALESCE(excluded.size, assets.size),
         mtime = COALESCE(excluded.mtime, assets.mtime),
         ${VERSION_FIELDS},
         backup_status = CASE WHEN ${VERSION_CHANGED} THEN 'pending' ELSE assets.backup_status END,
         missing_at = CASE WHEN NOT ${VERSION_CHANGED} THEN assets.missing_at END,
         width = excluded.width,
         height = excluded.height,
         captured_at = excluded.captured_at,
         date_source = excluded.date_source,
         camera_make = excluded.camera_make,
         camera_model = excluded.camera_model,
         kind = excluded.kind,
         updated_at = excluded.updated_at
       RETURNING *`,
    );
    return stmt.get(
      asset.source_id,
      asset.source_path,
      asset.filename,
      size,
      mtime,
      asset.width ?? null,
      asset.height ?? null,
      asset.captured_at ?? null,
      asset.date_source ?? null,
      asset.camera_make ?? null,
      asset.camera_model ?? null,
      asset.kind ?? null,
      nowIso(),
    );
  }

  getAsset(id) {
    return this.db.prepare('SELECT * FROM assets WHERE id = ?').get(id) || null;
  }

  findBySourcePath(sourceId, sourcePath) {
    return (
      this.db
        .prepare('SELECT * FROM assets WHERE source_id = ? AND source_path = ?')
        .get(sourceId, sourcePath) || null
    );
  }

  /** 僅查同來源、同目錄的索引；有多個候選時不猜哪一支才是伴隨影片。 */
  findFolderLiveVideo(photo) {
    const { livePairs } = require('./kind');
    const dir = path.dirname(photo.source_path);
    const prefix = path.join(dir, '/');
    // 利用 (source_id, source_path) 索引限定前綴；'0' 是 '/' 的下一個字元。
    const rows = this.db.prepare(`SELECT id, source_path FROM assets WHERE source_id = ?
      AND source_path >= ? AND source_path < ? AND lower(substr(source_path, -4)) IN ('.mov', '.mp4')
      AND instr(substr(source_path, length(?) + 1), '/') = 0`)
      .iterate(photo.source_id, prefix, prefix.slice(0, -1) + '0', prefix);
    const stem = path.parse(photo.source_path).name.toLowerCase();
    let match = null;
    for (const row of rows) {
      if (path.parse(row.source_path).name.toLowerCase() !== stem) continue;
      if (!livePairs([photo.source_path, row.source_path]).size) continue;
      if (match) return null;
      match = row;
    }
    return match ? this.getAsset(match.id) : null;
  }

  /** 已備份的來源識別：備份流程用來只挑「還沒備份」的項目，避免每次重掃整庫。 */
  doneSourcePaths(sourceId) {
    const rows = this.db
      .prepare("SELECT source_path FROM assets WHERE source_id = ? AND backup_status = 'done'")
      .all(sourceId);
    return new Set(rows.map((r) => r.source_path));
  }

  /** 依「目標檔案路徑」找已備份記錄：換電腦／重建索引後讓備份能對上既有檔案。 */
  findDoneByDestPath(destPath) {
    return (
      this.db
        .prepare("SELECT * FROM assets WHERE dest_path = ? AND backup_status = 'done' ORDER BY id LIMIT 1")
        .get(destPath) || null
    );
  }

  /** 移機時改寫路徑前綴（來源資料夾與檔案型 source_path）；photos:// 不動。 */
  relinkPaths({ from, to }) {
    if (!from || !to || from === to) return 0;
    let changed = 0;
    for (const s of this.db.prepare('SELECT id, path FROM sources').all()) {
      if (s.path && s.path.startsWith(from)) {
        this.db.prepare('UPDATE sources SET path = ? WHERE id = ?').run(to + s.path.slice(from.length), s.id);
        changed += 1;
      }
    }
    const rows = this.db.prepare("SELECT id, source_path FROM assets WHERE source_path NOT LIKE 'photos://%'").all();
    const upd = this.db.prepare('UPDATE assets SET source_path = ? WHERE id = ?');
    for (const r of rows) {
      if (!r.source_path || !r.source_path.startsWith(from)) continue;
      upd.run(to + r.source_path.slice(from.length), r.id);
      changed += 1;
    }
    return changed;
  }

  /** 匯出前把 WAL 併回主檔，避免複製到半套資料。 */
  checkpoint() {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      /* ignore */
    }
  }

  findDoneBySha(sha256) {
    return (
      this.db
        .prepare(
          "SELECT * FROM assets WHERE sha256 = ? AND backup_status = 'done' AND dest_path IS NOT NULL ORDER BY id LIMIT 1",
        )
        .get(sha256) || null
    );
  }

  setBackupStatus(id, status, extra = {}) {
    this.db
      .prepare(
        'UPDATE assets SET backup_status = ?, dest_path = COALESCE(?, dest_path), dest_volume_uuid = COALESCE(?, dest_volume_uuid), updated_at = ? WHERE id = ?',
      )
      .run(status, extra.dest_path ?? null, extra.dest_volume_uuid ?? null, nowIso(), id);
  }

  setPhash(id, phash) {
    this.db.prepare('UPDATE assets SET phash = ?, updated_at = ? WHERE id = ?').run(phash, nowIso(), id);
  }

  setPhash2(id, phash2) {
    this.db.prepare('UPDATE assets SET phash2 = ?, updated_at = ? WHERE id = ?').run(phash2, nowIso(), id);
  }

  setSha256(id, sha256) {
    this.db.prepare('UPDATE assets SET sha256 = ?, updated_at = ? WHERE id = ?').run(sha256, nowIso(), id);
  }

  /** 重算後整批換掉重複組（group_id 由 1 起算）。 */
  replaceDuplicateGroups(groups) {
    this.db.exec('DELETE FROM duplicates');
    const stmt = this.db.prepare(
      'INSERT INTO duplicates (group_id, asset_id, kind, distance, decision) VALUES (?,?,?,?,NULL)',
    );
    groups.forEach((group, i) => {
      for (const id of group.ids) stmt.run(i + 1, id, group.kind, group.distance ?? null);
    });
    return groups.length;
  }

  listDuplicateGroups() {
    const rows = this.db
      .prepare(
        `SELECT d.group_id, d.kind AS dup_kind, d.distance AS dup_distance, a.*
         FROM duplicates d JOIN assets a ON a.id = d.asset_id
         ORDER BY d.group_id, a.id`,
      )
      .all();
    const byGroup = new Map();
    for (const row of rows) {
      if (!byGroup.has(row.group_id)) byGroup.set(row.group_id, []);
      byGroup.get(row.group_id).push(row);
    }
    return Array.from(byGroup.entries()).map(([groupId, rows]) => ({
      groupId,
      kind: rows[0].dup_kind,
      distance: rows[0].dup_distance,
      assets: rows.map((r) => {
        const copy = { ...r };
        delete copy.dup_kind;
        delete copy.dup_distance;
        return copy;
      }),
    }));
  }

  /** Live Photo：把 MOV 併到照片（linked_to = 照片 id）。 */
  setLinkedTo(id, parentId) {
    this.db.prepare('UPDATE assets SET linked_to = ? WHERE id = ?').run(parentId, id);
  }

  // 已完成的主圖不會再經過複製流程。原生影片另建身分，即使暫不匯出也不能播放舊 #video。
  syncNativeLivePhotos(sourceId, videos) {
    const mark = this.db.prepare(`UPDATE assets SET kind='live'
      WHERE source_id=? AND source_path=? AND kind='photo'`);
    const pair = this.db.prepare(`INSERT INTO assets (source_id, source_path, filename, kind, linked_to, captured_at, updated_at)
      SELECT source_id, ?, ?, 'video', id, captured_at, ? FROM assets
      WHERE source_id=? AND source_path=? AND kind='live'
      ON CONFLICT(source_id, source_path) DO UPDATE SET linked_to=excluded.linked_to
        WHERE assets.linked_to IS NOT excluded.linked_to`);
    const now = nowIso();
    transaction(this.db, () => {
      for (const video of videos) {
        mark.run(sourceId, video.photoPath);
        pair.run(video.path, video.filename, now, sourceId, video.photoPath);
      }
    });
  }

  /** 只校正照片類型，舊 MOV 的關聯、歷史失敗與各目標副本都保留。 */
  correctStaleLivePhotos(sourceId, paths) {
    const update = this.db.prepare(`UPDATE assets AS p SET kind = 'photo'
      WHERE p.source_id = ? AND p.source_path = ? AND p.kind = 'live'
        AND EXISTS (SELECT 1 FROM assets v WHERE v.source_id = p.source_id
          AND v.source_path = p.source_path || '#video' AND v.linked_to = p.id
          AND v.kind = 'video' AND v.backup_status = 'failed')`);
    transaction(this.db, () => {
      for (const path of paths) update.run(sourceId, path);
    });
  }

  findByFilenameAndDate(sourceId, filename, capturedAt) {
    return (
      this.db
        .prepare('SELECT * FROM assets WHERE source_id = ? AND filename = ? AND captured_at = ? LIMIT 1')
        .get(sourceId, filename, capturedAt) || null
    );
  }

  setDupMarked(id, marked) {
    this.db.prepare('UPDATE assets SET dup_marked = ? WHERE id = ?').run(marked ? 1 : 0, id);
  }

  listByIds(ids) {
    if (!ids || !ids.length) return [];
    const marks = ids.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM assets WHERE id IN (${marks})`).all(...ids);
  }

  listDone() {
    return this.db.prepare("SELECT * FROM assets WHERE backup_status = 'done' AND dest_path IS NOT NULL").all();
  }

  listFailed(sourceId) {
    return sourceId
      ? this.db.prepare("SELECT * FROM assets WHERE backup_status = 'failed' AND source_id = ?").all(sourceId)
      : this.db.prepare("SELECT * FROM assets WHERE backup_status = 'failed'").all();
  }

  /** 按鈕與重試共用最近一次掃描的配對狀態；不改寫舊目標或歷史失敗紀錄。 */
  listRetryPaths(sourceId, includeVideos = true) {
    const where = ["a.backup_status = 'failed'"];
    if (sourceId) where.push('a.source_id = ?');
    if (!includeVideos) where.push("a.kind IS NOT 'video'");
    // 解除 Live 配對後，獨立影片有自己的來源路徑，不能再要求照片匯出舊 #video。
    where.push(`NOT EXISTS (
      SELECT 1 FROM assets p WHERE p.id = a.linked_to AND p.source_id = a.source_id
        AND p.source_path LIKE 'photos://%' AND a.kind = 'video'
        AND a.source_path IN (p.source_path || '#video', p.source_path || '#paired')
        AND (p.kind <> 'live' OR (a.source_path=p.source_path || '#video' AND EXISTS (
          SELECT 1 FROM assets n WHERE n.source_id=p.source_id AND n.source_path=p.source_path || '#paired'
        )))
    )`);
    return this.db.prepare(`SELECT a.source_path FROM assets a WHERE ${where.join(' AND ')}`)
      .all(...(sourceId ? [sourceId] : [])).map(row => row.source_path);
  }

  markMissing(id) {
    this.db
      .prepare("UPDATE assets SET backup_status = 'pending', dest_path = NULL, missing_at = ?, updated_at = ? WHERE id = ?")
      .run(nowIso(), nowIso(), id);
  }

  retryFailed() {
    const info = this.db.prepare("UPDATE assets SET backup_status = 'pending', updated_at = ? WHERE backup_status = 'failed'").run(nowIso());
    return Number(info.changes || 0);
  }

  missingCount() {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM assets WHERE missing_at IS NOT NULL').get();
    return row.n || 0;
  }

  /** 某個備份檔被刪掉時，所有指向它的資產都要回到待備份。 */
  markPendingByDestPath(destPath) {
    this.db
      .prepare("UPDATE assets SET backup_status = 'pending', dest_path = NULL, updated_at = ? WHERE dest_path = ?")
      .run(nowIso(), destPath);
  }

  /** 資產被刪除／改成待備份後，把它從重複組移除（重複頁才不會殘留）。 */
  removeDuplicateAssets(ids) {
    if (!ids || !ids.length) return 0;
    const marks = ids.map(() => '?').join(',');
    const info = this.db.prepare(`DELETE FROM duplicates WHERE asset_id IN (${marks})`).run(...ids);
    // 只剩一張的組不再是「重複」，直接清掉
    this.db.exec(
      'DELETE FROM duplicates WHERE group_id IN (SELECT group_id FROM duplicates GROUP BY group_id HAVING COUNT(*) < 2)',
    );
    return Number(info.changes || 0);
  }

  setDuplicateDecision(assetId, decision) {
    this.db.prepare('UPDATE duplicates SET decision = ? WHERE asset_id = ?').run(decision, assetId);
  }

  duplicateStats() {
    const row = this.db
      .prepare('SELECT COUNT(DISTINCT group_id) AS groups, COUNT(*) AS assets FROM duplicates')
      .get();
    return { groups: row.groups || 0, assets: row.assets || 0 };
  }

  displayStatus() {
    // 合併顯示時主圖完成不等於整組完成；單檔紀錄仍供增量與驗證使用。
    if (this.getSetting('settings')?.includeVideos === false) return 'backup_status';
    return `CASE WHEN kind='live' AND backup_status='done' THEN COALESCE((
      SELECT v.backup_status FROM assets v WHERE v.source_id=assets.source_id
        AND v.source_path=assets.source_path || '#paired' AND v.linked_to=assets.id
    ), 'done') ELSE backup_status END`;
  }

  /**
   * 樹狀側欄用的聚合統計（年份／日期／機種）。
   * 用 SQL 分組，不受清單筆數上限影響，3 萬多筆也正確。
   */
  treeCounts({ status = 'all', kind = 'all', search = '', from = '', to = '' } = {}) {
    const where = ['linked_to IS NULL'];
    const args = [];
    if (status && status !== 'all') {
      if (status === 'favorite') where.push('favorite = 1');
      else if (status === 'duplicate') where.push('id IN (SELECT asset_id FROM duplicates)');
      else if (status === 'dupMarked') where.push('dup_marked = 1');
      else {
        where.push(`(${this.displayStatus()}) = ?`);
        args.push(status);
      }
    }
    if (kind && kind !== 'all') {
      where.push('kind = ?');
      args.push(kind);
    }
    if (from) {
      where.push('captured_at >= ?');
      args.push(from);
    }
    if (to) {
      where.push('captured_at <= ?');
      args.push(to);
    }
    if (search) {
      where.push('(filename LIKE ? OR source_path LIKE ? OR camera_model LIKE ?)');
      const q = `%${search}%`;
      args.push(q, q, q);
    }
    const rows = this.db
      .prepare(
        `SELECT COALESCE(substr(captured_at, 1, 4), 'UNKNOWN_YEAR') AS year,
                COALESCE(captured_at, 'UNKNOWN_DATE') AS date,
                COALESCE(camera_model, 'UNKNOWN_CAMERA') AS camera,
                COUNT(*) AS n
         FROM assets WHERE ${where.join(' AND ')}
         GROUP BY year, date, camera
         ORDER BY year DESC, date DESC, camera ASC`,
      )
      .all(...args);
    const total = rows.reduce((sum, r) => sum + r.n, 0);
    return { rows, total };
  }

  statsBySource() {
    return this.db
      .prepare(
        `SELECT source_id,
           COUNT(*) AS total,
           SUM(CASE WHEN backup_status = 'done' THEN 1 ELSE 0 END) AS done,
           SUM(CASE WHEN backup_status <> 'done' THEN 1 ELSE 0 END) AS pending
         FROM (SELECT source_id, ${this.displayStatus()} AS backup_status
           FROM assets WHERE linked_to IS NULL) GROUP BY source_id`,
      )
      .all();
  }

  setFavorite(id, favorite) {
    this.db.prepare('UPDATE assets SET favorite = ? WHERE id = ?').run(favorite ? 1 : 0, id);
  }

  listAssets({
    status = 'all',
    kind = 'all',
    search = '',
    year = '',
    date = '',
    camera = '',
    from = '',
    to = '',
    sort = 'date_desc',
    includeLinked = false,
    limit = 500,
    offset = 0,
  } = {}) {
    const where = [];
    const args = [];
    const displayStatus = includeLinked ? 'backup_status' : this.displayStatus();
    // Live Photo 的 MOV 併在照片裡，預設不單獨列出（只算一張）
    if (!includeLinked) where.push('linked_to IS NULL');
    if (status && status !== 'all') {
      if (status === 'favorite') {
        where.push('favorite = 1');
      } else if (status === 'duplicate') {
        where.push('id IN (SELECT asset_id FROM duplicates)');
      } else if (status === 'dupMarked') {
        where.push('dup_marked = 1');
      } else {
        where.push(`(${displayStatus}) = ?`);
        args.push(status);
      }
    }
    if (kind && kind !== 'all') {
      where.push('kind = ?');
      args.push(kind);
    }
    // 樹狀側欄的 UNKNOWN_* 是 SQL 的 COALESCE 佔位值（實際是 NULL），
    // 這裡要翻成 IS NULL，否則點「UNKNOWN CAMERA」等節點會查到 0 筆。
    if (year) {
      if (year === 'UNKNOWN_YEAR') where.push('captured_at IS NULL');
      else {
        where.push('substr(captured_at, 1, 4) = ?');
        args.push(year);
      }
    }
    if (date) {
      if (date === 'UNKNOWN_DATE') where.push('captured_at IS NULL');
      else {
        where.push('captured_at = ?');
        args.push(date);
      }
    }
    if (camera) {
      if (camera === 'UNKNOWN_CAMERA') where.push('camera_model IS NULL');
      else {
        where.push('camera_model = ?');
        args.push(camera);
      }
    }
    if (from) {
      where.push('captured_at >= ?');
      args.push(from);
    }
    if (to) {
      where.push('captured_at <= ?');
      args.push(to);
    }
    if (search) {
      where.push('(filename LIKE ? OR source_path LIKE ? OR camera_model LIKE ? OR captured_at LIKE ?)');
      const q = `%${search}%`;
      args.push(q, q, q, q);
    }
    const orders = {
      date_desc: 'captured_at DESC, id DESC',
      date_asc: 'captured_at ASC, id ASC',
      name_asc: 'filename COLLATE NOCASE ASC',
      name_desc: 'filename COLLATE NOCASE DESC',
      size_desc: 'size DESC',
      size_asc: 'size ASC',
      camera_asc: 'camera_model COLLATE NOCASE ASC',
      kind_asc: 'kind ASC, captured_at DESC',
    };
    const order = orders[sort] || orders.date_desc;
    const sql = `SELECT *, ${displayStatus} AS display_status FROM assets ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order} LIMIT ? OFFSET ?`;
    const rows = this.db.prepare(sql).all(...args, limit, offset);
    for (const row of rows) {
      row.backup_status = row.display_status;
      delete row.display_status;
    }
    const total = this.db
      .prepare(`SELECT COUNT(*) AS n FROM assets ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`)
      .get(...args).n;
    return { rows, total };
  }

  stats() {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
           SUM(CASE WHEN backup_status = 'done' THEN 1 ELSE 0 END) AS done,
           SUM(CASE WHEN backup_status = 'pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN backup_status = 'failed' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN file_status = 'done' THEN size ELSE 0 END) AS doneBytes,
           SUM(CASE WHEN file_status <> 'done' THEN size ELSE 0 END) AS pendingBytes,
           SUM(CASE WHEN favorite = 1 THEN 1 ELSE 0 END) AS favorite,
           SUM(CASE WHEN dup_marked = 1 THEN 1 ELSE 0 END) AS dupMarked
         FROM (SELECT ${this.displayStatus()} AS backup_status, backup_status AS file_status, size, favorite, dup_marked
           FROM assets WHERE linked_to IS NULL)`,
      )
      .get();
    const dupRow = this.db.prepare('SELECT COUNT(DISTINCT group_id) AS groups, COUNT(*) AS assets FROM duplicates').get();
    return {
      total: row.total || 0,
      favorite: row.favorite || 0,
      dupMarked: row.dupMarked || 0,
      duplicateGroups: dupRow.groups || 0,
      duplicateAssets: dupRow.assets || 0,
      done: row.done || 0,
      pending: row.pending || 0,
      failed: row.failed || 0,
      doneBytes: row.doneBytes || 0,
      pendingBytes: row.pendingBytes || 0,
    };
  }

  // ---- runs ----
  startRun(sourceId, total) {
    const info = this.db
      .prepare('INSERT INTO runs (source_id, started_at, total) VALUES (?, ?, ?) RETURNING id')
      .get(sourceId, nowIso(), total);
    return info.id;
  }

  finishRun(id, { total = null, copied = 0, skipped = 0, failed = 0, note = null } = {}) {
    this.db
      .prepare('UPDATE runs SET total = COALESCE(?, total), finished_at = ?, copied = ?, skipped = ?, failed = ?, note = ? WHERE id = ?')
      .run(total, nowIso(), copied, skipped, failed, note, id);
  }

  listRuns(limit = 50) {
    return this.db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT ?').all(limit);
  }

  // ---- settings ----
  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    if (!row) return fallback;
    try {
      return JSON.parse(row.value);
    } catch {
      return row.value;
    }
  }

  setSetting(key, value) {
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }
}

async function openIndexIn(dir) {
  await fsp.mkdir(dir, { recursive: true });
  return openIndex(path.join(dir, 'index.db'));
}

module.exports = { openIndex, openIndexIn, Index, SCHEMA };
