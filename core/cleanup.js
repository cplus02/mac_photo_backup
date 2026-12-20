'use strict';
// 危險操作：清除備份檔案與重置資料庫。
// 原則：只動「index 記錄為已備份、且路徑在備份根目錄內」的檔案；根目錄本身永不刪除。

const fsp = require('node:fs/promises');
const path = require('node:path');

function isInside(parent, child) {
  const p = parent.endsWith('/') ? parent : parent + '/';
  return child === parent || child.startsWith(p);
}

/**
 * 清除備份檔案。
 * @param {object} opts
 * @param {object} opts.db index
 * @param {string} opts.root 備份根目錄
 * @param {(file:string)=>Promise<void>} opts.deleteFn 實際刪除方式（垃圾桶或永久刪除）
 * @param {(e:object)=>void} [opts.onEvent]
 * @param {AbortSignal} [opts.signal]
 * @param {boolean} [opts.markPending=true] 刪除後是否把 asset 改回待備份
 */
async function clearBackupData(opts) {
  const { db, root, deleteFn, onEvent, signal, markPending = true } = opts;
  const rootAbs = path.resolve(root || '');
  if (!rootAbs) throw new Error('沒有設定備份目標');
  const rows = db.listDone();

  // 同一個備份檔可能被多筆資產共用（dedupe），只刪一次
  const byDest = new Map();
  for (const row of rows) {
    if (!row.dest_path) continue;
    const dest = path.resolve(row.dest_path);
    if (!isInside(rootAbs, dest)) continue; // 只處理備份根目錄內的檔案
    if (!byDest.has(dest)) byDest.set(dest, []);
    byDest.get(dest).push(row.id);
  }

  let files = 0;
  let bytes = 0;
  let failed = 0;
  const dirs = new Set();

  for (const [dest, ids] of byDest) {
    if (signal && signal.aborted) break;
    let size = 0;
    try {
      const st = await fsp.stat(dest);
      size = st.size;
    } catch {
      /* 檔案已不存在，仍要清掉記錄 */
    }
    try {
      await deleteFn(dest);
      files += 1;
      bytes += size;
    } catch (err) {
      if ((err && err.code) !== 'ENOENT') {
        failed += 1;
        continue;
      }
    }
    if (markPending) {
      for (const id of ids) db.markMissing(id);
    }
    dirs.add(path.dirname(dest));
    if (onEvent && files % 25 === 0) onEvent({ type: 'progress', files, total: byDest.size, bytes, failed });
  }

  // 由深到淺移除空目錄（根目錄本身不刪）
  let removedDirs = 0;
  const sorted = Array.from(dirs).sort((a, b) => b.length - a.length);
  for (const dir of sorted) {
    let current = dir;
    while (current !== rootAbs && isInside(rootAbs, current)) {
      try {
        const entries = await fsp.readdir(current);
        if (entries.length) break;
        await fsp.rmdir(current);
        removedDirs += 1;
        current = path.dirname(current);
      } catch {
        break;
      }
    }
  }

  const result = { total: byDest.size, files, bytes, failed, removedDirs, root: rootAbs };
  if (onEvent) onEvent({ type: 'done', ...result });
  return result;
}

module.exports = { clearBackupData, isInside };
