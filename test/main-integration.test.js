'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');

// 僅讀取程式碼。獨立的 Electron、檔案系統、計時器與索引替身，不啟動 App。
async function harness(settings = { backupRoot: '/A', backupVolumeUUID: 'a' }, index, sources = null) {
  const handlers = new Map(), timers = new Map(), events = [], targets = [], ready = [];
  const source = { id: 1, kind: 'folder', path: '/src' };
  // 選填 sources：啟動掃描需要真實的來源清單與逐筆查詢，其餘測例沿用單一來源。
  const findSource = id => (sources ? sources.find(row => row.id === id) : source);
  const db = index || {
    getSetting: () => settings, setSetting: (_, value) => Object.assign(settings, value),
    activateTarget: (...args) => targets.push(args), pruneTemporarySources: () => [],
    getSource: findSource, getOrCreateHiddenSource: () => source, touchSourceScan() {},
    listSources: () => sources || [], listDone: () => [{}], stats: () => ({ total: 0 }), doneSourcePaths: () => new Set(),
  };
  const invoke = async (name, opts) => handlers.get(name)(null, opts);
  const electron = {
    app: { setPath() {}, getPath: key => '/' + key, on() {}, getVersion: () => '0', getName: () => 'test',
      setAboutPanelOptions() {}, whenReady: () => ({ then: fn => ready.push(fn) }) },
    Menu: { buildFromTemplate() {}, setApplicationMenu() {} },
    BrowserWindow: class { loadFile() {} isDestroyed() { return false; } webContents = { send: (channel, evt) => events.push({ channel, ...evt }) }; },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, ipcRenderer: { invoke },
    contextBridge: { exposeInMainWorld: (_, api) => { electron.api = api; } },
  };
  const deps = {
    electron, 'node:path': require('node:path'), 'node:os': { homedir: () => '/Users/new' }, 'node:crypto': {},
    'node:fs/promises': { mkdir() {}, stat: async () => ({ isDirectory: () => true }) },
    '../core/indexdb': { openIndex: () => db }, '../core/fsutil': {}, '../core/rule': { normalizeTemplate: x => x },
    '../core/volume': { isInside: (a, b) => a === b || b.startsWith(a + '/'), checkTarget: async () => ({ ok: true }), volumeInfo: async () => ({ ok: true, uuid: 'a' }) },
    '../core/index-transfer': { importIndex: (...args) => deps.import(...args), exportIndex: (_, path) => ({ path }) }, '../core/verify': {}, '../core/rebuild': {},
    '../core/scanner': { scanWithMeta: (...args) => deps.scan(...args) },
    '../core/backup': { runBackupLanes: opts => deps.backup(opts) },
    './services/jobs': require('../electron/services/jobs'), './services/deletion': { createDeletionService: opts => deps.delete(opts) },
    './services/photos-input': { collectPhotosInput: (...args) => deps.collect(...args), withPhotosDownloads: (...args) => deps.download(...args) },
  };
  for (const file of ['main', 'preload']) {
    vm.runInNewContext(readFileSync(require.resolve('../electron/' + file), 'utf8'), {
      require(name) { assert.ok(Object.hasOwn(deps, name), name); return deps[name]; },
      __dirname: '/app', process: { env: { PHOTO_BACKUP_USER_DATA: '/userData' } },
      setTimeout: (fn, ms) => timers.set(ms, fn), setImmediate, AbortController, AbortSignal,
    }, { filename: file + '.js' });
  }
  for (const fn of ready) await fn();
  return { invoke, deps, db, source, targets, timers, settings, events, api: electron.api };
}

async function liveHarness(t) {
  const db = require('../core/indexdb').openIndex(':memory:');
  t.after(() => db.close());
  db.setSetting('settings', { backupRoot: '/A', backupVolumeUUID: 'a' });
  const { api, deps } = await harness(undefined, db);
  const files = new Set();
  const fs = deps['node:fs/promises'];
  fs.lstat = async file => ({ isFile: () => files.has(file) });
  fs.realpath = async file => file;
  const add = (source, file, kind, dest) => db.upsertAsset({ source_id: source.id, source_path: file,
    filename: file.split('/').pop(), kind, dest_path: dest, backup_status: dest ? 'done' : 'pending' });
  return { db, api, deps, files, add };
}

test('liveVideo：Photos 只認同來源、精確 #video 且已連結、已備份的本機影片', async t => {
  const { db, api, deps, files, add } = await liveHarness(t);
  const src = db.upsertSource({ kind: 'photos', path: '/Library' });
  const other = db.upsertSource({ kind: 'photos', path: '/Other' });
  const photo = add(src, 'photos://uuid', 'live');
  const lookup = () => api.assets.liveVideo(photo.id);
  const dest = '/A/renamed.MOV';
  files.add(dest);
  for (const [source, file] of [[src, 'photos://other#video'], [other, 'photos://uuid#video']]) {
    db.setLinkedTo(add(source, file, 'video', dest).id, photo.id);
  }
  assert.equal(await lookup(), null);
  const video = add(src, 'photos://uuid#video', 'video', dest);
  assert.equal(await lookup(), null);
  db.setLinkedTo(video.id, photo.id);
  assert.equal(await lookup(), dest);
  files.clear();
  assert.equal(await lookup(), null);
  files.add(dest);
  deps['../core/volume'].volumeInfo = async () => ({ ok: true, uuid: 'wrong' });
  assert.equal(await lookup(), null);
  deps['../core/volume'].volumeInfo = async () => ({ ok: true, uuid: 'a' });
  files.add('/A/still.jpg');
  for (const change of ["kind='live'", "backup_status='pending'", "missing_at='now'", "dest_path='/A/still.jpg'"]) {
    db.db.exec(`UPDATE assets SET ${change} WHERE id=${video.id}`);
    assert.equal(await lookup(), null);
    add(src, video.source_path, 'video', dest);
  }
  add(src, photo.source_path, 'photo');
  assert.equal(await lookup(), null);
  assert.equal(await api.assets.liveVideo('1'), null);
});

test('原生配對：已備份照片只補 MOV，誤配不播放，缺片可重試，重掃不重抓', async t => {
  const { makeTempDir, cleanup } = require('./helpers/tmpdir');
  const root = await makeTempDir('pb-native-');
  t.after(() => cleanup(root));
  const path = require('node:path'), fs = require('node:fs/promises');
  const { lib } = await require('./helpers/photosLibrary').makeFakeLibrary(root);
  const library = new (require('node:sqlite').DatabaseSync)(path.join(lib, 'database/Photos.sqlite'));
  t.after(() => library.close());
  library.exec('UPDATE ZASSET SET ZTRASHEDSTATE=1 WHERE Z_PK<>2');
  const { api, deps, db, files, add } = await liveHarness(t);
  const source = db.upsertSource({ kind: 'photos', path: lib });
  const disk = path.join(root, 'backup');
  await api.settings.patch({ backupRoot: disk, backupVolumeUUID: 'a' });
  const input = require('../electron/services/photos-input');
  deps.collect = input.collectPhotosInput;
  deps.backup = opts => require('../core/backup').runBackupLanes({ ...opts, pollMs: 1 });
  // production 的 waitForTarget → checkTarget 會在確認卷宗後建立 root，替身照做才不會撞 root_missing。
  deps['../core/volume'].waitForTarget = async () => {
    await fs.mkdir(disk, { recursive: true });
    return { ok: true, info: { uuid: 'a' } };
  };
  // 假 UUID 'a' 只存在於替身卷宗；身分核對改用注入的 probe，dev/ino 仍由真實目錄比對。
  const volume = require('../core/volume');
  const realAssertTargetIdentity = volume.assertTargetIdentity;
  t.mock.method(volume, 'assertTargetIdentity', (target, uuid) =>
    realAssertTargetIdentity(target, uuid, async () => ({ ok: true, uuid })));
  let exports = 0, deliver = false;
  deps.download = (opts, run) => input.withPhotosDownloads({ ...opts, pictures: root, exec: async script => {
    assert.match(script, /media item id "QQQQ-0002"/);
    const folder = script.match(/POSIX file "([^"]+)"/)[1];
    exports++;
    await fs.writeFile(path.join(folder, 'IMG_1001.HEIC'), 'do not overwrite');
    if (deliver) await fs.writeFile(path.join(folder, 'IMG_1001.MOV'), 'paired');
  } }, run);
  const backup = async extra => (await api.backupStart({ sourceId: source.id, ...extra })).summary;
  assert.equal((await backup()).copied, 1);
  const photo = db.findBySourcePath(source.id, 'photos://QQQQ-0002');
  const old = add(source, photo.source_path + '#video', 'video', path.join(disk, 'wrong.MOV'));
  db.setLinkedTo(old.id, photo.id);
  files.add(old.dest_path);
  library.exec(`UPDATE ZASSET SET ZKINDSUBTYPE=2 WHERE Z_PK=2;
    CREATE TABLE ZINTERNALRESOURCE (ZASSET INTEGER, ZRESOURCETYPE INTEGER, ZVERSION INTEGER);
    INSERT INTO ZINTERNALRESOURCE VALUES (2,3,0),(2,3,0)`);
  const paired = () => db.findBySourcePath(source.id, photo.source_path + '#paired');
  await backup({ dryRun: true });
  assert.equal(paired(), null);
  assert.equal(db.getAsset(photo.id).kind, 'photo');
  assert.equal(exports, 0);
  await api.scan(source.id);
  assert.equal(db.getAsset(photo.id).kind, 'live');
  assert.equal(db.getAsset(photo.id).backup_status, 'done');
  assert.equal(await api.assets.liveVideo(photo.id), null);
  assert.equal(paired().linked_to, photo.id);
  assert.equal(db.stats().pending, 1);
  assert.equal(db.stats().doneBytes, photo.size);
  assert.equal(db.stats().pendingBytes, 0);
  assert.equal(db.statsBySource()[0].pending, 1);
  assert.equal(db.treeCounts({ kind: 'live', status: 'pending' }).total, 1);
  assert.equal(db.listAssets({ kind: 'live', status: 'pending' }).rows[0].backup_status, 'pending');
  await api.settings.patch({ includeVideos: false });
  assert.equal(db.stats().done, 1);
  assert.equal((await backup()).total, 0);
  await api.settings.patch({ includeVideos: true });
  assert.equal((await backup()).downloadFailed, 1);
  assert.equal(db.stats().failed, 1);
  db.setBackupStatus(old.id, 'failed');
  assert.equal(await api.assets.failed(source.id), 1);
  deliver = true;
  const retry = await backup({ failedOnly: true });
  assert.equal(retry.total, 1);
  assert.equal(retry.copied, 1);
  files.add(paired().dest_path);
  assert.equal(await fs.readFile(await api.assets.liveVideo(photo.id), 'utf8'), 'paired');
  assert.equal(await fs.readFile(photo.dest_path, 'utf8'), 'fake-original-QQQQ-0002.heic');
  assert.equal(await api.assets.failed(source.id), 0);
  await api.scan(source.id);
  assert.equal((await backup()).total, 0);
  assert.equal(exports, 2);
  assert.equal(db.stats().done, 1);
  assert.equal(db.listAssets({ kind: 'live' }).total, 1);
  assert.equal(db.getAsset(old.id).backup_status, 'failed');
  await api.settings.patch({ backupRoot: path.join(root, 'other') });
  assert.equal(await api.assets.liveVideo(photo.id), null);
});

test('liveVideo：資料夾只接受同目錄唯一已索引 MOV/MP4；來源離線才用現行目標', async t => {
  const { db, api, files, add } = await liveHarness(t);
  const src = db.upsertSource({ kind: 'folder', path: '/src' });
  const other = db.upsertSource({ kind: 'folder', path: '/src/sub' });
  const photo = add(src, '/src/sub/IMG_1.HEIC', 'live');
  const lookup = () => api.assets.liveVideo(photo.id);
  const file = '/src/sub/img_1.MoV';
  files.add(file);
  add(other, file, 'video');
  add(src, '/src/sub/nested/IMG_1.MOV', 'video');
  add(src, '/src/sub/IMG_1.m4v', 'video');
  assert.equal(await lookup(), null);
  const video = add(src, file, 'live');
  assert.equal(await lookup(), file);
  assert.equal(await api.assets.liveVideo(video.id), null);
  db.setLinkedTo(video.id, 999);
  assert.equal(await lookup(), null);
  db.setLinkedTo(video.id, null);
  files.clear();
  const dest = '/A/renamed.mov';
  files.add(dest);
  add(src, file, 'video', dest);
  assert.equal(await lookup(), dest);
  await api.settings.patch({ backupRoot: '/B' });
  assert.equal(await lookup(), null);
  files.add(file);
  const mp4 = '/src/sub/IMG_1.mp4';
  add(src, mp4, 'video');
  assert.equal(await lookup(), null);
  db.db.prepare('DELETE FROM assets WHERE id=?').run(video.id);
  files.add(mp4);
  assert.equal(await lookup(), mp4);
});

test('重試筆數排除重掃後不再配對的舊 MOV，保留真 Live Photo、獨立影片與歷史紀錄', async t => {
  const { db, api, deps } = await liveHarness(t);
  const source = db.upsertSource({ kind: 'photos', path: '/Library' });
  const add = (path, kind, status) => db.upsertAsset({ source_id: source.id, source_path: path,
    filename: kind === 'video' ? 'IMG.MOV' : 'IMG.JPG', kind, backup_status: status,
    dest_path: status === 'done' ? '/A/' + path.slice(9) + '.JPG' : null });
  const stale = add('photos://old', 'live', 'done');
  const current = add('photos://current', 'live', 'done');
  for (const parent of [stale, current]) {
    db.setLinkedTo(add(parent.source_path + '#video', 'video', 'failed').id, parent.id);
  }
  add('photos://standalone', 'video', 'failed');
  add('photos://still', 'photo', 'failed');
  const count = () => api.assets.failed(source.id);
  assert.equal(await count(), 4);
  add(stale.source_path, 'photo', 'done');
  assert.equal(await count(), 3);
  const expected = ['photos://current#video', 'photos://standalone', 'photos://still'];
  deps.collect = () => ({ available: expected.map(path => ({ path })), downloads: [] });
  deps.backup = ({ assets }) => assets.map(item => item.path);
  const retry = async () => (await api.backupStart({ sourceId: source.id, failedOnly: true })).summary;
  assert.deepEqual(await retry(), expected);
  await api.settings.patch({ includeVideos: false });
  assert.equal(await count(), 1);
  assert.deepEqual(await retry(), ['photos://still']);
  await api.settings.patch({ includeVideos: true });
  assert.equal(await count(), 3);
  add(current.source_path, 'photo', 'done');
  assert.equal(await count(), 2);
  assert.equal(db.listFailed(source.id).length, 4);
});

test('零筆重試會同步已確認的靜態照片，清除過期計數但保留失敗歷史與副本', async t => {
  const { makeTempDir, cleanup } = require('./helpers/tmpdir');
  const root = await makeTempDir('pb-retry-still-');
  t.after(() => cleanup(root));
  const { lib } = await require('./helpers/photosLibrary').makeFakeLibrary(root);
  const library = new (require('node:sqlite').DatabaseSync)(require('node:path').join(lib, 'database/Photos.sqlite'));
  try {
    library.exec('ALTER TABLE ZASSET ADD COLUMN ZPLAYBACKSTYLE INTEGER; UPDATE ZASSET SET ZPLAYBACKSTYLE=1 WHERE Z_PK=1');
  } finally { library.close(); }
  const { api, db, deps, add } = await liveHarness(t);
  const source = db.upsertSource({ kind: 'photos', path: lib });
  const photo = add(source, 'photos://PPPP-0001', 'live', '/A/IMG_1000.JPG');
  const video = db.upsertAsset({ source_id: source.id, source_path: photo.source_path + '#video',
    kind: 'video', filename: 'IMG_1000.MOV', size: 1024, backup_status: 'failed' });
  db.setLinkedTo(video.id, photo.id);
  const copies = () => db.db.prepare('SELECT * FROM asset_copies ORDER BY asset_id').all();
  const before = copies();
  deps.collect = require('../electron/services/photos-input').collectPhotosInput;
  let interrupted = false;
  deps.backup = ({ assets, downloads }) => ({ total: assets.length + downloads.length, interrupted, failed: 0 });
  const retry = dryRun => api.backupStart({ sourceId: source.id, failedOnly: true, dryRun });
  assert.equal(await api.assets.failed(source.id), 1);
  assert.equal((await retry(true)).summary.total, 0);
  assert.equal(await api.assets.failed(source.id), 1);
  interrupted = true;
  await retry(false);
  assert.equal(await api.assets.failed(source.id), 1);
  interrupted = false;
  assert.equal((await retry(false)).summary.total, 0);
  assert.equal(await api.assets.failed(source.id), 0);
  assert.equal(db.getAsset(photo.id).kind, 'photo');
  assert.equal(db.getAsset(video.id).backup_status, 'failed');
  assert.deepEqual(copies(), before);
});

test('preload 重試只送出失敗的本機與雲端項目，不帶出待備份的伴隨影片', async () => {
  const { api, deps, db, source } = await harness();
  source.kind = 'photos';
  db.listRetryPaths = id => {
    assert.equal(id, 1);
    return ['local', 'cloud'];
  };
  deps.collect = () => ({ available: [{ path: 'local' }, { path: 'pending' }],
    downloads: [{ path: 'cloud' }, { path: 'cloud#video' }, { path: 'new' }] });
  deps.download = (_, run) => run(() => []);
  deps.backup = ({ assets, downloads }) => {
    assert.deepEqual(assets.map(item => item.path), ['local']);
    assert.deepEqual(downloads.map(item => item.path), ['cloud']);
    assert.equal(downloads[0].skipCompanion, true);
    return { total: 2 };
  };
  const retry = () => api.backupStart({ sourceId: 1, failedOnly: true });
  assert.equal((await retry()).summary.total, 2);
  db.listRetryPaths = () => ['cloud#video'];
  deps.backup = ({ assets, downloads }) => {
    assert.deepEqual(assets, []);
    assert.deepEqual(downloads.map(item => item.path), ['cloud#video']);
    return { total: 1 };
  };
  assert.equal((await retry()).summary.total, 1);
  db.listRetryPaths = () => [];
  assert.equal((await retry()).summary.total, 0);
});

test('A→B→A 與主程序重啟使用存下的 UUID，重建拒絕錯碟並綁定首次確認的目標', async () => {
  const { api, settings, targets, deps } = await harness();
  await api.settings.patch({ backupRoot: '/B' });
  assert.deepEqual(targets.at(-1), ['/B', null]);
  await api.settings.patch({ backupRoot: '/A', backupVolumeUUID: 'a' });
  assert.deepEqual(targets.at(-1), ['/A', 'a']);
  assert.deepEqual((await harness(settings)).targets[0], ['/A', 'a']);
  deps['../core/volume'].volumeInfo = async () => ({ ok: true, uuid: 'b' });
  await assert.rejects(api.db.rebuild(), /備份碟/);
  await api.settings.patch({ backupRoot: '/B' });
  deps['../core/rebuild'].rebuildFromTarget = ({ computeHash }) => {
    assert.equal(computeHash, false);
    assert.deepEqual(targets.at(-1), ['/B', 'b']);
    return { failed: 0 };
  };
  await api.db.rebuild({ hash: false });
  assert.equal(settings.backupVolumeUUID, 'b');
});

test('記憶體 SQLite：離線換目標不沿用舊狀態，重啟後切回 A 只重試 A 的失敗項目', async t => {
  const db = require('../core/indexdb').openIndex(':memory:');
  t.after(() => db.close());
  const a = { backupRoot: '/A', backupVolumeUUID: 'a' };
  db.setSetting('settings', a);
  const { api } = await harness(undefined, db);
  const source = db.upsertSource({ kind: 'folder', path: '/src' });
  const files = ['done', 'pending', 'failed'].map(status => {
    const path = '/src/' + status;
    db.upsertAsset({ source_id: source.id, source_path: path, filename: status, backup_status: status,
      dest_path: status === 'done' ? '/A/done' : null, size: 1, mtime: 10 });
    return { path };
  });
  await api.settings.patch({ backupRoot: '/B' });
  assert.equal(db.listDone().length, 0);
  assert.equal(await api.assets.failed(source.id), 0);
  const next = await harness(undefined, db);
  assert.equal((await next.api.settings.get()).backupVolumeUUID, null);
  const gate = Promise.withResolvers();
  next.deps['../core/volume'].waitForTarget = () => gate.promise;
  const stale = next.api.target.check();
  await next.api.settings.patch({ backupRoot: '/A' });
  gate.resolve({ ok: true, info: { uuid: 'b' } });
  await stale;
  assert.equal((await next.api.settings.get()).backupVolumeUUID, null);
  next.deps['../core/volume'].waitForTarget = async () => ({ ok: true, info: { uuid: 'a' } });
  await next.api.target.check();
  assert.equal((await next.api.settings.get()).backupVolumeUUID, 'a');
  assert.equal(db.listDone().length, 1);
  next.deps.scan = () => files;
  next.deps.backup = ({ assets }) => assets.map(item => item.path);
  const result = await next.api.backupStart({ sourceId: source.id, failedOnly: true });
  assert.deepEqual(result.summary, ['/src/failed']);
  assert.equal(await next.api.assets.failed(source.id), 1);
});

test('Photos 重掃：登記進度包含所有配對影片，完成只計成功登記者', async () => {
  const { api, deps, source, db, events } = await harness();
  source.kind = 'photos';
  deps.collect = () => ({
    available: [{ path: 'a' }, { path: 'a#video', photoPath: 'a' }, { path: 'b' }, { path: 'solo.MOV' }],
    downloads: [{ path: 'b#paired', photoPath: 'b' }],
  });
  db.registerAsset = row => { if (row.source_path === 'b#paired') throw Error('write'); };
  db.findBySourcePath = () => null;
  const result = await api.scan(source.id);
  const progress = events.filter(e => e.type === 'registering');
  assert.deepEqual(progress.map(e => [e.done, e.total, e.pairedVideos]), [[5, 5, 2]]);
  const done = events.find(e => e.channel === 'scan:event' && e.type === 'done');
  assert.equal(done.registered, 4);
  for (const item of [result, done]) {
    assert.equal(item.total, 4);
    assert.equal(item.pairedVideos, 1);
    assert.equal(item.scanErrors, 1);
  }
});

test('等待掃描的備份保留鎖，取消後不重啟', async () => {
  const { invoke, deps, events } = await harness();
  const gate = Promise.withResolvers();
  deps.scan = () => gate.promise;
  const scan = invoke('scan:start', { sourceId: 1 });
  const backup = invoke('backup:start', { sourceId: 1 });
  assert.ok(events.some(e => e.type === 'waiting_scan'));
  await assert.rejects(invoke('backup:start', {}), /工作/);
  assert.equal(await invoke('backup:cancel'), true);
  gate.resolve([]);
  assert.equal((await scan).interrupted, true);
  assert.equal((await backup).summary.interrupted, true);
  assert.equal(await invoke('backup:cancel'), false);
});

for (const cancel of [false, true]) {
  test(`重掃排隊：背景驗證${cancel ? '期間取消後不啟動並解鎖' : '完成後只啟動一次，等待時不能插隊'}`, async () => {
    const { api, deps, events, timers } = await harness();
    const gate = Promise.withResolvers();
    deps['../core/verify'].verifyBackup = () => gate.promise;
    let scans = 0;
    deps.scan = () => { scans++; return []; };
    const scanEvents = type => events.filter(e => e.channel === 'scan:event' && e.type === type);
    const background = timers.get(4000)();
    const scan = api.scan(1);
    let result;
    try {
      assert.deepEqual(scanEvents('waiting_verify').map(e => e.sourceId), [1]);
      await assert.rejects(api.scan(1), /工作/);
      await assert.rejects(api.backupStart({ sourceId: 1 }), /工作/);
      await assert.rejects(api.backupOneShot('/src'), /工作/);
      await assert.rejects(api.verify({ full: true }), /工作/);
      assert.equal(scanEvents('start').length, 0);
      assert.equal(scans, 0);
      if (cancel) assert.equal(await api.backupCancel(), true);
    } finally {
      gate.resolve({ checked: 1, total: 1 });
      await background;
      result = await scan;
    }
    assert.equal(result.interrupted, cancel);
    assert.equal(result.total, 0);
    assert.equal(scanEvents('start').length, cancel ? 0 : 1);
    assert.equal(scans, cancel ? 0 : 1);
    assert.equal(await api.backupCancel(), false);
  });
}

test('重掃排隊：手動驗證不接受重掃插隊', async () => {
  const { api, deps } = await harness();
  const gate = Promise.withResolvers();
  deps['../core/verify'].verifyBackup = () => gate.promise;
  const manual = api.verify({ full: true });
  await assert.rejects(api.scan(1), /工作/);
  gate.resolve({ checked: 1, total: 1 });
  await manual;
});

test('備份在背景驗證完成後自動開始，等待時不能插隊或重複啟動', async () => {
  const { invoke, deps, events, timers, settings } = await harness();
  const gate = Promise.withResolvers();
  const calls = [];
  deps['../core/verify'].verifyBackup = async ({ mode }) => {
    calls.push(mode);
    await gate.promise;
    return { checked: 50, total: 50 };
  };
  deps.scan = () => { calls.push('scan'); return []; };
  deps.backup = () => { calls.push('backup'); return { total: 0 }; };
  const background = timers.get(4000)();
  const backup = invoke('backup:start', { sourceId: 1 });
  await assert.rejects(invoke('backup:start', { sourceId: 1 }), /工作/);
  await assert.rejects(invoke('backup:oneshot', { path: '/src' }), /工作/);
  assert.deepEqual(calls, ['quick']);
  gate.resolve();
  await background;
  assert.equal((await backup).summary.total, 0);
  assert.ok(settings.lastVerifyAt);
  assert.deepEqual(calls, ['quick', 'scan', 'backup']);
  assert.equal(events.filter(e => e.type === 'waiting_verify').length, 1);
  assert.equal(await invoke('backup:cancel'), false);
});

test('背景驗證期間取消排隊的單次備份不會重啟；手動驗證不接受備份插隊', async () => {
  const { invoke, deps, timers, events, settings } = await harness();
  const gate = Promise.withResolvers();
  deps['../core/volume'].checkTarget = () => gate.promise;
  const background = timers.get(4000)();
  const backup = invoke('backup:oneshot', { path: '/src' });
  assert.ok(events.some(e => e.type === 'waiting_verify' && e.oneshot));
  assert.equal(await invoke('backup:cancel'), true);
  gate.resolve({ ok: true });
  await background;
  assert.equal((await backup).summary.interrupted, true);
  assert.equal(settings.lastVerifyAt, undefined);
  assert.ok(!events.some(e => e.type === 'scan'));

  const verify = Promise.withResolvers();
  deps['../core/verify'].verifyBackup = () => verify.promise;
  const manual = invoke('backup:verify', { full: true });
  await assert.rejects(invoke('backup:start', { sourceId: 1 }), /工作/);
  await assert.rejects(invoke('backup:oneshot', { path: '/src' }), /工作/);
  verify.resolve({ checked: 1, total: 1 });
  await manual;
});

test('背景及手動驗證從檢查卷宗前就互斥；中止或離線不更新時間', async () => {
  const { invoke, deps, timers, targets, api, settings } = await harness();
  assert.deepEqual(targets[0], ['/A', 'a']);
  const gate = Promise.withResolvers();
  deps['../core/volume'].checkTarget = () => gate.promise;
  const background = timers.get(4000)();
  for (const name of ['backup:verify', 'db:rebuild', 'danger:clearBackup', 'db:import', 'assets:retryFailed']) {
    await assert.rejects(invoke(name, {}), /工作/);
  }
  await assert.rejects(invoke('settings:patch', { backupRoot: '/B' }), /工作/);
  await invoke('backup:cancel');
  gate.resolve({ ok: true });
  await background;
  assert.equal(settings.lastVerifyAt, undefined);
  await invoke('settings:patch', { backupRoot: '/B', backupVolumeUUID: 'b' });
  assert.deepEqual(targets.at(-1), ['/B', 'b']);
  for (const result of [{ offline: true }, { aborted: true }, { checked: 0, total: 0 }]) {
    deps['../core/verify'].verifyBackup = ({ mode, signal }) => {
      assert.equal(mode, 'full'); assert.equal(signal.aborted, false); return result;
    };
    await api.verify({ full: true });
    assert.equal(Boolean(settings.lastVerifyAt), !result.offline && !result.aborted);
  }
});

test('清除失敗及取消禁止重置；普通重置只動索引', async () => {
  const { invoke, deps, db } = await harness();
  let resets = 0, services = 0;
  db.resetData = () => { resets++; };
  deps.delete = ({ expectedUuid }) => {
    assert.equal(expectedUuid, 'a'); services++;
    return { async clearForReset() {
      if (services === 1) throw Error('blocked');
      await invoke('backup:cancel');
    } };
  };
  await assert.rejects(invoke('danger:resetDb', { full: true }), /blocked/);
  await assert.rejects(invoke('danger:resetDb', { full: true }), /abort/i);
  assert.equal(resets, 0);
  await invoke('danger:resetDb');
  assert.equal(services, 2); assert.equal(resets, 1);
});

test('每次刪除依目前目標建立服務，完成前不允許轉移，重試要等釋鎖', async () => {
  const { invoke, deps, db, api } = await harness();
  const gate = Promise.withResolvers();
  const roots = [];
  db.retryFailed = () => 4;
  deps.delete = ({ root }) => {
    roots.push(root);
    return {
      batch: () => gate.promise,
      apply: ({ groupId }) => ({ kept: groupId }),
      remove: ({ assetIds }) => ({ deleted: assetIds }),
      clear: ({ mode }) => ({ mode }),
    };
  };
  const work = api.assets.batch([1], 'trash');
  await assert.rejects(invoke('db:export', { path: '/snapshot' }), /工作/);
  await assert.rejects(api.assets.retryFailed(), /工作/);
  gate.resolve({ blocked: 1 });
  assert.equal((await work).blocked, 1);
  await invoke('settings:patch', { backupRoot: '/B' });
  assert.equal((await api.duplicates.apply(2, [3], 5)).kept, 5);
  assert.deepEqual((await api.duplicates.remove([3])).deleted, [3]);
  const cleared = await api.danger.clearBackup('trash');
  assert.equal(cleared.mode, 'trash');
  assert.match(cleared.dbBackup, /^\/userData\/index\.db\.before-clear-\d+$/);
  assert.deepEqual(roots, ['/A', '/B', '/B', '/B']);
  assert.equal(await api.assets.retryFailed(), 4);
});

test('Photos 掃描拋錯也通知 renderer 結束等待；快速驗證可隨後啟動', async () => {
  const { invoke, deps, source, events, api } = await harness();
  source.kind = 'photos';
  deps.collect = () => { throw Error('not available'); };
  await assert.rejects(invoke('scan:start', { sourceId: 1 }), /not available/);
  assert.equal(events.at(-1).type, 'error');
  deps['../core/verify'].verifyBackup = ({ mode }) => ({ mode });
  assert.equal((await api.verify({ full: false })).mode, 'quick');
});

test('單次備份在 stat 前取得鎖，掃描與登記失敗轉入歷史並限制進度頻率', async () => {
  const { invoke, deps, db, events } = await harness();
  deps.scan = (_, { onError, onProgress, db: cache, sourceId }) => {
    assert.equal(cache, db); assert.equal(sourceId, 1);
    onError({ operation: 'stat', code: 'EIO', path: '/src/x' });
    for (let described = 1; described <= 500; described++) onProgress({ described, total: 500 });
    return [{ path: '/src/y' }];
  };
  db.registerAsset = () => { throw Error('write'); };
  deps.backup = ({ scanErrors }) => ({ scanErrors: scanErrors.length });
  const work = invoke('backup:oneshot', { path: '/src' });
  await assert.rejects(invoke('backup:verify'), /工作/);
  assert.equal((await work).summary.scanErrors, 2);
  assert.deepEqual(events.filter(e => e.type === 'scan_error').map(e => e.operation), ['stat', 'register']);
  assert.ok(events.filter(e => e.type === 'progress').length < 10);
  await assert.rejects(invoke('backup:oneshot', { path: '/A' }), /備份目標/);
});

test('匯入經由轉移服務，路徑重映射和投影在回復保護內完成', async () => {
  const { api, deps, db, targets } = await harness();
  deps.import = (live, incoming, prepare) => {
    assert.equal(live, db); assert.equal(incoming, '/incoming');
    const result = prepare({ ...db, listSources: () => [{ path: '/Users/old/a' }],
      relinkPaths: ({ to }) => Number(to === '/Users/new'), getSetting: () => ({ backupRoot: '/C' }) });
    return { backupPath: '/bak', result };
  };
  const result = await api.db.import('/incoming');
  assert.equal(result.remapped, 1); assert.equal(result.backupPath, '/bak');
  assert.deepEqual(targets.at(-1), ['/C', null]);
});

test('分頁讀取後全量比對，取消保留原本群組', async () => {
  const { invoke, deps, db } = await harness();
  db.listAssets = ({ offset }) => ({ rows: [{ id: offset + 1 }], total: 2 });
  db.duplicateStats = () => ({ groups: 1 });
  deps['../core/duplicates'] = { detectDuplicates(rows) {
    assert.equal(rows.length, 2); assert.equal(rows[1].id, 2);
    return { cancelled: true, groups: [] };
  } };
  const res = await invoke('duplicates:scan');
  assert.equal(res.cancelled, true); assert.equal(res.groups, 1);
});

test('重建轉送 scan_error；刪除、重試與重建互斥', async () => {
  const { invoke, deps, events } = await harness();
  const gate = Promise.withResolvers();
  deps['../core/rebuild'].rebuildFromTarget = ({ onError }) => {
    onError({ operation: 'hash', message: 'io' }); return gate.promise;
  };
  const rebuilding = invoke('db:rebuild');
  await assert.rejects(invoke('assets:batch', { action: 'trash', ids: [1] }), /工作/);
  await assert.rejects(invoke('assets:retryFailed'), /工作/);
  gate.resolve({ failed: 1 });
  assert.equal((await rebuilding).failed, 1);
  assert.ok(events.some(e => e.channel === 'db:event' && e.type === 'scan_error' && e.operation === 'hash'));
});

test('實際雙軌將掃描及下載錯誤寫入歷史；隔離設定不碰 Pictures', async () => {
  const { invoke, deps, source, events, db, settings } = await harness();
  settings.backupVolumeUUID = null;
  const mod = {};
  const identities = [], guardCalls = [];
  // 載入實際雙軌，所有檔案與卷宗操作仍用替身，沒有可供複製的資產。
  vm.runInNewContext(readFileSync(require.resolve('../core/backup'), 'utf8'), {
    module: mod, setTimeout, require: name => name === 'node:path' ? require(name) : name === './rule' ? deps['../core/rule']
      : name === './volume' ? {
        // 假卷宗：記下每次鎖定目標的 root 與預期 UUID，回傳實際雙軌在寫入前使用的身分檢查函式。
        assertTargetIdentity: (root, expectedUuid) => {
          identities.push([root, expectedUuid]);
          return async () => { guardCalls.push(root); return {}; };
        },
      } : {},
  });
  deps.backup = opts => mod.exports.runBackupLanes({ ...opts, pollMs: 1 });
  deps['../core/volume'].waitForTarget = async () => ({ ok: true, info: { uuid: 'a' } });
  const runs = [];
  Object.assign(db, {
    startRun: () => 1, finishRun: (_, row) => runs.push(row), doneSourceVersions: () => new Map(),
    isDoneVersion: () => false, findBySourcePath: () => null, upsertAsset(row) { assert.equal(row.backup_status, 'failed'); },
  });
  deps.scan = (_, { onError }) => { onError({ operation: 'stat', path: '/src/x' }); return []; };
  await invoke('backup:start', { sourceId: 1 });
  assert.equal(runs[0].failed, 1);
  assert.equal(settings.backupVolumeUUID, 'a');
  assert.deepEqual(identities, [['/A', null]]);
  source.kind = 'photos';
  deps.collect = () => ({ available: [], downloads: [{ path: 'photos://a', uuid: 'a' }] });
  deps.download = ({ pictures, downloadErrors, onEvent }, run) => {
    assert.equal(pictures, '/userData');
    return run(() => {
      downloadErrors.set('offline', 1);
      onEvent({ type: 'download_error', uuid: 'a', error: 'offline' });
      return null;
    });
  };
  const result = await invoke('backup:start', { sourceId: 1 });
  assert.equal(result.summary.downloadFailed, 1);
  assert.equal(runs[1].failed, 1);
  assert.equal(events.filter(e => e.type === 'download_error').length, 1);
  assert.ok(events.some(e => e.type === 'download_summary' && e.total === 1));
  // 兩次都以假卷宗 /A 鎖定：第一次還沒有 UUID（null），等碟後補成 a 並沿用到第二次。
  assert.deepEqual(identities, [['/A', null], ['/A', 'a']]);
  // 回的檢查函式只在建立目錄、提交與登記完成前呼叫；本情境沒有可複製的資產，因此一次都沒用上。
  assert.deepEqual(guardCalls, []);
});

/* ---------- 啟動掃描：設定與來源在 ready 前備妥，4 秒 timer 先掃描再快速驗證 ---------- */

// 來源列比照 indexdb：一定帶 enabled / hidden / temporary。
function startupSource(id, kind, sourcePath, extra = {}) {
  return { id, kind, path: sourcePath, label: sourcePath, enabled: 1, hidden: 0, temporary: 0, ...extra };
}

// 啟動 timer 必須回傳可等待的 Promise，掃描與快速驗證都完成後才結束。
async function runStartupTimer(timers) {
  const timer = timers.get(4000);
  assert.equal(typeof timer, 'function', '啟動後應排入 4 秒的啟動檢查');
  await timer();
}

test('啟動掃描：兩個開關預設關閉，開啟其一不覆蓋另一個或既有目標設定', async () => {
  const { api, invoke, settings } = await harness();
  const defaults = await invoke('settings:get');
  assert.equal(defaults.scanPhotosOnStartup, false);
  assert.equal(defaults.scanFoldersOnStartup, false);
  await api.settings.patch({ scanPhotosOnStartup: true });
  let current = await api.settings.get();
  assert.equal(current.scanPhotosOnStartup, true);
  assert.equal(current.scanFoldersOnStartup, false);
  assert.equal(current.backupRoot, '/A');
  assert.equal(current.backupVolumeUUID, 'a');
  await api.settings.patch({ scanFoldersOnStartup: true });
  current = await api.settings.get();
  assert.equal(current.scanPhotosOnStartup, true);
  assert.equal(current.scanFoldersOnStartup, true);
  await api.settings.patch({ scanPhotosOnStartup: false });
  current = await invoke('settings:get');
  assert.equal(current.scanPhotosOnStartup, false);
  assert.equal(current.scanFoldersOnStartup, true);
  assert.equal(current.backupRoot, '/A');
  assert.equal(current.backupVolumeUUID, 'a');
  assert.equal(settings.backupRoot, '/A');
});

test('啟動掃描：預設關閉時不掃描任何來源', async () => {
  const sources = [startupSource(1, 'folder', '/src/on'), startupSource(2, 'photos', '/Library')];
  const { timers, deps } = await harness({ backupRoot: '/A', backupVolumeUUID: 'a' }, undefined, sources);
  const scanned = [];
  deps.scan = path => { scanned.push(path); return []; };
  deps.collect = source => { scanned.push(source.path); return { available: [], downloads: [] }; };
  deps['../core/verify'].verifyBackup = async () => ({ checked: 1, total: 1 });
  await runStartupTimer(timers);
  assert.deepEqual(scanned, []);
});

test('啟動掃描：只掃已啟用、非隱藏、非暫存的 Photos 與資料夾來源，不觸發下載或備份', async () => {
  const sources = [
    startupSource(1, 'photos', '/Library'),
    startupSource(2, 'folder', '/src/on'),
    startupSource(3, 'photos', '/Library/off', { enabled: 0 }),
    startupSource(4, 'folder', '/src/off', { enabled: 0 }),
    startupSource(5, 'folder', '/src/hidden', { hidden: 1 }),
    startupSource(6, 'folder', '/src/temporary', { temporary: 1 }),
  ];
  const settings = { backupRoot: '/A', backupVolumeUUID: 'a', scanPhotosOnStartup: true, scanFoldersOnStartup: true };
  const { timers, deps, db, events } = await harness(settings, undefined, sources);
  const scanned = [];
  db.registerAsset = () => {};
  deps.scan = path => { scanned.push(path); return []; };
  deps.collect = source => { scanned.push(source.path); return { available: [], downloads: [{ path: 'photos://needs-download' }] }; };
  deps.download = () => { throw new Error('啟動掃描不得下載'); };
  deps.backup = () => { throw new Error('啟動掃描不得備份'); };
  deps['../core/verify'].verifyBackup = async () => ({ checked: 1, total: 1 });
  await runStartupTimer(timers);
  assert.deepEqual([...scanned].sort(), ['/Library', '/src/on'].sort());
  const scanEvents = type => events.filter(e => e.channel === 'scan:event' && e.type === type);
  const started = scanEvents('startup_start');
  const ended = scanEvents('startup_end');
  assert.equal(started.length, 1);
  assert.equal(started[0].total, 2);
  assert.equal(ended.length, 1);
  assert.equal(ended[0].scanned, 2);
  assert.equal(ended[0].interrupted, false);
  assert.ok(events.indexOf(started[0]) < events.indexOf(ended[0]));
});

test('啟動掃描：不需備份碟、lastVerifyAt 不限制掃描，且先掃描再快速驗證', async () => {
  const sources = [startupSource(1, 'folder', '/src/a')];
  const order = [];
  // 最近才驗證過、備份碟離線：啟動掃描仍要跑，驗證則被跳過。
  const offline = await harness(
    { backupRoot: '/A', backupVolumeUUID: 'a', lastVerifyAt: Date.now(), scanFoldersOnStartup: true }, undefined, sources);
  offline.deps.scan = path => { order.push('scan:' + path); return []; };
  offline.deps['../core/volume'].checkTarget = async () => ({ ok: false, reason: 'offline' });
  offline.deps['../core/verify'].verifyBackup = async () => { order.push('verify'); return { checked: 1, total: 1 }; };
  await runStartupTimer(offline.timers);
  assert.deepEqual(order, ['scan:/src/a']);

  // 尚未驗證：掃描全部完成後才做 quick 驗證。
  order.length = 0;
  const online = await harness({ backupRoot: '/A', backupVolumeUUID: 'a', scanFoldersOnStartup: true }, undefined, sources);
  online.deps.scan = path => { order.push('scan:' + path); return []; };
  online.deps['../core/verify'].verifyBackup = async ({ mode }) => { order.push('verify:' + mode); return { checked: 1, total: 1 }; };
  await runStartupTimer(online.timers);
  assert.deepEqual(order, ['scan:/src/a', 'verify:quick']);
});

test('啟動掃描：單一來源失敗會回報錯誤，後續來源照常掃描', async () => {
  const sources = [
    startupSource(1, 'folder', '/src/bad'),
    startupSource(2, 'photos', '/Library'),
  ];
  const settings = { backupRoot: '/A', backupVolumeUUID: 'a', scanPhotosOnStartup: true, scanFoldersOnStartup: true };
  const { timers, deps, events } = await harness(settings, undefined, sources);
  const scanned = [];
  deps.scan = path => {
    if (path === '/src/bad') throw new Error('boom');
    scanned.push(path);
    return [];
  };
  deps.collect = source => { scanned.push(source.path); return { available: [], downloads: [] }; };
  deps['../core/verify'].verifyBackup = async () => ({ checked: 1, total: 1 });
  await runStartupTimer(timers);
  assert.deepEqual(scanned, ['/Library']);
  const errors = events.filter(e => e.channel === 'scan:event' && e.type === 'error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].sourceId, 1);
  assert.match(errors[0].message, /boom/);
  const ended = events.find(e => e.channel === 'scan:event' && e.type === 'startup_end');
  assert.equal(ended.failed, 1);
});

test('啟動掃描：取消剩餘來源，批次完成後取消回傳 false', async () => {
  const sources = [startupSource(1, 'folder', '/src/1'), startupSource(2, 'folder', '/src/2')];
  const { invoke, timers, deps, events } = await harness(
    { backupRoot: '/A', backupVolumeUUID: 'a', scanFoldersOnStartup: true }, undefined, sources);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const scanned = [];
  deps.scan = path => { scanned.push(path); started.resolve(); return gate.promise; };
  deps['../core/verify'].verifyBackup = async () => ({ checked: 1, total: 1 });
  const background = timers.get(4000)();
  await started.promise;
  assert.equal(await invoke('scan:cancelStartup'), true);
  gate.resolve([]);
  await background;
  assert.deepEqual(scanned, ['/src/1']);
  const ended = events.find(e => e.channel === 'scan:event' && e.type === 'startup_end');
  assert.equal(ended.interrupted, true);
  assert.equal(await invoke('scan:cancelStartup'), false);
});

test('啟動掃描：備份排隊不插隊，手動重掃不重複執行', async () => {
  const sources = [startupSource(1, 'folder', '/src/1'), startupSource(2, 'folder', '/src/2')];
  const { api, timers, deps, events } = await harness(
    { backupRoot: '/A', backupVolumeUUID: 'a', lastVerifyAt: Date.now(), scanFoldersOnStartup: true }, undefined, sources);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const scanned = [], backups = [];
  deps.scan = path => { scanned.push(path); started.resolve(); return gate.promise; };
  deps.backup = () => { backups.push('backup'); return { total: 0 }; };
  deps.download = () => { throw new Error('啟動掃描不得下載'); };
  const background = timers.get(4000)();
  await started.promise;
  // 備份可以排隊等掃描，但不得先執行；手動重掃在批次期間直接被鎖拒絕。
  const backup = api.backupStart({ sourceId: 1 });
  assert.deepEqual(scanned, ['/src/1']);
  assert.ok(events.some(e => e.channel === 'backup:event' && e.type === 'waiting_scan'));
  assert.equal(backups.length, 0);
  await assert.rejects(api.scan(2), /工作/);
  gate.resolve([]);
  await background;
  await backup;
  // 啟動批次每個來源只掃一次，排隊的備份在批次結束後才掃描自己一次。
  assert.deepEqual(scanned, ['/src/1', '/src/2', '/src/1']);
  assert.equal(backups.length, 1);
  // 批次結束後手動重掃只執行一次，不會重播啟動批次。
  await api.scan(1);
  assert.deepEqual(scanned, ['/src/1', '/src/2', '/src/1', '/src/1']);
});

test('啟動掃描：取消批次只停自己，已排隊的手動備份照常執行，晚到的取消不影響', async () => {
  const sources = [startupSource(1, 'folder', '/src/1'), startupSource(2, 'folder', '/src/2')];
  const { api, invoke, timers, deps, events } = await harness(
    { backupRoot: '/A', backupVolumeUUID: 'a', lastVerifyAt: Date.now(), scanFoldersOnStartup: true }, undefined, sources);
  const batchGate = Promise.withResolvers();
  const batchStarted = Promise.withResolvers();
  const backupGate = Promise.withResolvers();
  const backupStarted = Promise.withResolvers();
  const scanned = [], backups = [];
  let hanging = true;
  deps.scan = path => {
    scanned.push(path);
    // 只有啟動批次的第一筆會卡住；排隊的備份掃描直接完成。
    if (hanging) { hanging = false; batchStarted.resolve(); return batchGate.promise; }
    return [];
  };
  deps.backup = async opts => {
    backups.push(opts.source.path);
    backupStarted.resolve();
    await backupGate.promise;
    return { total: 0, copied: 0, skipped: 0, failed: 0 };
  };
  deps.download = () => { throw new Error('啟動掃描不得下載'); };
  const background = timers.get(4000)();
  await batchStarted.promise;
  // 備份在啟動批次期間只能排隊，與批次共用同一把工作鎖。
  const backup = api.backupStart({ sourceId: 1 });
  assert.ok(events.some(e => e.channel === 'backup:event' && e.type === 'waiting_scan'));
  assert.deepEqual(backups, []);
  // 取消啟動批次：不得連帶取消排隊中的手動備份。
  assert.equal(await invoke('scan:cancelStartup'), true);
  assert.equal(await invoke('scan:cancelStartup'), false); // 同一批次重複取消回 false
  batchGate.resolve([]);
  await background;
  const ended = events.find(e => e.channel === 'scan:event' && e.type === 'startup_end');
  assert.equal(ended.interrupted, true);
  // 批次未繼續：第二個來源完全沒掃。
  assert.ok(!scanned.includes('/src/2'));
  // 排隊的手動備份仍會執行到備份階段，代表它沒有被一起取消（被取消時會先回傳而不跑備份）。
  const reachedBackup = await Promise.race([
    backupStarted.promise.then(() => true),
    backup.then(() => false),
  ]);
  assert.equal(reachedBackup, true, '已排隊的手動備份不得被啟動批次的取消波及');
  // 晚到的取消（批次已結束）只回 false，不能動到正在跑的手動備份。
  assert.equal(await invoke('scan:cancelStartup'), false);
  backupGate.resolve();
  const res = await backup;
  assert.deepEqual(backups, ['/src/1']);
  assert.ok(!res.summary.interrupted);
  assert.deepEqual(scanned, ['/src/1', '/src/1']);
});

test('啟動掃描：兩種來源同時存在時，開關只掃自己那一種', async () => {
  const sources = [startupSource(1, 'photos', '/Library'), startupSource(2, 'folder', '/src/f')];
  const scannedWith = async settings => {
    const { timers, deps } = await harness(settings, undefined, sources);
    const scanned = [];
    deps.scan = path => { scanned.push(path); return []; };
    deps.collect = source => { scanned.push(source.path); return { available: [], downloads: [] }; };
    deps['../core/verify'].verifyBackup = async () => ({ checked: 1, total: 1 });
    await runStartupTimer(timers);
    return scanned;
  };
  // 只開 Photos：資料夾來源即使存在也不掃。
  assert.deepEqual(await scannedWith({ backupRoot: '/A', backupVolumeUUID: 'a', scanPhotosOnStartup: true }), ['/Library']);
  // 只開資料夾：Photos 來源即使存在也不掃。
  assert.deepEqual(await scannedWith({ backupRoot: '/A', backupVolumeUUID: 'a', scanFoldersOnStartup: true }), ['/src/f']);
});

test('啟動掃描：手動掃描佔用工作時批次等它結束，不重掃同一來源也不跳過其他來源', async () => {
  const sources = [startupSource(1, 'folder', '/src/a'), startupSource(2, 'folder', '/src/b')];
  const { api, timers, deps, events, settings } = await harness(
    { backupRoot: '/A', backupVolumeUUID: 'a', scanFoldersOnStartup: true }, undefined, sources);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const scanned = [];
  // 手動掃描 A 卡在 gate 上，模擬使用者在啟動計時器之前就先按了重掃。
  deps.scan = path => { scanned.push(path); started.resolve(); return gate.promise; };
  deps['../core/verify'].verifyBackup = async () => ({ checked: 1, total: 1 });
  const scanEvents = type => events.filter(e => e.channel === 'scan:event' && e.type === type);
  const manual = api.scan(1);
  await started.promise;
  const before = Date.now();
  const background = runStartupTimer(timers);
  try {
    // 計時器觸發時手動掃描仍持有工作鎖：批次只能等，不能重掃 A，也不能整批跳過。
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(scanned, ['/src/a']);
    assert.equal(scanEvents('startup_start').length, 0);
    assert.equal(scanEvents('startup_end').length, 0);
  } finally {
    gate.resolve([]);
  }
  await manual;
  await background;
  // 手動掃描結束後才接手：A 已掃過不重掃，B 仍要掃一次。
  assert.deepEqual(scanned, ['/src/a', '/src/b']);
  const started2 = scanEvents('startup_start');
  assert.equal(started2.length, 1);
  assert.equal(started2[0].total, 1);
  const ended = scanEvents('startup_end');
  assert.equal(ended.length, 1);
  assert.equal(ended[0].scanned, 1);
  assert.equal(ended[0].failed, 0);
  assert.ok(!ended[0].cancelled && !ended[0].interrupted);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(settings.lastVerifyAt >= before && settings.lastVerifyAt <= Date.now());
});

test('啟動掃描：批次前改路徑、停用或移除的來源略過，其餘照常掃描', async () => {
  const sources = [
    startupSource(1, 'folder', '/src/keep'),
    startupSource(2, 'folder', '/src/moved'),
    startupSource(3, 'folder', '/src/disabled'),
    startupSource(4, 'folder', '/src/removed'),
    startupSource(5, 'folder', '/src/keep2'),
  ];
  // 計畫在啟動時就快照；lastVerifyAt 近期內只驗證會被跳過，聚焦掃描批次。
  const { timers, deps, events } = await harness(
    { backupRoot: '/A', backupVolumeUUID: 'a', lastVerifyAt: Date.now(), scanFoldersOnStartup: true }, undefined, sources);
  const scanned = [];
  deps.scan = path => { scanned.push(path); return []; };
  sources[1].path = '/src/moved-renamed';
  sources[2].enabled = 0;
  sources.splice(sources.findIndex(row => row.id === 4), 1);
  await runStartupTimer(timers);
  assert.deepEqual(scanned, ['/src/keep', '/src/keep2']);
  const started = events.filter(e => e.channel === 'scan:event' && e.type === 'start');
  assert.deepEqual(started.map(e => e.label), ['/src/keep', '/src/keep2']);
  const ended = events.find(e => e.channel === 'scan:event' && e.type === 'startup_end');
  assert.equal(ended.scanned, 2);
  assert.equal(ended.failed, 0);
});
