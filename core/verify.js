'use strict';
// 驗證備份：index 說「已備份」，但目標檔案被手動刪除／改動時要把狀態改回待備份。
const fsp = require('node:fs/promises');

/**
 * @param {{db:object, onEvent?:Function, signal?:AbortSignal, concurrency?:number}} opts
 * @returns {Promise<{total:number, checked:number, missing:number, sizeMismatch:number}>}
 */
async function verifyBackup(opts) {
  const { db, onEvent, signal, concurrency = 8 } = opts;
  const rows = db.listDone();
  const queue = rows.slice();
  const total = rows.length;
  let checked = 0;
  let missing = 0;
  let sizeMismatch = 0;

  const worker = async () => {
    while (queue.length) {
      if (signal && signal.aborted) return;
      const row = queue.shift();
      let gone = false;
      try {
        const st = await fsp.stat(row.dest_path);
        if (!st.isFile()) gone = true;
        else if (row.size && st.size !== row.size) {
          gone = true;
          sizeMismatch += 1;
        }
      } catch {
        gone = true;
      }
      checked += 1;
      if (gone) {
        missing += 1;
        db.markMissing(row.id);
      }
      if (onEvent && checked % 50 === 0) onEvent({ type: 'progress', checked, total, missing });
    }
  };

  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, 16)) }, worker));
  const result = { total, checked, missing, sizeMismatch, aborted: Boolean(signal && signal.aborted) };
  if (onEvent) onEvent({ type: 'done', ...result });
  return result;
}

module.exports = { verifyBackup };
