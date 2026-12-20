'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseExifDate, dateFromFilename, resolveCaptureDate } = require('../core/dates');

test('parseExifDate 接受 EXIF 與 ISO 格式', () => {
  assert.equal(parseExifDate('2006:12:25 10:30:00'), '2006-12-25');
  assert.equal(parseExifDate('2006-12-25T10:30:00'), '2006-12-25');
  assert.equal(parseExifDate('2006:02:30 10:00:00'), null); // 不存在的日期
  assert.equal(parseExifDate('0000:00:00 00:00:00'), null);
  assert.equal(parseExifDate(null), null);
});

test('dateFromFilename 抓常見檔名格式', () => {
  assert.equal(dateFromFilename('IMG_20220120_153045'), '2022-01-20');
  assert.equal(dateFromFilename('IMG-20220120-WA0001'), '2022-01-20');
  assert.equal(dateFromFilename('VID_20211231_235959'), '2021-12-31');
  assert.equal(dateFromFilename('2022-01-20 15.30.45'), '2022-01-20');
  assert.equal(dateFromFilename('PXL_20220304_101010'), '2022-03-04');
});

test('dateFromFilename 不誤判序號與不合法日期', () => {
  assert.equal(dateFromFilename('IMG_0001'), null);
  assert.equal(dateFromFilename('DSC_1234'), null);
  assert.equal(dateFromFilename('IMG_20221345_0000'), null); // 13 月 45 日
  assert.equal(dateFromFilename('photo-1234567890123'), null);
});

test('resolveCaptureDate 依 DB → EXIF → 檔名 → mtime 順序', () => {
  assert.deepEqual(
    resolveCaptureDate({ dbDate: '2019:05:06 00:00:00', exifDate: '2020:01:01 00:00:00', basename: 'IMG_20210101_000000' }),
    { date: '2019-05-06', source: 'db' },
  );
  assert.deepEqual(resolveCaptureDate({ exifDate: '2020:01:01 00:00:00', basename: 'IMG_20210101_000000' }), {
    date: '2020-01-01',
    source: 'exif',
  });
  assert.deepEqual(resolveCaptureDate({ basename: 'IMG_20210101_000000', mtimeMs: Date.UTC(2015, 0, 2) }), {
    date: '2021-01-01',
    source: 'filename',
  });
  const fallback = resolveCaptureDate({ basename: 'IMG_0001', mtimeMs: new Date(2015, 0, 2, 12).getTime() });
  assert.equal(fallback.source, 'mtime');
  assert.equal(fallback.date, '2015-01-02');
  assert.deepEqual(resolveCaptureDate({ basename: 'x' }), { date: null, source: null });
});
