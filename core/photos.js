'use strict';
// Photos 圖庫唯讀清單（SPEC §3 FR-1 / §4 方案 B）。
// 只以 readOnly 開啟 database/Photos.sqlite，絕不寫入圖庫；
// 原圖是否在本機以 originals/<ZDIRECTORY>/<ZFILENAME> 是否存在判定，不逐筆 stat 檔案大小。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { cameraLabel } = require('./scanner');
const { RAW_EXT, VIDEO_EXT } = require('./kind');

const DEFAULT_LIBRARY = path.join(os.homedir(), 'Pictures', 'Photos Library.photoslibrary');
const DB_FILENAME = 'Photos.sqlite';
const DB_REL_PATH = path.join('database', DB_FILENAME);
const ORIGINALS_DIR = 'originals';
// Core Data 時間戳起點：2001-01-01T00:00:00Z
const CORE_DATA_EPOCH_MS = Date.UTC(2001, 0, 1, 0, 0, 0);
const VIDEO_KIND = 1;
const UTI_KIND = {
  'com.apple.quicktime-movie': 'video',
  'public.mpeg-4': 'video',
  'public.mpeg': 'video',
  'com.adobe.raw-image': 'raw',
  'com.sony.arw-raw-image': 'raw',
  'com.canon.cr2-raw-image': 'raw',
  'com.nikon.raw-image': 'raw',
};

const pad = (n) => String(n).padStart(2, '0');

/** '~' 展開 + 解析成 { libraryPath, dbPath }；customPath 可為 .photoslibrary 或 Photos.sqlite。 */
function resolveLibraryPath(customPath) {
  const raw = customPath ? String(customPath) : DEFAULT_LIBRARY;
  const expanded = raw === '~' || raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(1)) : raw;
  const abs = path.resolve(expanded);
  if (path.basename(abs).toLowerCase() === DB_FILENAME.toLowerCase()) {
    return { libraryPath: path.dirname(path.dirname(abs)), dbPath: abs };
  }
  return { libraryPath: abs, dbPath: path.join(abs, DB_REL_PATH) };
}

function isFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

/**
 * 找圖庫。exists 代表「資料庫可用」（真正的可讀性仍以 SQLite 能否開啟為準）。
 * @param {string} [customPath] .photoslibrary 目錄或 database/Photos.sqlite 路徑
 * @returns {Promise<{path:string, exists:boolean, dbPath:string|null}>}
 */
async function findLibrary(customPath) {
  const { libraryPath, dbPath } = resolveLibraryPath(customPath);
  let exists = false;
  let reason = null;
  try {
    exists = (await fs.promises.stat(dbPath)).isFile();
    if (!exists) reason = 'not_found';
  } catch (err) {
    // 未取得「全磁碟存取」時圖庫路徑會 EPERM/EACCES，要能與「沒有圖庫」區分
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) reason = 'permission_denied';
    else reason = err && err.code === 'ENOENT' ? 'not_found' : 'error';
  }
  return {
    path: libraryPath,
    exists,
    dbPath: exists ? dbPath : null,
    reason,
    error: exists ? null : reason === 'permission_denied' ? '需要「全磁碟存取」權限' : null,
  };
}

function tableColumns(db, table) {
  try {
    const rows = db.prepare('PRAGMA table_info("' + table + '")').all();
    return new Set(rows.map((r) => String(r.name)));
  } catch {
    return new Set();
  }
}

function hasTable(db, table) {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get(table);
    return Boolean(row);
  } catch {
    return false;
  }
}

function numOrNull(value) {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function textOrNull(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

/** Core Data 秒數 + 拍攝地時區位移 → 'YYYY-MM-DD'（時區位移缺漏時退回本機時區）。 */
function coreDataDate(seconds, offsetSeconds) {
  const num = numOrNull(seconds);
  if (num === null) return null;
  const baseMs = CORE_DATA_EPOCH_MS + num * 1000;
  const offset = numOrNull(offsetSeconds);
  if (offset !== null) {
    const d = new Date(baseMs + offset * 1000);
    if (Number.isNaN(d.getTime())) return null;
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
  }
  const d = new Date(baseMs);
  if (Number.isNaN(d.getTime())) return null;
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function kindFor({ filename, uti, mediaKind }) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (mediaKind === VIDEO_KIND) return 'video';
  if (ext && RAW_EXT.has(ext)) return 'raw';
  if (ext && VIDEO_EXT.has(ext)) return 'video';
  const byUti = uti ? UTI_KIND[String(uti)] : null;
  if (byUti) return byUti;
  return 'photo';
}

/** 原始檔名（給備份還原用）優先，缺值時退回圖庫內部檔名。 */
function displayFilename(row) {
  return textOrNull(row.origName) || textOrNull(row.filename) || null;
}

function pairKey(filename) {
  if (!filename) return null;
  const ext = path.extname(filename);
  const stem = path.basename(filename, ext).trim().toLowerCase();
  return stem || null;
}

function loadRows(db) {
  const a = tableColumns(db, 'ZASSET');
  if (a.size === 0) return [];
  if (!a.has('ZUUID') && !a.has('ZFILENAME')) return [];

  const hasAA = hasTable(db, 'ZADDITIONALASSETATTRIBUTES');
  const aa = hasAA ? tableColumns(db, 'ZADDITIONALASSETATTRIBUTES') : new Set();
  const hasEA = a.has('ZEXTENDEDATTRIBUTES') && hasTable(db, 'ZEXTENDEDATTRIBUTES');
  const ea = hasEA ? tableColumns(db, 'ZEXTENDEDATTRIBUTES') : new Set();

  const pickA = (name, alias) => (a.has(name) ? 'a."' + name + '" AS "' + alias + '"' : 'NULL AS "' + alias + '"');
  const pickAA = (name, alias) =>
    aa.has(name) ? 'aa."' + name + '" AS "' + alias + '"' : 'NULL AS "' + alias + '"';
  const pickEA = (name, alias) =>
    ea.has(name) ? 'ea."' + name + '" AS "' + alias + '"' : 'NULL AS "' + alias + '"';

  const cols = [
    'a.Z_PK AS "pk"',
    pickA('ZUUID', 'uuid'),
    pickA('ZFILENAME', 'filename'),
    pickA('ZDIRECTORY', 'directory'),
    pickA('ZDATECREATED', 'created'),
    pickA('ZWIDTH', 'width'),
    pickA('ZHEIGHT', 'height'),
    pickA('ZKIND', 'mediaKind'),
    pickA('ZKINDSUBTYPE', 'kindSubtype'),
    pickA('ZPLAYBACKSTYLE', 'playbackStyle'),
    pickA('ZUNIFORMTYPEIDENTIFIER', 'uti'),
  ];
  if (hasAA) {
    cols.push(pickAA('ZORIGINALFILENAME', 'origName'), pickAA('ZORIGINALFILESIZE', 'origSize'), pickAA('ZTIMEZONEOFFSET', 'tzOffset'));
  } else {
    cols.push('NULL AS "origName"', 'NULL AS "origSize"', 'NULL AS "tzOffset"');
  }
  if (hasEA) {
    cols.push(pickEA('ZCAMERAMAKE', 'make'), pickEA('ZCAMERAMODEL', 'model'));
  } else {
    cols.push('NULL AS "make"', 'NULL AS "model"');
  }

  // 一次建立原始 MOV 的資產集合；同一資產即使有多筆資源，也只輸出一列。
  const resources = tableColumns(db, 'ZINTERNALRESOURCE');
  if (a.has('ZKIND') && a.has('ZKINDSUBTYPE') && resources.has('ZASSET') && resources.has('ZRESOURCETYPE')) {
    const filters = ['ZRESOURCETYPE = 3', 'ZASSET IS NOT NULL'];
    if (resources.has('ZVERSION')) filters.push('ZVERSION = 0');
    if (resources.has('ZTRASHEDSTATE')) filters.push('COALESCE(ZTRASHEDSTATE, 0) = 0');
    cols.push(`a.Z_PK IN (SELECT ZASSET FROM ZINTERNALRESOURCE WHERE ${filters.join(' AND ')}) AS hasLiveResource`);
  }

  const joins = [];
  if (hasAA && aa.has('ZASSET')) joins.push('LEFT JOIN ZADDITIONALASSETATTRIBUTES aa ON aa."ZASSET" = a."Z_PK"');
  if (hasEA && ea.has('Z_PK')) joins.push('LEFT JOIN ZEXTENDEDATTRIBUTES ea ON ea."Z_PK" = a."ZEXTENDEDATTRIBUTES"');

  const where = [];
  if (a.has('ZTRASHEDSTATE')) where.push('a."ZTRASHEDSTATE" = 0');
  if (a.has('ZFILENAME')) where.push('a."ZFILENAME" IS NOT NULL');

  const sql =
    'SELECT ' + cols.join(', ') + ' FROM ZASSET a ' + joins.join(' ') + (where.length ? ' WHERE ' + where.join(' AND ') : '');
  return db.prepare(sql).all();
}

// 有資源資訊時以同一筆資產為準；舊圖庫無法判定時才允許按檔名與時間配對。
function livePhotoHint(row) {
  if (row.hasLiveResource !== undefined) {
    return row.mediaKind === 0 && row.kindSubtype === 2 && row.hasLiveResource === 1;
  }
  if (row.kindSubtype === 2 || row.playbackStyle === 3) return true;
  if (row.playbackStyle === 1 && row.kindSubtype === 0) return false;
  return null;
}

function toAsset(row, libraryPath, deferStat) {
  const filename = displayFilename(row);
  const mediaKind = numOrNull(row.mediaKind);
  const kind = kindFor({ filename, uti: row.uti, mediaKind });
  const liveHint = kind === 'photo' ? livePhotoHint(row) : null;
  const dir = row.directory === null || row.directory === undefined ? '' : String(row.directory);
  const originalPath = row.filename
    ? path.join(libraryPath, ORIGINALS_DIR, dir, String(row.filename))
    : null;
  const hasOriginal = deferStat ? undefined : Boolean(originalPath && isFile(originalPath));
  const make = textOrNull(row.make);
  const model = textOrNull(row.model);
  const date = coreDataDate(row.created, row.tzOffset);
  const createdMs = numOrNull(row.created) === null ? null : CORE_DATA_EPOCH_MS + Number(row.created) * 1000;
  return {
    asset: {
      uuid: textOrNull(row.uuid),
      filename,
      date,
      dateSource: date ? 'db' : null,
      make,
      model,
      camera: cameraLabel(make, model),
      width: numOrNull(row.width),
      height: numOrNull(row.height),
      size: numOrNull(row.origSize),
      kind: liveHint ? 'live' : kind,
      ...(liveHint ? { nativeLive: true } : {}),
      originalPath: deferStat || hasOriginal ? originalPath : null,
      hasOriginal,
      liveVideo: null,
      ...(deferStat ? { livePhotoHint: liveHint } : {}),
    },
    createdMs,
    stem: liveHint === null ? pairKey(filename) : null,
    mediaKind,
  };
}

/**
 * 列出圖庫資產（同步、唯讀）。
 * 原生 Live Photo 標記 nativeLive，liveVideo 為 null；舊圖庫才將配對的 MOV 併入 liveVideo。
 * @param {string} libraryPath .photoslibrary 目錄或 Photos.sqlite 路徑
 * @returns {Array<object>}
 */
function listLibraryAssets(libraryPath) {
  return readAssets(libraryPath, false);
}

// 給非同步收集器：originalPath 是待檢查的候選路徑，影片保留自己的完整 DB metadata。
function listLibraryCandidates(libraryPath) {
  return readAssets(libraryPath, true);
}

function readAssets(libraryPath, deferStat) {
  const { libraryPath: lib, dbPath } = resolveLibraryPath(libraryPath);
  if (!deferStat && !isFile(dbPath)) return [];

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = loadRows(db);
    const entries = rows.map((row) => toAsset(row, lib, deferStat));

    // 影片列依原始檔名 stem 配對到照片列（Live Photo）。
    const stillsByStem = new Map();
    const videosByStem = new Map();
    entries.forEach((entry, index) => {
      if (!entry.stem) return;
      if (entry.mediaKind === VIDEO_KIND || entry.asset.kind === 'video') {
        const list = videosByStem.get(entry.stem) || [];
        list.push(index);
        videosByStem.set(entry.stem, list);
      } else {
        const list = stillsByStem.get(entry.stem) || [];
        list.push(index);
        stillsByStem.set(entry.stem, list);
      }
    });

    const merged = new Set();
    // Live 短片約 3 秒；缺時間、超出範圍或非 HEIC/JPEG + MOV 時保留兩筆。
    for (const [stem, videoIndexes] of videosByStem) {
      const stillIndexes = stillsByStem.get(stem);
      if (!stillIndexes) continue;
      const pairs = [];
      for (const v of videoIndexes) {
        const video = entries[v];
        if (video.createdMs === null || !/\.mov$/i.test(video.asset.filename)) continue;
        for (const i of stillIndexes) {
          const still = entries[i];
          if (still.createdMs === null || !/\.(heic|jpe?g)$/i.test(still.asset.filename)) continue;
          const delta = Math.abs(still.createdMs - video.createdMs);
          if (delta <= 3000) pairs.push({ i, v, delta });
        }
      }
      for (const { i, v } of pairs.sort((a, b) => a.delta - b.delta)) {
        const still = entries[i].asset;
        if (still.liveVideo || merged.has(v)) continue;
        const video = entries[v].asset;
        const { uuid, filename, size, originalPath, hasOriginal } = video;
        still.kind = 'live';
        still.liveVideo = deferStat ? video : { uuid, filename, size, originalPath, hasOriginal };
        merged.add(v);
      }
    }

    const assets = [];
    entries.forEach((entry, index) => {
      if (!merged.has(index)) assets.push(entry.asset);
    });

    // 新到舊（無日期者最後），同日期依檔名，輸出順序穩定。
    assets.sort((l, r) => {
      if (l.date !== r.date) {
        if (!l.date) return 1;
        if (!r.date) return -1;
        return l.date < r.date ? 1 : -1;
      }
      const lName = l.filename || '';
      const rName = r.filename || '';
      if (lName !== rName) return lName < rName ? -1 : 1;
      return String(l.uuid || '') < String(r.uuid || '') ? -1 : 1;
    });
    return assets;
  } finally {
    db.close();
  }
}

module.exports = { DEFAULT_LIBRARY, findLibrary, listLibraryAssets, listLibraryCandidates };
