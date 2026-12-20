'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { parseExif, readExifFromFile } = require('../core/exif');
const { buildJpeg, buildTiff } = require('./helpers/fixture');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');

test('解析 JPEG APP1 內的 EXIF', () => {
  const buf = buildJpeg({
    dateTimeOriginal: '2006:12:25 10:30:00',
    make: 'SONY',
    model: 'ILCE-7',
    width: 6000,
    height: 4000,
  });
  const exif = parseExif(buf);
  assert.equal(exif.dateTimeOriginal, '2006:12:25 10:30:00');
  assert.equal(exif.make, 'SONY');
  assert.equal(exif.model, 'ILCE-7');
  assert.equal(exif.width, 6000);
  assert.equal(exif.height, 4000);
});

test('解析 TIFF 基底（RAW/DNG 類）檔頭', () => {
  const tiff = buildTiff({ dateTimeOriginal: '2021:03:05 08:00:00', make: 'Canon', model: 'EOS R5' });
  const exif = parseExif(tiff);
  assert.equal(exif.make, 'Canon');
  assert.equal(exif.model, 'EOS R5');
  assert.equal(exif.dateTimeOriginal, '2021:03:05 08:00:00');
});

test('沒有 EXIF 的 JPEG 回傳 null', () => {
  const buf = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x02, 0xff, 0xd9]);
  assert.equal(parseExif(buf), null);
});

test('readExifFromFile 從檔案讀取', async () => {
  const dir = await makeTempDir();
  try {
    const file = path.join(dir, 'a.jpg');
    await fsp.writeFile(file, buildJpeg({ dateTimeOriginal: '1999:01:02 03:04:05', make: 'Nikon', model: 'D850' }));
    const exif = readExifFromFile(file);
    assert.equal(exif.make, 'Nikon');
    assert.equal(exif.dateTimeOriginal, '1999:01:02 03:04:05');
  } finally {
    await cleanup(dir);
  }
});

test('檔案不存在時回傳 null 不拋錯', () => {
  assert.equal(readExifFromFile('/nonexistent/xyz.jpg'), null);
});
