'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

function existsSync(p) {
  try {
    return require('node:fs').existsSync(p);
  } catch {
    return false;
  }
}

async function exists(p) {
  try {
    await fsp.access(p, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function existsWithSize(p, size) {
  try {
    const st = await fsp.stat(p);
    return st.isFile() && st.size === size;
  } catch {
    return false;
  }
}

/** 同名不同內容時加尾碼：IMG_0001 (1).jpg —— 不覆蓋既有檔案。 */
async function uniqueTargetPath(dir, filename) {
  const ext = path.extname(filename);
  const base = path.basename(filename, ext);
  let candidate = path.join(dir, filename);
  let i = 1;
  while (await exists(candidate)) {
    candidate = path.join(dir, `${base} (${i})${ext}`);
    i += 1;
  }
  return candidate;
}

/** 先複製到 .part 暫存檔，驗大小後改名，避免中斷留下半檔。 */
async function copyFileAtomic(src, destPath, expectedSize) {
  await ensureDir(path.dirname(destPath));
  const tmp = `${destPath}.part-${process.pid}-${Date.now()}`;
  try {
    await fsp.copyFile(src, tmp);
    const st = await fsp.stat(tmp);
    const size = expectedSize === undefined ? st.size : expectedSize;
    if (st.size !== size) {
      throw new Error(`size mismatch: ${src} → ${st.size} bytes (expected ${size})`);
    }
    await fsp.rename(tmp, destPath);
    return { path: destPath, size: st.size };
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/** 清掉先前中斷留下的 .part 暫存檔（只掃一層目錄，安全）。 */
async function cleanupPartials(dir) {
  let removed = 0;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.isFile() && /\.part-\d+-\d+$/.test(entry.name)) {
      await fsp.rm(path.join(dir, entry.name), { force: true }).catch(() => {});
      removed += 1;
    }
  }
  return removed;
}

module.exports = { ensureDir, exists, existsSync, existsWithSize, uniqueTargetPath, copyFileAtomic, cleanupPartials };
