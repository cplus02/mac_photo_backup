'use strict';
const fsp = require('node:fs/promises');
const path = require('node:path');
const { deletionRoot, isInside } = require('./volume');
const { sha256File } = require('./hash');

// APFS 預設不分大小寫，且同一個檔名可能有不同 Unicode 組合。
const key = file => path.resolve(file).normalize('NFD').toLowerCase();

async function deletionPlan({ db, root, expectedUuid, probe }, selected) {
  const rows = db.listDone();
  // 舊記錄可能沒有 UUID，不能因未勾選有 UUID 的記錄就跳過卷宗核對。
  const uuids = new Set(rows.map(row => row.dest_volume_uuid).filter(Boolean));
  const active = db.db.prepare('SELECT root, uuid FROM active_target').get();
  if (!active || (active.root && active.root !== path.resolve(root || '')) ||
      (active.uuid && expectedUuid && active.uuid !== expectedUuid)) throw new Error('target_changed');
  if (uuids.size > 1) throw new Error('uuid_mismatch');
  const target = await deletionRoot(root, expectedUuid || active.uuid || uuids.values().next().value, probe);
  const { absolute, real, stat, uuid } = target;
  const sources = new Set();
  // 包含未備份的原檔及單次備份（隱藏來源沒有可用的資料夾路徑）。
  const originals = new Set();
  const visible = db.listSources();
  // rebuildFromTarget 以目標本身登記虛擬來源；其他來源及非自指記錄仍須保護。
  const rebuilt = db.findRebuildSource(root);
  for (const { source_id, source_path: file, dest_path } of db.db.prepare('SELECT source_id, source_path, dest_path FROM assets').iterate()) {
    if (rebuilt && source_id === rebuilt.id && file === dest_path) continue;
    if (path.isAbsolute(file)) originals.add(key(file));
  }
  const folders = new Set(visible.map(source => source.path).filter(file => file && path.isAbsolute(file)));
  for (const { source_path: file } of db.db.prepare(`SELECT a.source_path FROM assets a
      JOIN sources s ON s.id=a.source_id WHERE s.hidden=1`).iterate()) {
    if (path.isAbsolute(file)) folders.add(path.dirname(file));
  }
  for (const folder of folders) {
    sources.add(key(folder));
    try {
      sources.add(key(await fsp.realpath(folder)));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  const byId = new Map(rows.map(row => [row.id, row]));
  const retained = new Set(rows.filter(row => selected && !selected.has(row.id)).map(row => key(row.dest_path)));

  // 其他版本或重疊根目錄也可能指向此檔，不能只看當前目標的投影。
  for (const { dest_path: file } of db.db.prepare(`SELECT c.dest_path FROM asset_copies c
      JOIN assets a ON a.id=c.asset_id CROSS JOIN active_target t
      WHERE c.dest_path IS NOT NULL AND c.backup_status='done'
        AND (c.source_version<>a.source_version OR c.root<>t.root OR c.uuid<>t.uuid)
        AND (c.uuid='' OR t.uuid='' OR c.uuid=t.uuid)`).iterate()) retained.add(key(file));

  async function inspect(members, deleting = true) {
    const [row] = members;
    if (!row || !path.isAbsolute(row.dest_path) || row.dest_path.split(path.sep).includes('..')) throw new Error('not_backed_up');
    const file = path.resolve(row.dest_path);
    if (file === absolute || !isInside(absolute, file)) throw new Error('outside_backup_root');
    if (row.dest_volume_uuid && row.dest_volume_uuid !== uuid) throw new Error('uuid_mismatch');
    const canonical = path.join(real, path.relative(absolute, file));
    if (deleting) {
      if (retained.has(key(file)) || retained.has(key(canonical))) throw new Error('shared_file');
      if (originals.has(key(file)) || originals.has(key(canonical)) ||
          [...sources].some(dir => isInside(dir, key(canonical)) || isInside(dir, key(file)))) throw new Error('source_file');
    }
    // 只將檔案本身的 ENOENT 視為已遺失；磁碟離線不能清索引。
    const current = await fsp.lstat(absolute);
    if (current.dev !== stat.dev || current.ino !== stat.ino) throw new Error('target_changed');
    let entry;
    try {
      entry = await fsp.lstat(file);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      const parent = path.dirname(file);
      if (await fsp.realpath(parent) !== path.dirname(canonical) || (await fsp.stat(parent)).dev !== stat.dev) throw new Error('unsafe_parent');
      return { file, missing: true };
    }
    if (!entry.isFile() || entry.dev !== stat.dev || await fsp.realpath(file) !== canonical) throw new Error('unsafe_file');
    if (deleting && entry.nlink !== 1) throw new Error('shared_file');
    if (members.some(r => r.size != null && r.size !== entry.size)) throw new Error('file_changed');
    const hashes = new Set(members.map(r => r.sha256).filter(Boolean));
    if (hashes.size) {
      if (hashes.size !== 1 || !hashes.has(await sha256File(file))) throw new Error('file_changed');
      const after = await fsp.lstat(file);
      if (after.dev !== entry.dev || after.ino !== entry.ino || after.ctimeMs !== entry.ctimeMs ||
          await fsp.realpath(file) !== canonical) throw new Error('file_changed');
    }
    return { file, size: entry.size };
  }

  function forget(ids) {
    for (const id of ids) db.markMissing(id);
    db.removeDuplicateAssets(ids);
  }
  return { target, byId, inspect, forget };
}

async function clearBackupData(opts) {
  const { deleteFn, onEvent, signal, markPending = true } = opts;
  const { target, byId, inspect, forget } = await deletionPlan(opts);
  const { absolute: root, real, stat } = target;
  const groups = new Map();
  for (const row of byId.values()) {
    if (!groups.has(row.dest_path)) groups.set(row.dest_path, []);
    groups.get(row.dest_path).push(row);
  }
  const result = { total: groups.size, files: 0, bytes: 0, failed: 0, removedDirs: 0, root };
  const dirs = new Set();
  for (const rows of groups.values()) {
    if (signal?.aborted) break;
    try {
      if (rows.some(row => row.dest_volume_uuid && row.dest_volume_uuid !== target.uuid)) throw new Error('uuid_mismatch');
      const { file, missing, size } = await inspect(rows);
      if (signal?.aborted) break;
      if (!missing) {
        await deleteFn(file);
        result.files++;
        result.bytes += size;
        dirs.add(path.dirname(file));
      }
      if (markPending) forget(rows.map(row => row.id));
    } catch {
      result.failed++;
      continue;
    }
    if (result.files % 25 === 0) onEvent?.({ ...result, type: 'progress' });
  }
  for (let dir of [...dirs].sort((a, b) => b.length - a.length)) {
    while (!signal?.aborted && dir !== root && isInside(root, dir)) {
      try {
        if (await fsp.realpath(dir) !== path.join(real, path.relative(root, dir)) || (await fsp.lstat(dir)).dev !== stat.dev) break;
        await fsp.rmdir(dir); // 非空時由檔案系統拒絕
        result.removedDirs++;
        dir = path.dirname(dir);
      } catch { break; }
    }
  }
  result.cancelled = !!signal?.aborted;
  result.ok = !result.cancelled && !result.failed;
  onEvent?.({ type: 'done', ...result });
  return result;
}

module.exports = { clearBackupData, deletionPlan, isInside };
