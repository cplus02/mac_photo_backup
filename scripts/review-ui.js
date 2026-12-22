'use strict';
// Browser-only renderer review. No Electron, IPC or real photos; only a temporary synthetic JPEG and MOV.
// Playwright Inspector overrides even explicit headless mode. Check before importing it.
if (process.env.PWDEBUG || process.env.npm_config_pwdebug || process.env.npm_package_config_pwdebug) {
  throw new Error('Headless review only: unset PWDEBUG and its npm configuration.');
}
const { chromium } = require('playwright');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const assert = require('node:assert/strict');

function preload(lang) {
  const name = (lang === 'en' ? 'LongExternalDisk'.repeat(14) : '超長外接磁碟'.repeat(12));
  const root = '/Volumes/' + name + '/' + name;
  const filename = name + '.jpeg';
  const summary = { total: 1, copied: 1, skipped: 0, failed: 0 };
  const fake = window.fake = { calls: [], result: {}, root, filename, failed: 12345 };
  const noop = () => {};
  window.api = {
    appInfo: () => ({ version: 'test' }), ruleMeta: () => ({ tokens: [] }), rulePreview: () => ({ segments: [], warnings: [] }),
    settings: { get: () => ({ lang, backupRoot: root, ruleTemplate: { segments: [] } }) },
    target: { check: () => ({ ok: true, info: { name } }) }, runs: () => [], treeCounts: () => ({}),
    sources: { list: () => [1, 2].map(id => ({ id, path: root + '/' + id, enabled: true, done: 123456, pending: 123456, temporary: id === 2 })) },
    assets: { stats: () => ({}), failed: async id => { if (fake.error) throw Error('mock retry'); return id === 1 ? fake.failed : 0; }, thumb: async () => null,
      list: () => ({ rows: [{ id: 1, filename, source_path: root + '/' + filename }], total: 1 }),
      retryFailed() { fake.calls.push('reset'); } },
    cache: { info: () => ({}) }, db: { info: () => ({}), onEvent(fn) { fake.dbEvent = fn; } }, danger: { info: () => ({}), onEvent: noop },
    duplicates: { list: () => [], onEvent: noop }, onMenuAction: noop,
    onScanEvent(fn) { fake.scanEvent = fn; },
    scan() { return new Promise(resolve => { fake.finishScan = resolve; }); },
    onBackupEvent(fn) { fake.backupEvent = fn; }, onVerifyEvent(fn) { fake.verifyEvent = fn; },
    verify({ full }) { fake.calls.push(full); if (fake.error) throw Error('mock verify'); return fake.result; },
    pickDir: () => root, backupOneShot(dir) { if (fake.error) throw Error('mock one shot'); fake.calls.push(dir); return { summary }; },
    backupStart({ sourceId, failedOnly }) {
      fake.calls.push(failedOnly ? ['retry', sourceId] : sourceId);
      if (failedOnly) fake.failed = 0;
      return fake.wait ? new Promise(resolve => { fake.finish = resolve; }) : { summary };
    },
    backupCancel() { fake.calls.push('cancel'); fake.finish({ summary: { ...summary, interrupted: true } }); },
  };
  window.confirm = () => true;
}

async function reviewLivePhoto(page, en, clip) {
  await page.evaluate(({ still, clip }) => {
    window.api.assets.preview = async () => still;
    window.api.assets.liveVideo = async () => clip;
    state.assets = [11, 12].map(id => ({ id, kind: id === 11 ? 'live' : 'photo',
      filename: fake.filename + '.HEIC', source_path: fake.root + '/' + fake.filename }));
    openViewer(0);
  }, { still: path.join(path.dirname(clip), 'still.jpg'), clip });
  const live = page.locator('#vCanvas .v-live');
  await live.waitFor();
  assert.equal(await live.getAttribute('title'), en ? 'Play Live Photo (L)' : '播放 Live Photo（L）');
  assert.equal(await page.locator('#vCanvas video').count(), 0);
  // 首次開啟時縮圖列才出現；符合視窗不能讓大圖或 LIVE 標籤超出可視區。
  const checkFit = async () => {
    const gaps = await live.evaluate(button => {
      const frame = document.querySelector('#vPhoto').getBoundingClientRect();
      return [button, button.querySelector('span')].map(el => {
        const box = el.getBoundingClientRect();
        return Math.min(box.left - frame.left, box.top - frame.top, frame.right - box.right, frame.bottom - box.bottom);
      });
    });
    assert.ok(gaps.every(gap => gap > 0), `Live Photo / LIVE clipped: ${gaps}`);
  };
  await checkFit();
  assert.ok(await page.evaluate(() => {
    const title = $('#vTitle'), buttons = $$('.v-head button');
    return title.title === title.textContent && title.scrollWidth > title.clientWidth &&
      getComputedStyle(title).textOverflow === 'ellipsis' && buttons.every(b => b.offsetHeight === buttons[0].offsetHeight &&
        b.offsetTop === buttons[0].offsetTop && b.getBoundingClientRect().right <= innerWidth && b.scrollWidth <= b.clientWidth);
  }), 'viewer title and toolbar');
  await live.click();
  await page.waitForFunction(() => $('#vCanvas video.playing')?.currentTime > 0);
  await checkFit();
  assert.ok(await live.evaluate(b => {
    const img = b.querySelector('img'), video = b.querySelector('video');
    return !video.controls && img.clientWidth === video.clientWidth && img.clientHeight === video.clientHeight;
  }));
  await page.waitForSelector('#vCanvas video', { state: 'detached' });
  assert.ok(await live.locator('img').isVisible());
  await page.keyboard.press('l');
  await page.waitForSelector('#vCanvas video.playing');
  await page.keyboard.press('l');
  assert.equal(await live.locator('video').count(), 0);
  await live.click();
  await page.keyboard.press('ArrowRight');
  await page.waitForSelector('#vCanvas > img');
  assert.equal(await live.count(), 0);
  await page.evaluate(() => { window.api.assets.liveVideo = async () => null; });
  await page.keyboard.press('ArrowLeft');
  await page.waitForSelector('#vCanvas > img');
  assert.equal(await live.count(), 0);
  await page.evaluate(path => { window.api.assets.liveVideo = async () => path; renderViewer(); }, clip + '.missing');
  await live.click();
  await page.waitForSelector('.v-live:disabled');
  assert.ok(await live.locator('img').isVisible());
  await page.evaluate(path => { window.api.assets.liveVideo = async () => path; renderViewer(); }, clip);
  await live.click();
  await page.waitForSelector('#vCanvas video.playing');
  await page.keyboard.press('Space');
  assert.equal(await page.locator('#viewer.open, #vCanvas video').count(), 0);
}

async function review(browser, lang, clip) {
  const page = await browser.newPage({ viewport: { width: 1040, height: 640 } });
  page.setDefaultTimeout(3000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.stack));
  await page.addInitScript(preload, lang);
  await page.goto(pathToFileURL(path.resolve(__dirname, '../src/renderer/index.html')).href);
  await page.evaluate(() => document.fonts.ready);
  const en = lang === 'en';
  const check = (value, msg) => { if (!value) errors.push(msg); };
  const label = () => page.locator('#progLabel').getAttribute('title');
  check(await page.locator('.meta span').first().evaluate(el => el.title === fake.filename && el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis'), 'filename');
  await page.evaluate(() => { window.api.assets.setFavorite = async () => {}; });
  const star = page.locator('#gridRoot .tile .favbtn').first();
  for (const icon of ['fa-regular', 'fa-solid']) {
    await star.hover();
    const offset = await star.evaluate(async (button, icon) => {
      await document.fonts.ready;
      const b = button.getBoundingClientRect(), i = button.querySelector('.' + icon).getBoundingClientRect();
      return [i.x + i.width / 2 - b.x - b.width / 2, i.y + i.height / 2 - b.y - b.height / 2];
    }, icon);
    check(offset.every(px => Math.abs(px) < 0.1), `${icon} star offset: ${offset}`);
    await star.click();
  }
  await page.evaluate(() => fake.dbEvent({ type: 'scan_error', operation: 'hash', path: fake.root + '/' + fake.filename, code: 'EACCES' }));
  check(await page.locator('#logBox').evaluate(el => el.textContent.includes(fake.root + '/' + fake.filename + ' EACCES')), 'missing rebuild scan error details');
  await page.click('[data-tab=sources]');
  const inspect = async () => {
    const layout = await page.evaluate(() => {
      const issues = [];
      const tab = document.querySelector('#tab-sources');
      if (tab.scrollWidth > tab.clientWidth || [...tab.querySelectorAll('.src-num')].some(el => el.scrollWidth > el.clientWidth)) issues.push('overflow');
      if (document.documentElement.lang === 'en' && /[一-鿿]/.test(tab.innerText)) issues.push('untranslated source text');
      for (const group of document.querySelectorAll('#tab-sources .actions, .act-cell, #tab-sources .pathbox')) {
        const buttons = [...group.querySelectorAll('button')];
        const first = buttons[0].getBoundingClientRect();
        for (const button of buttons) {
          const r = button.getBoundingClientRect();
          if (r.y !== first.y || r.height !== first.height || r.right > innerWidth || button.scrollWidth > button.clientWidth) issues.push(button.innerText + ':' + r.width + '/' + button.scrollWidth);
          if (document.documentElement.lang === 'en' && /[一-鿿]/.test(button.innerText)) issues.push(button.innerText);
        }
      }
      for (const el of document.querySelectorAll('#tab-sources [data-dest-path], #srcBody .src-name, #srcBody .src-sub span:last-child')) {
        if (!el.clientWidth || el.scrollWidth <= el.clientWidth || el.title !== el.textContent || getComputedStyle(el).textOverflow !== 'ellipsis') issues.push('path:' + el.clientWidth);
      }
      const rows = [...document.querySelectorAll('.act-cell')].map(row => [...row.children].map(el => [el.offsetLeft, el.offsetWidth]));
      if (rows.length !== 2 || JSON.stringify(rows[0]) !== JSON.stringify(rows[1])) issues.push('row alignment');
      return issues;
    });
    errors.push(...layout);
  };
  await inspect();
  await page.locator('[data-act=rescan]').first().click();
  await page.evaluate(() => fake.scanEvent({ type: 'waiting_verify', sourceId: 1 }));
  const waiting = en ? 'Waiting for background verification…' : '等待背景驗證…';
  check(await label() === waiting, 'rescan waiting for verify');
  await page.evaluate(() => fake.verifyEvent({ type: 'progress', checked: 12345, total: 67890 }));
  check(await label() === waiting + ' · 12,345 / 67,890', 'rescan verification progress');
  await inspect();
  await page.evaluate(() => {
    fake.scanEvent({ type: 'start', sourceId: 1 });
    fake.verifyEvent({ type: 'progress', checked: 67890, total: 67890 });
  });
  check(await label() === (en ? 'Scanning…' : '掃描中…'), 'rescan after verify');
  await page.evaluate(() => fake.scanEvent({ type: 'registering', done: 21000, total: 38396, pairedVideos: 1044 }));
  const paired = en ? ' (Live Photo videos: 1,044)' : '（含 1,044 支 Live Photo 配對影片）';
  check(await label() === (en ? 'Registering files… ' : '登記檔案… ') + '21,000 / 38,396' + paired, 'scan file progress');
  await inspect();
  await page.evaluate(() => {
    const result = { total: 38396, pairedVideos: 1044 };
    fake.scanEvent({ type: 'done', ...result });
    fake.finishScan(result);
  });
  const scanSummary = (en ? 'Complete · Items: 37,352 · Files: 38,396' : '完成 · 37,352 個項目 · 38,396 個檔案') + paired;
  check(await label() === scanSummary && (await page.locator('#logHint').textContent()).includes(scanSummary), 'scan summary');
  check(await page.locator('#progLabel').evaluate(el => el.title === el.textContent && getComputedStyle(el).whiteSpace === 'nowrap' &&
    getComputedStyle(el).textOverflow === 'ellipsis'), 'scan summary tooltip');
  await inspect();
  await page.evaluate(() => fake.scanEvent({ type: 'done', total: 38396, pairedVideos: 1044 }));
  check(await label() === scanSummary, 'background scan summary');
  for (const mode of ['quick', 'full']) {
    await page.evaluate(mode => { fake.result = mode === 'full' ? { checked: 6, total: 6, missing: 3, missingFiles: 1, sizeMismatch: 1, hashMismatch: 1, noBaseline: 1, permissionDenied: 1, unknown: 1 } : { checked: 1, total: 2, offline: true }; }, mode);
    await page.click('#btnVerify');
    check(await page.locator('#verifyDialog button').evaluateAll(buttons => {
      const first = buttons[0].getBoundingClientRect();
      return buttons.every(el => el.getBoundingClientRect().y === first.y && el.offsetHeight === first.height && el.scrollWidth <= el.clientWidth);
    }), 'dialog alignment');
    await page.click('#verifyDialog [value=' + mode + ']');
    await page.waitForFunction(full => fake.calls.at(-1) === full, mode === 'full');
    const text = await label();
    console.log(lang, mode, text);
    const expected = mode === 'quick' ? (en ? ['Incomplete', 'Not mounted'] : ['未完成', '未連接']) : (en ? ['Partially complete', 'Missing 1', 'Hash mismatch 1', 'No baseline 1', 'Permission denied 1', 'Unknown errors 1'] : ['部分完成', '遺失 1', '內容不符 1', '無比對基準 1', '權限不足 1', '無法檢查 1']);
    check(expected.every(s => text.includes(s)), 'verify ' + mode);
  }
  await page.evaluate(async () => { fake.result = { checked: 2, total: 2, aborted: true }; await runVerification(true); });
  check((await label()).includes(en ? 'Incomplete' : '未完成'), 'abort');
  await page.evaluate(async () => { fake.error = true; await runVerification(false); });
  check(await label() === (en ? 'Verification failed' : '驗證失敗'), 'verify error');
  await page.click('#btnOneShot');
  check(await label() === (en ? 'Backup failed' : '備份失敗'), 'one-shot error');
  await page.click('#btnRetryFailed');
  check((await page.locator('#logBox').textContent()).includes('mock retry'), 'retry error not reported');
  await page.evaluate(() => { fake.calls = []; fake.error = false; });
  await page.click('#btnOneShot');
  check(await page.evaluate(() => fake.calls.shift() === fake.root), 'one shot');
  await page.evaluate(() => { fake.wait = true; });
  await page.click('#btnStartBackup');
  await page.evaluate(() => {
    fake.backupEvent({ type: 'waiting_verify' });
    fake.verifyEvent({ type: 'progress', checked: 12345, total: 67890 });
  });
  check(await label() === (en ? 'Waiting for background verification…' : '等待背景驗證…') + ' · 12,345 / 67,890', 'waiting for verify');
  check(await page.locator('#progLabel').evaluate(el => el.title === el.textContent && getComputedStyle(el).whiteSpace === 'nowrap'), 'verify wait tooltip');
  await page.evaluate(() => fake.backupEvent({ type: 'scan' }));
  check(await label() === (en ? 'Scanning…' : '掃描中…'), 'scan after verify');
  await page.click('#btnStartBackup');
  check(await label() === (en ? 'Incomplete' : '未完成'), 'cancel');
  await page.evaluate(() => { fake.wait = false; });
  await page.click('#btnRetryFailed');
  assert.deepEqual(await page.evaluate(() => fake.calls), [1, 'cancel', ['retry', 1]]);
  await page.waitForSelector('#btnRetryFailed:disabled[data-count="0"]');
  check(await page.locator('#btnRetryFailed').evaluate(btn => !btn.classList.contains('warn') && !/\d/.test(btn.textContent)), 'stale retry count');
  await inspect();
  await page.evaluate(() => {
    window.api.db.rebuild = () => new Promise(resolve => { fake.finish = () => resolve({ aborted: true }); });
  });
  await page.click('[data-tab=settings]');
  await page.click('#btnDbRebuild');
  await inspect();
  await page.click('#btnStartBackup');
  check((await label()).includes(en ? 'Index rebuild cancelled' : '索引重建已取消'), 'rebuild cancel');
  await page.evaluate(async () => {
    window.api.db.rebuild = () => ({ done: 1, total: 2, failed: 1 });
    await rebuildIndex(true);
  });
  check((await label()).includes(en ? 'partially complete' : '部分完成'), 'partial rebuild');
  await page.evaluate(async () => {
    window.api.db.rebuild = () => { throw Error(fake.root); };
    await rebuildIndex(true);
  });
  check(await page.locator('#progLabel').evaluate(el => el.title === el.textContent && el.title.includes(fake.root) && el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis'), 'rebuild error tooltip');
  await page.click('[data-tab=dup]');
  await page.evaluate(async () => {
    window.api.duplicates.list = () => [{ groupId: 7, kind: 'exact', assets: [1, 2].map(id => ({ id, filename: fake.filename, source_path: fake.root + '/' + fake.filename })) }];
    await loadDups();
    window.api.duplicates.list = () => [];
    window.api.duplicates.scan = () => new Promise(resolve => { fake.finish = () => resolve({ cancelled: true }); });
  });
  const dupLayout = () => page.locator('#tab-dup .actions button').evaluateAll(buttons => {
    const first = buttons[0].getBoundingClientRect();
    return buttons.every(el => el.getBoundingClientRect().y === first.y && el.offsetHeight === first.height && el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth);
  });
  check(await dupLayout(), 'duplicate buttons');
  await page.click('#btnDupScan');
  check(await dupLayout(), 'duplicate cancel button');
  await page.click('#btnDupScan');
  check((await page.locator('#dupProgress').textContent()).includes(en ? 'Previous groups kept' : '保留原有群組'), 'duplicate cancel');
  check(await page.locator('.dup-item .nm').evaluateAll(items => items.length === 2 && items.every(el => el.title === fake.filename && el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis')), 'duplicate filenames');
  await page.click('[data-tab=dash]');
  check(await page.evaluate(() => {
    const box = document.querySelector('#tab-dash .content');
    return box.scrollWidth <= box.clientWidth && [...box.querySelectorAll('#dashSpaceNote, [data-dest-path], .src-sub')].every(el =>
      el.title === el.textContent && el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis');
  }), 'dashboard overflow or tooltip');
  if (clip) await reviewLivePhoto(page, en, clip);
  await page.setViewportSize({ width: 1181, height: 640 });
  await page.click('[data-tab=sources]');
  await inspect();
  console.log(lang, errors.length ? [...new Set(errors)] : 'PASS');
  if (errors.length) process.exitCode = 1;
  await page.close();
}

(async () => {
  const { makeTempDir, cleanup } = require('../test/helpers/tmpdir');
  const dir = await makeTempDir('pb-review-live-');
  try {
    await require('sharp')({ create: { width: 1600, height: 1200, channels: 3, background: '#ddd' } })
      .jpeg().toFile(path.join(dir, 'still.jpg'));
    let clip = path.join(dir, 'Live #1?.MOV');
    try {
      require('node:child_process').execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i',
        'testsrc=size=320x320:rate=15:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip]);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      clip = null;
      console.log('SKIP Live Photo: ffmpeg unavailable');
    }
    const browser = await chromium.launch({ headless: true, channel: process.env.CHROME_CHANNEL || 'chrome' });
    try { for (const lang of ['zh', 'en']) await review(browser, lang, clip); }
    finally { await browser.close(); }
  } finally { cleanup(dir); }
})().catch(err => { console.error(err); process.exitCode = 1; });
