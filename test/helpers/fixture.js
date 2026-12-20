'use strict';
// 測試用：手工組出帶 EXIF 的 JPEG / TIFF，不依賴外部工具。

function asciiEntry(tag, value) {
  const buf = Buffer.from(`${value}\0`, 'latin1');
  return { tag, type: 2, count: buf.length, data: buf };
}

function shortEntry(tag, value) {
  const buf = Buffer.alloc(2);
  buf.writeUInt16LE(value, 0);
  return { tag, type: 3, count: 1, data: buf };
}

function longEntry(tag, value) {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value, 0);
  return { tag, type: 4, count: 1, data: buf };
}

function buildTiff({ dateTimeOriginal, make, model, width, height, ifd0Date }) {
  const exifEntries = [];
  if (dateTimeOriginal) exifEntries.push(asciiEntry(0x9003, dateTimeOriginal));
  if (width) exifEntries.push(longEntry(0xa002, width));
  if (height) exifEntries.push(longEntry(0xa003, height));

  const ifd0Entries = [];
  if (make) ifd0Entries.push(asciiEntry(0x010f, make));
  if (model) ifd0Entries.push(asciiEntry(0x0110, model));
  if (ifd0Date) ifd0Entries.push(asciiEntry(0x0132, ifd0Date));
  if (exifEntries.length) ifd0Entries.push(longEntry(0x8769, 0)); // 稍後回填

  const ifd0Start = 8;
  const ifd0Size = 2 + ifd0Entries.length * 12 + 4;
  const ifd0DataStart = ifd0Start + ifd0Size;
  const ifd0DataSize = ifd0Entries.reduce((s, e) => s + (e.data.length > 4 ? e.data.length : 0), 0);
  const exifIfdStart = ifd0DataStart + ifd0DataSize;
  const exifIfdSize = exifEntries.length ? 2 + exifEntries.length * 12 + 4 : 0;
  const exifDataStart = exifIfdStart + exifIfdSize;
  const exifDataSize = exifEntries.reduce((s, e) => s + (e.data.length > 4 ? e.data.length : 0), 0);

  const total = exifDataStart + exifDataSize;
  const out = Buffer.alloc(total, 0);
  out.write('II', 0, 'latin1');
  out.writeUInt16LE(42, 2);
  out.writeUInt32LE(ifd0Start, 4);

  const writeIfd = (start, entries, dataStart, patchExifPointer) => {
    out.writeUInt16LE(entries.length, start);
    let dataOff = dataStart;
    entries.forEach((entry, i) => {
      const e = start + 2 + i * 12;
      out.writeUInt16LE(entry.tag, e);
      out.writeUInt16LE(entry.type, e + 2);
      out.writeUInt32LE(entry.count, e + 4);
      if (entry.tag === 0x8769 && patchExifPointer) {
        out.writeUInt32LE(patchExifPointer, e + 8);
      } else if (entry.data.length > 4) {
        out.writeUInt32LE(dataOff, e + 8);
        entry.data.copy(out, dataOff);
        dataOff += entry.data.length;
      } else {
        entry.data.copy(out, e + 8);
      }
    });
    out.writeUInt32LE(0, start + 2 + entries.length * 12);
  };

  writeIfd(ifd0Start, ifd0Entries, ifd0DataStart, exifEntries.length ? exifIfdStart : 0);
  if (exifEntries.length) writeIfd(exifIfdStart, exifEntries, exifDataStart);
  return out;
}

/** 產生最小可用 JPEG（SOI + APP1 Exif + 佔位影像資料 + EOI）。 */
function buildJpeg(exifOptions, { padding = 64 } = {}) {
  const tiff = buildTiff(exifOptions);
  const app1Payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const app1 = Buffer.alloc(4);
  app1.writeUInt16BE(0xffe1, 0);
  app1.writeUInt16BE(app1Payload.length + 2, 2);
  const soi = Buffer.from([0xff, 0xd8]);
  const body = Buffer.alloc(padding, 0x20);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, app1, app1Payload, body, eoi]);
}

module.exports = { buildJpeg, buildTiff };
