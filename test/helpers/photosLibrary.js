'use strict';
// 測試用假 Photos 圖庫（不含真實圖庫），schema 與 core/photos.js 的查詢一致。
const fsp = require('node:fs/promises');
const path = require('node:path');

const SCHEMA = [
  'CREATE TABLE ZASSET (Z_PK INTEGER PRIMARY KEY, ZUUID TEXT, ZFILENAME TEXT, ZDIRECTORY TEXT, ZDATECREATED REAL, ZWIDTH INTEGER, ZHEIGHT INTEGER, ZKIND INTEGER, ZKINDSUBTYPE INTEGER, ZUNIFORMTYPEIDENTIFIER TEXT, ZTRASHEDSTATE INTEGER, ZEXTENDEDATTRIBUTES INTEGER)',
  'CREATE TABLE ZADDITIONALASSETATTRIBUTES (Z_PK INTEGER PRIMARY KEY, ZASSET INTEGER, ZORIGINALFILENAME TEXT, ZORIGINALFILESIZE INTEGER, ZTIMEZONEOFFSET INTEGER, ZTIMEZONENAME TEXT)',
  'CREATE TABLE ZEXTENDEDATTRIBUTES (Z_PK INTEGER PRIMARY KEY, ZCAMERAMAKE TEXT, ZCAMERAMODEL TEXT, ZLENSMODEL TEXT)',
];

// Core Data 紀元：2001-01-01
const cd = (iso) => (new Date(iso).getTime() - Date.UTC(2001, 0, 1)) / 1000;

/**
 * 建立假圖庫：3 筆資產（一般照片、Live Photo 照片+MOV、缺原圖的 RAW）
 * @returns {{lib:string, originals:string}}
 */
async function makeFakeLibrary(root) {
  const { DatabaseSync } = require('node:sqlite');
  const lib = path.join(root, 'Fake.photoslibrary');
  const dbDir = path.join(lib, 'database');
  const originals = path.join(lib, 'originals');
  await fsp.mkdir(dbDir, { recursive: true });
  const db = new DatabaseSync(path.join(dbDir, 'Photos.sqlite'));
  for (const sql of SCHEMA) db.exec(sql);
  const asset = db.prepare(
    'INSERT INTO ZASSET (Z_PK, ZUUID, ZFILENAME, ZDIRECTORY, ZDATECREATED, ZWIDTH, ZHEIGHT, ZKIND, ZKINDSUBTYPE, ZUNIFORMTYPEIDENTIFIER, ZTRASHEDSTATE, ZEXTENDEDATTRIBUTES) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  const extra = db.prepare(
    'INSERT INTO ZADDITIONALASSETATTRIBUTES (ZASSET, ZORIGINALFILENAME, ZORIGINALFILESIZE, ZTIMEZONEOFFSET, ZTIMEZONENAME) VALUES (?,?,?,?,?)',
  );
  const cam = db.prepare('INSERT INTO ZEXTENDEDATTRIBUTES (Z_PK, ZCAMERAMAKE, ZCAMERAMODEL) VALUES (?,?,?)');

  // 1) 一般照片：2010-01-02（+0800），原圖在本機
  cam.run(1, 'SONY', 'A7');
  asset.run(1, 'PPPP-0001', 'PPPP-0001.jpeg', 'P', cd('2010-01-02T01:00:00Z'), 600, 400, 0, 0, 'public.jpeg', 0, 1);
  extra.run(1, 'IMG_1000.JPG', 1000, 28800, 'GMT+0800');

  // 2) Live Photo：照片 + 同名 MOV，兩者原圖都在本機
  cam.run(2, 'Apple', 'iPhone 15');
  asset.run(2, 'QQQQ-0002', 'QQQQ-0002.heic', 'Q', cd('2011-03-04T05:06:07Z'), 600, 400, 0, 0, 'public.heic', 0, 2);
  extra.run(2, 'IMG_1001.HEIC', 2000, 28800, 'GMT+0800');
  asset.run(3, 'RRRR-0003', 'RRRR-0003.mov', 'R', cd('2011-03-04T05:06:08Z'), 600, 400, 1, 0, 'com.apple.quicktime-movie', 0, null);
  extra.run(3, 'IMG_1001.MOV', 3000, 28800, 'GMT+0800');

  // 3) 缺原圖（iCloud 未下載）
  cam.run(4, 'Canon', 'EOS R5');
  asset.run(4, 'SSSS-0004', 'SSSS-0004.arw', 'S', cd('2012-06-07T08:00:00Z'), 600, 400, 0, 0, 'com.sony.arw-raw-image', 0, 4);
  extra.run(4, 'IMG_1002.ARW', 4000, 28800, 'GMT+0800');
  db.close();

  for (const [dir, name] of [['P', 'PPPP-0001.jpeg'], ['Q', 'QQQQ-0002.heic'], ['R', 'RRRR-0003.mov']]) {
    const full = path.join(originals, dir, name);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, 'fake-original-' + name);
  }
  return { lib, originals };
}

module.exports = { makeFakeLibrary };
