const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

// Exercise the actual renderer handlers without Electron, IPC, or a photo library.
function renderer(api) {
  const nodes = new Map();
  const get = key => {
    if (!nodes.has(key)) nodes.set(key, { style: {}, lastChild: {}, classList: { toggle() {} } });
    return nodes.get(key);
  };
  const document = { body: get('body'), querySelector: get, addEventListener() {} };
  const context = vm.createContext({ document, window: { api, confirm: () => true } });
  for (const file of ['workflow.js', 'app.js']) {
    const src = path.join(__dirname, '../src/renderer', file);
    vm.runInContext(fs.readFileSync(src, 'utf8').split('\nboot().catch')[0], context);
  }
  vm.runInContext(`switchTab = updatePreview = refreshAll = () => {};
    state.sources = [1,2].map(id => ({ id, enabled: true })); state.target = { ok: true };`, context);
  return { get, workflow: vm.runInContext('workflow', context), state: vm.runInContext('state', context), app: context };
}

test('掃描計數區分檔案與項目，沒有配對或中斷時不誤報完整項目數', async () => {
  let result = { total: 38396, pairedVideos: 1044 };
  const { app, get } = renderer({ scan: () => result });
  const label = () => get('#progLabel').title;
  await app.startScan(1);
  assert.equal(label(), '完成 · 37,352 個項目 · 38,396 個檔案（含 1,044 支 Live Photo 配對影片）');
  result = { total: 12, pairedVideos: 0 };
  await app.startScan(1);
  assert.equal(label(), '完成 · 12 個檔案');
  result = { total: 4, pairedVideos: 1, interrupted: true };
  await app.startScan(1);
  assert.match(label(), /^未完成 · 4 個檔案/);
  assert.doesNotMatch(label(), /個項目/);
  result = { total: 4, pairedVideos: 1, scanErrors: 2 };
  await app.startScan(1);
  assert.match(label(), /^部分完成 · 4 個檔案/);
  assert.match(get('#logHint').title, /掃描失敗 2/);
});

test('source done does not end the batch', async () => {
  const calls = [];
  const { app } = renderer({ backupStart({sourceId}) {
    calls.push(sourceId);
    const summary = { total: 1, copied: 1, skipped: 0, failed: 0 };
    app.handleBackupEvent({ type: 'done', summary });
    return { summary };
  }});
  await app.startBackup(null);
  assert.deepEqual(calls, [1, 2]);
});

test('expired keeper invalidates the entire plan', async () => {
  let calls = 0;
  const { app, state } = renderer({ duplicates: { apply() { calls++; return { deleted: 2 }; } } });
  state.dups = [{ groupId: 1, assets: [{ id: 3 }, { id: 4 }] }];
  state.dupKeep.set(1, 2);
  await app.applyDupKeep();
  assert.equal(calls, 0);
});

test('cancel while waiting leaves the background scan alone and never starts backup', async () => {
  const calls = [];
  const { app, workflow, state } = renderer({ backupStart: () => calls.push('start'), backupCancel: () => calls.push('cancel') });
  workflow.scanStarted();
  const pending = app.startBackup(null);
  assert.equal(state.busy, true);
  await app.startBackup(null);
  workflow.scanEnded();
  await pending;
  assert.deepEqual(calls, []);
  assert.equal(state.busy, false);
});

test('cancel is latched even when current source finishes normally', async () => {
  const calls = [];
  const { app, state } = renderer({
    backupCancel() { calls.push('cancel'); },
    async backupStart({ sourceId }) {
      calls.push(sourceId);
      await app.cancelJob();
      await app.cancelJob();
      assert.equal(state.busy, true);
      return { summary: { total: 1, copied: 1 } };
    },
  });
  await app.startBackup(null);
  assert.deepEqual(calls, [1, 'cancel']);
  assert.equal(state.busy, false);
});

test('interrupted source preserves real copy and download denominators', async () => {
  const calls = [];
  const { app, get } = renderer({ backupStart({ sourceId }) {
    calls.push(sourceId);
    app.handleBackupEvent({ type: 'progress', download: { done: 2, total: 5, failed: 1 } });
    return { summary: { interrupted: true, copied: 2, skipped: 1, failed: 1, total: 10, downloaded: 1, downloadFailed: 1 } };
  }});
  await app.startBackup(null);
  assert.deepEqual(calls, [1]);
  assert.equal(get('#progBar').style.width, '40%');
  assert.equal(get('#progDlBar').style.width, '20%');
  assert.equal(get('#progLabel').textContent, '未完成');
});

test('scan, download and copy failures surface even when last source succeeds', async () => {
  const { app, get, state } = renderer({ backupStart({ sourceId }) {
    if (sourceId === 1) {
      app.handleBackupEvent({ type: 'scan_error', path: '/mock', code: 'EACCES' });
      return { summary: { total: 3, copied: 1, failed: 1, downloadFailed: 1 } };
    }
    return { summary: { total: 1, copied: 1 } };
  }});
  state.lang = 'en';
  await app.startBackup(null);
  assert.equal(get('#progLabel').title, 'Partially complete');
  for (const label of ['Scan failed', 'Download failed', 'Copy failed', 'EACCES']) assert.ok(get('#logBox').innerHTML.includes(label));
});

test('failed duplicate rescan still clears keeper and checkbox selections', async () => {
  const { app, state, get } = renderer({ duplicates: { scan() { throw new Error('test'); } } });
  state.dupKeep.set(1, 3);
  state.dupSelection.add(4);
  await app.scanDuplicates();
  assert.equal(state.dupKeep.size + state.dupSelection.size, 0);
  assert.equal(get('#btnDupApply').disabled, true);
});

test('verification sends explicit modes; backup button cannot cancel verification', async () => {
  const modes = [];
  const { app, get } = renderer({ async verify({ full }) {
    modes.push(full);
    await app.startBackup(null);
    return { checked: 2, total: 2, noBaseline: 1 };
  }, backupCancel() { modes.push('cancel'); } });
  await app.runVerification(false);
  await app.runVerification(true);
  assert.deepEqual(modes, [false, true]);
  assert.match(get('#progLabel').title, /部分完成.*無比對基準 1/);
});

test('history distinguishes unfinished and partial runs', () => {
  const { app, state, get } = renderer({});
  state.runs = [{ finished_at: null }, { finished_at: 1, total: 2, copied: 1, skipped: 0 }];
  app.renderRuns();
  assert.match(get('#runsBody').innerHTML, /未完成.*部分完成/);
});

test('a failed source does not release busy or skip the following source', async () => {
  const calls = [];
  const { app, state, get } = renderer({ backupStart({ sourceId }) {
    calls.push([sourceId, state.busy]);
    if (sourceId === 1) {
      app.handleBackupEvent({ type: 'target_error', reason: 'offline' });
      calls.push(['error', state.busy]);
      throw new Error('offline');
    }
    return { summary: { total: 1, copied: 1 } };
  }});
  await app.startBackup(null);
  assert.deepEqual(calls, [[1, true], ['error', true], [2, true]]);
  assert.equal(get('#progLabel').title, '部分完成');
});

test('duplicate plan rejects stale groups even after valid selections and protects every keeper', () => {
  const { workflow } = renderer({});
  const groups = [{ groupId: 1, assets: [{ id: 1 }, { id: 2 }] }, { groupId: 2, assets: [{ id: 2 }, { id: 3 }] }];
  const plan = selection => workflow.constructor.keepPlan(groups, new Map(selection));
  assert.deepEqual(Array.from(plan([[1, 1]])[0].deleteIds), [2]);
  assert.equal(plan([[1, 1], [2, 99]]), null);
  assert.equal(plan([[1, 1], [2, 2]]), null);
});

test('retry rejection releases busy, reports the error and does not start backup', async () => {
  const calls = [];
  const { app, get, state } = renderer({
    assets: { failed() { throw new Error('mock retry'); } },
    backupStart: () => calls.push('start'),
  });
  state.lang = 'en';
  await app.retryFailed();
  assert.equal(state.busy, false);
  assert.equal(get('#btnStartBackup').disabled, false);
  assert.equal(get('#progLabel').title, 'Retry failed to start');
  assert.match(get('#logBox').innerHTML, /mock retry/);
  assert.deepEqual(calls, []);
});

test('retry cannot start a second query or cancel a backup while querying failures', async () => {
  const calls = [];
  const { app, state } = renderer({
    assets: { failed() { calls.push('count'); return 1; }, retryFailed() { calls.push('reset'); } },
    backupStart({ sourceId }) { calls.push(sourceId); return { summary: { total: 1, copied: 1 } }; },
    backupCancel: () => calls.push('cancel'),
  });
  const retry = app.retryFailed();
  assert.equal(state.busy, true);
  await Promise.all([app.retryFailed(), app.startBackup(null), retry]);
  assert.deepEqual(calls, ['count', 'count', 1, 2]);
  assert.equal(state.busy, false);
});

test('切換納入影片後立即更新重試筆數與按鈕狀態', async () => {
  let videos = true;
  const { app, get } = renderer({
    settings: { patch(next) { videos = next.includeVideos; return next; } },
    assets: { failed(id) { return videos && id === 1 ? 5 : 0; } },
  });
  const button = get('#btnRetryFailed');
  button.dataset = {};
  await app.saveSettingsPatch({ includeVideos: false });
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, '↻ 重試失敗');
  await app.saveSettingsPatch({ includeVideos: true });
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, '↻ 重試失敗 (5)');
});

test('retry skips clean, disabled and one-shot sources without resetting any failures', async () => {
  const calls = [];
  const failures = new Map([[1, 1], [2, 0], [3, 4], [4, 5]]);
  const { app, state, get } = renderer({
    assets: { failed(id) { calls.push(id); return failures.get(id); }, retryFailed() { failures.clear(); } },
    backupStart({ sourceId, failedOnly }) {
      calls.push([sourceId, failedOnly]);
      failures.set(sourceId, 0);
      return { summary: { total: 1, copied: 1 } };
    },
  });
  state.sources.push({ id: 3, enabled: false }, { id: 4, enabled: true, hidden: true });
  const button = get('#btnRetryFailed');
  button.dataset = {};
  app.renderRetryLabel(1);
  await app.retryFailed();
  await app.retryFailed();
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, '↻ 重試失敗');
  assert.deepEqual(calls, [1, 2, [1, true], 1, 2]);
  assert.deepEqual([...failures.values()], [0, 0, 4, 5]);
});

test('both rebuild modes distinguish cancellation from failures', async () => {
  const { app, state, get } = renderer({ db: { rebuild: ({ hash }) => hash
    ? { done: 1, total: 2, failed: 1 } : { aborted: true, done: 0, total: 2, failed: 1 } } });
  app.renderDangerInfo = () => {};
  await app.rebuildIndex(true);
  assert.match(get('#progLabel').title, /部分完成.*失敗 1/);
  state.lang = 'en';
  await app.rebuildIndex(false);
  assert.match(get('#progLabel').title, /cancelled.*Failed 1/);
  assert.equal(state.busy, false);
});

test('verification dialog dismissal does not start a check', () => {
  const { app, get } = renderer({});
  const modes = [];
  app.runVerification = full => modes.push(full);
  const dialog = get('#verifyDialog');
  dialog.showModal = () => {};
  for (const choice of ['full', '', 'cancel', 'quick']) {
    app.verifyBackup();
    assert.equal(dialog.returnValue, '');
    dialog.returnValue = choice;
    dialog.onclose();
  }
  assert.deepEqual(modes, [true, false]);
});
