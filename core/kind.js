'use strict';
// 資產種類判定（見 SPEC FR-5）：photo / video / raw / live / screenshot

const path = require('node:path');

const RAW_EXT = new Set(['.dng', '.cr2', '.cr3', '.nef', '.arw', '.raf', '.rw2', '.orf', '.srw', '.pef']);
const PHOTO_EXT = new Set(['.jpg', '.jpeg', '.png', '.heic', '.heif', '.tif', '.tiff', '.gif', '.webp', '.bmp']);
const VIDEO_EXT = new Set(['.mov', '.mp4', '.m4v', '.avi', '.mkv', '.3gp']);

const SUPPORTED_EXT = new Set([...RAW_EXT, ...PHOTO_EXT, ...VIDEO_EXT]);

const SCREENSHOT_PREFIX = /^(screenshot|screen shot|螢幕快照|截圖|截屏)/i;

function isSupported(name) {
  return SUPPORTED_EXT.has(path.extname(name).toLowerCase());
}

/** 單檔種類（尚未做 Live Photo 配對）。 */
function kindOf(basename) {
  const ext = path.extname(basename).toLowerCase();
  if (RAW_EXT.has(ext)) return 'raw';
  if (VIDEO_EXT.has(ext)) return 'video';
  if (PHOTO_EXT.has(ext)) {
    return SCREENSHOT_PREFIX.test(path.basename(basename, path.extname(basename))) ? 'screenshot' : 'photo';
  }
  return 'photo';
}

/**
 * 從檔名清單找出 Live Photo 配對（同名 .heic/.jpg + .mov）。
 * 回傳 Map<lowercased basePath, 'live'>；被判定 live 的 MOV 之後不再單獨列出。
 */
function livePairs(names) {
  const byBase = new Map();
  for (const name of names) {
    const ext = path.extname(name).toLowerCase();
    const key = path.join(path.dirname(name), path.basename(name, path.extname(name))).toLowerCase();
    const entry = byBase.get(key) || { photo: false, video: false };
    if (PHOTO_EXT.has(ext) && ext !== '.png') entry.photo = true;
    if (ext === '.mov' || ext === '.mp4') entry.video = true;
    byBase.set(key, entry);
  }
  const live = new Map();
  for (const [key, entry] of byBase) {
    if (entry.photo && entry.video) live.set(key, true);
  }
  return live;
}

module.exports = { kindOf, livePairs, isSupported, SUPPORTED_EXT, RAW_EXT, PHOTO_EXT, VIDEO_EXT };
