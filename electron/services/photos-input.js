'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const photos = require('../../core/photos');
const { exportWithRetry } = require('../../core/applescript');
const { VIDEO_EXT } = require('../../core/kind');

function descriptor(asset, label, photoPath = null) {
  const { uuid, filename, date, dateSource, make, model, camera, width, height, kind } = asset;
  return {
    uuid, path: photoPath ? photoPath + '#video' : 'photos://' + uuid, photoPath,
    relPath: filename, filename, ext: path.extname(filename).toLowerCase(),
    date, dateSource, make, model, camera, lens: null, width, height, kind,
    sourceLabel: label, size: asset.size || 0,
  };
}

// 只用於目錄規則；影片的索引資料與實際檔名仍取自影片本身。
function liveArchiveMeta({ date, make, model, camera, filename }) {
  return { date, make, model, camera, filename, kind: 'live' };
}

const stem = name => path.parse(name).name.toLowerCase();
const videoKey = video => `${video.size}:${video.filename.toLowerCase()}`;

function isLivePair(photo, video) {
  return /\.(heic|jpe?g)$/i.test(photo) && /\.mov$/i.test(video) && stem(photo) === stem(video);
}

function syntheticVideo(item, filename, size, nativeLive = false) {
  return { ...item, path: item.path + (nativeLive ? '#paired' : '#video'), nativeLive, photoPath: item.path, kind: 'video',
    archiveMeta: liveArchiveMeta(item), filename, relPath: filename, ext: '.mov',
    width: null, height: null, size, synthetic: true };
}

async function collectPhotosInput(source, {
  db, signal, onEvent = () => {}, downloadMissing = true, includeVideos = true,
} = {}) {
  const lib = await photos.findLibrary(source.path);
  if (!lib.exists) throw new Error('找不到 Photos 圖庫（可能需要全磁碟存取權限）');
  const list = photos.listLibraryCandidates(lib.path);
  const sourceId = source.id;
  onEvent({ type: 'library', sourceId, total: list.length });
  const available = [], downloads = [], entries = [], staleLivePhotos = [], nativeVideos = [];
  // 舊索引可能把同名但異日的獨立影片記成 #video。只在檔名、大小能唯一對上時採信其日期。
  const knownVideos = new Map(), independentDates = new Map();
  if (db && includeVideos) {
    const rows = db.db.prepare(`SELECT source_path, filename, size, backup_status FROM assets
      WHERE source_id=? AND kind='video' AND source_path LIKE 'photos://%#video'`).iterate(sourceId);
    for (const row of rows) knownVideos.set(row.source_path, row);
  }
  if (knownVideos.size) {
    for (const asset of list) {
      if (asset.kind !== 'video' || !asset.size || asset.size < 0) continue;
      const key = videoKey(asset);
      independentDates.set(key, independentDates.has(key) ? null : asset.date);
    }
  }
  let skipped = 0;
  for (const asset of list) {
    if (!includeVideos && asset.kind === 'video') continue;
    const item = descriptor(asset, source.label);
    if (!includeVideos) item.skipCompanion = true;
    entries.push({ item, file: asset.originalPath });
    if (asset.nativeLive) {
      // 原生配對影片和照片共用 UUID，不能沿用舊 #video（可能是同名的獨立影片）。
      // 內部資源包含多種解析度，不能用預覽大小判斷已備份的原始 MOV 版本。
      const video = syntheticVideo(item, path.parse(item.filename).name + '.MOV', 0, true);
      nativeVideos.push(video);
      if (includeVideos) {
        item.companion = video;
        entries.push({ item: video, file: null });
      }
      continue;
    }
    const known = knownVideos.get(item.path + '#video');
    const independentDate = known && independentDates.get(videoKey(known));
    const dateConflict = independentDate && item.date && independentDate !== item.date;
    const restoreCompanion = asset.livePhotoHint ?? !dateConflict;
    if (known && !asset.liveVideo && item.kind === 'photo' && restoreCompanion && isLivePair(item.filename, known.filename)) {
      item.kind = 'live';
      const video = syntheticVideo(item, known.filename, known.size);
      item.companion = video;
      entries.push({ item: video, file: null });
    } else if (asset.liveVideo && includeVideos) {
      const video = descriptor(asset.liveVideo, source.label, item.path);
      video.archiveMeta = liveArchiveMeta(item);
      item.companion = video;
      entries.push({ item: video, file: asset.liveVideo.originalPath });
    } else if (known?.backup_status === 'failed' && item.kind === 'photo' && !restoreCompanion) {
      // 重試會濾掉已完成的主圖，需另保留此次確認為靜態照片的判定。
      staleLivePhotos.push(item.path);
    }
  }
  const pairedVideos = entries.reduce((n, { item }) => item.photoPath ? n + 1 : n, 0);
  for (let i = 0; i < entries.length && !signal?.aborted; i += 64) {
    const batch = entries.slice(i, i + 64);
    const stats = await Promise.all(batch.map(({ file }) => file && fs.stat(file).catch(() => null)));
    batch.forEach(({ item, file }, j) => {
      const st = stats[j];
      if (st?.isFile()) {
        available.push({ ...item, filePath: file, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
      } else if (downloadMissing) downloads.push(item);
      else skipped++;
    });
    onEvent({ type: 'collecting', sourceId, done: i + batch.length, total: entries.length, pairedVideos,
      available: available.length, missing: downloads.length });
  }
  const missing = new Set(downloads.map(item => item.path));
  for (const item of downloads) {
    if (item.companion && !missing.has(item.companion.path)) delete item.companion;
  }
  onEvent({ type: 'library', sourceId, total: list.length, available: available.length, missing: downloads.length, skipped });
  return { available, downloads, staleLivePhotos, nativeVideos };
}

async function assetFromDownload(item, filePath, stat) {
  const st = stat || await fs.stat(filePath);
  const { companion, skipCompanion, ...asset } = item;
  return { ...asset, filePath, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
}

async function checkSpace(dir, bytes) {
  const { bavail, bsize } = await fs.statfs(dir);
  if (bavail * bsize < Math.max(1, bytes)) throw Object.assign(new Error('暫存空間不足'), { code: 'ENOSPC' });
}

const remove = dir => fs.rm(dir, { recursive: true, force: true });

// 同批匯出的兩個檔案可各自釋放，最後一筆再清除 sidecar 等剩餘檔。
async function stagedAssets(dir, pairs) {
  let remaining = pairs.length;
  return Promise.all(pairs.map(async ([item, file]) => {
    const asset = await assetFromDownload(item, file.path, file);
    let released;
    asset.release = () => released ||= fs.rm(file.path, { force: true }).then(() => {
      if (--remaining === 0) return remove(dir);
    });
    return asset;
  }));
}

/** 一次備份一個工作區；run 必須等待下載與複製兩條 lane 完成，下載並行數固定 1。 */
async function withPhotosDownloads({ pictures, sourceId, includeVideos = true, donePaths = new Set(),
  onEvent = () => {}, downloadErrors = new Map(), exec }, run) {
  // SPEC:60：Photos 直接匯出到 Application Support 可能靜默失敗。
  const root = path.join(pictures, '.photo-backup-staging');
  await fs.mkdir(root, { recursive: true });
  const work = await fs.mkdtemp(path.join(root, 'job-'));
  const delivered = new Set();
  async function downloadFn(item) {
    if (item.filePath) return item;
    if (delivered.has(item.path) || donePaths.has(item.path)) return [];
    const uuid = item.uuid;
    const emit = (type, details) => onEvent({ type, sourceId, uuid, ...details });
    const fail = error => {
      downloadErrors.set(error, (downloadErrors.get(error) || 0) + 1);
      emit('download_error', { error });
      return null;
    };
    let destDir;
    let handedOff = false;
    try {
      const bytes = (item.size || 0) + (item.companion?.size || 0);
      await checkSpace(work, bytes);
      destDir = await fs.mkdtemp(path.join(work, 'export-'));
      const res = await exportWithRetry({ uuid, destDir, exec, allFiles: true,
        onRetry: async ({ attempt, of, error }) => {
          emit('download_retry', { attempt, of, error });
          await remove(destDir);
        },
      });
      if (!res.ok && /\bENOSPC\b/.test(res.error)) throw Object.assign(new Error(res.error), { code: 'ENOSPC' });
      if (!res.ok) return fail(res.error || 'unknown');
      const candidates = res.files.filter(f => VIDEO_EXT.has(path.extname(f.name).toLowerCase()) === (item.kind === 'video'));
      // 每個匯出目錄只含一個 UUID。原生配對只認這次匯出的唯一非空 MOV，
      // 不跨資產猜檔名（Photos 可能把照片與影片分別改名）。
      const movies = res.files.filter(f => /\.mov$/i.test(f.name));
      const nativeMovie = movies.length === 1 && movies[0].size > 0 ? movies[0] : null;
      const primary = item.nativeLive ? nativeMovie :
        candidates.find(f => f.name.toLowerCase() === item.filename.toLowerCase()) ||
        (!item.synthetic && candidates.length === 1 ? candidates[0] : null);
      if (!primary) return fail('exported-file-mismatch');
      const pairs = [[item, primary]];
      const videoPath = item.companion?.path || item.path + '#video';
      const mov = item.companion?.nativeLive ? nativeMovie : res.files.find(f => isLivePair(primary.name, f.name) &&
        (!item.companion || stem(f.name) === stem(item.companion.filename)));
      if (includeVideos && !item.skipCompanion && mov &&
          // 舊式合成影片仍需靠主圖匯出；原生配對另有自己的補檔項目。
          (!item.companion || (item.companion.synthetic && !item.companion.nativeLive) || !donePaths.has(videoPath)) &&
          !delivered.has(videoPath) &&
          (item.kind !== 'live' || item.companion)) {
        // 未宣告配對的舊圖庫只接受同次匯出的同名 MOV。
        const video = item.companion || syntheticVideo(item, mov.name, mov.size);
        pairs[0][0] = { ...item, kind: 'live' };
        pairs.push([video, mov]);
      }
      const assets = await stagedAssets(destDir, pairs);
      for (const asset of assets) {
        emit('download', { uuid: asset.uuid, file: asset.filePath });
        delivered.add(asset.path);
      }
      handedOff = true;
      return assets.length === 1 ? assets[0] : assets;
    } catch (err) {
      fail(err.code || err.message);
      if (err.code === 'ENOSPC') throw err;
      return null;
    } finally {
      if (destDir && !handedOff) await remove(destDir);
    }
  }
  try {
    return await run(downloadFn);
  } finally {
    await remove(work);
  }
}

module.exports = { collectPhotosInput, assetFromDownload, withPhotosDownloads };
