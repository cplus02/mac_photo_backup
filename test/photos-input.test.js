'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { DatabaseSync } = require('node:sqlite');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');
const { makeFakeLibrary } = require('./helpers/photosLibrary');
const { listLibraryAssets } = require('../core/photos');
const { collectPhotosInput, withPhotosDownloads } = require('../electron/services/photos-input');

// production 的 ensureTarget（volume.waitForTarget → checkTarget）會先在確認過的卷宗建立 root，
// 之後才 assertTargetIdentity；替身若只回 ok:true，身分核對會撞 root_missing。
const ensureTargetAt = root => async () => {
  await fsp.mkdir(root, { recursive: true });
  return { ok: true, root };
};

async function fixture(t) {
  const root = await makeTempDir('pb-input-');
  t.after(() => cleanup(root));
  const { lib, originals } = await makeFakeLibrary(root);
  const update = sql => {
    const db = new DatabaseSync(path.join(lib, 'database/Photos.sqlite'));
    try { db.exec(sql); } finally { db.close(); }
  };
  const calls = [];
  const source = { id: 1, path: lib, label: 'Fake' };
  const opts = { sourceId: 1, pictures: root, exec: async script => {
    const dir = script.match(/POSIX file "([^"]+)"/)[1];
    const uuid = script.match(/media item id "([^"]+)"/)[1];
    calls.push(uuid);
    for (const name of opts.files) await fsp.writeFile(path.join(dir, name), name);
  }, files: ['IMG_1001.HEIC', 'IMG_1001.MOV'] };
  const missing = async () => {
    for (const d of ['Q', 'R']) await fsp.rm(path.join(originals, d), { recursive: true });
    const { downloads } = await collectPhotosInput(source);
    return downloads.filter(item => item.kind !== 'raw');
  };
  return { source, opts, calls, update, missing, staging: path.join(root, '.photo-backup-staging') };
}

test('同檔名但日期遠、時間未知或非 MOV 都各自保留', async t => {
  const { source, update } = await fixture(t);
  for (const sql of [
    'UPDATE ZASSET SET ZDATECREATED = ZDATECREATED + 86400 WHERE Z_PK=3',
    'UPDATE ZASSET SET ZDATECREATED = NULL WHERE Z_PK=3',
    `UPDATE ZASSET SET ZDATECREATED = (SELECT ZDATECREATED FROM ZASSET WHERE Z_PK=2) WHERE Z_PK=3;
     UPDATE ZADDITIONALASSETATTRIBUTES SET ZORIGINALFILENAME = 'IMG_1001.MP4' WHERE ZASSET=3`,
  ]) {
    update(sql);
    const list = listLibraryAssets(source.path);
    assert.equal(list.length, 4);
    assert.equal(list.find(item => item.uuid === 'RRRR-0003').kind, 'video');
  }
});

test('舊 #video 不把異日的獨立影片配回照片，雲端影片仍以自己的 UUID 下載', async t => {
  const { source, opts, update, calls } = await fixture(t);
  const db = require('../core/indexdb').openIndex(path.join(opts.pictures, 'index.db'));
  t.after(() => db.close());
  db.upsertSource({ ...source, kind: 'photos' });
  const photoPath = 'photos://QQQQ-0002';
  const oldVideo = { source_id: source.id, source_path: photoPath + '#video',
    filename: 'img_1001.mov', kind: 'video', size: 3000 };
  db.registerAsset(oldVideo);
  update("UPDATE ZASSET SET ZDATECREATED=ZDATECREATED+172800, ZDIRECTORY='missing' WHERE Z_PK=3");
  const { available, downloads } = await collectPhotosInput(source, { db });
  assert.equal(available.find(item => item.path === photoPath).kind, 'photo');
  const videos = downloads.filter(item => item.kind === 'video');
  assert.deepEqual(videos.map(item => item.path), ['photos://RRRR-0003']);
  opts.files = ['IMG_1001.MOV'];
  await withPhotosDownloads(opts, async download => {
    const video = await download(videos[0]);
    assert.equal(video.photoPath, null);
    assert.deepEqual(calls, ['RRRR-0003']);
  });
  assert.equal(db.findBySourcePath(source.id, oldVideo.source_path).size, 3000);

  // 同名但不同大小，不能只憑檔名擋掉真正要補的 MOV。
  db.registerAsset({ ...oldVideo, size: 4000 });
  const retry = await collectPhotosInput(source, { db });
  assert.ok(retry.downloads.some(item => item.synthetic && item.path === oldVideo.source_path));

  // 圖庫重新確認配對時，以影片自己的 UUID 為準，不再合成。
  update('UPDATE ZASSET SET ZDATECREATED=ZDATECREATED-172800 WHERE Z_PK=3');
  const paired = await collectPhotosInput(source, { db });
  const companion = paired.downloads.find(item => item.path === oldVideo.source_path);
  assert.equal(companion.uuid, 'RRRR-0003');
  assert.equal(companion.size, 3000);
});

test('播放型態為靜態照片時不補舊 MOV，確認為 Live Photo 時不受同名獨立影片干擾', async t => {
  const { source, opts, update } = await fixture(t);
  const db = require('../core/indexdb').openIndex(path.join(opts.pictures, 'index.db'));
  t.after(() => db.close());
  db.upsertSource({ ...source, kind: 'photos' });
  const old = { source_id: source.id, source_path: 'photos://QQQQ-0002#video',
    filename: 'IMG_1001.MOV', kind: 'video', size: 1024 };
  db.registerAsset(old);
  update(`ALTER TABLE ZASSET ADD COLUMN ZPLAYBACKSTYLE INTEGER;
    UPDATE ZASSET SET ZPLAYBACKSTYLE=1 WHERE Z_PK=2;
    UPDATE ZASSET SET ZDATECREATED=ZDATECREATED+172800, ZDIRECTORY='missing' WHERE Z_PK=3`);
  const still = await collectPhotosInput(source, { db });
  assert.equal(still.available.find(item => item.uuid === 'QQQQ-0002').kind, 'photo');
  assert.deepEqual(still.downloads.filter(item => item.kind === 'video').map(item => item.path), ['photos://RRRR-0003']);

  // 缺播放資訊時保守保留補抓；明確的 Live Photo 即使碰到同名同大小影片也要補。
  update('UPDATE ZASSET SET ZPLAYBACKSTYLE=NULL WHERE Z_PK=2');
  const unknown = await collectPhotosInput(source, { db });
  assert.ok(unknown.downloads.some(item => item.path === old.source_path));
  update('UPDATE ZASSET SET ZPLAYBACKSTYLE=3 WHERE Z_PK=2');
  db.registerAsset({ ...old, size: 3000 });
  const live = await collectPhotosInput(source, { db });
  assert.ok(live.downloads.some(item => item.synthetic && item.path === 'photos://QQQQ-0002#paired'));
  assert.ok(live.downloads.some(item => item.path === 'photos://RRRR-0003'));
});

const nativeLibrary = `ALTER TABLE ZASSET ADD COLUMN ZPLAYBACKSTYLE INTEGER;
  UPDATE ZASSET SET ZKINDSUBTYPE=2, ZPLAYBACKSTYLE=3 WHERE Z_PK=2;
  CREATE TABLE ZINTERNALRESOURCE (ZASSET INTEGER, ZRESOURCETYPE INTEGER, ZVERSION INTEGER);
  INSERT INTO ZINTERNALRESOURCE VALUES (2,3,0),(2,3,0),(2,3,2);`;

test('原生 Live：同 UUID 補 MOV，舊誤配、獨立影片與已完成的主圖保持不變', async t => {
  const { source, opts, update, calls } = await fixture(t);
  update(nativeLibrary);
  const db = require('../core/indexdb').openIndex(':memory:');
  t.after(() => db.close());
  db.upsertSource({ ...source, kind: 'photos' });
  const root = path.join(opts.pictures, 'disk');
  db.activateTarget(root);
  const progress = [];
  const collect = extra => collectPhotosInput(source, { db, ...extra, onEvent(e) {
    if (e.type === 'collecting') progress.push([e.total, e.pairedVideos]);
  } });
  const input = await collect();
  const parent = input.available.find(a => a.uuid === 'QQQQ-0002');
  const video = input.downloads.find(a => a.photoPath === parent.path);
  assert.equal(parent.kind, 'live');
  assert.equal(video.path, parent.path + '#paired');
  assert.equal(video.uuid, parent.uuid);
  assert.equal(input.available.find(a => a.uuid === 'RRRR-0003').path, 'photos://RRRR-0003');
  for (const option of [{ includeVideos: false }, { downloadMissing: false }]) {
    const filtered = await collect(option);
    assert.ok(!filtered.downloads.some(a => a.photoPath));
    assert.equal(filtered.available.find(a => a.path === parent.path).kind, 'live');
  }
  assert.deepEqual(progress, [[5, 1], [3, 0], [5, 1]]);
  const save = (item, key) => db.upsertAsset({ source_id: source.id, source_path: key,
    kind: item.kind, filename: item.filename, size: item.size, dest_path: path.join(root, item.filename), backup_status: 'done' });
  const photo = save(parent, parent.path);
  const old = save({ ...video, size: video.filename.length }, parent.path + '#video');
  db.setLinkedTo(old.id, photo.id);
  const run = async () => {
    const next = await collect();
    const donePaths = db.doneSourcePaths(source.id);
    return withPhotosDownloads({ ...opts, donePaths }, download => require('../core/backup').runBackupLanes({
      db, source, root, onlyPending: true, pollMs: 1, ensureTarget: ensureTargetAt(root),
      assets: next.available.filter(a => a.path === parent.path), downloads: next.downloads.filter(a => a.photoPath),
      downloadFn(item) { donePaths.delete(item.path); return download(item); },
    }));
  };
  assert.equal((await run()).copied, 1);
  assert.equal((await run()).total, 0);
  assert.deepEqual(calls, [parent.uuid]);
  const backed = db.findBySourcePath(source.id, video.path);
  assert.equal(backed.linked_to, photo.id);
  assert.equal(await fsp.readFile(backed.dest_path, 'utf8'), 'IMG_1001.MOV');
  assert.deepEqual(db.getAsset(photo.id), photo);
  assert.equal(db.getAsset(old.id).dest_path, old.dest_path);
});

test('原生 Live：雙檔只匯出一次，MOV 缺失、空檔或歧義不可當成成功', async t => {
  const { update, opts, calls, missing } = await fixture(t);
  update(nativeLibrary);
  const items = (await missing()).filter(a => a.uuid === 'QQQQ-0002');
  assert.equal(items.length, 2);
  const [photo, video] = items;
  await withPhotosDownloads(opts, async download => {
    const batch = await download(photo);
    assert.deepEqual(batch.map(a => a.path), [photo.path, video.path]);
    assert.deepEqual(await download(video), []);
    assert.deepEqual(calls, [photo.uuid]);
  });
  for (const files of [['IMG_1001.HEIC'], ['IMG_1001.MOV', 'OTHER.MOV'], ['IMG_1001.MP4']]) {
    opts.files = files;
    await withPhotosDownloads(opts, async download => assert.equal(await download(video), null));
  }
  opts.exec = script => fsp.writeFile(path.join(script.match(/POSIX file "([^"]+)"/)[1], video.filename), '');
  await withPhotosDownloads(opts, async download => assert.equal(await download(video), null));
});

test('舊索引的非 MOV、不同檔名或 PNG 不得單靠 #video 還原 Live Photo', async t => {
  const { source, opts, update } = await fixture(t);
  const db = require('../core/indexdb').openIndex(path.join(opts.pictures, 'index.db'));
  t.after(() => db.close());
  db.upsertSource({ ...source, kind: 'photos' });
  update('DELETE FROM ZASSET WHERE Z_PK=3');
  for (const [photo, filename] of [
    ['IMG_1001.HEIC', 'IMG_1001.MP4'],
    ['IMG_1001.JPG', 'OTHER.MOV'],
    ['IMG_1001.PNG', 'IMG_1001.MOV'],
  ]) {
    update(`UPDATE ZADDITIONALASSETATTRIBUTES SET ZORIGINALFILENAME='${photo}' WHERE ZASSET=2`);
    db.registerAsset({ source_id: source.id, source_path: 'photos://QQQQ-0002#video', kind: 'video', filename });
    const { available, downloads } = await collectPhotosInput(source, { db });
    assert.equal(available.find(item => item.uuid === 'QQQQ-0002').kind, 'photo');
    assert.ok(!downloads.some(item => item.synthetic));
  }
});

test('收集 4 筆只需 4 次非同步原圖 stat，保留影片自己的 metadata', async t => {
  const { source, update } = await fixture(t);
  update('UPDATE ZASSET SET ZWIDTH=1920, ZHEIGHT=1080 WHERE Z_PK=3');
  const sync = t.mock.method(fs, 'statSync');
  const asyncStat = t.mock.method(fsp, 'stat');
  const events = [];
  const { available, downloads } = await collectPhotosInput(source, { onEvent: e => events.push(e) });
  assert.equal(events.find(e => e.type === 'collecting').pairedVideos, 1);
  const count = spy => spy.mock.calls.filter(call => String(call.arguments[0]).includes('/originals/')).length;
  assert.equal(count(sync), 0);
  assert.equal(count(asyncStat), 4);
  assert.equal(available.length, 3);
  assert.equal(downloads.length, 1);
  const video = available.find(item => item.kind === 'video');
  assert.equal(video.width, 1920);
  assert.equal(video.camera, null);
  assert.equal(video.photoPath, 'photos://QQQQ-0002');
  const filtered = await collectPhotosInput(source, { includeVideos: false, downloadMissing: false });
  assert.equal(filtered.available.length, 2);
  assert.deepEqual(filtered.downloads, []);
});

test('Live MOV 跟主圖歸檔但保留影片索引，同名未配對影片獨立分類', async t => {
  const { source, opts, update } = await fixture(t);
  const db = require('../core/indexdb').openIndex(path.join(opts.pictures, 'index.db'));
  t.after(() => db.close());
  const registered = db.upsertSource({ ...source, kind: 'photos' });
  for (const paired of [true, false]) {
    if (!paired) update('UPDATE ZASSET SET ZDATECREATED = ZDATECREATED + 86400 WHERE Z_PK=3');
    const { available } = await collectPhotosInput(source);
    const video = available.find(a => a.kind === 'video');
    const root = path.join(opts.pictures, String(paired));
    const result = await require('../core/backup').runBackupLanes({
      db, source: registered, root, assets: available, ensureTarget: ensureTargetAt(root),
    });
    assert.equal(result.copied, 3);
    const row = db.findBySourcePath(registered.id, video.path);
    assert.equal(row.kind, 'video');
    assert.equal(row.camera_model, null);
    assert.equal(row.captured_at, video.date);
    assert.equal(row.dest_path, path.join(root, '2011', paired ? '2011-03-04' : '2011-03-05',
      paired ? 'Apple iPhone 15' : 'UNKNOWN_CAMERA', 'IMG_1001.MOV'));
  }
});

test('雙檔一次匯出，獨立 UUID 不重複，release 可重入且不刪另一檔', async t => {
  const { opts, calls, missing, update } = await fixture(t);
  update('UPDATE ZASSET SET ZWIDTH=1920 WHERE Z_PK=3');
  const [photo, video] = await missing();
  await withPhotosDownloads(opts, async download => {
    const [a, b] = await download(photo);
    assert.equal(b.uuid, 'RRRR-0003');
    assert.equal(b.path, video.path);
    assert.equal(b.photoPath, a.path);
    assert.equal(b.width, 1920);
    assert.equal(b.camera, null);
    assert.equal(b.archiveMeta.camera, a.camera);
    assert.equal(b.archiveMeta.date, a.date);
    assert.equal(a.camera, 'Apple iPhone 15');
    assert.deepEqual(await download(video), []);
    assert.deepEqual(calls, [photo.uuid]);
    await Promise.all([a.release(), a.release()]);
    assert.equal(fs.existsSync(a.filePath), false);
    assert.equal(await fsp.readFile(b.filePath, 'utf8'), 'IMG_1001.MOV');
    await b.release();
    assert.equal(fs.existsSync(path.dirname(b.filePath)), false);
  });
});

test('照片 done 只補影片、影片 done 只補照片、錯名 MOV 由獨立 UUID 另補', async t => {
  const { opts, calls, missing } = await fixture(t);
  const [photo, video] = await missing();
  await withPhotosDownloads({ ...opts, donePaths: new Set([photo.path]) }, async download => {
    assert.deepEqual(await download(photo), []);
    const mov = await download(video);
    assert.equal(mov.kind, 'video');
    assert.equal(await fsp.readFile(mov.filePath, 'utf8'), video.filename);
  });
  await withPhotosDownloads({ ...opts, donePaths: new Set([video.path]) }, async download => {
    assert.equal((await download(photo)).path, photo.path);
  });
  await withPhotosDownloads(opts, async download => {
    opts.files = ['IMG_1001.HEIC', 'WRONG.MOV'];
    assert.equal((await download(photo)).path, photo.path);
    opts.files = ['IMG_1001.MOV'];
    assert.equal((await download(video)).path, video.path);
  });
  assert.deepEqual(calls, [video.uuid, photo.uuid, photo.uuid, video.uuid]);
});

test('無影片列仍接收同次匯出 MOV；中斷清理不影響另一工作', async t => {
  const { opts, missing, update, staging } = await fixture(t);
  update('DELETE FROM ZASSET WHERE Z_PK=3');
  const [photo] = await missing();
  await withPhotosDownloads(opts, async outer => {
    const [a, b] = await outer(photo);
    assert.equal(a.kind, 'live');
    assert.equal(b.path, a.path + '#video');
    assert.equal(b.archiveMeta.kind, a.kind);
    assert.equal(b.archiveMeta.filename, a.filename);
    await assert.rejects(withPhotosDownloads({ ...opts, includeVideos: false }, async inner => {
      assert.equal((await inner(photo)).path, photo.path);
      throw new Error('cancel');
    }), /cancel/);
    assert.ok(fs.existsSync(b.filePath));
  });
  assert.deepEqual(await fsp.readdir(staging), []);
});

test('影片已在本機或關閉影片時不重複交付同次匯出的 MOV', async t => {
  const { source, opts, update } = await fixture(t);
  update("UPDATE ZASSET SET ZDIRECTORY='missing' WHERE Z_PK=2");
  for (const includeVideos of [true, false]) {
    const { downloads, available } = await collectPhotosInput(source, { includeVideos });
    assert.equal(available.some(a => a.kind === 'video'), includeVideos);
    await withPhotosDownloads(opts, async download => {
      const photo = downloads.find(a => a.kind === 'live');
      assert.equal((await download(photo)).path, photo.path);
    });
  }
});

async function laneFixture(t) {
  const { opts, update, missing, staging, source: library } = await fixture(t);
  update('DELETE FROM ZASSET WHERE Z_PK=3');
  const [photo] = await missing();
  photo.size = photo.filename.length;
  const db = require('../core/indexdb').openIndex(path.join(opts.pictures, 'index.db'));
  t.after(() => db.close());
  const source = db.upsertSource({ ...library, kind: 'photos' });
  const run = async (disk, { failedOnly, ...extra } = {}) => {
    const input = await collectPhotosInput(source, { db });
    const failed = failedOnly && new Set(db.listRetryPaths(source.id));
    const downloads = input.downloads.filter(item => item.kind !== 'raw' && (!failed || failed.has(item.path)));
    if (downloads[0]?.path === photo.path) downloads[0].size = photo.size;
    const donePaths = db.doneSourcePaths(source.id);
    const root = path.join(opts.pictures, disk);
    return withPhotosDownloads({ ...opts, donePaths }, async download => {
      const result = await require('../core/backup').runBackupLanes({
        db, source, downloads, onlyPending: true, pollMs: 1,
        root, ensureTarget: ensureTargetAt(root),
        downloadFn(item) { donePaths.delete(item.path); return download(item); }, ...extra,
      });
      // 工作區尚未移除，確認 lane 本身已釋放所有匯出檔。
      const [job] = await fsp.readdir(staging);
      assert.deepEqual(await fsp.readdir(path.join(staging, job)), []);
      return result;
    });
  };
  return { run, db, photo, opts, source };
}

test('合成 MOV 寫入後連回 Live Photo，預設只顯示一張', async t => {
  const { run, db, photo } = await laneFixture(t);
  await run('A');
  const parent = db.findBySourcePath(1, photo.path);
  assert.equal(db.findBySourcePath(1, photo.path + '#video').linked_to, parent.id);
  assert.equal(db.listAssets().total, 1);
  assert.equal(db.listAssets().rows[0].kind, 'live');
  assert.equal(db.listAssets({ includeLinked: true }).total, 2);
});

test('首次合成 MOV 複製失敗，只重試 failed 影片，保留照片與關聯', async t => {
  const { run, db, photo } = await laneFixture(t);
  const fsutil = require('../core/fsutil');
  const copy = fsutil.copyFileAtomic;
  const mock = t.mock.method(fsutil, 'copyFileAtomic', async (...args) => {
    if (/\.mov$/i.test(args[1])) throw new Error('copy failed');
    return copy(...args);
  });
  assert.equal((await run('A')).failed, 1);
  mock.mock.restore();
  const parent = db.findBySourcePath(1, photo.path);
  const video = () => db.findBySourcePath(1, photo.path + '#video');
  assert.equal(parent.backup_status, 'done');
  assert.equal(video().linked_to, parent.id);
  assert.equal(video().backup_status, 'failed');
  const retry = await run('A', { failedOnly: true });
  assert.equal(retry.total, 1);
  assert.equal(retry.copied, 1);
  assert.equal(video().backup_status, 'done');
  assert.equal(video().linked_to, parent.id);
  assert.deepEqual(db.findBySourcePath(1, photo.path), parent);
  assert.ok((await fsp.stat(video().dest_path)).size);
});

test('完成照片後取消，重掃仍能只補合成 MOV', async t => {
  const { run, db, photo } = await laneFixture(t);
  const controller = new AbortController();
  const result = await run('A', { signal: controller.signal, onEvent(event) {
    if (event.type === 'file' && event.asset === photo.path) controller.abort();
  } });
  assert.equal(result.interrupted, true);
  assert.equal(db.findBySourcePath(1, photo.path).backup_status, 'done');
  assert.equal(db.findBySourcePath(1, photo.path + '#video').backup_status, 'pending');
  const retry = await run('A');
  assert.equal(retry.total, 1);
  assert.equal(retry.copied, 1);
  assert.equal(db.listAssets().total, 1);
});

test('已知合成 MOV 遵守影片篩選，重補不接受唯一但錯名的影片', async t => {
  const { run, db, photo, opts, source } = await laneFixture(t);
  await run('A');
  const filtered = await collectPhotosInput(source, { db, includeVideos: false });
  assert.ok(!filtered.downloads.some(item => item.photoPath));
  const video = db.findBySourcePath(1, photo.path + '#video');
  db.markMissing(video.id);
  opts.files = ['IMG_1001.HEIC', 'WRONG.MOV'];
  assert.equal((await run('A')).downloadFailed, 1);
  assert.equal(db.getAsset(video.id).backup_status, 'failed');
  assert.equal(db.findBySourcePath(1, photo.path).backup_status, 'done');
});

test('合成 MOV 驗證遺失後，照片 done 仍補回影片', async t => {
  const { run, db, photo, opts } = await laneFixture(t);
  await run('A');
  const video = () => db.findBySourcePath(1, photo.path + '#video');
  await fsp.unlink(video().dest_path);
  const check = await require('../core/verify').verifyBackup({ db, root: path.join(opts.pictures, 'A') });
  assert.equal(check.missing, 1);
  assert.equal(video().backup_status, 'pending');
  const parent = db.findBySourcePath(1, photo.path);
  assert.equal(parent.backup_status, 'done');
  assert.equal((await run('A')).copied, 1);
  assert.equal(video().linked_to, parent.id);
  assert.equal(video().backup_status, 'done');
  assert.equal(await fsp.readFile(video().dest_path, 'utf8'), 'IMG_1001.MOV');
  assert.equal((await run('A')).total, 0);
});

test('無獨立影片列：雙檔寫入歷史，換碟與照片版本變動仍交付 MOV', async t => {
  const { run, db, photo, opts } = await laneFixture(t);
  assert.equal((await run('A')).copied, 2);
  assert.equal(db.listRuns()[0].total, 2);
  assert.equal((await run('B')).copied, 2);
  photo.size++;
  const original = opts.exec;
  opts.exec = async script => {
    await original(script);
    const dir = script.match(/POSIX file "([^"]+)"/)[1];
    for (const name of opts.files) await fsp.appendFile(path.join(dir, name), '!');
  };
  assert.equal((await run('B')).copied, 2);
  assert.equal((await run('B')).total, 0);
});

test('暫存不足中斷、錯誤匯出及取消均清空工作區，下次能重試雙檔', async t => {
  const { run, opts } = await laneFixture(t);
  const space = t.mock.method(fsp, 'statfs', async () => ({ bavail: 0, bsize: 4096 }));
  assert.equal((await run('A')).interrupted, true);
  space.mock.restore();
  const original = opts.exec;
  opts.exec = async () => { throw new Error('ENOSPC: no space left on device'); };
  assert.equal((await run('A')).interrupted, true);
  opts.exec = original;
  const files = opts.files;
  opts.files = ['WRONG.MOV'];
  assert.equal((await run('A')).downloadFailed, 1);
  opts.files = files;
  const controller = new AbortController();
  assert.equal((await run('A', { signal: controller.signal, onEvent(e) {
    if (e.type === 'download') controller.abort();
  } })).interrupted, true);
  assert.equal((await run('A')).copied, 2);
});

test('空間不足不呼叫匯出，回報 ENOSPC', async t => {
  const { opts, calls, missing } = await fixture(t);
  const [photo] = await missing();
  const downloadErrors = new Map();
  t.mock.method(fsp, 'statfs', async () => ({ bavail: 1, bsize: 4096 }));
  await withPhotosDownloads({ ...opts, downloadErrors }, async download => {
    await assert.rejects(download(photo), { code: 'ENOSPC' });
  });
  assert.equal(downloadErrors.get('ENOSPC'), 1);
  assert.deepEqual(calls, []);
});
