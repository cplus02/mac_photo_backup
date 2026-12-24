'use strict';
const { contextBridge, ipcRenderer } = require('electron');

// renderer 唯一能用的橋接（contextIsolation，白名單 IPC）
contextBridge.exposeInMainWorld('api', {
  appInfo: () => ipcRenderer.invoke('app:info'),

  db: {
    info: () => ipcRenderer.invoke('db:info'),
    export: (p) => ipcRenderer.invoke('db:export', { path: p }),
    import: (p) => ipcRenderer.invoke('db:import', { path: p }),
    rebuild: (opts) => ipcRenderer.invoke('db:rebuild', opts || {}),
    onEvent: (cb) => {
      const fn = (_e, msg) => cb(msg);
      ipcRenderer.on('db:event', fn);
      return () => ipcRenderer.removeListener('db:event', fn);
    },
  },

  ruleMeta: () => ipcRenderer.invoke('rule:meta'),
  rulePreview: (payload) => ipcRenderer.invoke('rule:preview', payload),

  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    patch: (patch) => ipcRenderer.invoke('settings:patch', patch),
  },

  pickDir: () => ipcRenderer.invoke('dialog:pickDir'),

  sources: {
    list: () => ipcRenderer.invoke('sources:list'),
    add: (src) => ipcRenderer.invoke('sources:add', src),
    remove: (id) => ipcRenderer.invoke('sources:remove', id),
    setEnabled: (id, enabled) => ipcRenderer.invoke('sources:setEnabled', { id, enabled }),
  },

  target: {
    check: (opts) => ipcRenderer.invoke('target:check', opts || {}),
    volumes: () => ipcRenderer.invoke('volumes:list'),
  },

  scan: (sourceId) => ipcRenderer.invoke('scan:start', { sourceId }),
  // 只取消開機自動重掃批次；批次已結束會回 false，不會波及手動作業
  cancelStartupScan: () => ipcRenderer.invoke('scan:cancelStartup'),
  backupStart: (opts) => ipcRenderer.invoke('backup:start', opts),
  backupOneShot: (dir, opts) => ipcRenderer.invoke('backup:oneshot', Object.assign({ path: dir }, opts || {})),
  backupCancel: () => ipcRenderer.invoke('backup:cancel'),

  assets: {
    list: (filter) => ipcRenderer.invoke('assets:list', filter),
    stats: () => ipcRenderer.invoke('assets:stats'),
    get: (id) => ipcRenderer.invoke('assets:get', id),
    thumb: (id) => ipcRenderer.invoke('assets:thumb', id),
    media: (id) => ipcRenderer.invoke('assets:media', id),
    liveVideo: (id) => ipcRenderer.invoke('assets:liveVideo', id),
    preview: (id, size) => ipcRenderer.invoke('assets:preview', { id, size }),
    setFavorite: (id, favorite) => ipcRenderer.invoke('assets:setFavorite', { id, favorite }),
    batch: (ids, action) => ipcRenderer.invoke('assets:batch', { ids, action }),
    failed: (sourceId) => ipcRenderer.invoke('assets:failed', sourceId),
    retryFailed: () => ipcRenderer.invoke('assets:retryFailed'),
  },

  verify: (opts) => ipcRenderer.invoke('backup:verify', opts),
  verifyBackup: (opts) => ipcRenderer.invoke('backup:verify', opts),

  danger: {
    info: () => ipcRenderer.invoke('danger:info'),
    clearBackup: (mode) => ipcRenderer.invoke('danger:clearBackup', { mode }),
    resetDb: (full, mode) => ipcRenderer.invoke('danger:resetDb', { full, mode }),
    onEvent: (cb) => {
      const fn = (_e, msg) => cb(msg);
      ipcRenderer.on('danger:event', fn);
      return () => ipcRenderer.removeListener('danger:event', fn);
    },
  },
  onMenuAction: (cb) => {
    const fn = (_e, action) => cb(action);
    ipcRenderer.on('menu:action', fn);
    return () => ipcRenderer.removeListener('menu:action', fn);
  },
  onVerifyEvent: (cb) => {
    const fn = (_e, msg) => cb(msg);
    ipcRenderer.on('verify:event', fn);
    return () => ipcRenderer.removeListener('verify:event', fn);
  },
  cache: {
    info: () => ipcRenderer.invoke('cache:info'),
    clean: () => ipcRenderer.invoke('cache:clean'),
  },
  // 拖放進來的檔案要用 webUtils 取得真實路徑（Electron 32+ 不再提供 File.path）
  pathOf: (file) => {
    try {
      const { webUtils } = require('electron');
      return webUtils.getPathForFile(file);
    } catch {
      return file && file.path ? file.path : null;
    }
  },

  photos: {
    library: (customPath) => ipcRenderer.invoke('photos:library', customPath),
    addSource: (customPath) => ipcRenderer.invoke('photos:addSource', customPath),
    checkAutomation: () => ipcRenderer.invoke('applescript:check'),
  },

  duplicates: {
    scan: () => ipcRenderer.invoke('duplicates:scan'),
    list: () => ipcRenderer.invoke('duplicates:list'),
    remove: (assetIds) => ipcRenderer.invoke('duplicates:delete', { assetIds }),
    apply: (keepId, deleteIds, groupId) => ipcRenderer.invoke('duplicates:apply', { keepId, deleteIds, groupId }),
    onEvent: (cb) => {
      const fn = (_e, msg) => cb(msg);
      ipcRenderer.on('dup:event', fn);
      return () => ipcRenderer.removeListener('dup:event', fn);
    },
  },
  treeCounts: (filter) => ipcRenderer.invoke('tree:counts', filter),
  runs: () => ipcRenderer.invoke('runs:list'),

  reveal: (p) => ipcRenderer.invoke('shell:reveal', p),
  open: (p) => ipcRenderer.invoke('shell:open', p),

  onScanEvent: (cb) => {
    const fn = (_e, msg) => cb(msg);
    ipcRenderer.on('scan:event', fn);
    return () => ipcRenderer.removeListener('scan:event', fn);
  },
  onBackupEvent: (cb) => {
    const fn = (_e, msg) => cb(msg);
    ipcRenderer.on('backup:event', fn);
    return () => ipcRenderer.removeListener('backup:event', fn);
  },
});
