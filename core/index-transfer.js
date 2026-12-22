'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openIndex, Index } = require('./indexdb');

const sidecars = ['-wal', '-shm', '-journal'];
function standalone(file) {
  if (sidecars.some(s => fs.existsSync(file + s))) throw new Error('資料庫仍有日誌檔，請先關閉其他連線');
}

function check(db) {
  const rows = db.prepare('PRAGMA integrity_check').all();
  if (rows.length !== 1 || rows[0].integrity_check !== 'ok') throw new Error('資料庫完整性檢查失敗');
}

// 比對本版實際 schema；舊版只容許 migrate() 能補齊的表和欄位。
function validate(db, legacy = false) {
  check(db);
  const ref = openIndex(':memory:');
  try {
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version < 0 || version > ref.version || (!legacy && version !== ref.version)) throw new Error('不支援的索引版本');
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view')").get()) throw new Error('非預期的索引結構');
    const optional = new Set();
    if (version < 2) for (const col of ['linked_to', 'dup_marked', 'missing_at', 'phash2']) optional.add('assets.' + col);
    if (version < 3) optional.add('sources.temporary');
    if (version < 4) optional.add('sources.hidden');
    const tables = ['sources', 'assets', 'settings', 'runs', 'duplicates'];
    if (version < 5) optional.add('assets.source_version');
    else tables.push('active_target', 'asset_copies');
    for (const name of tables) {
      const columns = conn => conn.prepare(`PRAGMA table_info(${name})`).all();
      const actual = columns(db);
      if (!actual.length && legacy && version < 4 && !['sources', 'assets'].includes(name)) continue;
      for (const col of columns(ref.db)) {
        const found = actual.find(c => c.name === col.name);
        if (!found && optional.has(name + '.' + col.name)) continue;
        if (!found || found.type !== col.type || found.pk !== col.pk || found.notnull !== col.notnull || found.dflt_value !== col.dflt_value) {
          throw new Error(`不相容的索引欄位：${name}.${col.name}`);
        }
      }
    }
    if (version >= 5) {
      const targets = db.prepare('SELECT singleton FROM active_target LIMIT 2').all();
      if (targets.length !== 1 || targets[0].singleton !== 1) throw new Error('索引目標紀錄異常');
    }
    // 確認兩個 UPSERT 的唯一鍵能被 SQLite 解析，不實際寫入。
    for (const [table, keys] of [['sources', 'path'], ['assets', 'source_id,source_path']]) {
      db.prepare(`EXPLAIN INSERT INTO ${table}(id) VALUES(NULL) ON CONFLICT(${keys}) DO NOTHING`);
    }
  } finally { ref.close(); }
}

function staged(target, run) {
  const dir = fs.mkdtempSync(path.join(path.dirname(target), '.index-transfer-'));
  try { return run(path.join(dir, 'snapshot.db')); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// VACUUM INTO 由 SQLite 在同一讀取快照中合併 WAL，不依賴 checkpoint 成功。
function snapshot(source, file, legacy) {
  source.prepare('VACUUM INTO ?').run(file);
  const copy = new DatabaseSync(file);
  try { validate(copy, legacy); } finally { copy.close(); }
}

function exportIndex(index, target) {
  const live = index.db.location();
  const dest = path.join(fs.realpathSync(path.dirname(target)), path.basename(target));
  const protectedFiles = [live, ...sidecars.map(s => live + s)];
  if (protectedFiles.some(p => p.toLowerCase() === dest.toLowerCase())) throw new Error('不能覆蓋使用中的索引');
  standalone(dest);
  return staged(dest, file => {
    snapshot(index.db, file, false);
    const size = fs.statSync(file).size;
    fs.renameSync(file, dest);
    return { ok: true, path: target, size };
  });
}

// 呼叫端需先停止工作。同步執行以免其他 IPC 在關閉與重開之間讀寫 index。
function importIndex(index, incoming, afterOpen) {
  const live = index.db.location();
  if (fs.realpathSync(incoming) === fs.realpathSync(live)) throw new Error('不能匯入使用中的索引');
  return staged(live, file => {
    const source = new DatabaseSync(incoming, { readOnly: true });
    try { check(source); snapshot(source, file, true); } finally { source.close(); }
    const migrated = openIndex(file);
    try { validate(migrated.db); } finally { migrated.close(); }
    standalone(file);
    const backupPath = live + '.bak-' + Date.now();
    // 切回 DELETE 要求獨佔鎖，會完整合併 WAL；有其他讀者時拒絕換檔。
    if (index.db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode !== 'delete') throw new Error('索引仍在使用中');
    index.close();
    let replaced = false;
    let next;
    try {
      standalone(live);
      fs.copyFileSync(live, backupPath, fs.constants.COPYFILE_EXCL);
      const backup = new DatabaseSync(backupPath, { readOnly: true });
      try { check(backup); } finally { backup.close(); }
      fs.renameSync(file, live);
      replaced = true;
      // 已在暫存檔遷移；先保有連線再設定 WAL，設定失敗也能關閉後還原。
      next = new Index(new DatabaseSync(live));
      next.version = migrated.version;
      next.migration = migrated.migration;
      next.db.exec('PRAGMA journal_mode=WAL');
      const result = afterOpen?.(next);
      if (result?.then) throw new TypeError('afterOpen 必須同步執行');
      Object.assign(index, next);
      return { ok: true, path: live, backupPath, result };
    } catch (error) {
      try {
        next?.close();
        if (replaced) {
          standalone(live);
          fs.copyFileSync(backupPath, file);
          fs.renameSync(file, live);
        }
        Object.assign(index, openIndex(live));
      } catch (recovery) {
        throw new AggregateError([error, recovery], `索引復原失敗，請檢查 ${backupPath}`);
      }
      throw error;
    }
  });
}

module.exports = { exportIndex, importIndex };
