'use strict';
// 從「備份目標」重建索引：換電腦、索引遺失時仍能對上既有備份檔。
const path = require('node:path');
const { scanFolder, describeFile } = require('./scanner');
const { kindOf } = require('./kind');
const { sha256File } = require('./hash');

/**
 * 掃描備份目標，把既有檔案登記成「已備份」資產。
 * @param {{db:object, root:string, computeHash?:boolean, signal?:AbortSignal, onEvent?:Function, onError?:Function, hashFn?:Function}} opts
 */
async function rebuildFromTarget(opts) {
  const { db, root, computeHash = true, readMeta = true, signal, onEvent, onError, hashFn = sha256File } = opts;
  let scanFailed = 0;
  const files = await scanFolder(root, { signal, onError(issue) {
    scanFailed += 1;
    onError?.(issue);
  } });
  // total 只計掃描到的檔案；失敗的子目錄算一次，內含檔案數未知。
  const result = { total: files.length, done: 0, hashed: 0, failed: scanFailed, scanFailed, sourceId: null };
  if (signal?.aborted) return { ...result, aborted: true };
  const source = db.upsertSource({ kind: 'rebuild', path: root });
  result.sourceId = source.id;
  const progress = () => onEvent?.({ type: 'progress', ...result });
  for (const file of files) {
    if (signal && signal.aborted) break;
    let sha = null;
    if (computeHash) {
      try {
        sha = await hashFn(file.path);
        if (signal?.aborted) break;
        result.hashed += 1;
      } catch (error) {
        if (signal?.aborted) break;
        result.failed += 1;
        onError?.({ operation: 'hash', path: file.path, code: error.code, message: error.message, fatal: false });
        progress();
        continue;
      }
    }
    // 讀 EXIF／檔名日期，重建後才會有年份、機種、尺寸（不然樹狀側欄只有 UNKNOWN）
    const meta = readMeta ? await describeFile(file, { sourceLabel: '備份目標' }) : null;
    if (signal?.aborted) break;
    db.upsertAsset({
      source_id: source.id,
      source_path: file.path,
      filename: file.filename,
      size: file.size,
      mtime: file.mtimeMs,
      sha256: sha,
      width: meta ? meta.width : null,
      height: meta ? meta.height : null,
      captured_at: meta ? meta.date : null,
      date_source: meta ? meta.dateSource : null,
      camera_make: meta ? meta.make : null,
      camera_model: meta ? meta.camera : null,
      kind: meta ? meta.kind : kindOf(file.filename),
      dest_path: file.path,
      backup_status: 'done',
    });
    result.done += 1;
    progress();
  }
  return { ...result, aborted: !!signal?.aborted };
}

module.exports = { rebuildFromTarget };
