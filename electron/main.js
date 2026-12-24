'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('node:path');
const fsp = require('node:fs/promises');
const os = require('node:os');
const crypto = require('node:crypto');
const fsutil = require('../core/fsutil');

const { openIndex } = require('../core/indexdb');
const { scanWithMeta } = require('../core/scanner');
const { runBackupLanes } = require('../core/backup');
const { exportIndex, importIndex } = require('../core/index-transfer');
const { createDeletionService } = require('./services/deletion');
const { collectPhotosInput, withPhotosDownloads } = require('./services/photos-input');
const { createJobs } = require('./services/jobs');
const volume = require('../core/volume');
const { DEFAULT_TEMPLATE, TEMPLATES, TOKENS, KIND_LABEL, normalizeTemplate } = require('../core/rule');

// GUI App 的 PATH 常缺 Homebrew（diskutil 是系統內建，這裡只是保險）
process.env.PATH = ['/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || ''].join(':');

const DEFAULT_SETTINGS = {
  backupRoot: '/Volumes/BACKUP/photo_backup', // 決策 4
  backupVolumeUUID: null,
  ruleTemplate: DEFAULT_TEMPLATE,
  includeVideos: true, // 決策 2
  downloadMissing: true, // 決策 1：iCloud 缺圖自動下載
  dhashThreshold: 10, // pHash（DCT）漢明距離門檻
  targetWaitMs: 60000, // 外接碟上線可能要幾十秒，備份前最多等這麼久
  targetCheckWaitMs: 8000, // 畫面首次檢查的等待時間（開機後外接碟常要十幾秒才掛好）
  targetPollMs: 5000, // 之後背景每 5 秒重試，直到接上為止
  scanPhotosOnStartup: false, // App 啟動時自動掃描已登記的 Photos 圖庫
  scanFoldersOnStartup: false, // App 啟動時自動掃描已登記的資料夾來源
};

let win = null;
let db = null;

// 子模組可能還沒載入完成／平台不支援，一律延遲 require 並回報清楚錯誤
function lazy(mod) {
  return require('../core/' + mod);
}
const jobs = createJobs();

function activateTarget(settings = getSettings()) {
  db.activateTarget(settings.backupRoot, settings.backupVolumeUUID);
  return settings;
}

function runJob(kind, work, onWait) {
  return jobs.run(kind, signal => work(signal, activateTarget()), onWait);
}

function events(channel, extra = {}) {
  let last = 0, previous;
  return evt => {
    if (['progress', 'collecting', 'registering'].includes(evt.type)) {
      const now = Date.now();
      const done = evt.copy?.done ?? evt.described ?? evt.checked ?? evt.done;
      const total = evt.copy?.total ?? evt.total;
      if (previous === evt.type && now - last < 100 && !(total != null && done === total)) return;
      previous = evt.type;
      last = now;
    }
    send(channel, { ...extra, ...evt });
  };
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function getSettings() {
  return { ...DEFAULT_SETTINGS, ...(db.getSetting('settings', {}) || {}) };
}

function patchSettings(patch) {
  const current = getSettings();
  const next = { ...current, ...patch };
  if (next.backupRoot !== current.backupRoot && !('backupVolumeUUID' in patch)) next.backupVolumeUUID = null;
  if (patch && 'ruleTemplate' in patch) next.ruleTemplate = normalizeTemplate(patch.ruleTemplate);
  if (next.backupRoot !== current.backupRoot || next.backupVolumeUUID !== current.backupVolumeUUID) {
    jobs.assertIdle();
    activateTarget(next);
    next.lastVerifyAt = null;
  }
  db.setSetting('settings', next);
  return next;
}

/* ---------- App 啟動掃描：首次 initDb 時快照，之後不再重算 ---------- */
let startupPlan = null;
let startupBatch = null; // 進行中的批次：只留這批專屬的取消控制器，不碰共用的工作鎖訊號

// 舊設定沒有這兩個鍵（undefined）一律視為關閉：只認嚴格 === true。
function captureStartupScan() {
  if (startupPlan) return startupPlan;
  const settings = getSettings();
  const allow = { photos: settings.scanPhotosOnStartup === true, folder: settings.scanFoldersOnStartup === true };
  const sources = !allow.photos && !allow.folder ? [] : db.listSources()
    .filter(s => allow[s.kind] && s.enabled && !s.temporary && !s.hidden)
    .map(s => ({ id: s.id, path: s.path, kind: s.kind }));
  startupPlan = { sources };
  return startupPlan;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 1040,
    minHeight: 640,
    title: '照片備份',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 18 },
    vibrancy: 'sidebar',
    visualEffectState: 'active',
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));
}

async function initDb() {
  const dir = app.getPath('userData');
  await fsp.mkdir(dir, { recursive: true });
  db = openIndex(path.join(dir, 'index.db'));
  captureStartupScan();
}

// 固定 userData 名稱（package.json name 改名後舊設定才不會讀不到）；測試可用環境變數導向暫存目錄
app.setPath('userData', process.env.PHOTO_BACKUP_USER_DATA || path.join(app.getPath('appData'), 'photo-backup'));

// 只允許一個實例：避免兩個 App 同時備份／寫入同一個 index
// 測試／開發用獨立 profile（PHOTO_BACKUP_USER_DATA）時不搶單一實例鎖，
// 否則使用者開著 App 就沒辦法跑自動化測試。
const isIsolatedProfile = Boolean(process.env.PHOTO_BACKUP_USER_DATA);
const singleInstance = isIsolatedProfile ? true : app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

/* ---------- 應用程式選單 ---------- */
function sendMenu(action) {
  send('menu:action', action);
}

function buildAppMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac
      ? [
          {
            label: app.getName(),
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { label: '驗證備份（檢查目標檔案）', click: () => sendMenu('verify') },
              { label: '清理縮圖快取', click: () => sendMenu('cache-clean') },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ]
      : []),
    {
      label: '檔案',
      submenu: [
        { label: '開啟備份目標資料夾', click: () => sendMenu('open-target') },
        { label: '匯出資料庫…', click: () => sendMenu('export-db') },
        { label: '匯入資料庫…', click: () => sendMenu('import-db') },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    {
      label: '編輯',
      submenu: [{ role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }],
    },
    {
      label: '檢視',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  return Menu.buildFromTemplate(template);
}

app.setAboutPanelOptions({
  applicationName: "照片備份",
  applicationVersion: app.getVersion(),
  copyright: "Copyright © 2026 cplus02 · MIT License",
  credits: "照片備份 — MIT License\n第三方元件：Electron (MIT)、sharp/libvips (Apache-2.0 / LGPL-2.1)、Font Awesome Free (OFL / CC BY 4.0)",
  website: "https://github.com/cplus02/mac_photo_backup",
});

app.whenReady().then(async () => {
  await initDb();
  activateTarget();
  // 臨時來源：碟拔掉超過 7 天就自動移除（含其索引資料）
  const pruned = db.pruneTemporarySources({ pathExists: (p) => (fsutil.existsSync ? fsutil.existsSync(p) : true) });
  if (pruned.length) send('scan:event', { type: 'pruned', removed: pruned.length, paths: pruned.map((r) => r.path).slice(0, 5) });
  Menu.setApplicationMenu(buildAppMenu());
  createWindow();
  scheduleStartup();
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
app.on('before-quit', () => {
  if (db) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    db = null;
  }
});

// ---------- 基本資訊 ----------
ipcMain.handle('app:info', () => ({
  name: app.getName(),
  version: app.getVersion(),
  userData: app.getPath('userData'),
  platform: process.platform,
  home: os.homedir(),
}));

// ---------- 規則 metadata（單一來源在 core/rule.js） ----------
ipcMain.handle('rule:meta', () => ({
  tokens: TOKENS,
  templates: TEMPLATES,
  defaultTemplate: DEFAULT_TEMPLATE,
  kindLabels: KIND_LABEL,
}));

const { buildDestSegments, validateTemplate } = require('../core/rule');

const SAMPLE_META = {
  date: '2006-12-25',
  make: 'SONY',
  model: 'ILCE-7',
  camera: 'SONY A7',
  lens: 'FE 55mm F1.8 ZA',
  city: 'Taipei',
  kind: 'photo',
  sourceLabel: 'Photos',
  filename: 'IMG_0001.jpg',
};

ipcMain.handle('rule:preview', (_e, payload) => {
  const template = normalizeTemplate((payload && payload.template) || getSettings().ruleTemplate);
  const meta = (payload && payload.meta) || SAMPLE_META;
  const segments = buildDestSegments(template, meta);
  return { segments, warnings: validateTemplate(template), meta };
});

// ---------- 設定 ----------
ipcMain.handle('settings:get', () => getSettings());
ipcMain.handle('settings:patch', (_e, patch) => patchSettings(patch));

// ---------- 對話框 ----------
ipcMain.handle('dialog:pickDir', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: '選擇資料夾',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

// ---------- 來源 ----------
ipcMain.handle('sources:list', async () => {
  const stats = db.statsBySource();
  const bySource = new Map(stats.map((s) => [s.source_id, s]));
  const rows = db.listSources();
  return Promise.all(
    rows.map(async (s) => {
      const st = bySource.get(s.id) || { total: 0, done: 0, pending: 0 };
      const exists =
        s.kind === 'photos'
          ? await lazy('photos')
              .findLibrary(s.path)
              .then((l) => l.exists)
              .catch(() => false)
          : await fsutil.exists(s.path);
      return { ...s, total: st.total || 0, done: st.done || 0, pending: st.pending || 0, available: exists };
    }),
  );
});
ipcMain.handle('sources:add', async (_e, { kind = 'folder', path: srcPath, label, temporary = false }) => {
  if (!srcPath) throw new Error('缺少資料夾路徑');
  const st = await fsp.stat(srcPath).catch(() => null);
  if (!st || !st.isDirectory()) throw new Error('資料夾不存在');
  const row = db.upsertSource({ kind, path: srcPath, label: label || path.basename(srcPath), temporary });
  // 加入後立刻在背景掃描登記，照片才會出現在瀏覽頁（狀態 pending）
  scheduleScan(row);
  return row;
});
ipcMain.handle('sources:remove', (_e, id) => {
  jobs.assertIdle();
  db.removeSource(id);
  return true;
});
ipcMain.handle('sources:setEnabled', (_e, { id, enabled }) => {
  db.setSourceEnabled(id, enabled);
  return true;
});

// ---------- 目標碟 ----------
ipcMain.handle('target:check', async (_e, { root, uuid, waitMs } = {}) => {
  const settings = getSettings();
  const target = root ?? settings.backupRoot;
  const vol = uuid ?? (target === settings.backupRoot ? settings.backupVolumeUUID : null);
  const wait = waitMs === undefined ? settings.targetCheckWaitMs : waitMs;
  const result = await volume.waitForTarget(target, vol, {
    timeoutMs: Math.max(0, Number(wait) || 0),
    intervalMs: 500,
    onAttempt: (info) => send('target:event', { type: 'checking', target, attempt: info.attempt, reason: info.result.reason }),
  });
  // 離線選取的目標重新連線後，恢復此卷宗的索引；舊輪詢不得覆蓋新設定。
  if (result.ok && result.info?.uuid && !vol && !jobs.busy && target === settings.backupRoot) {
    const current = getSettings();
    if (current.backupRoot === target && !current.backupVolumeUUID) patchSettings({ backupVolumeUUID: result.info.uuid });
  }
  return result;
});
ipcMain.handle('volumes:list', async () => {
  const out = [];
  const entries = await fsp.readdir('/Volumes').catch(() => []);
  for (const name of entries) {
    const p = path.join('/Volumes', name);
    const info = await volume.volumeInfo(p);
    if (!info.ok || !info.uuid) continue;
    if (info.mountPoint === '/') continue;
    const space = volume.statfsSync(p);
    out.push({ name: info.name || name, mountPoint: info.mountPoint, uuid: info.uuid, ...space });
  }
  return out;
});

// ---------- 掃描 ----------
ipcMain.handle('scan:start', (_e, { sourceId }) => scanSource(sourceId));

function startBackup({ sourceId, dryRun = false, template, path: dir, failedOnly = false }, oneshot) {
  return runJob('backup', async (signal, settings) => {
    let source;
    if (oneshot) {
      if (!dir) throw new Error('沒有指定資料夾');
      const st = await fsp.stat(dir).catch(() => null);
      if (!st?.isDirectory()) throw new Error('資料夾不存在');
      signal.throwIfAborted();
      source = { ...db.getOrCreateHiddenSource(), kind: 'folder', path: dir, label: path.basename(dir) };
    } else source = db.getSource(sourceId);
    if (!source) throw new Error('找不到來源');
    if (source.kind === 'folder' && volume.isInside(path.resolve(source.path), path.resolve(settings.backupRoot))) {
      throw new Error('備份目標不可位於來源資料夾內，請在設定頁改成其他位置');
    }
    sourceId = source.id;
    const failed = !oneshot && failedOnly ? new Set(db.listRetryPaths(sourceId, settings.includeVideos !== false)) : null;
    if (failed?.size === 0) return { summary: { total: 0, copied: 0, skipped: 0, failed: 0 } };
    const onEvent = events('backup:event', { sourceId, oneshot });
    let targetResult = null;
    const ensureTarget = async () => {
      onEvent({ type: 'waiting_target', root: settings.backupRoot });
      const res = await volume.waitForTarget(settings.backupRoot, settings.backupVolumeUUID, {
        timeoutMs: settings.targetWaitMs ?? 60000,
        intervalMs: 1000,
        signal,
        onAttempt: (info) =>
          onEvent({
            type: 'target_waiting',
            attempt: info.attempt,
            elapsedMs: info.elapsedMs,
            reason: info.result.reason,
            root: settings.backupRoot,
          }),
      });
      targetResult = res;
      // 雙軌會以實際 UUID 投影；首次確認卷宗後保留同一身分，下一次作業才不會投影回空 UUID。
      if (res.ok && !signal.aborted && !dryRun && !settings.backupVolumeUUID && res.info?.uuid) {
        db.setSetting('settings', { ...getSettings(), backupVolumeUUID: res.info.uuid, lastVerifyAt: null });
      }
      return res;
    };
    onEvent({ type: 'scan' });
    const scan = scanOptions(signal, onEvent);
    const input = await collectInput(source, scan, settings);
    if (failed) {
      const selected = item => failed.has(item.path);
      input.available = input.available.filter(selected);
      input.downloads = input.downloads.filter(selected).map(item =>
        failed.has(item.companion?.path || item.path + '#video') ? item : { ...item, skipCompanion: true });
    }
    if (oneshot && !dryRun) await registerAssets(source, input.available, scan);
    if (signal.aborted) return { summary: { interrupted: true, total: 0 } };
    if (!oneshot && !dryRun) {
      if (input.nativeVideos?.length) db.syncNativeLivePhotos(sourceId, input.nativeVideos);
      db.touchSourceScan(sourceId);
    }
    const downloadErrors = new Map();
    const includeVideos = settings.includeVideos !== false;
    const run = downloadFn => runBackupLanes({
      db, source, assets: input.available, downloads: input.downloads, scanErrors: scan.scanErrors,
      onlyPending: !oneshot, downloadFn, downloadConcurrency: 1, queueLimit: 40,
      root: settings.backupRoot, expectedVolumeUuid: settings.backupVolumeUUID,
      template: normalizeTemplate(template || settings.ruleTemplate), signal, dryRun, ensureTarget,
      onEvent: evt => {
        // Photos 服務已送出含 UUID 與實際原因的事件，不重送 lane 的通用訊息。
        if (evt.type !== 'download' && evt.type !== 'download_error') onEvent(evt);
      },
    });
    let summary;
    if (input.downloads.length && !dryRun) {
      const donePaths = db.doneSourcePaths(sourceId);
      summary = await withPhotosDownloads({
        userData: app.getPath('userData'), pictures: app.getPath(isIsolatedProfile ? 'userData' : 'pictures'),
        sourceId, onEvent, includeVideos, downloadErrors, donePaths,
      }, download => run(item => {
        // lane 已按來源版本判定需要下載，舊路徑只用於避免重送同次匯出的伴隨影片。
        donePaths.delete(item.path);
        return download(item);
      }));
    } else summary = await run();
    if (downloadErrors.size) {
      const byReason = [...downloadErrors].map(([reason, count]) => ({ reason, count }));
      onEvent({ type: 'download_summary', total: byReason.reduce((sum, r) => sum + r.count, 0), byReason });
    }
    if (!dryRun && !signal.aborted) {
      if (!summary.interrupted && input.staleLivePhotos?.length) db.correctStaleLivePhotos(sourceId, input.staleLivePhotos);
      await linkLivePhotos(source, [...input.available, ...input.downloads]);
    }
    return { summary, volumeUuid: targetResult?.info?.uuid || null, includedVideos: includeVideos, folder: dir };
  }, kind => send('backup:event', { type: kind === 'autoVerify' ? 'waiting_verify' : 'waiting_scan', oneshot }));
}

ipcMain.handle('backup:start', (_e, opts) => startBackup(opts, false));
ipcMain.handle('backup:oneshot', (_e, opts = {}) => startBackup(opts, true));
ipcMain.handle('backup:cancel', () => jobs.cancel());

// ---------- Index / 瀏覽 ----------
ipcMain.handle('assets:list', (_e, filter) => db.listAssets(filter || {}));
ipcMain.handle('assets:stats', () => db.stats());
ipcMain.handle('tree:counts', (_e, filter) => db.treeCounts(filter || {}));
ipcMain.handle('assets:setFavorite', (_e, { id, favorite }) => {
  db.setFavorite(id, favorite);
  return true;
});
ipcMain.handle('runs:list', (_e, limit) => db.listRuns(limit || 50));

// ---------- Shell ----------
ipcMain.handle('shell:reveal', (_e, target) => {
  if (!target) return false;
  shell.showItemInFolder(target);
  return true;
});
ipcMain.handle('shell:open', (_e, target) => {
  if (!target) return false;
  return shell.openPath(target).then((err) => !err);
});



/* ---------- Live Photo 關聯 ---------- */
async function linkLivePhotos(source, assets) {
  if (source.kind !== 'photos') return 0;
  let linked = 0;
  for (const asset of assets) {
    if (!asset.photoPath) continue; // 只有 Live Photo 的 MOV 會有
    const video = db.findBySourcePath(source.id, asset.path);
    const photo = db.findBySourcePath(source.id, asset.photoPath);
    if (video && photo && video.linked_to !== photo.id) {
      db.setLinkedTo(video.id, photo.id);
      linked += 1;
    }
  }
  return linked;
}

/* ---------- 驗證備份：目標檔案被手動刪除 ---------- */
function runVerify({ full = false } = {}, silent = false) {
  return runJob(silent ? 'autoVerify' : 'verify', async (signal, settings) => {
    const root = settings.backupRoot;
    const target = await volume.checkTarget(root, settings.backupVolumeUUID);
    if (!target.ok) {
      if (silent) return { offline: true };
      const reason = target.reason === 'uuid_mismatch' ? '接到的不是原本那顆備份碟' : '找不到可用的備份碟';
      throw new Error(reason + '：' + root + ' — 請先接上備份碟再驗證');
    }
    if (signal.aborted) return { aborted: true };
    const res = await lazy('verify').verifyBackup({
      db, root, mode: full === true ? 'full' : 'quick', signal, onEvent: events('verify:event'),
    });
    if (!signal.aborted && !res.offline && !res.aborted && !res.skipped && !(res.checked < res.total)) {
      patchSettings({ lastVerifyAt: Date.now() });
    }
    if (!silent && res.missing > 0) send('backup:event', { type: 'verify', ...res });
    return res;
  });
}

ipcMain.handle('backup:verify', (_e, opts) => runVerify(opts));
/**
 * App 啟動後的背景檢查：窗口建好才排 4000ms，先跑一輪 App 啟動掃描（不受 lastVerifyAt／備份碟影響），
 * 再走既有的快速驗證。啟動當下正忙就等工作結束接手，不整批略過。
 */
function scheduleStartup() {
  const opened = db; // 前 4 秒若匯入／重置成別的索引，就不要沿用這份計畫
  setTimeout(async () => {
    if (!db || db !== opened) return;
    if (startupPlan?.sources.length && jobs.busy) {
      await jobs.whenIdle();
      // 等待期間 App 可能已結束或索引被換掉，就不再沿用原本的掃描計畫。
      if (!db || db !== opened) return;
    }
    if (startupPlan?.sources.length) {
      const res = await runStartupScan().catch((error) => {
        send('scan:event', { type: 'error', message: error.message });
        return { interrupted: true };
      });
      if (res?.interrupted) return; // 掃描被取消就不接著驗證
    }
    if (!db || jobs.busy || Date.now() - getSettings().lastVerifyAt < 3600000) return;
    try {
      await runVerify({}, true);
    } catch (error) {
      send('verify:event', { type: 'error', message: error.message });
    }
  }, 4000);
}

/* ---------- 批次操作 ---------- */
ipcMain.handle('assets:batch', async (_e, { ids, action } = {}) => {
  const list = Array.isArray(ids) ? ids.map(Number).filter((n) => Number.isFinite(n)) : [];
  if (!list.length) return { updated: 0 };
  if (action === 'favorite' || action === 'unfavorite') {
    for (const id of list) db.setFavorite(id, action === 'favorite');
    return { updated: list.length };
  }
  if (action === 'dupMark' || action === 'unmark') {
    for (const id of list) db.setDupMarked(id, action === 'dupMark');
    return { updated: list.length };
  }
  if (action === 'trash') return runJob('delete', (_signal, settings) => deletion(settings).batch({ ids: list }));
  return { updated: 0 };
});

function deletion(settings) {
  return createDeletionService({ db, root: settings.backupRoot, expectedUuid: settings.backupVolumeUUID,
    trashItem: file => shell.trashItem(file) });
}

ipcMain.handle('duplicates:apply', (_e, { keepId, deleteIds, groupId } = {}) =>
  runJob('delete', (_signal, settings) => deletion(settings).apply({ keepId, deleteIds, groupId })));
ipcMain.handle('duplicates:delete', (_e, { assetIds } = {}) =>
  runJob('delete', (_signal, settings) => deletion(settings).remove({ assetIds })));

/* ---------- 失敗重試 ---------- */
ipcMain.handle('assets:retryFailed', () => runJob('retry', () => db.retryFailed()));
ipcMain.handle('assets:failed', (_e, sourceId) => db.listRetryPaths(sourceId, getSettings().includeVideos !== false).length);

/* ---------- 快取清理 ---------- */
async function dirSize(dir) {
  let total = 0;
  let count = 0;
  const walk = async (d) => {
    const entries = await fsp.readdir(d, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        const st = await fsp.stat(full).catch(() => null);
        if (st) {
          total += st.size;
          count += 1;
        }
      }
    }
  };
  await walk(dir);
  return { bytes: total, files: count };
}

ipcMain.handle('cache:info', async () => {
  const base = app.getPath('userData');
  const thumbs = await dirSize(path.join(base, 'thumbs'));
  const previews = await dirSize(path.join(base, 'previews'));
  return { thumbs, previews, totalBytes: thumbs.bytes + previews.bytes };
});

ipcMain.handle('cache:clean', async () => {
  const base = app.getPath('userData');
  for (const name of ['thumbs', 'previews']) {
    const dir = path.join(base, name);
    const entries = await fsp.readdir(dir).catch(() => []);
    for (const entry of entries) await fsp.rm(path.join(dir, entry), { force: true, recursive: true }).catch(() => {});
  }
  thumbJobs.clear();
  previewJobs.clear();
  return { ok: true };
});


/* ---------- 危險操作：清除備份檔案 / 重置資料庫 ---------- */
ipcMain.handle('danger:info', async () => {
  const settings = getSettings();
  const done = db.listDone();
  let bytes = 0;
  for (const row of done) bytes += Number(row.size) || 0;
  return {
    root: settings.backupRoot,
    doneFiles: done.length,
    doneBytes: bytes,
    assets: db.stats().total,
    sources: db.listSources().length,
    runs: db.listRuns(9999).length,
  };
});

function backupIndexFile(tag) {
  const out = path.join(app.getPath('userData'), 'index.db.' + tag + '-' + Date.now());
  return exportIndex(db, out).path;
}

ipcMain.handle('danger:clearBackup', (_e, { mode = 'trash' } = {}) =>
  runJob('cleanup', async (signal, settings) => {
    if (!db.listDone().length) return { empty: true, files: 0, bytes: 0, removedDirs: 0, failed: 0 };
    const dbBackup = backupIndexFile('before-clear');
    const res = await deletion(settings).clear({ mode, signal, onEvent: events('danger:event') });
    thumbCacheClear();
    return { ...res, dbBackup };
  }));

function thumbCacheClear() {
  thumbJobs.clear();
  previewJobs.clear();
}

ipcMain.handle('danger:resetDb', (_e, { full = false, mode = 'trash' } = {}) =>
  runJob('reset', async (signal, settings) => {
    const dbBackup = backupIndexFile('before-reset');
    const cleared = full ? await deletion(settings).clearForReset({ mode, signal, onEvent: events('danger:event') }) : null;
    signal.throwIfAborted();
    const before = db.resetData({ keepSources: false, keepSettings: !full });
    activateTarget();
    thumbCacheClear();
    return { full, ...before, assets: 0, sources: 0, dbBackup, cleared };
  }));

/* ---------- 資料庫：移機與重建 ---------- */
ipcMain.handle("db:info", async () => {
  const p = path.join(app.getPath("userData"), "index.db");
  const st = await fsp.stat(p).catch(() => null);
  return { path: p, size: st ? st.size : 0, sources: db.listSources().length, assets: db.stats().total };
});

ipcMain.handle('db:export', (_e, { path: target } = {}) => runJob('export', async signal => {
  let out = target;
  if (!out) {
    const res = await dialog.showSaveDialog(win, {
      title: "匯出備份資料庫",
      defaultPath: "photo-backup-index-" + new Date().toISOString().slice(0, 10) + ".db",
      filters: [{ name: "SQLite 資料庫", extensions: ["db"] }],
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    out = res.filePath;
  }
  signal.throwIfAborted();
  return exportIndex(db, out);
}));

ipcMain.handle('db:import', (_e, { path: incomingPath } = {}) => runJob('import', async signal => {
  let incoming = incomingPath;
  if (!incoming) {
    const res = await dialog.showOpenDialog(win, {
      title: "匯入備份資料庫",
      properties: ["openFile"],
      filters: [{ name: "SQLite 資料庫", extensions: ["db", "sqlite", "sqlite3"] }],
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    incoming = res.filePaths[0];
  }
  signal.throwIfAborted();
  const transfer = importIndex(db, incoming, next => {
    const home = os.homedir();
    let remapped = 0;
    for (const source of next.listSources()) {
      const m = /^(\/Users\/[^/]+)/.exec(source.path || '');
      if (m && m[1] !== home) remapped += next.relinkPaths({ from: m[1], to: home });
    }
    const settings = { ...DEFAULT_SETTINGS, ...next.getSetting('settings', {}) };
    next.activateTarget(settings.backupRoot, settings.backupVolumeUUID);
    return remapped;
  });
  thumbCacheClear();
  return { ...transfer, remapped: transfer.result, sources: db.listSources().length, assets: db.stats().total };
}));

ipcMain.handle('db:rebuild', (_e, { root, hash = true } = {}) => runJob('rebuild', async (signal, settings) => {
  if (root && path.resolve(root) !== path.resolve(settings.backupRoot)) throw new Error('請先在設定切換備份目標');
  const info = await volume.volumeInfo(settings.backupRoot);
  signal.throwIfAborted();
  if (settings.backupVolumeUUID && info.uuid !== settings.backupVolumeUUID) throw new Error('無法確認原本的備份碟');
  if (!settings.backupVolumeUUID && info.uuid && (await fsp.stat(settings.backupRoot)).isDirectory()) {
    signal.throwIfAborted();
    activateTarget({ ...settings, backupVolumeUUID: info.uuid });
    db.setSetting('settings', { ...getSettings(), backupVolumeUUID: info.uuid, lastVerifyAt: null });
  }
  const onEvent = events('db:event');
  const scan = scanOptions(signal, onEvent);
  const res = await lazy('rebuild').rebuildFromTarget({
    db, root: settings.backupRoot, computeHash: hash !== false, signal, onEvent, onError: scan.onError,
  });
  onEvent({ type: 'done', ...res });
  return res;
}));

/* ---------- 掃描登記（讓新來源馬上出現在瀏覽頁） ---------- */
async function registerAssets(source, assets, { signal, onEvent, onError }) {
  const pairedVideos = assets.reduce((n, asset) => asset.photoPath ? n + 1 : n, 0);
  let done = 0, processed = 0, registeredPairs = 0;
  for (const asset of assets) {
    if (signal.aborted) break;
    try {
      db.registerAsset({
        source_id: source.id,
        source_path: asset.path,
        filename: asset.filename,
        size: asset.size,
        mtime: asset.mtimeMs,
        width: asset.width,
        height: asset.height,
        captured_at: asset.date || null,
        date_source: asset.dateSource || null,
        camera_make: asset.make || null,
        camera_model: asset.camera || null,
        kind: asset.kind,
      });
      done += 1;
      if (asset.photoPath) registeredPairs++;
    } catch (error) {
      onError({ operation: 'register', path: asset.path, code: error.code, message: error.message, fatal: false });
    }
    processed++;
    if (processed % 200 === 0 || processed === assets.length) {
      onEvent({ type: 'registering', done: processed, total: assets.length, pairedVideos });
    }
    if (processed % 500 === 0) await new Promise(resolve => setImmediate(resolve));
  }
  if (!signal.aborted) await linkLivePhotos(source, assets);
  return { total: done, pairedVideos: registeredPairs };
}

/** 掃描並登記單一來源；手動重掃與 App 啟動掃描共用（不備份、不下載）。 */
async function scanRegisteredSource(source, settings, scan, onEvent) {
  onEvent({ type: 'start', label: source.label });
  try {
    const input = await collectInput(source, scan, settings);
    const { total, pairedVideos } = await registerAssets(source, [...input.available, ...input.downloads], scan);
    if (!scan.signal.aborted) {
      if (input.nativeVideos?.length) db.syncNativeLivePhotos(source.id, input.nativeVideos);
      db.touchSourceScan(source.id);
    }
    const result = { total, pairedVideos, available: input.available.length, missing: input.downloads.length,
      scanErrors: scan.scanErrors.length, interrupted: scan.signal.aborted };
    onEvent({ type: 'done', ...result, registered: total });
    return result;
  } catch (error) {
    if (!scan.scanErrors.some(issue => issue.fatal)) onEvent({ type: 'error', message: error.message });
    throw error;
  }
}

function scanSource(sourceId) {
  const onEvent = events('scan:event', { sourceId });
  return runJob('scan', async (signal, settings) => {
    const source = db.getSource(sourceId);
    if (!source) throw new Error('找不到來源');
    // 拿到工作鎖才排除：4 秒內已開始的手動重掃，App 啟動批次不必再跑一次。
    if (startupPlan) startupPlan.sources = startupPlan.sources.filter(item => item.id !== source.id);
    return scanRegisteredSource(source, settings, scanOptions(signal, onEvent), onEvent);
  }, () => onEvent({ type: 'waiting_verify' }));
}

/**
 * App 啟動掃描：整個批次只持有一個 scan job，逐筆重新核對來源身分與開關後沿用單筆掃描流程。
 * 單筆失敗只記錄並繼續；取消則停止整批；不外插到既有作業前面。
 */
function runStartupScan() {
  const plan = startupPlan;
  startupPlan = null; // 批次只跑一次：拿到計畫就消耗掉，之後的手動重掃不會重播
  if (!plan || !plan.sources.length) return Promise.resolve({ total: 0, scanned: 0, failed: 0, interrupted: false });
  const onEvent = events('scan:event');
  let scanned = 0, failed = 0;
  return runJob('scan', async (jobSignal, settings) => {
    const sources = plan.sources;
    if (!sources.length) return { total: 0, scanned, failed, interrupted: false };
    // 工作鎖的訊號與排隊中的手動備份共用，取消批次只能用這批專屬的控制器。
    const controller = new AbortController();
    startupBatch = controller;
    const signal = AbortSignal.any([jobSignal, controller.signal]);
    onEvent({ type: 'startup_start', total: sources.length });
    let interrupted = false;
    try {
      for (const item of sources) {
        if (signal.aborted) { interrupted = true; break; }
        const source = db.getSource(item.id);
        if (!source || source.path !== item.path || source.kind !== item.kind) continue;
        if (source.kind !== 'photos' && source.kind !== 'folder') continue;
        if (!source.enabled || source.temporary || source.hidden) continue;
        const sourceEvent = events('scan:event', { sourceId: source.id });
        try {
          const result = await scanRegisteredSource(source, settings, scanOptions(signal, sourceEvent), sourceEvent);
          // 中斷的那一筆不算掃完；掃到問題（含登記失敗）算失敗。
          if (result.interrupted || signal.aborted) { interrupted = true; break; }
          if (result.scanErrors) failed += 1;
          else scanned += 1;
        } catch {
          failed += 1; // 錯誤事件已由掃描流程送出，這裡只記錄後繼續下一筆
        }
      }
    } finally {
      interrupted = interrupted || signal.aborted;
      if (startupBatch === controller) startupBatch = null;
      onEvent({ type: 'startup_end', interrupted, total: sources.length, scanned, failed });
    }
    return { total: sources.length, scanned, failed, interrupted };
  });
}

/** 只取消 App 啟動掃描批次；批次已結束或過期的請求回 false，不會波及之後的手動作業。 */
ipcMain.handle('scan:cancelStartup', () => {
  const batch = startupBatch;
  // 批次已結束（過期）或早就取消過就回 false；不呼叫 jobs.cancel，免得連排隊的手動備份一起取消。
  if (!batch || batch.signal.aborted) return false;
  batch.abort();
  return true;
});

function scheduleScan(row) {
  setTimeout(() => {
    if (!db || jobs.busy || db.getSource(row.id)?.path !== row.path) return;
    // scanSource 已通知 renderer；背景作業沒有等待 IPC 回傳的呼叫者。
    scanSource(row.id).catch(() => {});
  }, 50);
}

/* ---------- 縮圖快取 ---------- */
const thumbJobs = new Map();

/** 實體檔案：Photos 來源的 source_path 是 photos://<uuid>，要用備份後的 dest_path。 */
async function mediaPathOf(asset) {
  if (!asset) return null;
  if (asset.source_path && (await fsutil.exists(asset.source_path))) return asset.source_path;
  if (asset.dest_path && (await fsutil.exists(asset.dest_path))) return asset.dest_path;
  return null;
}

async function ensureThumb(assetId) {
  const asset = db.getAsset(assetId);
  if (!asset) return null;
  const dir = path.join(app.getPath("userData"), "thumbs");
  const mediaPath = await mediaPathOf(asset);
  if (!mediaPath) return null;
  if (asset.kind === "video") return null; // 影片首格由 renderer 的 <video> 直接顯示
  const key = crypto
    .createHash("sha1")
    .update(asset.source_path + ":" + (asset.mtime || 0) + ":" + (asset.size || 0))
    .digest("hex");
  const out = path.join(dir, key + ".jpg");
  if (await fsutil.exists(out)) return out;
  if (thumbJobs.has(out)) return thumbJobs.get(out);
  const job = (async () => {
    try {
      const img = lazy("image");
      const res = await img.makeThumb(mediaPath, out, { size: 320 });
      return res.ok ? out : null;
    } catch {
      return null;
    }
  })();
  thumbJobs.set(out, job);
  const value = await job;
  if (!value) thumbJobs.delete(out);
  return value;
}

ipcMain.handle("assets:thumb", (_e, id) => ensureThumb(id));

/** 播放/瀏覽用的實體檔案路徑（HEIC/RAW 由 renderer 改用 preview）。 */
ipcMain.handle("assets:media", async (_e, id) => {
  const asset = db.getAsset(id);
  const mediaPath = await mediaPathOf(asset);
  return mediaPath ? { path: mediaPath, kind: asset.kind, filename: asset.filename } : null;
});

async function localLiveVideo(root, file) {
  if (!root || !file || !path.isAbsolute(root) || !path.isAbsolute(file) || !/\.(mov|mp4)$/i.test(file)) return null;
  if (!volume.isInside(path.resolve(root), path.resolve(file))) return null;
  try {
    if (!(await fsp.lstat(file)).isFile()) return null;
    return volume.isInside(await fsp.realpath(root), await fsp.realpath(file)) ? file : null;
  } catch { return null; } // 來源離線、檔案消失或沒有讀取權限
}

ipcMain.handle('assets:liveVideo', async (_e, id) => {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const photo = db.getAsset(id);
  if (photo?.kind !== 'live') return null;
  const source = db.getSource(photo.source_id);
  let video;
  if (source?.kind === 'photos') {
    if (!/^photos:\/\/[^/#]+$/.test(photo.source_path)) return null;
    // 原生影片尚未補齊時不可回退到舊版以檔名猜測的配對。
    video = db.findBySourcePath(source.id, photo.source_path + '#paired') ||
      db.findBySourcePath(source.id, photo.source_path + '#video');
    if (video?.kind !== 'video' || video.linked_to !== photo.id) return null;
  } else if (source?.kind === 'folder') {
    if (!path.isAbsolute(photo.source_path)) return null;
    video = db.findFolderLiveVideo(photo);
    // 掃描時配對的兩個檔案都可能標為 live。
    if (!video || !['live', 'video'].includes(video.kind) ||
        (video.linked_to != null && video.linked_to !== photo.id)) return null;
    const root = source.hidden && source.path === '__oneshot__' ? path.dirname(photo.source_path) : source.path;
    if (!path.isAbsolute(root) || !volume.isInside(path.resolve(root), path.resolve(photo.source_path))) return null;
    const local = await localLiveVideo(root, video.source_path);
    if (local) return local;
  } else return null;

  // assets 的備份欄位只投影現行目標；不能使用先前版本殘留的 dest_path。
  if (video.backup_status !== 'done' || video.missing_at != null) return null;
  const { backupRoot, backupVolumeUUID } = getSettings();
  if (backupVolumeUUID && video.dest_volume_uuid && video.dest_volume_uuid !== backupVolumeUUID) return null;
  const dest = await localLiveVideo(backupRoot, video.dest_path);
  if (dest && backupVolumeUUID) {
    const info = await volume.volumeInfo(dest);
    if (!info.ok || info.uuid !== backupVolumeUUID) return null;
  }
  return dest;
});

/** 大圖預覽：Chromium 解不開的格式（HEIC/RAW/TIFF）用 sharp／sips 產 JPEG 快取。 */
const previewJobs = new Map();
async function ensurePreview(assetId, size = 1600) {
  const asset = db.getAsset(assetId);
  if (!asset || asset.kind === "video") return null;
  const mediaPath = await mediaPathOf(asset);
  if (!mediaPath) return null;
  const dir = path.join(app.getPath("userData"), "previews");
  const key = crypto.createHash("sha1").update(mediaPath + ":" + size).digest("hex");
  const out = path.join(dir, key + ".jpg");
  if (await fsutil.exists(out)) return out;
  if (previewJobs.has(out)) return previewJobs.get(out);
  const job = (async () => {
    try {
      const img = lazy("image");
      const res = await img.makeThumb(mediaPath, out, { size });
      return res.ok ? out : null;
    } catch {
      return null;
    }
  })();
  previewJobs.set(out, job);
  const value = await job;
  if (!value) previewJobs.delete(out);
  return value;
}
ipcMain.handle("assets:preview", (_e, { id, size } = {}) => ensurePreview(id, size || 1600));
ipcMain.handle("assets:get", (_e, id) => db.getAsset(id));

/* ---------- Photos 圖庫 ---------- */
ipcMain.handle("photos:library", async (_e, customPath) => {
  const photos = lazy("photos");
  const lib = await photos.findLibrary(customPath);
  if (!lib.exists) return { ...lib, count: 0, missing: 0 };
  const list = photos.listLibraryAssets(lib.path);
  return { ...lib, count: list.length, missing: list.filter((a) => !a.hasOriginal).length };
});

ipcMain.handle("photos:addSource", async (_e, customPath) => {
  const photos = lazy("photos");
  const lib = await photos.findLibrary(customPath);
  if (!lib.exists) throw new Error("找不到 Photos 圖庫");
  const row = db.upsertSource({ kind: "photos", path: lib.path, label: "Photos 圖庫" });
  // 加入後立刻在背景掃描登記（與資料夾來源一致），使用者不必手動觸發
  scheduleScan(row);
  return row;
});

ipcMain.handle("applescript:check", async () => {
  try {
    return await lazy("applescript").checkAutomation();
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

/* ---------- 重複偵測 ---------- */
ipcMain.handle('duplicates:scan', () => runJob('dup', async (signal, settings) => {
  const dup = lazy('duplicates');
  const onEvent = events('dup:event');
  const cancelled = (scanned = 0, skipped = 0) => {
    const payload = { ...db.duplicateStats(), cancelled: true, scanned, skipped };
    onEvent({ type: 'cancelled', ...payload });
    return payload;
  };
  // 分頁讀取但只比對一次，避免漏掉跨頁的重複組。
  const all = [];
  while (!signal.aborted) {
    const { rows, total } = db.listAssets({ limit: 5000, offset: all.length });
    all.push(...rows);
    if (all.length >= total) break;
    if (!rows.length) throw new Error('重複偵測未能讀取完整清單');
    await new Promise(resolve => setImmediate(resolve));
  }
  if (signal.aborted) return cancelled();
  const saveHash = entry => {
    if (entry.sha256) db.setSha256(entry.id, entry.sha256);
    if (entry.phash2) db.setPhash2(entry.id, entry.phash2);
    else if (entry.phash) db.setPhash(entry.id, entry.phash);
  };
  const res = await dup.detectDuplicates(all, {
    threshold: settings.dhashThreshold === null ? 0 : settings.dhashThreshold ?? 6,
    signal, onProgress: p => onEvent({ type: 'progress', ...p }), onHash: saveHash,
  });
  if (signal.aborted || res.cancelled) return cancelled(res.scanned, res.skipped);
  for (const entry of res.updated || []) saveHash(entry);
  db.replaceDuplicateGroups(res.groups.map(({ kind, ids, distance }) => ({ kind, ids, distance })));
  const payload = { ...db.duplicateStats(), scanned: res.scanned, skipped: res.skipped };
  onEvent({ type: 'done', ...payload });
  return payload;
}));

ipcMain.handle("duplicates:list", () => db.listDuplicateGroups());

function scanOptions(signal, onEvent) {
  const scanErrors = [];
  return { signal, onEvent, scanErrors, onError(issue) {
    scanErrors.push(issue);
    onEvent({ type: 'scan_error', ...issue });
  } };
}

async function collectInput(source, { signal, onEvent, onError }, settings) {
  const includeVideos = settings.includeVideos !== false;
  if (source.kind === 'photos') {
    return collectPhotosInput(source, { db, signal, onEvent, includeVideos, downloadMissing: settings.downloadMissing !== false });
  }
  const assets = await scanWithMeta(source.path, {
    db, sourceId: source.id, sourceLabel: source.label, ignore: [path.resolve(settings.backupRoot)], signal, onError,
    onProgress: p => onEvent({ type: 'progress', ...p }),
  });
  return { available: includeVideos ? assets : assets.filter(a => a.kind !== 'video'), downloads: [] };
}
