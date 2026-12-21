'use strict';
// 備份作業（SPEC FR-3）：掃描結果 → 快速檢查 → SHA-256 比對 → 逐檔暫存改名 → 更新 index。
// 雙軌：下載 lane（iCloud 缺圖）與複製 lane 同時進行，下載完成就排進複製佇列（有背壓上限）。

const fsp = require('node:fs/promises');
const path = require('node:path');
const fsutil = require('./fsutil');
const volume = require('./volume');
const { sha256File } = require('./hash');
const { buildDestSegments, normalizeTemplate } = require('./rule');

class BackupError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

function emit(onEvent, payload) {
  if (typeof onEvent === 'function') onEvent(payload);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 雙軌備份。
 * @param {object} opts
 * @param {import('./indexdb').Index} opts.db
 * @param {object} opts.source index 內的 source 列
 * @param {Array} [opts.assets] 已可用的資產（本機原圖 / 資料夾掃描結果）
 * @param {Array} [opts.downloads] 需要先下載的項目（交給 downloadFn）
 * @param {(item:object)=>Promise<object|null>} [opts.downloadFn] 下載單項，成功回傳可備份資產（欄位同 assets）
 * @param {number} [opts.downloadConcurrency] 同時下載數（AppleScript 建議 1）
 * @param {number} [opts.queueLimit] 待複製佇列上限（背壓，避免一次下載爆量）
 * @param {number} [opts.pollMs] 佇列輪詢間隔
 */
async function runBackupLanes(opts) {
  const {
    db,
    source,
    downloadFn,
    root,
    expectedVolumeUuid = null,
    signal,
    onEvent,
    dryRun = false,
    downloadConcurrency = 1,
    queueLimit = 24,
    pollMs = 40,
  } = opts;
  const template = normalizeTemplate(opts.template);

  // 只處理「還沒備份」的項目：已備份檔案的巡檢交給「驗證備份」，
  // 不在每次備份時把上萬筆已完成的逐一 stat 確認（那是重掃，不是備份）。
  const collected = [...(opts.assets || []), ...(opts.downloads || [])];
  const donePaths =
    opts.onlyPending && db && typeof db.doneSourcePaths === 'function' ? db.doneSourcePaths(source.id) : null;
  const keepPending = (list) => (donePaths ? list.filter((a) => !donePaths.has(a.path)) : list);
  const assets = keepPending(opts.assets || []);
  const downloads = keepPending(opts.downloads || []);
  if (donePaths) {
    const pending = assets.length + downloads.length;
    emit(onEvent, {
      type: 'pending_only',
      total: collected.length,
      pending,
      skipped: collected.length - pending,
    });
  }

  // ensureTarget：由呼叫端提供（可先等外接碟上線）。有提供時「下載 lane 立刻開跑，複製 lane 才等碟」。
  const lazyTarget = typeof opts.ensureTarget === 'function';
  let target = lazyTarget ? null : await volume.checkTarget(root, expectedVolumeUuid);
  if (!lazyTarget && !target.ok) {
    emit(onEvent, { type: 'target_error', reason: target.reason, target });
    throw new BackupError(target.reason, `備份目標無法使用：${target.reason}`, target);
  }

  const totalCopy = assets.length + downloads.length;
  const totalDownload = downloads.length;
  const totalBytes =
    assets.reduce((sum, a) => sum + (a.size || 0), 0) + downloads.reduce((sum, d) => sum + (d.size || 0), 0);
  const checkSpace = (resolved) => {
    if (resolved && resolved.freeBytes !== null && resolved.freeBytes !== undefined && resolved.freeBytes < totalBytes) {
      emit(onEvent, { type: 'space_error', required: totalBytes, free: resolved.freeBytes });
      throw new BackupError('insufficient_space', '目標磁碟空間不足', { required: totalBytes, free: resolved.freeBytes });
    }
  };
  if (!lazyTarget) checkSpace(target);

  /** 取得（並快取）目標狀態；lazy 模式下會在此時才等外接碟。 */
  const resolveTarget = async () => {
    if (target) return target;
    target = await opts.ensureTarget();
    if (!target.ok) {
      emit(onEvent, { type: 'target_error', reason: target.reason, target });
      throw new BackupError(target.reason, `備份目標無法使用：${target.reason}`, target);
    }
    checkSpace(target);
    return target;
  };

  const runId = dryRun ? null : db.startRun(source.id, totalCopy);
  const counters = { copied: 0, skipped: 0, deduped: 0, failed: 0, bytesCopied: 0 };
  let copyDone = 0;
  let dlDone = 0;
  const startedAt = Date.now();
  let dlFailed = 0;
  let interrupted = false;
  let stop = false;

  const progress = () => {
    const elapsedSec = Math.max((Date.now() - startedAt) / 1000, 0.001);
    const rate = counters.bytesCopied / elapsedSec; // bytes/sec（只算實際複製量）
    const remainingBytes = Math.max(totalBytes - counters.bytesCopied, 0);
    const etaMs = rate > 1024 && remainingBytes > 0 ? Math.round((remainingBytes / rate) * 1000) : null;
    return {
      type: 'progress',
      copy: { done: copyDone, total: totalCopy, ...counters },
      download: { done: dlDone, total: totalDownload, failed: dlFailed },
      rateBytesPerSec: Math.round(rate),
      etaMs,
      elapsedMs: Date.now() - startedAt,
    };
  };
  emitProgress(onEvent, progress());

  // ---- 複製單筆（原本的逐檔流程）----
  const processAsset = async (asset) => {
    const meta = {
      date: asset.date,
      make: asset.make,
      model: asset.model,
      camera: asset.camera,
      lens: asset.lens,
      city: asset.city,
      kind: asset.kind,
      sourceLabel: source.label,
      filename: asset.filename,
    };
    const segments = buildDestSegments(template, meta);
    const destDir = path.join(root, ...segments);
    const expectedDest = path.join(destDir, asset.filename);

    try {
      const existing = db.findBySourcePath(source.id, asset.path);
      // 快速檢查：路徑 + size 相同即視為已備份
      // （Photos 資產的 source_path 是 photos://<uuid>，實體檔在 filePath／dest_path）
      if (
        existing &&
        existing.backup_status === 'done' &&
        existing.dest_path &&
        (await fsutil.existsWithSize(existing.dest_path, asset.size))
      ) {
        counters.skipped += 1;
        emit(onEvent, {
          type: 'skip',
          index: copyDone,
          total: totalCopy,
          asset: asset.path,
          dest: existing.dest_path,
          reason: 'already_done',
        });
        return 'ok';
      }

      if (dryRun) {
        emit(onEvent, {
          type: 'plan',
          index: copyDone,
          total: totalCopy,
          asset: asset.path,
          dest: expectedDest,
          dateSource: asset.dateSource,
          kind: asset.kind,
        });
        return 'ok';
      }

      const sourceFile = asset.filePath || asset.path; // Photos 資產的 path 是身分識別（photos://uuid）
      // 目標已存在同大小的檔案（換電腦或重建索引後）→ 直接視為已備份，避免複製成 (1)
      const twinDest = db.findDoneByDestPath(expectedDest);
      if (twinDest && (await fsutil.existsWithSize(expectedDest, asset.size))) {
        counters.skipped += 1;
        db.upsertAsset({
          source_id: source.id,
          source_path: asset.path,
          filename: asset.filename,
          size: asset.size,
          mtime: asset.mtimeMs,
          sha256: twinDest.sha256 || null,
          width: asset.width,
          height: asset.height,
          captured_at: asset.date,
          date_source: asset.dateSource,
          camera_make: asset.make,
          camera_model: asset.camera,
          kind: asset.kind,
          dest_path: expectedDest,
          dest_volume_uuid: target.info?.uuid || null,
          backup_status: 'done',
          favorite: false,
        });
        emit(onEvent, {
          type: 'skip',
          index: copyDone,
          total: totalCopy,
          asset: asset.path,
          dest: expectedDest,
          reason: 'already_on_target',
        });
        return 'ok';
      }

      const sha256 = await sha256File(sourceFile);
      const twin = db.findDoneBySha(sha256);
      let destPath;
      if (twin && twin.dest_path && (await fsutil.existsWithSize(twin.dest_path, asset.size))) {
        destPath = twin.dest_path;
        counters.deduped += 1;
        counters.skipped += 1;
        emit(onEvent, { type: 'dedupe', index: copyDone, total: totalCopy, asset: asset.path, dest: destPath });
      } else {
        const targetPath = await fsutil.uniqueTargetPath(destDir, asset.filename);
        const result = await fsutil.copyFileAtomic(sourceFile, targetPath, asset.size);
        destPath = result.path;
        counters.copied += 1;
        counters.bytesCopied += result.size;
      }

      db.upsertAsset({
        source_id: source.id,
        source_path: asset.path,
        filename: asset.filename,
        size: asset.size,
        mtime: asset.mtimeMs,
        sha256,
        width: asset.width,
        height: asset.height,
        captured_at: asset.date,
        date_source: asset.dateSource,
        camera_make: asset.make,
        camera_model: asset.camera,
        kind: asset.kind,
        dest_path: destPath,
        dest_volume_uuid: target.info?.uuid || null,
        backup_status: 'done',
        favorite: false,
      });

      emit(onEvent, {
        type: 'file',
        index: copyDone,
        total: totalCopy,
        copied: counters.copied,
        skipped: counters.skipped,
        failed: counters.failed,
        bytesCopied: counters.bytesCopied,
        totalBytes,
        asset: asset.path,
        dest: destPath,
      });
      return 'ok';
    } catch (err) {
      counters.failed += 1;
      if (asset.path) {
        try {
          const existing = db.findBySourcePath(source.id, asset.path);
          if (existing) db.setBackupStatus(existing.id, 'failed');
        } catch {
          /* ignore */
        }
      }
      emit(onEvent, { type: 'error', index: copyDone, total: totalCopy, asset: asset.path, error: String(err.message || err) });
      if (err.code === 'ENODEV' || err.code === 'ENOENT' || err.code === 'EIO') {
        return 'stop'; // 裝置消失/斷線：停下整個 job，已完成檔保留
      }
      return 'ok';
    }
  };

  // ---- 兩條佇列 ----
  // available：本機已有的資產；downloaded：缺圖下載完成、等著複製的。
  // 背壓只算「已下載待複製」的量，不能把整批本機資產算進去，否則下載 lane 會被卡到最後才開跑。
  const availableQueue = [...assets];
  const downloadedQueue = [];
  let downloadFinished = totalDownload === 0 || typeof downloadFn !== 'function';
  const downloadLane = (async () => {
    if (downloadFinished) return;
    let cursor = 0;
    const worker = async () => {
      while (cursor < downloads.length) {
        if (stop || signal?.aborted) break;
        const item = downloads[cursor];
        cursor += 1;
        // 背壓：只限制「已下載但還沒複製」的數量
        while (downloadedQueue.length >= queueLimit && !stop && !signal?.aborted) await sleep(pollMs);
        if (stop || signal?.aborted) break;
        try {
          const asset = await downloadFn(item);
          dlDone += 1;
          if (asset) {
            downloadedQueue.push(asset);
            emit(onEvent, { type: 'download', asset: asset.path, filename: asset.filename });
          } else {
            dlFailed += 1;
            emit(onEvent, { type: 'download_error', reason: 'failed' });
          }
        } catch (err) {
          dlDone += 1;
          dlFailed += 1;
          emit(onEvent, { type: 'download_error', reason: String((err && err.message) || err) });
        }
        emit(onEvent, progress());
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.max(1, downloadConcurrency) }, worker));
    } finally {
      downloadFinished = true;
    }
  })();

  // ---- 複製 lane（主迴圈）----
  while (!stop) {
    if (signal?.aborted) {
      interrupted = true;
      break;
    }
    // 剛下載好的優先處理，讓下載與複製真正交替進行
    let asset = null;
    if (downloadedQueue.length) asset = downloadedQueue.shift();
    else if (availableQueue.length) asset = availableQueue.shift();
    if (!asset) {
      if (downloadFinished) break;
      await sleep(pollMs);
      continue;
    }
    // 複製前才等目標（下載 lane 已經在跑，符合「下載先行、複製等碟」）
    await resolveTarget();
    copyDone += 1;
    const outcome = await processAsset(asset);
    emit(onEvent, progress());
    if (outcome === 'stop') {
      interrupted = true;
      break;
    }
  }
  if (interrupted) stop = true;
  await downloadLane.catch(() => {});

  const summary = {
    runId,
    total: totalCopy,
    copied: counters.copied,
    skipped: counters.skipped,
    deduped: counters.deduped,
    failed: counters.failed,
    downloaded: dlDone - dlFailed,
    downloadFailed: dlFailed,
    interrupted,
    bytesCopied: counters.bytesCopied,
    totalBytes,
  };
  if (runId !== null) {
    db.finishRun(runId, {
      copied: counters.copied,
      skipped: counters.skipped,
      failed: counters.failed,
      note: interrupted ? 'interrupted' : null,
    });
  }
  emit(onEvent, { type: 'done', summary });
  return summary;
}

function emitProgress(onEvent, payload) {
  emit(onEvent, payload);
}

/** 相容舊呼叫：全部資產都已可用（資料夾來源）。 */
async function runBackup(opts) {
  return runBackupLanes({ ...opts, downloads: opts.downloads || [] });
}

module.exports = { runBackup, runBackupLanes, BackupError };
