'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');
const { DEFAULT_LIBRARY, findLibrary, listLibraryAssets, listLibraryCandidates } = require('../core/photos');
const { exportOriginal, exportWithRetry, checkAutomation } = require('../core/applescript');

const CORE_EPOCH_MS = Date.UTC(2001, 0, 1);
/** ISO 時間 → Core Data 秒數（2001-01-01 起算）。 */
const cd = (iso) => (Date.parse(iso) - CORE_EPOCH_MS) / 1000;

// 依 poc/photos_poc.py 的查詢所需的欄位建最小 schema（一個元素一句 SQL）
const SCHEMA = [
  'CREATE TABLE ZASSET (Z_PK INTEGER PRIMARY KEY, ZUUID TEXT, ZFILENAME TEXT, ZDIRECTORY TEXT, ZDATECREATED REAL, ZWIDTH INTEGER, ZHEIGHT INTEGER, ZKIND INTEGER, ZKINDSUBTYPE INTEGER, ZUNIFORMTYPEIDENTIFIER TEXT, ZTRASHEDSTATE INTEGER, ZEXTENDEDATTRIBUTES INTEGER)',
  'CREATE TABLE ZADDITIONALASSETATTRIBUTES (Z_PK INTEGER PRIMARY KEY, ZASSET INTEGER, ZORIGINALFILENAME TEXT, ZORIGINALFILESIZE INTEGER, ZTIMEZONEOFFSET INTEGER, ZTIMEZONENAME TEXT)',
  'CREATE TABLE ZEXTENDEDATTRIBUTES (Z_PK INTEGER PRIMARY KEY, ZCAMERAMAKE TEXT, ZCAMERAMODEL TEXT, ZLENSMODEL TEXT)',
];

/**
 * 建立 hermetic 圖庫：<tmp>/Lib.photoslibrary/database/Photos.sqlite + originals/。
 * 不依賴使用者真實圖庫。
 */
async function makeLibrary() {
  const root = await makeTempDir('pb-photos-');
  const lib = path.join(root, 'Lib.photoslibrary');
  const dbDir = path.join(lib, 'database');
  const originals = path.join(lib, 'originals');
  await fsp.mkdir(dbDir, { recursive: true });
  await fsp.mkdir(originals, { recursive: true });

  const dbPath = path.join(dbDir, 'Photos.sqlite');
  const db = new DatabaseSync(dbPath);
  for (const sql of SCHEMA) db.exec(sql);

  const asset = db.prepare(
    'INSERT INTO ZASSET (Z_PK, ZUUID, ZFILENAME, ZDIRECTORY, ZDATECREATED, ZWIDTH, ZHEIGHT, ZKIND, ZKINDSUBTYPE, ZUNIFORMTYPEIDENTIFIER, ZTRASHEDSTATE, ZEXTENDEDATTRIBUTES) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  const extra = db.prepare(
    'INSERT INTO ZADDITIONALASSETATTRIBUTES (ZASSET, ZORIGINALFILENAME, ZORIGINALFILESIZE, ZTIMEZONEOFFSET, ZTIMEZONENAME) VALUES (?,?,?,?,?)',
  );
  const cam = db.prepare('INSERT INTO ZEXTENDEDATTRIBUTES (Z_PK, ZCAMERAMAKE, ZCAMERAMODEL) VALUES (?,?,?)');

  // 1) 一般 JPGE 照片，相機、原圖在本機
  cam.run(1, 'SONY', 'ILCE-7M3');
  asset.run(1, 'AAAA-0001', 'AAAA-0001.jpeg', 'A', cd('2022-01-20T07:30:45Z'), 6000, 4000, 0, 0, 'public.jpeg', 0, 1);
  extra.run(1, 'IMG_0001.JPG', 1000, 28800, 'GMT+0800');

  // 2) Live Photo：照片 + 同名 MOV（照片原圖在本機，影片原圖不在）
  asset.run(2, 'BBBB-0002', 'BBBB-0002.heic', 'B', cd('2023-05-06T03:00:00Z'), 4032, 3024, 0, 0, 'public.heic', 0, null);
  extra.run(2, 'IMG_0002.HEIC', 2000, 28800, 'GMT+0800');
  asset.run(3, 'CCCC-0003', 'CCCC-0003.mov', 'C', cd('2023-05-06T03:00:02Z'), 1920, 1080, 1, 0, 'com.apple.quicktime-movie', 0, null);
  extra.run(3, 'IMG_0002.MOV', 3000, 28800, 'GMT+0800');

  // 3) 獨立影片，原圖在本機
  asset.run(4, 'DDDD-0004', 'DDDD-0004.mp4', 'D', cd('2021-11-11T10:00:00Z'), 1920, 1080, 1, 0, 'public.mpeg-4', 0, null);
  extra.run(4, 'IMG_0003.MP4', 4000, 28800, 'GMT+0800');

  // 4) RAW，原圖不在本機（iCloud 優化儲存）
  cam.run(5, 'Canon', 'Canon EOS R5');
  asset.run(5, 'EEEE-0005', 'EEEE-0005.arw', 'E', cd('2020-07-04T12:00:00Z'), 8192, 5464, 0, 0, 'com.sony.arw-raw-image', 0, 5);
  extra.run(5, 'IMG_0004.ARW', 5000, 28800, 'GMT+0800');

  // 5) 已刪除（垃圾桶）→ 不應列出
  asset.run(6, 'FFFF-0006', 'FFFF-0006.jpeg', 'F', cd('2019-01-01T00:00:00Z'), 100, 100, 0, 0, 'public.jpeg', 1, null);
  extra.run(6, 'IMG_TRASH.JPG', 9999, 28800, 'GMT+0800');

  // 6) 缺 ZORIGINALFILENAME、缺相機、缺日期 → 退回內部檔名
  asset.run(7, 'GGGG-0007', 'GGGG-0007.jpeg', 'G', null, null, null, 0, 0, 'public.jpeg', 0, null);

  // 7) 時區位移為負：UTC 已跨日，拍攝地日期要回推一天
  asset.run(8, 'HHHH-0008', 'HHHH-0008.jpeg', 'H', cd('2022-03-01T02:00:00Z'), 1000, 1000, 0, 0, 'public.jpeg', 0, null);
  extra.run(8, 'IMG_0005.JPG', 6000, -18000, 'GMT-0500');

  db.close();

  // 原圖檔案（只 create 需要的）
  const files = [
    ['A', 'AAAA-0001.jpeg'],
    ['B', 'BBBB-0002.heic'],
    ['D', 'DDDD-0004.mp4'],
    ['H', 'HHHH-0008.jpeg'],
  ];
  for (const [dir, name] of files) {
    const full = path.join(originals, dir, name);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, 'x');
  }
  return { root, lib, dbPath, originals };
}

test('photos：findLibrary 解析圖庫路徑（目錄 / DB 路徑 / 不存在）', async () => {
  const { root, lib, dbPath } = await makeLibrary();
  try {
    assert.match(DEFAULT_LIBRARY, /Pictures\/Photos Library\.photoslibrary$/);

    const byDir = await findLibrary(lib);
    assert.equal(byDir.path, lib);
    assert.equal(byDir.exists, true);
    assert.equal(byDir.dbPath, dbPath);

    const byDb = await findLibrary(dbPath);
    assert.equal(byDb.path, lib);
    assert.equal(byDb.exists, true);
    assert.equal(byDb.dbPath, dbPath);

    const missing = await findLibrary(path.join(root, 'NoSuch.photoslibrary'));
    assert.equal(missing.exists, false);
    assert.equal(missing.dbPath, null);
    assert.equal(listLibraryAssets(path.join(root, 'NoSuch.photoslibrary')).length, 0);
  } finally {
    await cleanup(root);
  }
});

test('photos：listLibraryAssets 讀清單、日期、機種、原圖存在與種類', async () => {
  const { root, lib, dbPath } = await makeLibrary();
  try {
    const assets = listLibraryAssets(lib);
    const byUuid = new Map(assets.map((a) => [a.uuid, a]));

    // 垃圾桶資產不得列出；Live Photo 的 MOV 已被合併
    assert.equal(byUuid.has('FFFF-0006'), false);
    assert.equal(byUuid.has('CCCC-0003'), false);
    assert.equal(assets.length, 6);

    const photo = byUuid.get('AAAA-0001');
    assert.deepEqual(
      { ...photo, liveVideo: photo.liveVideo },
      {
        uuid: 'AAAA-0001',
        filename: 'IMG_0001.JPG',
        date: '2022-01-20',
        dateSource: 'db',
        make: 'SONY',
        model: 'ILCE-7M3',
        camera: 'SONY ILCE-7M3',
        width: 6000,
        height: 4000,
        size: 1000,
        kind: 'photo',
        originalPath: path.join(lib, 'originals', 'A', 'AAAA-0001.jpeg'),
        hasOriginal: true,
        liveVideo: null,
      },
    );

    const live = byUuid.get('BBBB-0002');
    assert.equal(live.kind, 'live');
    assert.equal(live.filename, 'IMG_0002.HEIC');
    assert.equal(live.hasOriginal, true);
    assert.equal(live.size, 2000);
    assert.deepEqual(live.liveVideo, {
      uuid: 'CCCC-0003',
      filename: 'IMG_0002.MOV',
      size: 3000,
      originalPath: null,
      hasOriginal: false,
    });

    const video = byUuid.get('DDDD-0004');
    assert.equal(video.kind, 'video');
    assert.equal(video.hasOriginal, true);

    const raw = byUuid.get('EEEE-0005');
    assert.equal(raw.kind, 'raw');
    assert.equal(raw.camera, 'Canon EOS R5');
    assert.equal(raw.hasOriginal, false);
    assert.equal(raw.originalPath, null);
    assert.equal(raw.size, 5000, 'size 取自 DB 欄位，不 stat 檔案');

    const bare = byUuid.get('GGGG-0007');
    assert.equal(bare.filename, 'GGGG-0007.jpeg', '缺原始檔名時退回內部檔名');
    assert.equal(bare.camera, null);
    assert.equal(bare.date, null);
    assert.equal(bare.dateSource, null);
    assert.equal(bare.kind, 'photo');
    assert.equal(bare.hasOriginal, false);

    // 拍攝地時區優先於 UTC 日期
    assert.equal(byUuid.get('HHHH-0008').date, '2022-02-28');

    // 新到舊排序（無日期者最後）
    assert.deepEqual(
      assets.map((a) => a.uuid),
      ['BBBB-0002', 'HHHH-0008', 'AAAA-0001', 'DDDD-0004', 'EEEE-0005', 'GGGG-0007'],
    );

    // 也可以直接傳 DB 路徑
    assert.equal(listLibraryAssets(dbPath).length, 6);
  } finally {
    await cleanup(root);
  }
});

async function liveLibrary(t, sql) {
  const { root, lib, dbPath } = await makeLibrary();
  t.after(() => cleanup(root));
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('ALTER TABLE ZASSET ADD COLUMN ZPLAYBACKSTYLE INTEGER; ' + sql);
  } finally {
    db.close();
  }
  return lib;
}

test('photos：原生 Live Photo 依同一資產的原始影片辨識，不因多筆資源重複或吞掉同名 MOV', async t => {
  const lib = await liveLibrary(t, `
    UPDATE ZASSET SET ZKINDSUBTYPE=2, ZPLAYBACKSTYLE=CASE Z_PK WHEN 1 THEN 1 WHEN 2 THEN 3 ELSE 5 END
      WHERE Z_PK IN (1,2,3,7);
    CREATE TABLE ZINTERNALRESOURCE (ZASSET INTEGER, ZRESOURCETYPE INTEGER, ZVERSION INTEGER, ZTRASHEDSTATE INTEGER);
    INSERT INTO ZINTERNALRESOURCE VALUES (1,3,0,NULL),(2,3,0,0),(2,3,0,0),(3,3,0,0),(7,3,0,0),(8,3,0,0);
  `);
  for (const list of [listLibraryAssets, listLibraryCandidates]) {
    const assets = list(lib);
    assert.equal(assets.length, 7);
    for (const uuid of ['AAAA-0001', 'BBBB-0002', 'GGGG-0007']) {
      const asset = assets.find(a => a.uuid === uuid);
      assert.equal(asset.kind, 'live');
      assert.equal(asset.nativeLive, true);
      assert.equal(asset.liveVideo, null);
    }
    assert.equal(assets.find(a => a.uuid === 'CCCC-0003').kind, 'video');
    assert.equal(assets.find(a => a.uuid === 'HHHH-0008').kind, 'photo');
  }
});

test('photos：缺少原始影片時，不把已刪除、其他版本、其他種類或其他資產的資源當 Live', async t => {
  const lib = await liveLibrary(t, `
    UPDATE ZASSET SET ZKINDSUBTYPE=2, ZPLAYBACKSTYLE=3 WHERE Z_PK IN (1,2,7,8);
    CREATE TABLE ZINTERNALRESOURCE (ZASSET INTEGER, ZRESOURCETYPE INTEGER, ZVERSION INTEGER, ZTRASHEDSTATE INTEGER);
    INSERT INTO ZINTERNALRESOURCE VALUES (1,3,1,0),(2,3,0,1),(7,1,0,0),(99,3,0,0);
  `);
  for (const list of [listLibraryAssets, listLibraryCandidates]) {
    const assets = list(lib);
    assert.equal(assets.filter(a => a.kind === 'photo').length, 4);
    assert.equal(assets.find(a => a.uuid === 'CCCC-0003').kind, 'video');
    assert.ok(!assets.some(a => a.nativeLive));
  }
});

test('photos：資源表無版本欄仍檢查影片，明確靜態照片不配對同名 MOV', async t => {
  const lib = await liveLibrary(t, `
    UPDATE ZASSET SET ZKINDSUBTYPE=2 WHERE Z_PK IN (1,7);
    UPDATE ZASSET SET ZPLAYBACKSTYLE=1 WHERE Z_PK=2;
    CREATE TABLE ZINTERNALRESOURCE (ZASSET INTEGER, ZRESOURCETYPE INTEGER);
    INSERT INTO ZINTERNALRESOURCE VALUES (1,3),(2,3);
  `);
  for (const list of [listLibraryAssets, listLibraryCandidates]) {
    const assets = list(lib);
    assert.equal(assets.find(a => a.uuid === 'AAAA-0001').nativeLive, true);
    assert.equal(assets.find(a => a.uuid === 'GGGG-0007').kind, 'photo');
    assert.equal(assets.find(a => a.uuid === 'BBBB-0002').kind, 'photo');
    assert.equal(assets.find(a => a.uuid === 'CCCC-0003').kind, 'video');
  }
});

test('photos：無資源表或必要欄位時，依子型別或播放型態回退，不猜配明確靜態照片', async t => {
  for (const schema of [
    '',
    'CREATE TABLE ZINTERNALRESOURCE (ZASSET INTEGER)',
    'CREATE TABLE ZINTERNALRESOURCE (ZRESOURCETYPE INTEGER)',
  ]) {
    const lib = await liveLibrary(t, `
      UPDATE ZASSET SET ZKINDSUBTYPE=2, ZPLAYBACKSTYLE=1 WHERE Z_PK=1;
      UPDATE ZASSET SET ZPLAYBACKSTYLE=1 WHERE Z_PK=2;
      UPDATE ZASSET SET ZPLAYBACKSTYLE=3 WHERE Z_PK=7;
      ${schema}
    `);
    for (const list of [listLibraryAssets, listLibraryCandidates]) {
      const assets = list(lib);
      assert.equal(assets.find(a => a.uuid === 'AAAA-0001').nativeLive, true);
      const playbackLive = assets.find(a => a.uuid === 'GGGG-0007');
      assert.equal(playbackLive.kind, 'live');
      assert.equal(playbackLive.nativeLive, true);
      assert.equal(playbackLive.liveVideo, null);
      assert.equal(assets.find(a => a.uuid === 'BBBB-0002').kind, 'photo');
      assert.equal(assets.find(a => a.uuid === 'CCCC-0003').kind, 'video');
    }
  }
});

test('photos：缺少子型別與播放欄位的舊圖庫仍可用同名、時間配對', async t => {
  const lib = await liveLibrary(t, `
    ALTER TABLE ZASSET DROP COLUMN ZKINDSUBTYPE;
    ALTER TABLE ZASSET DROP COLUMN ZPLAYBACKSTYLE;
  `);
  for (const list of [listLibraryAssets, listLibraryCandidates]) {
    const assets = list(lib);
    const live = assets.find(a => a.uuid === 'BBBB-0002');
    assert.equal(live.kind, 'live');
    assert.equal(live.nativeLive, undefined);
    assert.equal(live.liveVideo.uuid, 'CCCC-0003');
    assert.equal(assets.length, 6);
  }
});

test('photos：Live Photo 配對優先挑非 RAW 照片', async () => {
  const root = await makeTempDir('pb-photos-raw-');
  const lib = path.join(root, 'Lib.photoslibrary');
  await fsp.mkdir(path.join(lib, 'database'), { recursive: true });
  const db = new DatabaseSync(path.join(lib, 'database', 'Photos.sqlite'));
  for (const sql of SCHEMA) db.exec(sql);
  const asset = db.prepare(
    'INSERT INTO ZASSET (Z_PK, ZUUID, ZFILENAME, ZDIRECTORY, ZDATECREATED, ZKIND, ZUNIFORMTYPEIDENTIFIER, ZTRASHEDSTATE) VALUES (?,?,?,?,?,?,?,0)',
  );
  const extra = db.prepare('INSERT INTO ZADDITIONALASSETATTRIBUTES (ZASSET, ZORIGINALFILENAME, ZORIGINALFILESIZE) VALUES (?,?,?)');
  asset.run(1, 'RAW-1', 'RAW-1.dng', '1', cd('2024-02-02T00:00:00Z'), 0, 'com.adobe.raw-image');
  extra.run(1, 'IMG_0100.DNG', 10);
  asset.run(2, 'JPG-1', 'JPG-1.jpeg', '2', cd('2024-02-02T00:00:01Z'), 0, 'public.jpeg');
  extra.run(2, 'IMG_0100.JPG', 20);
  asset.run(3, 'MOV-1', 'MOV-1.mov', '3', cd('2024-02-02T00:00:02Z'), 1, 'com.apple.quicktime-movie');
  extra.run(3, 'IMG_0100.MOV', 30);
  db.close();

  try {
    const assets = listLibraryAssets(lib);
    assert.equal(assets.length, 2);
    const live = assets.find((a) => a.kind === 'live');
    assert.equal(live.uuid, 'JPG-1');
    assert.equal(live.liveVideo.filename, 'IMG_0100.MOV');
    assert.equal(assets.find((a) => a.uuid === 'RAW-1').kind, 'raw');
  } finally {
    await cleanup(root);
  }
});

// ---- AppleScript（不真的呼叫 Photos：注入假 exec）----

function fakeExec(handler) {
  const calls = [];
  const exec = async (script, options) => {
    calls.push({ script, options });
    return handler(script, options);
  };
  return { exec, calls };
}

test('applescript：exportOriginal 匯出後改名為 <uuid>.<原副檔名>', async () => {
  const root = await makeTempDir('pb-osa-');
  const destDir = path.join(root, 'export test');
  const uuid = '11111111-2222-3333-4444-555555555555';
  try {
    const { exec, calls } = fakeExec(async (script) => {
      // 模擬 Photos 以「原始檔名」寫入 destDir
      await fsp.mkdir(destDir, { recursive: true });
      await fsp.writeFile(path.join(destDir, 'IMG_9999.JPG'), Buffer.alloc(1234, 7));
      return { stdout: '', stderr: '' };
    });

    const result = await exportOriginal({ uuid, destDir, exec });
    assert.deepEqual(result, {
      ok: true,
      path: path.join(destDir, uuid + '.JPG'),
      size: 1234,
      error: null,
    });
    assert.equal(fs.existsSync(path.join(destDir, 'IMG_9999.JPG')), false, '匯出檔已改名');
    assert.equal(fs.statSync(result.path).size, 1234);

    assert.equal(calls.length, 1);
    assert.match(calls[0].script, /tell application "Photos"/);
    assert.ok(calls[0].script.includes('media item id "' + uuid + '"'));
    assert.ok(calls[0].script.includes('POSIX file "' + destDir + '"'));
    assert.ok(calls[0].script.includes('using originals true'));
    assert.equal(calls[0].options.timeoutMs, 60000, '預設逾時 60s');
  } finally {
    await cleanup(root);
  }
});

test('applescript：exportOriginal 逾時回傳 timeout（不丟例外）', async () => {
  const root = await makeTempDir('pb-osa-');
  try {
    const { exec } = fakeExec(async () => {
      throw Object.assign(new Error('osascript timeout'), { killed: true, code: 'TIMEOUT' });
    });
    const result = await exportOriginal({ uuid: 'U-1', destDir: path.join(root, 'out'), timeoutMs: 50, exec });
    assert.deepEqual(result, { ok: false, path: null, size: null, error: 'timeout' });
  } finally {
    await cleanup(root);
  }
});

test('applescript：exportOriginal 未授權自動化 / 沒有匯出檔', async () => {
  const root = await makeTempDir('pb-osa-');
  try {
    const denied = fakeExec(async () => {
      throw Object.assign(new Error('execution error'), {
        stderr: 'execution error: 未獲授權傳送 Apple event 給 Photos。 (-1743)',
      });
    });
    assert.deepEqual(await exportOriginal({ uuid: 'U-2', destDir: path.join(root, 'a'), exec: denied.exec }), {
      ok: false,
      path: null,
      size: null,
      error: 'automation-denied',
    });

    const silent = fakeExec(async () => ({ stdout: '', stderr: '' }));
    assert.deepEqual(await exportOriginal({ uuid: 'U-3', destDir: path.join(root, 'b'), exec: silent.exec }), {
      ok: false,
      path: null,
      size: null,
      error: 'exported-file-not-found',
    });
  } finally {
    await cleanup(root);
  }
});

test('applescript：exportWithRetry 逾時會重試，第二次成功（並通知重試事件）', async () => {
  const root = await makeTempDir('pb-osa-');
  const destDir = path.join(root, 'retry');
  const uuid = 'RETRY-1';
  try {
    let call = 0;
    const { exec, calls } = fakeExec(async () => {
      call += 1;
      if (call === 1) {
        throw Object.assign(new Error('osascript timeout'), { killed: true, code: 'TIMEOUT' });
      }
      await fsp.mkdir(destDir, { recursive: true });
      await fsp.writeFile(path.join(destDir, 'IMG_0001.JPG'), Buffer.alloc(321, 3));
      return { stdout: '', stderr: '' };
    });

    const retries = [];
    const result = await exportWithRetry({
      uuid,
      destDir,
      exec,
      timeouts: [50, 100],
      retryDelayMs: 0,
      sleep: async () => {},
      onRetry: (info) => retries.push({ attempt: info.attempt, of: info.of, error: info.error }),
    });

    assert.equal(result.ok, true);
    assert.equal(result.attempts, 2);
    assert.equal(fs.statSync(result.path).size, 321);
    assert.deepEqual(retries, [{ attempt: 1, of: 2, error: 'timeout' }]);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].options.timeoutMs, 100, '重試用更長的逾時');
  } finally {
    await cleanup(root);
  }
});

test('applescript：exportWithRetry 遇到不可重試的錯誤只跑一次', async () => {
  const root = await makeTempDir('pb-osa-');
  try {
    const { exec, calls } = fakeExec(async () => {
      throw Object.assign(new Error('execution error'), {
        stderr: 'execution error: 未獲授權傳送 Apple event 給 Photos。 (-1743)',
      });
    });
    const result = await exportWithRetry({
      uuid: 'RETRY-2',
      destDir: path.join(root, 'denied'),
      exec,
      timeouts: [50, 100, 200],
      sleep: async () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'automation-denied');
    assert.equal(result.attempts, 1);
    assert.equal(calls.length, 1);
  } finally {
    await cleanup(root);
  }
});

test('applescript：exportOriginal 覆蓋既有同名檔、Live Photo 取照片而非 MOV', async () => {
  const root = await makeTempDir('pb-osa-');
  const destDir = path.join(root, 'out');
  const uuid = 'LIVE-0001';
  try {
    await fsp.mkdir(destDir, { recursive: true });
    await fsp.writeFile(path.join(destDir, uuid + '.HEIC'), 'stale');

    const { exec } = fakeExec(async () => {
      await fsp.writeFile(path.join(destDir, 'IMG_0007.HEIC'), Buffer.alloc(64, 1));
      await fsp.writeFile(path.join(destDir, 'IMG_0007.MOV'), Buffer.alloc(999, 2));
      return { stdout: '', stderr: '' };
    });

    const result = await exportOriginal({ uuid, destDir, exec });
    assert.equal(result.ok, true);
    assert.equal(result.path, path.join(destDir, uuid + '.HEIC'));
    assert.equal(result.size, 64, '照片優先於同批匯出的 MOV');
    assert.equal(fs.statSync(result.path).size, 64, '舊檔已被覆蓋');
  } finally {
    await cleanup(root);
  }
});

test('applescript：checkAutomation 授權成功與失敗', async () => {
  const ok = fakeExec(async () => ({ stdout: 'Photos\n', stderr: '' }));
  assert.deepEqual(await checkAutomation({ exec: ok.exec }), { ok: true, error: null });
  assert.equal(ok.calls[0].script, 'tell application "Photos" to get name');

  const denied = fakeExec(async () => {
    throw Object.assign(new Error('boom'), { stderr: 'Not authorized to send Apple events to Photos. (-1743)' });
  });
  assert.deepEqual(await checkAutomation({ exec: denied.exec }), { ok: false, error: 'automation-denied' });

  const timeout = fakeExec(async () => {
    throw Object.assign(new Error('x'), { killed: true });
  });
  assert.deepEqual(await checkAutomation({ exec: timeout.exec }), { ok: false, error: 'timeout' });
});

test('photos：一張照片只併一支同名影片，多出的影片仍單獨列出', async () => {
  const root = await makeTempDir('pb-photos-multi-');
  const lib = path.join(root, 'Lib.photoslibrary');
  await fsp.mkdir(path.join(lib, 'database'), { recursive: true });
  const db = new DatabaseSync(path.join(lib, 'database', 'Photos.sqlite'));
  for (const sql of SCHEMA) db.exec(sql);
  const asset = db.prepare(
    'INSERT INTO ZASSET (Z_PK, ZUUID, ZFILENAME, ZDIRECTORY, ZDATECREATED, ZKIND, ZUNIFORMTYPEIDENTIFIER, ZTRASHEDSTATE) VALUES (?,?,?,?,?,?,?,0)',
  );
  const extra = db.prepare('INSERT INTO ZADDITIONALASSETATTRIBUTES (ZASSET, ZORIGINALFILENAME, ZORIGINALFILESIZE) VALUES (?,?,?)');
  asset.run(1, 'STILL-1', 'STILL-1.jpeg', '1', cd('2024-04-01T00:00:00Z'), 0, 'public.jpeg');
  extra.run(1, 'IMG_0200.JPG', 10);
  asset.run(2, 'MOV-A', 'MOV-A.mov', '2', cd('2024-04-01T00:00:00Z'), 1, 'com.apple.quicktime-movie');
  extra.run(2, 'IMG_0200.MOV', 20);
  asset.run(3, 'MOV-B', 'MOV-B.mov', '3', cd('2024-04-02T00:00:00Z'), 1, 'com.apple.quicktime-movie');
  extra.run(3, 'IMG_0200.MOV', 30);
  db.close();

  try {
    const assets = listLibraryAssets(lib);
    assert.equal(assets.length, 2, '照片 + 未被併入的影片');
    const live = assets.find((a) => a.uuid === 'STILL-1');
    assert.equal(live.kind, 'live');
    assert.equal(live.liveVideo.filename, 'IMG_0200.MOV');
    const leftover = assets.find((a) => a.uuid !== 'STILL-1');
    assert.equal(leftover.kind, 'video');
  } finally {
    await cleanup(root);
  }
});
