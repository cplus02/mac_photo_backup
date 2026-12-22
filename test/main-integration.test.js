'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');

// 僅讀取程式碼。獨立的 Electron、檔案系統、計時器與索引替身，不啟動 App。
async function harness(settings = { backupRoot: '/A', backupVolumeUUID: 'a' }, index) {
  const handlers = new Map(), timers = new Map(), events = [], targets = [], ready = [];
  const source = { id: 1, kind: 'folder', path: '/src' };
  const db = index || {
    getSetting: () => settings, setSetting: (_, value) => Object.assign(settings, value),
    activateTarget: (...args) => targets.push(args), pruneTemporarySources: () => [],
    getSource: () => source, getOrCreateHiddenSource: () => source, touchSourceScan() {},
    listSources: () => [], listDone: () => [{}], stats: () => ({ total: 0 }), doneSourcePaths: () => new Set(),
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
      setTimeout: (fn, ms) => timers.set(ms, fn), setImmediate,
    }, { filename: file + '.js' });
  }
  for (const fn of ready) await fn();
  return { invoke, deps, db, source, targets, timers, settings, events, api: electron.api };
}

test('preload 重試只送出失敗的本機與雲端項目，不帶出待備份的伴隨影片', async () => {
  const { api, deps, db, source } = await harness();
  source.kind = 'photos';
  db.listFailed = id => {
    assert.equal(id, 1);
    return [{ source_path: 'local' }, { source_path: 'cloud' }];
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
  db.listFailed = () => [{ source_path: 'cloud#video' }];
  deps.backup = ({ assets, downloads }) => {
    assert.deepEqual(assets, []);
    assert.deepEqual(downloads.map(item => item.path), ['cloud#video']);
    return { total: 1 };
  };
  assert.equal((await retry()).summary.total, 1);
  db.listFailed = () => [];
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

test('背景及手動驗證從檢查卷宗前就互斥；中止或離線不更新時間', async () => {
  const { invoke, deps, timers, targets, api, settings } = await harness();
  assert.deepEqual(targets[0], ['/A', 'a']);
  const gate = Promise.withResolvers();
  deps['../core/volume'].checkTarget = () => gate.promise;
  const background = timers.get(4000)();
  for (const name of ['backup:verify', 'db:rebuild', 'backup:oneshot', 'danger:clearBackup', 'db:import', 'assets:retryFailed']) {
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
  // 載入實際雙軌，所有檔案與卷宗操作仍用替身，沒有可供複製的資產。
  vm.runInNewContext(readFileSync(require.resolve('../core/backup'), 'utf8'), {
    module: mod, setTimeout, require: name => name === 'node:path' ? require(name) : name === './rule' ? deps['../core/rule'] : {},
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
});
