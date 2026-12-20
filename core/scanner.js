'use strict';
const fsp = require('node:fs/promises');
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
async function scanFolder(root, { ignore = [], onProgress, signal } = {}) {
  const out = [];
  const ignoreList = ignore.filter(Boolean);

  const walk = async (dir) => {
    if (signal?.aborted) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (ignoreList.some((ig) => full === ig || full.startsWith(`${ig}/`))) continue;
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && isSupported(entry.name)) {
        const st = await fsp.stat(full).catch(() => null);
        if (!st) continue;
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
async function describeFile(file, { sourceLabel = null, dbDate = null } = {}) {
  const ext = file.ext || path.extname(file.filename || file.path).toLowerCase();
  const exif = EXIF_SKIP_EXT.has(ext) ? null : readExifFromFile(file.path);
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
    gps: exif?.gps || null,
    kind: kindOf(file.filename || file.path),
    filename: path.basename(file.filename || file.path),
    ext: ext.replace(/^\./, ''),
    sourceLabel,
  };
}

/** 掃描 + metadata，回傳可寫入 index 的資產描述。 */
async function scanWithMeta(root, options = {}) {
  const files = await scanFolder(root, options);
  const live = livePairs(files.map((f) => f.relPath));
  const assets = [];
  for (const file of files) {
    if (options.signal?.aborted) break;
    const dirKey = path.join(path.dirname(file.relPath), path.basename(file.relPath, file.ext)).toLowerCase();
    const meta = await describeFile(file, { sourceLabel: options.sourceLabel });
    if (live.has(dirKey)) meta.kind = 'live';
    assets.push({ ...file, ...meta });
    if (options.onProgress) options.onProgress({ described: assets.length, total: files.length });
  }
  return assets;
}

module.exports = { scanFolder, scanWithMeta, describeFile, cameraLabel };
