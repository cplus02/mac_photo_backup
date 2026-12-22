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
 * @param {(item:object)=>Promise<object|object[]|null>} [opts.downloadFn] [] 表示組件已涵蓋，null 表示失敗
 * @param {Array} [opts.scanErrors] 掃描失敗項目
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

  const lazyTarget = typeof opts.ensureTarget === 'function';
  let target = null;
  const validateTarget = (result) => {
    if (result.ok && expectedVolumeUuid && result.info?.uuid && result.info.uuid !== expectedVolumeUuid) {
      result = { ...result, ok: false, reason: 'uuid_mismatch', expectedUuid: expectedVolumeUuid };
    }
    if (!result.ok) {
      emit(onEvent, { type: 'target_error', reason: result.reason, target: result });
      throw new BackupError(result.reason, `備份目標無法使用：${result.reason}`, result);
    }
  };
  const activate = () => !dryRun && db.activateTarget(root, target?.info?.uuid || expectedVolumeUuid || undefined);
  // 尚未確認磁碟且沒有指定 UUID 時，不把上次已知的 UUID 改成空值。
  if (expectedVolumeUuid) activate();
  const scanErrors = opts.scanErrors?.length || 0;
  const pendingOnly = opts.onlyPending && !dryRun;
  // 預覽只規劃路徑，不啟動 Photos 匯出或把未下載的描述列算成失敗。
  const allAssets = dryRun ? [...(opts.assets || []), ...(opts.downloads || [])] : opts.assets || [];
  const allDownloads = dryRun ? [] : opts.downloads || [];
  const sourcePath = item => item.path || (item.uuid && 'photos://' + item.uuid);
  const pendingFilter = () => {
    const versions = pendingOnly && db.doneSourceVersions(source.id);
    return (item) => !versions || !db.isDoneVersion(versions.get(sourcePath(item)), item);
  };
  const pending = pendingFilter();
  let assets = allAssets.filter(pending);
  let downloads = allDownloads.filter(pending);
  const bytes = (list) => list.reduce((sum, item) => sum + (item.size || 0), 0);
  let totalCopy = assets.length + downloads.length + scanErrors;
  let totalBytes = bytes(assets) + bytes(downloads);
  const checkSpace = () => {
    if (target.freeBytes != null && target.freeBytes < totalBytes) {
      emit(onEvent, { type: 'space_error', required: totalBytes, free: target.freeBytes });
      throw new BackupError('insufficient_space', '目標磁碟空間不足', { required: totalBytes, free: target.freeBytes });
    }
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
      download: { done: dlDone, total: downloads.length, failed: dlFailed },
      rateBytesPerSec: Math.round(rate),
      etaMs,
      elapsedMs: Date.now() - startedAt,
    };
  };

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
      ...asset.archiveMeta,
    };
    const segments = buildDestSegments(template, meta);
    const destDir = path.join(root, ...segments);
    const expectedDest = path.join(destDir, asset.filename);

    try {
      const existing = db.findBySourcePath(source.id, asset.path);
      // 快速檢查必須是當前目標的同一來源版本。
      // （Photos 資產的 source_path 是 photos://<uuid>，實體檔在 filePath／dest_path）
      if (
        !dryRun && existing?.backup_status === 'done' && db.isDoneVersion(existing, asset) &&
        existing.dest_path &&
        (await fsutil.existsWithSize(existing.dest_path, asset.size))
      ) {
        counters.skipped += 1;
        emit(onEvent, {
          type: 'skip',
          index: copyDone + 1,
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
          index: copyDone + 1,
          total: totalCopy,
          asset: asset.path,
          dest: expectedDest,
          dateSource: asset.dateSource,
          kind: asset.kind,
        });
        return 'ok';
      }

      const sourceFile = asset.filePath || asset.path; // Photos 資產的 path 是身分識別（photos://uuid）
      // 重建索引可能沒算 hash，舊 hash 也可能失效。索引只用來找候選，實際比對檔案。
      const sha256 = await sha256File(sourceFile);
      const matchesSource = async (file) => {
        const st = await fsp.lstat(file).catch(err => {
          if (err.code !== 'ENOENT') throw err;
        });
        return st?.isFile() && st.size === asset.size && (await sha256File(file)) === sha256;
      };
      // 重建後的舊索引未必有卷宗 UUID；仍可直接核對當前目標內的同名檔。
      if (path.resolve(sourceFile) !== expectedDest && await matchesSource(expectedDest)) {
        counters.skipped += 1;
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
          dest_path: expectedDest,
          dest_volume_uuid: target.info?.uuid || null,
          backup_status: 'done',
          favorite: false,
        });
        emit(onEvent, {
          type: 'skip',
          index: copyDone + 1,
          total: totalCopy,
          asset: asset.path,
          dest: expectedDest,
          reason: 'already_on_target',
        });
        return 'ok';
      }

      const twin = db.findDoneBySha(sha256);
      let destPath;
      if (twin?.dest_path && twin.dest_path !== expectedDest && (await matchesSource(twin.dest_path))) {
        destPath = twin.dest_path;
        counters.deduped += 1;
        counters.skipped += 1;
        emit(onEvent, { type: 'dedupe', index: copyDone + 1, total: totalCopy, asset: asset.path, dest: destPath });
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
        index: copyDone + 1,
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
      if (!dryRun && asset.path) {
        try {
          const existing = db.findBySourcePath(source.id, asset.path);
          if (existing) db.setBackupStatus(existing.id, 'failed');
          else db.upsertAsset({
            source_id: source.id, source_path: asset.path, filename: asset.filename, kind: asset.kind,
            size: asset.size, mtime: asset.mtimeMs, captured_at: asset.date, date_source: asset.dateSource,
            camera_make: asset.make, camera_model: asset.camera, width: asset.width, height: asset.height,
            backup_status: 'failed',
          });
        } catch {
          /* ignore */
        }
      }
      emit(onEvent, { type: 'error', index: copyDone + 1, total: totalCopy, asset: asset.path, error: String(err.message || err) });
      if (err.code === 'ENODEV' || err.code === 'ENOENT' || err.code === 'EIO' || err.code === 'ENOSPC') {
        return 'stop'; // 裝置消失/斷線：停下整個 job，已完成檔保留
      }
      return 'failed';
    }
  };

  // 背壓只計下載中的預留位置和已匯出檔案，不包含本機資產。
  const downloadedQueue = [];
  const exportedPairs = new Map();
  const releases = new Set(allAssets.filter(a => a.release));
  const release = async (asset) => {
    if (releases.delete(asset)) await asset.release();
  };
  const failures = [];
  let cursor = 0;
  let inFlight = 0;
  let workerError;
  const worker = async () => {
    try {
      while (!stop && !signal?.aborted) {
        if (cursor >= downloads.length && target) break;
        if (cursor >= downloads.length || downloadedQueue.length + inFlight >= Math.max(1, queueLimit)) {
          await sleep(pollMs);
          continue;
        }
        const item = downloads[cursor++];
        let result, error;
        inFlight++;
        try {
          result = await downloadFn(item);
        } catch (err) {
          error = err;
        } finally {
          inFlight--;
        }
        dlDone++;
        if (result) {
          const batch = Array.isArray(result) ? result : [result];
          totalCopy += batch.length - 1;
          totalBytes += bytes(batch) - (item.size || 0);
          for (const asset of batch) {
            if (asset.release) releases.add(asset);
            if (asset.synthetic && asset.photoPath) exportedPairs.set(asset.path, asset);
            downloadedQueue.push(asset);
          }
          for (const asset of batch) emit(onEvent, { type: 'download', asset: asset.path, filename: asset.filename });
        } else {
          dlFailed++;
          failures.push(item);
          if (error?.code === 'ENOSPC') stop = true;
          emit(onEvent, { type: 'download_error', asset: item.path, reason: String(error?.message || error || 'failed') });
        }
        emit(onEvent, progress());
      }
    } catch (err) {
      workerError = err;
      stop = true;
    }
  };

  let targetConfirmed = false;
  let workers = [];
  const startDownloads = () => {
    emit(onEvent, progress());
    if (allDownloads.length) workers = Array.from({ length: Math.max(1, downloadConcurrency) }, worker);
  };
  let completed = false;
  try {
    if (lazyTarget) startDownloads();
    if (!signal?.aborted) {
      target = lazyTarget ? await opts.ensureTarget() : await volume.checkTarget(root, expectedVolumeUuid);
      if (!signal?.aborted) {
        validateTarget(target);
        // 等碟前只能用上次的投影。若實際卷宗不同，補回先前略過的來源。
        if (activate() && pendingOnly) {
          const keep = pendingFilter();
          const next = allAssets.filter(keep);
          const started = downloads.slice(0, cursor);
          const claimed = new Set(started);
          const planned = started.concat(allDownloads.filter(item => !claimed.has(item) && keep(item)));
          totalCopy += next.length + planned.length - assets.length - downloads.length;
          totalBytes += bytes(next) + bytes(planned) - bytes(assets) - bytes(downloads);
          assets = next;
          downloads = planned;
        }
        targetConfirmed = true;
        checkSpace();
        if (!lazyTarget) startDownloads();
      }
    }
    if (pendingOnly) {
      const total = allAssets.length + allDownloads.length;
      const count = assets.length + downloads.length;
      emit(onEvent, { type: 'pending_only', total, pending: count, skipped: total - count });
    }
    let local = 0;
    while (!stop && !signal?.aborted) {
      if (!downloadedQueue.length && local >= assets.length) {
        if (dlDone === downloads.length) break;
        await sleep(pollMs);
        continue;
      }
      const asset = downloadedQueue.length ? downloadedQueue.shift() : assets[local++];
      try {
        const outcome = await processAsset(asset);
        copyDone++; // 每次複製處理結束計一次，包含失敗；未開始的取消項目不計。
        if (outcome === 'stop') stop = true;
      } finally {
        await release(asset);
      }
      emit(onEvent, progress());
    }
    completed = !stop && !signal?.aborted;
  } finally {
    stop = true;
    await Promise.all(workers);
    interrupted = !completed || !!workerError;
    try {
      const cleaned = await Promise.allSettled(Array.from(releases, release));
      const rejected = cleaned.find(r => r.status === 'rejected');
      if (!dryRun && targetConfirmed) {
        // 匯出時才出現的 MOV 不在 main 的原始掃描清單。等兩條 lane 都結束再關聯。
        for (const [videoPath, asset] of exportedPairs) {
          const photo = db.findBySourcePath(source.id, asset.photoPath);
          if (!photo) continue;
          // 照片寫完就取消時仍保留影片身分，否則下次掃描只看得到已完成的照片。
          const video = db.findBySourcePath(source.id, videoPath) || db.registerAsset({
            source_id: source.id, source_path: videoPath, filename: asset.filename, kind: asset.kind,
            size: asset.size, captured_at: asset.date, date_source: asset.dateSource,
            camera_make: asset.make, camera_model: asset.camera,
          });
          if (video.linked_to !== photo.id) db.setLinkedTo(video.id, photo.id);
        }
        for (const item of failures) {
          const key = sourcePath(item);
          if (!key) continue;
          const existing = db.findBySourcePath(source.id, key);
          if (existing?.backup_status === 'done' && db.isDoneVersion(existing, item)) continue;
          db.upsertAsset({ source_id: source.id, source_path: key, filename: item.filename || path.basename(key),
            kind: item.kind, size: item.size, mtime: item.mtimeMs, captured_at: item.date,
            date_source: item.dateSource, width: item.width, height: item.height,
            camera_make: item.make, camera_model: item.camera, backup_status: 'failed' });
        }
      }
      if (workerError) throw workerError;
      if (rejected) throw rejected.reason;
    } catch (err) {
      interrupted = true;
      throw err;
    } finally {
      if (runId !== null) db.finishRun(runId, {
        total: totalCopy, copied: counters.copied, skipped: counters.skipped,
        failed: counters.failed + dlFailed + scanErrors, note: interrupted ? 'interrupted' : null,
      });
    }
  }
  const summary = {
    runId, total: totalCopy, ...counters, downloaded: dlDone - dlFailed, downloadTotal: downloads.length,
    downloadFailed: dlFailed, scanErrors, totalFailed: counters.failed + dlFailed + scanErrors,
    interrupted, totalBytes,
  };
  emit(onEvent, { type: 'done', summary });
  return summary;
}

/** 相容舊呼叫：全部資產都已可用（資料夾來源）。 */
async function runBackup(opts) {
  return runBackupLanes({ ...opts, downloads: opts.downloads || [] });
}

module.exports = { runBackup, runBackupLanes, BackupError };
