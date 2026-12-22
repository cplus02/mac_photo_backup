'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

const disconnected = new Set(['EIO', 'ENODEV', 'ENXIO', 'ESTALE', 'ENOTCONN', 'ETIMEDOUT', 'ENETDOWN', 'EHOSTUNREACH']);
function classify(error) {
  if (disconnected.has(error.code)) return 'offline';
  if (error.code === 'EACCES' || error.code === 'EPERM') return 'permissionDenied';
  return 'unknown';
}

async function inspect(row, mode, signal) {
  const st = await fsp.stat(row.dest_path);
  if (!st.isFile()) return 'unknown';
  if (row.size && st.size !== row.size) return 'sizeMismatch';
  if (mode !== 'full') return null;
  if (!/^[a-f0-9]{64}$/i.test(row.sha256)) return 'noBaseline';
  // core/hash.js 的 sha256File 無法中途取消；大影片需在取消或斷線時關閉串流。
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(row.dest_path, { signal })) hash.update(chunk);
  return hash.digest('hex') === row.sha256.toLowerCase() ? null : 'hashMismatch';
}

/**
 * @param {{db:object, onEvent?:Function, signal?:AbortSignal, concurrency?:number, root?:string, mode?:'quick'|'full'}} opts
 * root：只驗指定根目錄；未指定時維持舊版跨碟行為，無法確認根目錄是否仍在線。
 * missing 為相容舊介面的待重備總數，只有 missingFiles 是檔案不存在。
 */
async function verifyBackup(opts) {
  const { db, onEvent, signal, concurrency = 8, root = null, mode = 'quick' } = opts;
  const all = db.listDone();
  const base = root && (root.endsWith(path.sep) ? root : root + path.sep);
  const rows = base ? all.filter(row => row.dest_path?.startsWith(base)) : all;
  const result = {
    mode, total: rows.length, skipped: all.length - rows.length, checked: 0,
    missing: 0, missingFiles: 0, sizeMismatch: 0, hashMismatch: 0,
    noBaseline: 0, permissionDenied: 0, unknown: 0, offline: false, aborted: false,
  };
  const stop = new AbortController();
  const cancel = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  let initial;
  async function checkRoot() {
    if (!root) return true;
    try {
      const current = await fsp.stat(root);
      initial ??= current;
      if (current.isDirectory() && current.dev === initial.dev && current.ino === initial.ino) return true;
      result.offline = true;
    } catch (error) {
      if (cancel.aborted) return false;
      const reason = classify(error);
      if (error.code === 'ENOENT' || reason === 'offline') result.offline = true;
      else result[reason]++;
    }
    stop.abort();
    return false;
  }

  let next = 0;
  const worker = async () => {
    while (!cancel.aborted && next < rows.length) {
      const row = rows[next++];
      let reason;
      try {
        reason = await inspect(row, mode, cancel);
      } catch (error) {
        reason = error.code === 'ENOENT' ? 'missingFiles' : classify(error);
      }
      if (cancel.aborted) return;
      if (reason === 'offline') {
        result.offline = true;
        stop.abort();
      } else if (reason) {
        if (['missingFiles', 'sizeMismatch', 'hashMismatch'].includes(reason)) {
          // 拔碟也會回 ENOENT；每次改索引前確認根目錄仍是同一個。
          if (!await checkRoot() || cancel.aborted) return;
          db.markMissing(row.id);
          result.missing++;
        }
        result[reason]++;
      }
      result.checked++;
      if (result.checked % 50 === 0) onEvent?.({ type: 'progress', ...result });
    }
  };

  if (rows.length && !cancel.aborted && await checkRoot()) {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, 16)) }, worker));
  }
  result.aborted = Boolean(signal?.aborted);
  onEvent?.({ type: 'done', ...result });
  return result;
}

module.exports = { verifyBackup };
