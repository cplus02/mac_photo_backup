'use strict';
// 極簡 EXIF 讀取器：JPEG(APP1) 與 TIFF 基底格式（DNG/CR2/NEF/ARW）。
// HEIC 的 EXIF 位於巢狀 meta/iloc box，Phase 1 不支援（回傳 null，改用檔名／mtime）。

const IFD0 = {
  Make: 0x010f,
  Model: 0x0110,
  DateTime: 0x0132,
  ExifIFD: 0x8769,
  GpsIFD: 0x8825,
};

const EXIF_IFD = {
  DateTimeOriginal: 0x9003,
  DateTimeDigitized: 0x9004,
  LensModel: 0xa434,
  PixelXDimension: 0xa002,
  PixelYDimension: 0xa003,
};

const GPS_IFD = {
  LatRef: 0x0001,
  Lat: 0x0002,
  LonRef: 0x0003,
  Lon: 0x0004,
};

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

function findTiffStart(buf) {
  if (buf.length < 8) return null;
  // JPEG：找 APP1 內的 Exif\0\0
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 4 <= buf.length) {
      if (buf[off] !== 0xff) return null;
      const marker = buf[off + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        off += 2;
        continue;
      }
      const len = buf.readUInt16BE(off + 2);
      if (marker === 0xda) return null; // 進入影像資料，EXIF 不會在後面
      if (marker === 0xe1 && buf.toString('latin1', off + 4, off + 10) === 'Exif\0\0') {
        return off + 10;
      }
      off += 2 + len;
    }
    return null;
  }
  // HEIC：ISO BMFF，Phase 1 略過
  if (buf.toString('latin1', 4, 8) === 'ftyp') return null;
  const b0 = buf[0];
  const b1 = buf[1];
  if ((b0 === 0x49 && b1 === 0x49) || (b0 === 0x4d && b1 === 0x4d)) return 0;
  return null;
}

function parseTiff(buf, tiff) {
  if (tiff + 8 > buf.length) return null;
  const little = buf[tiff] === 0x49;
  const u16 = (o) => (little ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (little ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  if (u16(tiff + 2) !== 42) return null;

  const readEntries = (base) => {
    if (base + 2 > buf.length) return [];
    const count = u16(base);
    const list = [];
    for (let i = 0; i < count; i += 1) {
      const e = base + 2 + i * 12;
      if (e + 12 > buf.length) break;
      list.push({ tag: u16(e), type: u16(e + 2), count: u32(e + 4), valueOff: e + 8 });
    }
    return list;
  };

  const valueOffset = (entry, size) =>
    size > 4 ? tiff + u32(entry.valueOff) : entry.valueOff;

  const readAscii = (entry) => {
    const size = (TYPE_SIZE[entry.type] || 1) * entry.count;
    const off = valueOffset(entry, size);
    if (off + size > buf.length) return null;
    return buf
      .toString('latin1', off, off + size)
      .replace(/\0+$/, '')
      .trim();
  };

  const readNumbers = (entry) => {
    const size = (TYPE_SIZE[entry.type] || 1) * entry.count;
    const off = valueOffset(entry, size);
    if (off + size > buf.length) return [];
    const out = [];
    for (let i = 0; i < entry.count; i += 1) {
      if (entry.type === 5 || entry.type === 10) {
        const p = off + i * 8;
        const num = little ? buf.readUInt32LE(p) : buf.readUInt32BE(p);
        const den = little ? buf.readUInt32LE(p + 4) : buf.readUInt32BE(p + 4);
        out.push(den === 0 ? 0 : num / den);
      } else if (entry.type === 3) {
        out.push(little ? buf.readUInt16LE(off + i * 2) : buf.readUInt16BE(off + i * 2));
      } else if (entry.type === 4) {
        out.push(little ? buf.readUInt32LE(off + i * 4) : buf.readUInt32BE(off + i * 4));
      } else if (entry.type === 1 || entry.type === 7) {
        out.push(buf[off + i]);
      }
    }
    return out;
  };

  const ifd0 = readEntries(tiff + u32(tiff + 4));
  const pick = (list, tag) => list.find((e) => e.tag === tag) || null;

  const exifPtr = pick(ifd0, IFD0.ExifIFD);
  const gpsPtr = pick(ifd0, IFD0.GpsIFD);
  const exifIfd = exifPtr ? readEntries(tiff + readNumbers(exifPtr)[0]) : [];
  const gpsIfd = gpsPtr ? readEntries(tiff + readNumbers(gpsPtr)[0]) : [];

  const ascii = (list, tag) => {
    const e = pick(list, tag);
    const v = e ? readAscii(e) : null;
    return v || null;
  };
  const num = (list, tag) => {
    const e = pick(list, tag);
    const v = e ? readNumbers(e) : [];
    return v.length ? Math.round(v[0]) : null;
  };

  let gps = null;
  const latE = pick(gpsIfd, GPS_IFD.Lat);
  const lonE = pick(gpsIfd, GPS_IFD.Lon);
  if (latE && lonE) {
    const lat = readNumbers(latE);
    const lon = readNumbers(lonE);
    if (lat.length === 3 && lon.length === 3) {
      const toDec = (parts) => parts[0] + parts[1] / 60 + parts[2] / 3600;
      const latRef = ascii(gpsIfd, GPS_IFD.LatRef) || 'N';
      const lonRef = ascii(gpsIfd, GPS_IFD.LonRef) || 'E';
      gps = {
        lat: latRef.toUpperCase().startsWith('S') ? -toDec(lat) : toDec(lat),
        lon: lonRef.toUpperCase().startsWith('W') ? -toDec(lon) : toDec(lon),
      };
    }
  }

  return {
    dateTimeOriginal: ascii(exifIfd, EXIF_IFD.DateTimeOriginal),
    dateTimeDigitized: ascii(exifIfd, EXIF_IFD.DateTimeDigitized),
    dateTime: ascii(ifd0, IFD0.DateTime),
    make: ascii(ifd0, IFD0.Make),
    model: ascii(ifd0, IFD0.Model),
    lens: ascii(exifIfd, EXIF_IFD.LensModel),
    width: num(exifIfd, EXIF_IFD.PixelXDimension),
    height: num(exifIfd, EXIF_IFD.PixelYDimension),
    gps,
  };
}

/** 解析 buffer 內的 EXIF；讀不到回傳 null。 */
function parseExif(buf) {
  const tiff = findTiffStart(buf);
  if (tiff === null) return null;
  try {
    const parsed = parseTiff(buf, tiff);
    if (!parsed) return null;
    const hasData = Object.entries(parsed).some(([k, v]) => k !== 'gps' && v !== null);
    return hasData || parsed.gps ? parsed : null;
  } catch {
    return null;
  }
}

const HEAD_BYTES = 1024 * 1024;

/** 讀檔頭 1MB 解析 EXIF；檔案讀不到或不支援回傳 null。 */
function readExifFromFile(filePath, fs = require('node:fs')) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, HEAD_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    return parseExif(buf);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

module.exports = { parseExif, readExifFromFile, HEAD_BYTES };
