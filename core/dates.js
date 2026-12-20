'use strict';
// 拍攝日期來源鏈：DB → EXIF → 檔名 → 修改時間（見 SPEC FR-2）。

const EXIF_RE = /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/;

function isValidYmd(y, m, d) {
  if (y < 1900 || y > 2100) return false;
  if (m < 1 || m > 12) return false;
  if (d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const pad = (n) => String(n).padStart(2, '0');

/** 'YYYY:MM:DD HH:MM:SS' 或 'YYYY-MM-DD...' → 'YYYY-MM-DD' */
function parseExifDate(value) {
  if (!value) return null;
  const m = EXIF_RE.exec(String(value).trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (!isValidYmd(y, mo, d)) return null;
  return `${y}-${pad(mo)}-${pad(d)}`;
}

const pad4 = (n) => String(n).padStart(4, '0');

/** 檔名內嵌日期：IMG_20220120_153045、2022-01-20 15.30.45、IMG-20220120-WA0001、PXL_20220120_... */
function dateFromFilename(basename) {
  if (!basename) return null;
  const name = String(basename);
  const patterns = [
    /(?<!\d)((?:19|20)\d{2})(\d{2})(\d{2})(?!\d)/, // 連續 8 碼
    /(?<!\d)((?:19|20)\d{2})-(\d{2})-(\d{2})(?!\d)/,
    /(?<!\d)((?:19|20)\d{2})_(\d{2})_(\d{2})(?!\d)/,
    /(?<!\d)((?:19|20)\d{2})\.(\d{2})\.(\d{2})(?!\d)/,
  ];
  for (const re of patterns) {
    const m = re.exec(name);
    if (!m) continue;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (isValidYmd(y, mo, d)) return `${pad4(y)}-${pad(mo)}-${pad(d)}`;
  }
  return null;
}

/** 依序取得拍攝日期，回傳 { date, source }；完全沒有日期時 date 為 null。 */
function resolveCaptureDate({ dbDate, exifDate, basename, mtimeMs } = {}) {
  const fromDb = parseExifDate(dbDate);
  if (fromDb) return { date: fromDb, source: 'db' };
  const fromExif = parseExifDate(exifDate);
  if (fromExif) return { date: fromExif, source: 'exif' };
  const fromName = dateFromFilename(basename);
  if (fromName) return { date: fromName, source: 'filename' };
  if (mtimeMs) {
    const d = new Date(mtimeMs);
    if (!Number.isNaN(d.getTime())) {
      const ymd = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      if (isValidYmd(d.getFullYear(), d.getMonth() + 1, d.getDate())) {
        return { date: ymd, source: 'mtime' };
      }
    }
  }
  return { date: null, source: null };
}

module.exports = { parseExifDate, dateFromFilename, resolveCaptureDate, isValidYmd };
