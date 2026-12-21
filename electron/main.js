'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('node:path');
const fsp = require('node:fs/promises');
const os = require('node:os');
const crypto = require('node:crypto');
const fsutil = require('../core/fsutil');

const { openIndex } = require('../core/indexdb');
const { scanWithMeta } = require('../core/scanner');
const { runBackup, runBackupLanes } = require('../core/backup');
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
};

let win = null;
let db = null;

// 子模組可能還沒載入完成／平台不支援，一律延遲 require 並回報清楚錯誤
function lazy(mod) {
  return require('../core/' + mod);
}
let activeJob = null; // { controller, kind: 'scan'|'backup' }

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function getSettings() {
  return { ...DEFAULT_SETTINGS, ...(db.getSetting('settings', {}) || {}) };
}

function patchSettings(patch) {
  const next = { ...getSettings(), ...patch };
  if (patch && 'ruleTemplate' in patch) next.ruleTemplate = normalizeTemplate(patch.ruleTemplate);
  db.setSetting('settings', next);
  return next;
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
  await cleanupStaging(); // 上次中斷留下的匯出暫存（圖庫已下載原圖，可直接清）
  // 臨時來源：碟拔掉超過 7 天就自動移除（含其索引資料）
  const pruned = db.pruneTemporarySources({ pathExists: (p) => (fsutil.existsSync ? fsutil.existsSync(p) : true) });
  if (pruned.length) send('scan:event', { type: 'pruned', removed: pruned.length, paths: pruned.map((r) => r.path).slice(0, 5) });
  Menu.setApplicationMenu(buildAppMenu());
  createWindow();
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
  setTimeout(() => {
    scanInBackground(row.id).catch(() => {});
  }, 50);
  return row;
});
ipcMain.handle('sources:remove', (_e, id) => {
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
  const vol = uuid ?? settings.backupVolumeUUID;
  const wait = waitMs === undefined ? settings.targetCheckWaitMs : waitMs;
  const result = await volume.waitForTarget(target, vol, {
    timeoutMs: Math.max(0, Number(wait) || 0),
    intervalMs: 500,
    onAttempt: (info) => send('target:event', { type: 'checking', target, attempt: info.attempt, reason: info.result.reason }),
  });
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
ipcMain.handle('scan:start', async (_e, { sourceId }) => {
  if (activeJob) throw new Error('已有進行中的工作');
  const source = db.getSource(sourceId);
  if (!source) throw new Error('找不到來源');
  const settings = getSettings();
  const controller = new AbortController();
  activeJob = { controller, kind: 'scan' };
  try {
    const input = await collectInput(source, {
      signal: controller.signal,
      onEvent: (evt) => send('scan:event', evt),
    });
    const registered = await registerAssets(source, [...input.available, ...input.downloads], (evt) => send('scan:event', evt));
    db.touchSourceScan(sourceId);
    send('scan:event', { type: 'done', sourceId, total: registered.total, registered: registered.total });
    return { total: registered.total, available: input.available.length, missing: input.downloads.length };
  } finally {
    activeJob = null;
  }
});

// ---------- 備份 ----------
ipcMain.handle('backup:start', async (_e, { sourceId, dryRun = false, template }) => {
  // 剛加入來源會觸發背景掃描：這裡等它做完再開始備份，而不是丟「已有進行中的工作」
  if (activeJob && activeJob.kind === 'scan' && activeJob.done) {
    send('backup:event', { type: 'waiting_scan' });
    await activeJob.done.catch(() => {});
  }
  if (activeJob) throw new Error('已有進行中的工作');
  const source = db.getSource(sourceId);
  if (!source) throw new Error('找不到來源');
  const settings = getSettings();
  const controller = new AbortController();
  activeJob = { controller, kind: 'backup' };

  try {
    // 目標目錄不得位於來源資料夾內（避免遞迴複製）
    if (source.kind === 'folder' && volume.isInside(path.resolve(source.path), path.resolve(settings.backupRoot))) {
      throw new Error('備份目標不可位於來源資料夾內，請在設定頁改成其他位置');
    }

    // 外接碟可能比 App 慢上線：這裡「只定義等待函式」，真正等待發生在複製 lane 開始前，
    // 因此下載缺圖可以先跑（下載先行、複製等碟）。
    let targetResult = null;
    const ensureTarget = async () => {
      send('backup:event', { type: 'waiting_target', root: settings.backupRoot });
      const res = await volume.waitForTarget(settings.backupRoot, settings.backupVolumeUUID, {
        timeoutMs: settings.targetWaitMs || 60000,
        intervalMs: 1000,
        signal: controller.signal,
        onAttempt: (info) =>
          send('backup:event', {
            type: 'target_waiting',
            attempt: info.attempt,
            elapsedMs: info.elapsedMs,
            reason: info.result.reason,
            root: settings.backupRoot,
          }),
      });
      targetResult = res;
      return res;
    };
    send('backup:event', { type: 'scan', sourceId });
    const input = await collectInput(source, {
      signal: controller.signal,
      onEvent: (evt) => send('backup:event', evt),
    });
    db.touchSourceScan(sourceId);

    // 下載 lane：缺圖用 AppleScript 匯出，完成後立刻排進複製 lane（與既有照片同時進行）
    const downloadErrors = new Map(); // 失敗原因統計，備份結束時彙總給使用者看
    const downloadFn = async (item) => {
      if (item.filePath) return item;
      const itemDir = path.join(stagingDir(), item.uuid);
      const res = await lazy('applescript').exportWithRetry({
        uuid: item.uuid,
        destDir: itemDir,
        onRetry: async (info) => {
          send('backup:event', {
            type: 'download_retry',
            sourceId,
            uuid: item.uuid,
            attempt: info.attempt,
            of: info.of,
            error: info.error,
          });
          // 清掉上一次逾時留下的半成品，免得挑到不完整的檔案
          await fsp.rm(itemDir, { recursive: true, force: true }).catch(() => {});
        },
      });
      if (!res.ok || !res.path) {
        const reason = res.error || 'unknown';
        downloadErrors.set(reason, (downloadErrors.get(reason) || 0) + 1);
        send('backup:event', { type: 'download_error', sourceId, uuid: item.uuid, error: reason });
        return null;
      }
      send('backup:event', { type: 'download', sourceId, uuid: item.uuid, file: res.path });
      return assetFromDownload(item, res.path);
    };

    const summary = await runBackupLanes({
      db,
      source,
      assets: input.available,
      downloads: input.downloads,
      // 已備份的交給「驗證備份」巡檢；備份只跑還處理的，不重掃整庫（否則每次都要重確認兩萬多筆）
      onlyPending: true,
      downloadFn,
      downloadConcurrency: 1, // AppleScript 驅動 Photos 一次一張，避免搶同一個 App
      queueLimit: 40,
      root: settings.backupRoot,
      expectedVolumeUuid: settings.backupVolumeUUID,
      template: normalizeTemplate(template || settings.ruleTemplate),
      signal: controller.signal,
      dryRun,
      ensureTarget,
      onEvent: (evt) => send('backup:event', evt),
    });
    if (downloadErrors.size) {
      const byReason = [...downloadErrors].map(([reason, count]) => ({ reason, count }));
      send('backup:event', {
        type: 'download_summary',
        sourceId,
        total: byReason.reduce((sum, r) => sum + r.count, 0),
        byReason,
      });
    }
    // Live Photo：把 MOV 併回照片（只算一張），並記錄關聯
    if (!dryRun) await linkLivePhotos(source, [...input.available, ...input.downloads]);
    if (!dryRun) await cleanupStaging();
    return { summary, volumeUuid: targetResult?.info?.uuid || null, includedVideos: settings.includeVideos !== false };
  } finally {
    activeJob = null;
  }
});

ipcMain.handle('backup:cancel', () => {
  if (!activeJob) return false;
  activeJob.controller.abort();
  return true;
});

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
let verifying = false;
async function runVerify({ silent = false } = {}) {
  if (verifying) return { skipped: true };
  verifying = true;
  try {
    const settings = getSettings();
    // 只驗證「目前備份根目錄」底下的紀錄：外接碟沒接或換過碟時，
    // 才不會把另一顆碟的紀錄全部誤判成遺失（那會把整庫打回待備份）。
    const res = await lazy('verify').verifyBackup({
      db,
      root: settings.backupRoot || null,
      onEvent: (evt) => send('verify:event', evt),
    });
    patchSettings({ lastVerifyAt: Date.now() });
    if (!silent && res.missing > 0) send('backup:event', { type: 'verify', ...res });
    return res;
  } finally {
    verifying = false;
  }
}

ipcMain.handle('backup:verify', async () => {
  if (activeJob) throw new Error('有工作進行中，請等它結束再驗證備份');
  const settings = getSettings();
  if (!settings.backupRoot) throw new Error('還沒有設定備份目標，無法驗證備份');
  // 目標不在（外接碟沒接、UUID 不符）就別開始：否則每個 dest_path 都 stat 失敗，整庫會被判成遺失
  const target = await volume.checkTarget(settings.backupRoot, settings.backupVolumeUUID);
  if (!target.ok) {
    const why =
      target.reason === 'not_mounted'
        ? '找不到備份碟'
        : target.reason === 'uuid_mismatch'
          ? '接到的不是原本那顆備份碟'
          : '無法使用（' + target.reason + '）';
    throw new Error('備份目標' + why + '：' + settings.backupRoot + ' — 請先接上備份碟再驗證');
  }
  return runVerify({ silent: false });
});

// App 啟動後在背景驗證一次（目標可用才做，避免外接碟沒插時全部誤判）
app.whenReady().then(async () => {
  setTimeout(async () => {
    try {
      const settings = getSettings();
      // 每小時最多背景驗證一次，避免每次開 App 都掃一遍
      if (settings.lastVerifyAt && Date.now() - settings.lastVerifyAt < 3600 * 1000) return;
      const target = await volume.checkTarget(settings.backupRoot, settings.backupVolumeUUID);
      if (!target.ok) return;
      const res = await runVerify({ silent: true });
      if (res && res.missing) send('verify:event', { type: 'done', ...res });
    } catch {
      /* 背景驗證失敗不影響使用 */
    }
  }, 4000);
});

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
  if (action === 'trash') {
    const settings = getSettings();
    const root = path.resolve(settings.backupRoot || '');
    const out = { deleted: 0, blocked: 0, missing: 0 };
    for (const asset of db.listByIds(list)) {
      if (!asset.dest_path) {
        out.blocked += 1;
        continue;
      }
      const target = path.resolve(asset.dest_path);
      if (!root || !volume.isInside(root, target)) {
        out.blocked += 1;
        continue;
      }
      try {
        await shell.trashItem(target);
        out.deleted += 1;
        db.markPendingByDestPath(target);
        db.removeDuplicateAssets([asset.id]);
      } catch (err) {
        if (err.code === 'ENOENT') {
          out.missing += 1;
          db.markPendingByDestPath(target);
          db.removeDuplicateAssets([asset.id]);
        } else {
          out.blocked += 1;
        }
      }
    }
    return out;
  }
  return { updated: 0 };
});

/* ---------- 重複組「保留哪張」 ---------- */
ipcMain.handle('duplicates:apply', async (_e, { keepId, deleteIds } = {}) => {
  const settings = getSettings();
  const root = path.resolve(settings.backupRoot || '');
  const out = { deleted: 0, blocked: 0, missing: 0, kept: keepId || null };
  if (keepId) db.setDuplicateDecision(keepId, 'keep');
  for (const id of deleteIds || []) {
    const asset = db.getAsset(id);
    if (!asset) continue;
    db.setDuplicateDecision(id, 'drop');
    if (!asset.dest_path) {
      out.blocked += 1;
      continue;
    }
    const target = path.resolve(asset.dest_path);
    if (!root || !volume.isInside(root, target)) {
      out.blocked += 1;
      continue;
    }
    try {
      await shell.trashItem(target);
      out.deleted += 1;
      db.markPendingByDestPath(target);
      db.removeDuplicateAssets([id]);
    } catch (err) {
      if (err.code === 'ENOENT') {
        out.missing += 1;
        db.markPendingByDestPath(target);
        db.removeDuplicateAssets([id]);
      } else {
        out.blocked += 1;
      }
    }
  }
  return out;
});

/* ---------- 失敗重試 ---------- */
ipcMain.handle('assets:retryFailed', () => db.retryFailed());
ipcMain.handle('assets:failed', (_e, sourceId) => db.listFailed(sourceId || null).length);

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

async function backupIndexFile(tag = 'before-danger') {
  const live = path.join(app.getPath('userData'), 'index.db');
  if (!(await fsutil.exists(live))) return null;
  db.checkpoint();
  const out = live + '.' + tag + '-' + Date.now();
  await fsp.copyFile(live, out).catch(() => {});
  return out;
}

ipcMain.handle('danger:clearBackup', async (_e, { mode = 'trash' } = {}) => {
  if (activeJob) throw new Error('有工作進行中，請先取消或等它結束');
  const doneCount = db.listDone().length;
  if (!doneCount) return { empty: true, files: 0, bytes: 0, removedDirs: 0, failed: 0 };
  const settings = getSettings();
  const dbBackup = await backupIndexFile('before-clear');
  const controller = new AbortController();
  activeJob = { controller, kind: 'cleanup' };
  try {
    const remove = mode === 'permanent' ? (target) => fsp.unlink(target) : (target) => shell.trashItem(target);
    const res = await lazy('cleanup').clearBackupData({
      db,
      root: settings.backupRoot,
      deleteFn: remove,
      signal: controller.signal,
      onEvent: (evt) => send('danger:event', evt),
    });
    thumbCacheClear();
    return { ...res, dbBackup };
  } finally {
    activeJob = null;
  }
});

function thumbCacheClear() {
  thumbJobs.clear();
  previewJobs.clear();
}

ipcMain.handle('danger:resetDb', async (_e, { full = false, mode = 'trash' } = {}) => {
  if (activeJob) throw new Error('有工作進行中，請先取消或等它結束');
  const dbBackup = await backupIndexFile('before-reset');
  let cleared = null;
  if (full) {
    // 完整重置＝乾淨重來：先清掉備份目標裡的檔案（可選垃圾桶／永久刪除），再刪索引與設定
    const settings = getSettings();
    const remove = mode === 'permanent' ? (target) => fsp.unlink(target) : (target) => shell.trashItem(target);
    const controller = new AbortController();
    activeJob = { controller, kind: 'cleanup' };
    try {
      cleared = await lazy('cleanup').clearBackupData({
        db,
        root: settings.backupRoot,
        deleteFn: remove,
        signal: controller.signal,
        onEvent: (evt) => send('danger:event', evt),
      });
    } finally {
      activeJob = null;
    }
  }
  if (full) {
    // 完整重置：連來源與設定一起清（保留備份目標？不保留，回到預設）
    const live = path.join(app.getPath('userData'), 'index.db');
    db.checkpoint();
    db.close();
    for (const suffix of ['', '-wal', '-shm']) await fsp.rm(live + suffix, { force: true }).catch(() => {});
    db = openIndex(live);
    thumbCacheClear();
    return { full: true, assets: 0, sources: 0, dbBackup, cleared };
  }
  const before = db.resetData({ keepSources: false, keepSettings: true });
  thumbCacheClear();
  return { full: false, ...before, assets: 0, sources: 0, dbBackup };
});


/* ---------- 單次備份（不建立可見來源） ---------- */
ipcMain.handle('backup:oneshot', async (_e, { path: dir, dryRun = false } = {}) => {
  if (activeJob) throw new Error('已有進行中的工作，請等它結束');
  if (!dir) throw new Error('沒有指定資料夾');
  const st = await fsp.stat(dir).catch(() => null);
  if (!st || !st.isDirectory()) throw new Error('資料夾不存在');
  const settings = getSettings();
  const hidden = db.getOrCreateHiddenSource();
  const source = { ...hidden, path: dir, label: path.basename(dir) };
  const controller = new AbortController();
  activeJob = { controller, kind: 'backup' };
  try {
    send('backup:event', { type: 'scan', sourceId: hidden.id, oneshot: true });
    const scanned = await collectFolderAssets(source, {
      signal: controller.signal,
      onEvent: (evt) => send('backup:event', { ...evt, oneshot: true }),
    });
    const includeVideos = settings.includeVideos !== false;
    const assets = includeVideos ? scanned : scanned.filter((a) => a.kind !== 'video');
    await registerAssets(source, assets, (evt) => send('backup:event', { ...evt, oneshot: true }));
    let targetResult = null;
    const ensureTarget = async () => {
      targetResult = await volume.waitForTarget(settings.backupRoot, settings.backupVolumeUUID, {
        timeoutMs: settings.targetWaitMs || 60000,
        intervalMs: 1000,
        signal: controller.signal,
        onAttempt: (info) =>
          send('backup:event', { type: 'target_waiting', attempt: info.attempt, elapsedMs: info.elapsedMs, root: settings.backupRoot }),
      });
      return targetResult;
    };
    const summary = await runBackupLanes({
      db,
      source,
      assets,
      downloads: [],
      root: settings.backupRoot,
      expectedVolumeUuid: settings.backupVolumeUUID,
      template: normalizeTemplate(settings.ruleTemplate),
      signal: controller.signal,
      dryRun,
      ensureTarget,
      onEvent: (evt) => send('backup:event', { ...evt, oneshot: true }),
    });
    return { summary, folder: dir, volumeUuid: targetResult?.info?.uuid || null };
  } finally {
    activeJob = null;
  }
});

/* ---------- 資料庫：移機與重建 ---------- */
async function reopenDb() {
  if (db) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
  db = openIndex(path.join(app.getPath("userData"), "index.db"));
}

ipcMain.handle("db:info", async () => {
  const p = path.join(app.getPath("userData"), "index.db");
  const st = await fsp.stat(p).catch(() => null);
  return { path: p, size: st ? st.size : 0, sources: db.listSources().length, assets: db.stats().total };
});

ipcMain.handle("db:export", async (_e, { path: target } = {}) => {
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
  db.checkpoint();
  await fsp.copyFile(path.join(app.getPath("userData"), "index.db"), out);
  const st = await fsp.stat(out).catch(() => null);
  return { ok: true, path: out, size: st ? st.size : 0 };
});

ipcMain.handle("db:import", async (_e, { path: incomingPath } = {}) => {
  if (activeJob) throw new Error("有工作進行中（備份／掃描／偵測），請先取消或等它結束再匯入");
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
  const st = await fsp.stat(incoming).catch(() => null);
  if (!st) throw new Error("找不到指定的資料庫檔案");
  const live = path.join(app.getPath("userData"), "index.db");
  if (await fsutil.exists(live)) {
    db.checkpoint();
    await fsp.copyFile(live, live + ".bak-" + Date.now());
  }
  await fsp.copyFile(incoming, live);
  await reopenDb();
  // 舊機的家目錄前綴換成本機（/Users/old → /Users/new）
  const home = os.homedir();
  let remapped = 0;
  for (const s of db.listSources()) {
    const m = /^(\/Users\/[^/]+)/.exec(s.path || "");
    if (m && m[1] !== home) remapped += db.relinkPaths({ from: m[1], to: home });
  }
  return { ok: true, path: live, remapped, sources: db.listSources().length, assets: db.stats().total };
});

ipcMain.handle("db:rebuild", async (_e, { root, hash = true } = {}) => {
  if (activeJob) throw new Error("已有進行中的工作");
  const settings = getSettings();
  const target = root || settings.backupRoot;
  const controller = new AbortController();
  activeJob = { controller, kind: "rebuild" };
  try {
    const res = await lazy("rebuild").rebuildFromTarget({
      db,
      root: target,
      computeHash: hash !== false,
      signal: controller.signal,
      onEvent: (evt) => send("db:event", evt),
    });
    send("db:event", { type: "done", ...res });
    return res;
  } finally {
    activeJob = null;
  }
});


/* ---------- 掃描登記（讓新來源馬上出現在瀏覽頁） ---------- */
async function registerAssets(source, assets, onEvent) {
  let done = 0;
  for (const asset of assets) {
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
    } catch {
      /* 單筆失敗不影響其他 */
    }
    if (onEvent && done % 200 === 0) onEvent({ type: 'registering', sourceId: source.id, done: done, total: assets.length });
    // 3 萬多筆時定期讓出事件迴圈，避免主程序卡住
    if (done % 500 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  // Live Photo：MOV 併回照片，登記階段就算一張（不必等備份）
  await linkLivePhotos(source, assets);
  return { total: done };
}

async function scanInBackground(sourceId) {
  if (activeJob) {
    // 有工作進行中就先不掃，等使用者手動重掃
    return { skipped: true };
  }
  const source = db.getSource(sourceId);
  if (!source) return { skipped: true };
  const controller = new AbortController();
  let finish;
  const done = new Promise((resolve) => {
    finish = resolve;
  });
  activeJob = { controller, kind: 'scan', done };
  try {
    send('scan:event', { type: 'start', sourceId: sourceId, label: source.label });
    const input = await collectInput(source, {
      signal: controller.signal,
      onEvent: (evt) => send('scan:event', evt),
    });
    const registered = await registerAssets(source, [...input.available, ...input.downloads], (evt) => send('scan:event', evt));
    db.touchSourceScan(sourceId);
    send('scan:event', { type: 'done', sourceId: sourceId, total: registered.total, registered: registered.total });
    return registered;
  } finally {
    activeJob = null;
    if (finish) finish();
  }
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
  setTimeout(() => {
    scanInBackground(row.id).catch(() => {});
  }, 50);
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
ipcMain.handle("duplicates:scan", async () => {
  if (activeJob) throw new Error("已有進行中的工作");
  const dup = lazy("duplicates");
  const controller = new AbortController();
  activeJob = { controller, kind: "dup" };
  try {
    const all = db.listAssets({ limit: 200000 }).rows;
    const res = await dup.detectDuplicates(all, {
      threshold: getSettings().dhashThreshold === null ? 0 : getSettings().dhashThreshold ?? 6,
      signal: controller.signal,
      onProgress: (p) => send("dup:event", { type: "progress", ...p }),
      // 每算完一張就回寫，中途取消也不用重跑
      onHash: (entry) => {
        try {
          if (entry.sha256) db.setSha256(entry.id, entry.sha256);
          if (entry.phash2) db.setPhash2(entry.id, entry.phash2);
        } catch {
          /* 單筆回寫失敗忽略 */
        }
      },
    });
    for (const entry of res.updated || []) {
      if (entry.phash2) db.setPhash2(entry.id, entry.phash2);
      else if (entry.phash) db.setPhash(entry.id, entry.phash);
      if (entry.sha256) db.setSha256(entry.id, entry.sha256);
    }
    db.replaceDuplicateGroups(res.groups.map((g) => ({ kind: g.kind, ids: g.ids, distance: g.distance })));
    const stats = db.duplicateStats();
    const payload = { ...stats, scanned: res.scanned, skipped: res.skipped };
    send("dup:event", { type: "done", ...payload });
    return payload;
  } finally {
    activeJob = null;
  }
});

ipcMain.handle("duplicates:list", () => db.listDuplicateGroups());

// 只允許刪「備份目標區」的檔案：來源端一律不刪（決策 3）
ipcMain.handle("duplicates:delete", async (_e, { assetIds }) => {
  const settings = getSettings();
  const root = path.resolve(settings.backupRoot || "");
  const out = { deleted: [], blocked: [], missing: [] };
  for (const id of assetIds || []) {
    const asset = db.getAsset(id);
    if (!asset || !asset.dest_path) {
      out.blocked.push({ id, reason: "no_dest" });
      continue;
    }
    const target = path.resolve(asset.dest_path);
    if (!root || !volume.isInside(root, target)) {
      out.blocked.push({ id, reason: "outside_backup_root" });
      continue;
    }
    try {
      await shell.trashItem(target); // 移到資源回收桶，誤刪可救
      out.deleted.push(id);
      db.markPendingByDestPath(target); // 共用同一份備份檔的其他資產也一起回到待備份
      db.removeDuplicateAssets([id]);
    } catch (err) {
      if (err.code === "ENOENT") {
        out.missing.push(id);
        db.markPendingByDestPath(target);
        db.removeDuplicateAssets([id]);
      } else {
        out.blocked.push({ id, reason: String(err.code || err.message) });
      }
    }
  }
  return out;
});

/* ---------- 來源資產蒐集（資料夾 / Photos） ---------- */
// Photos 匯出（AppleScript）只能寫到它有權限的位置：實測 ~/Pictures 底下的資料夾會產生檔案，
// 寫到 ~/Library/Application Support/<app>/… 或 ~/Desktop 會「exit 0 但資料夾空的」（沙盒／TCC 靜默失敗），
// 造成每筆下載都是 exported-file-not-found。因此中繼目錄放在圖片檔案夾底下的隱藏資料夾。
const stagingDir = () => path.join(app.getPath("pictures"), ".photo-backup-staging");

async function collectFolderAssets(source, { signal, onEvent }) {
  const settings = getSettings();
  const target = await volume.checkTarget(settings.backupRoot, settings.backupVolumeUUID);
  return scanWithMeta(source.path, {
    sourceLabel: source.label,
    ignore: target.ok ? [path.resolve(settings.backupRoot)] : [],
    signal,
    onProgress: (p) => onEvent({ type: "progress", sourceId: source.id, ...p }),
  });
}

/**
 * Photos 圖庫：只做清單分類，不下載。
 * 回傳 { available, downloads } —— 下載交給備份的「下載 lane」與複製同時進行。
 */
async function collectPhotosInput(source, { signal, onEvent }) {
  const photos = lazy("photos");
  const settings = getSettings();
  const lib = await photos.findLibrary(source.path);
  if (!lib.exists) throw new Error("找不到 Photos 圖庫（可能需要全磁碟存取權限）");
  const list = photos.listLibraryAssets(lib.path);
  onEvent({ type: "library", sourceId: source.id, total: list.length });

  const available = [];
  const downloads = [];
  let skipped = 0;

  // 先把清單攤平成「照片 + Live Photo 的 MOV」兩種項目，再一次平行取檔案資訊，
  // 避免 3 萬多筆逐一 stat 造成備份開始前長時間沒動靜。
  const entries = [];
  for (const item of list) {
    const meta = {
      date: item.date,
      make: item.make,
      model: item.model,
      camera: item.camera,
      width: item.width,
      height: item.height,
    };
    entries.push({ item: item, kind: item.kind, filename: item.filename, identity: "photos://" + item.uuid, meta: meta });
    if (item.liveVideo) {
      entries.push({
        item: item.liveVideo,
        kind: "video",
        filename: item.liveVideo.filename,
        identity: "photos://" + item.uuid + "#video",
        photoPath: "photos://" + item.uuid,
        meta: meta,
      });
    }
  }

  const toCommon = (entry) => ({
    path: entry.identity,
    photoPath: entry.photoPath || null,
    relPath: entry.filename,
    filename: entry.filename,
    ext: path.extname(entry.filename).toLowerCase(),
    date: entry.meta.date,
    dateSource: entry.meta.date ? "db" : null,
    make: entry.meta.make,
    model: entry.meta.model,
    camera: entry.meta.camera,
    lens: null,
    width: entry.meta.width,
    height: entry.meta.height,
    kind: entry.kind,
    sourceLabel: source.label,
  });

  const CHUNK = 64;
  for (let i = 0; i < entries.length; i += CHUNK) {
    if (signal && signal.aborted) break;
    const slice = entries.slice(i, i + CHUNK);
    const stats = await Promise.all(
      slice.map((entry) => (entry.item.originalPath ? fsp.stat(entry.item.originalPath).catch(() => null) : Promise.resolve(null))),
    );
    slice.forEach((entry, j) => {
      const st = stats[j];
      if (st) {
        available.push({ ...toCommon(entry), filePath: entry.item.originalPath, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
      } else if (entry.item.originalPath) {
        // 標到原圖路徑卻讀不到（權限或檔案消失）→ 當成缺圖處理
        if (settings.downloadMissing) downloads.push({ uuid: entry.item.uuid, ...toCommon(entry), size: entry.item.size || 0 });
        else skipped += 1;
      } else if (settings.downloadMissing) {
        downloads.push({ uuid: entry.item.uuid, ...toCommon(entry), size: entry.item.size || 0 });
      } else {
        skipped += 1;
      }
    });
    onEvent({
      type: "collecting",
      sourceId: source.id,
      done: Math.min(i + CHUNK, entries.length),
      total: entries.length,
      available: available.length,
      missing: downloads.length,
    });
  }

  onEvent({ type: "library", sourceId: source.id, total: list.length, available: available.length, missing: downloads.length, skipped: skipped });
  return { available, downloads };
}

async function collectInput(source, opts) {
  const includeVideos = getSettings().includeVideos !== false; // 決策 2：影片納入（可關）
  const keepVideos = (list) => (includeVideos ? list : list.filter((a) => a.kind !== "video"));
  if (source.kind === "photos") {
    const input = await collectPhotosInput(source, opts);
    return { available: keepVideos(input.available), downloads: keepVideos(input.downloads) };
  }
  const assets = await collectFolderAssets(source, opts);
  return { available: keepVideos(assets), downloads: [] };
}

/** 下載回來的檔案 → 可備份資產（身分識別仍是 photos://uuid）。 */
async function assetFromDownload(item, filePath) {
  const st = await fsp.stat(filePath).catch(() => null);
  return {
    path: item.path,
    filePath: filePath,
    relPath: item.filename,
    filename: item.filename,
    ext: item.ext,
    size: st ? st.size : item.size || 0,
    mtimeMs: st ? Math.round(st.mtimeMs) : 0,
    date: item.date,
    dateSource: item.dateSource,
    make: item.make,
    model: item.model,
    camera: item.camera,
    lens: null,
    width: item.width,
    height: item.height,
    kind: item.kind,
    sourceLabel: item.sourceLabel,
  };
}

/** 匯出的原圖只是中繼檔（AppleScript 匯出時圖庫本身也會下載原圖），備份成功後清掉。 */
async function cleanupStaging() {
  await fsp.rm(stagingDir(), { recursive: true, force: true }).catch(() => {});
}
