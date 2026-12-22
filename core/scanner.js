'use strict';
const fsp = require('node:fs/promises');
const { setImmediate: yieldLoop } = require('node:timers/promises');

// 索引列缺 lens、GPS 等欄位，只重用同一 Index 實例曾完整解析的 EXIF。
const exifByIndex = new WeakMap();
const path = require('node:path');
const { isSupported, kindOf, livePairs } = require('./kind');
const { readExifFromFile } = require('./exif');
const { resolveCaptureDate } = require('./dates');

const EXIF_SKIP_EXT = new Set(['.mov', '.mp4', '.m4v', '.avi', '.mkv', '.3gp', '.heic', '.heif', '.png', '.gif', '.webp', '.bmp']);

function cameraLabel(make, model) {
  const mk = (make || '').trim();
  const md = (model || '').trim();
  if (!md) return mk || null;
  if (!mk) return md;
  return md.toLowerCase().startsWith(mk.toLowerCase()) ? md : `${mk} ${md}`;
}

/** 遞迴列出資料夾內支援的媒體檔（略過隱藏檔與忽略路徑）。 */
async function scanFolder(root, { ignore = [], onProgress, onError, signal } = {}) {
  const out = [];
  const ignoreList = ignore.filter(Boolean);

  const walk = async (dir) => {
    if (signal?.aborted) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (signal?.aborted) return;
      const fatal = dir === root;
      onError?.({ operation: 'readdir', path: dir, code: error.code, message: error.message, fatal });
      if (fatal) throw error;
      return;
    }
    for (const entry of entries) {
      if (signal?.aborted) return;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (ignoreList.some((ig) => full === ig || full.startsWith(`${ig}/`))) continue;
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && isSupported(entry.name)) {
        let st;
        try {
          st = await fsp.stat(full);
        } catch (error) {
          if (signal?.aborted) return;
          onError?.({ operation: 'stat', path: full, code: error.code, message: error.message, fatal: false });
          continue;
        }
        if (signal?.aborted) return;
        out.push({
          path: full,
          relPath: path.relative(root, full),
          filename: entry.name,
          ext: path.extname(entry.name).toLowerCase(),
          size: st.size,
          mtimeMs: Math.round(st.mtimeMs),
        });
        if (onProgress && out.length % 200 === 0) onProgress({ scanned: out.length, current: full });
      }
    }
  };

  await walk(root);
  return out;
}

/** 讀單檔 metadata（EXIF、日期來源、種類）。 */
async function describeFile(file, { sourceLabel = null, dbDate = null, previous, next } = {}) {
  const ext = file.ext || path.extname(file.filename || file.path).toLowerCase();
  let exif = null;
  if (!EXIF_SKIP_EXT.has(ext)) {
    const hit = previous?.get(file.path);
    exif = hit && hit.size === file.size && hit.mtimeMs === file.mtimeMs
      ? hit.exif : readExifFromFile(file.path);
    // null 也可能是暫時性讀取失敗，下次必須重試。
    if (exif && next) next.set(file.path, { size: file.size, mtimeMs: file.mtimeMs, exif });
  }
  const { date, source } = resolveCaptureDate({
    dbDate,
    exifDate: exif?.dateTimeOriginal || exif?.dateTimeDigitized || exif?.dateTime,
    basename: path.basename(file.filename || file.path, ext),
    mtimeMs: file.mtimeMs,
  });
  return {
    date,
    dateSource: source,
    make: exif?.make || null,
    model: exif?.model || null,
    camera: cameraLabel(exif?.make, exif?.model),
    lens: exif?.lens || null,
    width: exif?.width ?? null,
    height: exif?.height ?? null,
    gps: exif?.gps ? { ...exif.gps } : null,
    kind: kindOf(file.filename || file.path),
    filename: path.basename(file.filename || file.path),
    ext: ext.replace(/^\./, ''),
    sourceLabel,
  };
}

/** 掃描 + metadata，回傳可寫入 index 的資產描述。 */
async function scanWithMeta(root, options = {}) {
  const files = await scanFolder(root, options);
  if (options.signal?.aborted) return [];
  const live = livePairs(files.map((f) => f.relPath));
  const assets = [];
  const { db, sourceId } = options;
  let sources, previous, next;
  if (db && sourceId != null) {
    sources = exifByIndex.get(db) || new Map();
    exifByIndex.set(db, sources);
    previous = sources.get(sourceId);
    next = new Map();
  }
  let deadline = performance.now() + 8;
  for (const file of files) {
    if (assets.length && (assets.length % 256 === 0 || performance.now() >= deadline)) {
      await yieldLoop();
      deadline = performance.now() + 8;
    }
    if (options.signal?.aborted) break;
    const dirKey = path.join(path.dirname(file.relPath), path.parse(file.relPath).name).toLowerCase();
    const meta = await describeFile(file, { sourceLabel: options.sourceLabel, previous, next });
    if (meta.kind === 'photo' && file.ext !== '.png' && live.has(dirKey)) meta.kind = 'live';
    assets.push({ ...file, ...meta });
    if (options.onProgress) options.onProgress({ described: assets.length, total: files.length });
  }
  if (next && !options.signal?.aborted) sources.set(sourceId, next);
  return assets;
}

module.exports = { scanFolder, scanWithMeta, describeFile, cameraLabel };
