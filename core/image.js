'use strict';
// 縮圖與感覺雜湊（SPEC §3 FR-4 / §6）。影像解碼交給 sharp（N-API 預編譯，免 electron-rebuild）。
// 任何失敗都不丟例外給呼叫端：縮圖回 { ok:false, error }，其餘回 null。

const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');

const { RAW_EXT } = require('./kind');

const THUMB_QUALITY = 78;
const HASH_W = 9; // 9x8 灰階 → 每列 8 次比較 = 64 bit
const HASH_H = 8;

let sharpModule = null;
let sharpLoaded = false;

/** 延遲載入 sharp；載入失敗（缺原生模組等）視為不可用，不丟例外。 */
function loadSharp() {
  if (!sharpLoaded) {
    sharpLoaded = true;
    try {
      // eslint-disable-next-line global-require
      sharpModule = require('sharp');
    } catch {
      sharpModule = null;
    }
  }
  return sharpModule;
}

async function isAvailable() {
  const sharp = loadSharp();
  return Boolean(sharp && typeof sharp === 'function');
}

/**
 * 開檔：相機 RAW（TIFF 基底以外的格式）sharp 只能用 buffer 讀，
 * 因此 RAW 副檔名一律先讀進記憶體再解。
 */
async function openInput(sharp, filePath) {
  if (RAW_EXT.has(path.extname(filePath).toLowerCase())) {
    return sharp(await fsp.readFile(filePath));
  }
  return sharp(filePath);
}

async function imageInfo(filePath) {
  const sharp = loadSharp();
  if (!sharp) return null;
  try {
    const meta = await (await openInput(sharp, filePath)).metadata();
    if (!meta || !meta.width || !meta.height) return null;
    return { width: meta.width, height: meta.height, format: meta.format || null };
  } catch {
    return null;
  }
}

/** macOS 內建 sips 轉 JPEG：HEIC（缺 HEVC 解碼器）與相機 RAW 的後援路徑。 */
function sipsToJpeg(filePath, outPath, size) {
  return new Promise((resolve) => {
    execFile(
      'sips',
      ['-s', 'format', 'jpeg', '-Z', String(size), filePath, '--out', outPath],
      { timeout: 60000 },
      (err, _stdout, stderr) => {
        if (err) resolve({ ok: false, error: String(stderr || err.message || err).split('\n')[0] });
        else resolve({ ok: true, error: null });
      },
    );
  });
}

/** 產生 JPEG 縮圖（長邊 <= size）；先寫 <outPath>.tmp 再改名，避免留下半檔。 */
async function makeThumb(filePath, outPath, { size = 320 } = {}) {
  const sharp = loadSharp();
  if (!sharp) return { ok: false, path: null, error: 'sharp 不可用' };
  const tmp = `${outPath}.tmp`;
  try {
    await fsp.mkdir(path.dirname(outPath), { recursive: true });
    const input = await openInput(sharp, filePath);
    await input
      .rotate() // 依 EXIF orientation 轉正，縮圖才會與原圖一致
      .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: THUMB_QUALITY })
      .toFile(tmp);
    await fsp.rename(tmp, outPath);
    return { ok: true, path: outPath, error: null };
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    // sharp 解不開（HEIC 的 HEVC、多數相機 RAW）就改用 macOS 的 sips
    const fallback = await sipsToJpeg(filePath, tmp, size);
    if (fallback.ok) {
      try {
        await fsp.rename(tmp, outPath);
        return { ok: true, path: outPath, error: null };
      } catch (renameErr) {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        return { ok: false, path: null, error: String(renameErr.message || renameErr) };
      }
    }
    return { ok: false, path: null, error: err && err.message ? err.message : String(err) };
  }
}

function bitsToHex(bits) {
  let hex = '';
  for (let i = 0; i < bits.length; i += 4) {
    hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  }
  return hex;
}

/** 64-bit dHash（相鄰像素亮度比較），回傳 16 碼小寫 hex；解不開回 null。 */
async function dhash(filePath) {
  const hex = await dhashWithSharp(filePath);
  if (hex) return hex;
  // HEIC / RAW：先讓 sips 轉一張小 JPEG 再算
  const tmp = path.join(os.tmpdir(), 'pb-dhash-' + process.pid + '-' + Date.now() + '.jpg');
  const res = await sipsToJpeg(filePath, tmp, 256);
  if (!res.ok) return null;
  try {
    return await dhashWithSharp(tmp);
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

async function dhashWithSharp(filePath) {
  const sharp = loadSharp();
  if (!sharp) return null;
  try {
    const input = await openInput(sharp, filePath);
    const { data, info } = await input
      .rotate()
      .resize(HASH_W, HASH_H, { fit: 'fill' })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const channels = info && info.channels ? info.channels : 1;
    const at = (x, y) => data[(y * HASH_W + x) * channels];
    let bits = '';
    for (let y = 0; y < HASH_H; y += 1) {
      for (let x = 0; x < HASH_W - 1; x += 1) {
        bits += at(x, y) < at(x + 1, y) ? '1' : '0';
      }
    }
    return bitsToHex(bits);
  } catch {
    return null;
  }
}

/* ---------- pHash（DCT 感知雜湊）：比 dHash 更耐縮放與重壓 ---------- */
const PHASH_N = 32;
const COS_TABLE = (() => {
  const t = new Float64Array(PHASH_N * PHASH_N);
  for (let u = 0; u < PHASH_N; u += 1) {
    for (let x = 0; x < PHASH_N; x += 1) {
      t[u * PHASH_N + x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * PHASH_N));
    }
  }
  return t;
})();

function dct1(vec) {
  const out = new Float64Array(PHASH_N);
  for (let u = 0; u < PHASH_N; u += 1) {
    let sum = 0;
    const row = u * PHASH_N;
    for (let x = 0; x < PHASH_N; x += 1) sum += vec[x] * COS_TABLE[row + x];
    out[u] = sum;
  }
  return out;
}

async function phashWithSharp(filePath) {
  const sharp = loadSharp();
  if (!sharp) return null;
  try {
    const input = await openInput(sharp, filePath);
    const { data } = await input.resize(PHASH_N, PHASH_N, { fit: 'fill' }).greyscale().raw().toBuffer({ resolveWithObject: true });
    // 先做水平 DCT，再對每個頻率做垂直 DCT（可分離，速度快）
    const rows = [];
    for (let y = 0; y < PHASH_N; y += 1) rows.push(dct1(data.subarray(y * PHASH_N, (y + 1) * PHASH_N)));
    const coeff = [];
    for (let u = 0; u < 8; u += 1) {
      const col = new Float64Array(PHASH_N);
      for (let y = 0; y < PHASH_N; y += 1) col[y] = rows[y][u];
      const t = dct1(col);
      for (let v = 0; v < 8; v += 1) coeff.push(t[v]);
    }
    // 取低頻 8x8 與中位數比較（跳過 DC 以免整體亮度影響）
    const sorted = coeff.slice(1).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    let bits = '';
    for (const v of coeff) bits += v > median ? '1' : '0';
    return bitsToHex(bits);
  } catch {
    return null;
  }
}

/** 64-bit pHash（DCT）；HEIC/RAW 走 sips 轉檔後再算。 */
async function phash(filePath) {
  const hex = await phashWithSharp(filePath);
  if (hex) return hex;
  const tmp = path.join(os.tmpdir(), 'pb-phash-' + process.pid + '-' + Date.now() + '.jpg');
  const res = await sipsToJpeg(filePath, tmp, 64);
  if (!res.ok) return null;
  try {
    return await phashWithSharp(tmp);
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

/** 抽出 EXIF（HEIC 的 EXIF 藏在 ISO BMFF 內，交給 sharp 處理）；沒有回 null。 */
async function exifBuffer(filePath) {
  const sharp = loadSharp();
  if (!sharp) return null;
  try {
    const meta = await (await openInput(sharp, filePath)).metadata();
    return meta && Buffer.isBuffer(meta.exif) && meta.exif.length ? meta.exif : null;
  } catch {
    return null;
  }
}

module.exports = { isAvailable, imageInfo, makeThumb, dhash, phash, exifBuffer };
