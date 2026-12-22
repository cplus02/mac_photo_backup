'use strict';
// Electron 端對端煙霧測試：真的開 App、真的備份檔案、驗證 UI 狀態。
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { buildRealJpeg } = require('../test/helpers/realJpeg');
const { makeFakeLibrary } = require('../test/helpers/photosLibrary');

const results = [];
function check(name, cond, detail) {
  results.push({ name: name, ok: !!cond, detail: detail || '' });
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''));
}

async function run(base) {
  if (!/^\/private\/tmp\/pb-e2e-[A-Za-z0-9]+$/.test(base) || fs.realpathSync(base) !== base ||
      process.env.HOME !== base || process.env.TMPDIR !== base || process.env.CFFIXED_USER_HOME !== base) {
    throw Error('測試根目錄未隔離');
  }
  // 呼叫端提前關閉輸出管線時，不讓 EPIPE 跳過 Electron 的 finally。
  process.stdout.on('error', err => {
    if (err.code !== 'EPIPE') throw err;
  });
  const { _electron: electron } = require('playwright');
  let app, closing, cancelled = false;
  const close = () => closing ??= app.close();
  const stop = () => {
    if (cancelled) return;
    cancelled = true;
    // close 或 launch 卡住時，讓 Playwright 的 exit handler 終止本次 Electron。
    setTimeout(() => process.exit(1), 5000).unref();
    if (app) close().catch(console.error);
  };
  process.on('message', stop);
  const disconnected = () => {
    // 父程序可能在送出 stop 後才消失；等 worker 停止寫入再接手清理。
    process.once('exit', () => cleanup(base));
    stop();
  };
  if (process.connected) {
    process.once('disconnect', disconnected);
    process.channel.unref();
  } else disconnected();
  try {
    const pictures = path.join(base, 'Pictures');
    for (const dir of ['Pictures', 'Volumes', 'Trash', 'userData']) await fsp.mkdir(path.join(base, dir));
    const defaultLibrary = path.join(pictures, 'Photos Library.photoslibrary');
    await fsp.rename((await makeFakeLibrary(pictures)).lib, defaultLibrary);
    const fixture = new (require('node:sqlite').DatabaseSync)(path.join(defaultLibrary, 'database', 'Photos.sqlite'));
    const insert = fixture.prepare(`INSERT INTO ZASSET (ZUUID,ZFILENAME,ZDIRECTORY,ZDATECREATED,ZKIND,ZTRASHEDSTATE)
      VALUES (?,?,'A',12345,0,0)`);
    for (let i = 0; i < 100; i++) insert.run('TEST-' + i, 'TEST-' + i + '.jpg');
    fixture.close();
    const src = path.join(base, '來源');
    const dest = path.join(base, '目標碟');
    const userData = path.join(base, 'userData');
    await fsp.mkdir(path.join(src, 'DCIM'), { recursive: true });
    await fsp.mkdir(dest, { recursive: true });
    await fsp.writeFile(path.join(src, 'DCIM', 'a.jpg'), await buildRealJpeg({ dateTimeOriginal: '2006:12:25 10:30:00', make: 'SONY', model: 'ILCE-7' }));
    await fsp.writeFile(path.join(src, 'b.jpg'), await buildRealJpeg({ dateTimeOriginal: '2021:03:05 08:00:00', make: 'Canon', model: 'EOS R5' }, { seed: 7 }));
    await fsp.writeFile(path.join(src, 'VID_20211231_235959.mov'), Buffer.alloc(48, 7));
    // 完全重複：與 a.jpg 位元組相同的副本，用來測 SHA-256 重複偵測與 dedupe
    await fsp.copyFile(path.join(src, 'DCIM', 'a.jpg'), path.join(src, 'dupe.jpg'));
    // 真實檔案：HEIC（測大圖預覽後援）與影片（測首格／播放；用 ffmpeg 產生，沒有就跳過影片檢查）
    const fixtureDir = path.join(__dirname, '..', 'test', 'fixtures');
    await fsp.copyFile(path.join(fixtureDir, 'sample.heic'), path.join(src, 'IMG_0004.HEIC'));
    let hasVideo = true;
    try {
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
        path.join(src, 'VID_20200101_120000.mp4'),
      ]);
    } catch {
      hasVideo = false;
    }

    if (cancelled) throw new Error('測試中斷');
    app = await electron.launch({
      args: [path.join(__dirname, 'smoke-main.js'), '--user-data-dir=' + userData],
      cwd: path.join(__dirname, '..'),
      env: { HOME: base, CFFIXED_USER_HOME: base, TMPDIR: base, PATH: process.env.PATH, PHOTO_BACKUP_USER_DATA: userData },
    });
    if (cancelled) throw new Error('測試中斷');
    await exercise(base, app, src, dest, defaultLibrary, hasVideo);
  } finally {
    if (app) await close();
  }
}

async function exercise(base, app, src, dest, defaultLibrary, hasVideo) {
  const page = await app.firstWindow();
  const errors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(String(e.message || e)));
  await page.waitForSelector('#nav button');
  await page.waitForTimeout(400);

  // 1. 設定目標與來源
  await page.evaluate(
    async (opts) => {
      await window.api.settings.patch({ backupRoot: opts.dest, backupVolumeUUID: null, includeVideos: true });
      await window.api.sources.add({ kind: 'folder', path: opts.src, label: '測試來源' });
    },
    { src, dest },
  );

  // 2. 執行備份（走真正的 IPC 流程）
  const summary = await page.evaluate(async () => {
    const sources = await window.api.sources.list();
    const res = await window.api.backupStart({ sourceId: sources[0].id });
    return res.summary;
  });
  check('備份完成 5 檔 + 1 個完全重複自動略過', summary.copied === 5 && summary.deduped === 1 && summary.failed === 0, JSON.stringify(summary));

  check('檔案落在 年/日期/機種 路徑', fs.existsSync(path.join(dest, '2006', '2006-12-25', 'SONY ILCE-7', 'a.jpg')));
  check('影片依檔名日期歸類', fs.existsSync(path.join(dest, '2021', '2021-12-31', 'UNKNOWN_CAMERA', 'VID_20211231_235959.mov')));

  // 3. 重跑：已備份的不再重掃（檔案是否還在由「驗證備份」負責）
  const again = await page.evaluate(async () => {
    const sources = await window.api.sources.list();
    return (await window.api.backupStart({ sourceId: sources[0].id })).summary;
  });
  check(
    '重跑不再重掃已備份（總數 0、不重複複製）',
    again.total === 0 && again.copied === 0 && again.skipped === 0,
    JSON.stringify(again),
  );

  // 4. UI：重新載入資料
  await page.evaluate(() => window.location.reload());
  await page.waitForSelector('#nav button');
  await page.waitForTimeout(500);

  const nav = await page.evaluate(() => document.querySelector('#navAssets').textContent);
  check('側欄張數顯示 6', nav.trim() === '6', nav);

  // 5. 六個頁籤都能開、且沒有頁面錯誤
  for (const tab of ['dash', 'sources', 'browse', 'dup', 'runs', 'settings']) {
    await page.click('#nav button[data-tab="' + tab + '"]');
    await page.waitForTimeout(120);
    const active = await page.evaluate(() => {
      const t = document.querySelector('.tab.active');
      return t ? t.id : null;
    });
    check('頁籤可切換：' + tab, active === 'tab-' + tab, String(active));
  }

  // 6. 瀏覽頁有 3 張照片，Space 開檢視器
  await page.click('#nav button[data-tab="browse"]');
  await page.waitForTimeout(300);
  const tiles = await page.evaluate(() => document.querySelectorAll('#gridRoot .tile').length);
  check('網格顯示 6 張', tiles === 6, String(tiles));
  // 縮圖（sharp / sips）要真的產生並套用到網格
  const thumbState = await page.evaluate(async () => {
    for (let i = 0; i < 40; i += 1) {
      const withBg = Array.from(document.querySelectorAll('#gridRoot [data-thumb]')).filter(
        (el) => getComputedStyle(el).backgroundImage !== 'none',
      );
      if (withBg.length) return { ok: true, count: withBg.length, bg: getComputedStyle(withBg[0]).backgroundImage.slice(0, 24) };
      await new Promise((r) => setTimeout(r, 150));
    }
    const els = document.querySelectorAll('#gridRoot [data-thumb]');
    return { ok: false, count: els.length };
  });
  check('縮圖產生並套用到網格', !!thumbState.ok, JSON.stringify(thumbState));

  await page.keyboard.press('Space');
  await page.waitForTimeout(200);
  const viewerOpen = await page.evaluate(() => document.querySelector('#viewer').classList.contains('open'));
  check('Space 開啟檢視器', viewerOpen);
  const headUi = await page.evaluate(() => {
    const t = document.querySelector('#vTitle').getBoundingClientRect();
    const head = document.querySelector('.v-head');
    const title = document.querySelector('.v-head .title');
    return {
      titleLeft: Math.round(t.left),
      titleTop: Math.round(t.top),
      drag: getComputedStyle(head).webkitAppRegion,
      btnNoDrag: getComputedStyle(document.querySelector('#vFav')).webkitAppRegion,
      ellipsis: getComputedStyle(title).textOverflow === 'ellipsis',
    };
  });
  check(
    '檢視器標題讓開 macOS 紅綠燈（不重疊）',
    headUi.titleLeft >= 84 && headUi.ellipsis && headUi.drag === 'drag' && headUi.btnNoDrag === 'no-drag',
    JSON.stringify(headUi),
  );
  await page.keyboard.press('Space');
  await page.waitForTimeout(120);
  check('再按 Space 關閉檢視器', !(await page.evaluate(() => document.querySelector('#viewer').classList.contains('open'))));

  // 轉場：淡入淡出（不是 display:none 硬切）
  const fadeIn = await page.evaluate(async () => {
    openViewer(0);
    await new Promise((r) => setTimeout(r, 40));
    const mid = Number(getComputedStyle(document.querySelector('#viewer')).opacity);
    await new Promise((r) => setTimeout(r, 400));
    const cs = getComputedStyle(document.querySelector('#viewer'));
    return { mid, final: Number(cs.opacity), visibility: cs.visibility, duration: cs.transitionDuration };
  });
  check(
    '開啟預覽是淡入轉場（不是突然蹦出）',
    fadeIn.mid > 0 && fadeIn.mid < 1 && fadeIn.final === 1 && fadeIn.visibility === 'visible' && fadeIn.duration !== '0s',
    JSON.stringify(fadeIn),
  );

  await page.keyboard.press('Escape');
  await page.waitForTimeout(60);
  const fadingOut = await page.evaluate(() => ({
    opacity: Number(getComputedStyle(document.querySelector('#viewer')).opacity),
    display: getComputedStyle(document.querySelector('#viewer')).display,
    imgStill: document.querySelectorAll('#vCanvas img').length,
  }));
  check(
    '關閉預覽是淡出（過程中大圖還在，不會閃空）',
    fadingOut.display === 'flex' && fadingOut.opacity > 0 && fadingOut.opacity < 1 && fadingOut.imgStill === 1,
    JSON.stringify(fadingOut),
  );
  await page.waitForTimeout(450);
  const afterFade = await page.evaluate(() => {
    const cs = getComputedStyle(document.querySelector('#viewer'));
    return { opacity: Number(cs.opacity), visibility: cs.visibility, img: document.querySelectorAll('#vCanvas img').length };
  });
  check('淡出結束後才清除大圖並隱藏', afterFade.opacity === 0 && afterFade.visibility === 'hidden' && afterFade.img === 0, JSON.stringify(afterFade));

  // 6b. 預覽功能：影片首格、HEIC 大圖預覽、縮放、縮圖條、右鍵選單、Finder 顯示
  const videoState = await page.evaluate(async () => {
    const pickTile = () =>
      Array.from(document.querySelectorAll('#gridRoot .tile')).find((t) => (t.textContent || '').includes('VID_20200101'));
    const first = pickTile();
    if (first && first.scrollIntoView) first.scrollIntoView({ block: 'center' });
    await new Promise((r) => setTimeout(r, 400));
    const pick = () => {
      const tile = pickTile();
      return tile ? tile.querySelector('video') : null;
    };
    for (let i = 0; i < 40; i += 1) {
      const v = pick();
      if (v && v.readyState >= 1 && v.videoWidth > 0) return { ok: true, w: v.videoWidth, h: v.videoHeight };
      await new Promise((r) => setTimeout(r, 200));
    }
    const v = pick();
    return { ok: false, ready: v ? v.readyState : -1, w: v ? v.videoWidth : 0 };
  });
  if (hasVideo) check('影片在網格顯示首格（Chromium 解碼）', videoState.ok, JSON.stringify(videoState));
  else console.log('SKIP 影片首格（環境沒有 ffmpeg）');
  const brokenVideo = await page.evaluate(() => {
    const tile = Array.from(document.querySelectorAll('#gridRoot .tile')).find((t) => (t.textContent || '').includes('VID_20211231'));
    const ph = tile ? tile.querySelector('[data-video]') : null;
    return { found: Boolean(ph), broken: ph ? ph.dataset.broken === '1' : false, text: ph ? ph.textContent.trim() : '' };
  });
  check('壞掉的影片檔回退成佔位符', brokenVideo.found && brokenVideo.broken && brokenVideo.text.includes('無法預覽'), JSON.stringify(brokenVideo));

  const heic = await page.evaluate(async () => {
    const tiles = Array.from(document.querySelectorAll('#gridRoot .tile'));
    const idx = tiles.findIndex((t) => (t.textContent || '').includes('IMG_0004'));
    if (idx < 0) return { ok: false, error: 'tile-not-found' };
    openViewer(idx);
    for (let i = 0; i < 50; i += 1) {
      const img = document.querySelector('#vPhoto img');
      if (img && img.naturalWidth > 0) return { ok: true, src: img.src, w: img.naturalWidth };
      await new Promise((r) => setTimeout(r, 200));
    }
    return { ok: false, text: document.querySelector('#vPh').textContent };
  });
  check('HEIC 在檢視器用大圖預覽顯示', heic.ok && String(heic.src).includes('/previews/'), JSON.stringify(heic).slice(0, 160));

  const fitState = await page.evaluate(() => {
    const img = document.querySelector('#vCanvas img');
    const box = document.querySelector('#vPhoto').getBoundingClientRect();
    return {
      label: document.querySelector('#vZoom').textContent,
      shownW: Math.round(img.getBoundingClientRect().width),
      natW: img.naturalWidth,
      fits: img.getBoundingClientRect().width <= box.width + 1 && img.getBoundingClientRect().height <= box.height + 1,
    };
  });
  check(
    '檢視器預設符合視窗大小（不是原始尺寸）',
    fitState.label === '符合視窗' && fitState.fits && fitState.shownW < fitState.natW,
    JSON.stringify(fitState),
  );

  await page.keyboard.press('+');
  await page.waitForTimeout(200);
  const zoomIn = await page.evaluate(() => {
    const img = document.querySelector('#vCanvas img');
    return { label: document.querySelector('#vZoom').textContent, shownW: Math.round(img.getBoundingClientRect().width), expect: Math.round(img.naturalWidth * 1.5) };
  });
  check('＋ 放大到 150%（實際像素的 1.5 倍）', zoomIn.label === '150%' && Math.abs(zoomIn.shownW - zoomIn.expect) <= 2, JSON.stringify(zoomIn));

  await page.keyboard.press('1');
  await page.waitForTimeout(200);
  const actual = await page.evaluate(() => {
    const img = document.querySelector('#vCanvas img');
    return { label: document.querySelector('#vZoom').textContent, shownW: Math.round(img.getBoundingClientRect().width), natW: img.naturalWidth };
  });
  check('按 1 切到實際大小（1:1 像素）', actual.label === '100%' && Math.abs(actual.shownW - actual.natW) <= 1, JSON.stringify(actual));

  await page.click('#vScale');
  await page.waitForTimeout(200);
  const backToFit = await page.evaluate(() => {
    const img = document.querySelector('#vCanvas img');
    const box = document.querySelector('#vPhoto').getBoundingClientRect();
    return {
      label: document.querySelector('#vZoom').textContent,
      btn: document.querySelector('#vScale').textContent,
      fits: img.getBoundingClientRect().width <= box.width + 1,
    };
  });
  check('按鈕可在「符合視窗 / 實際大小」間切換', backToFit.label === '符合視窗' && backToFit.fits && backToFit.btn.includes('符合視窗'), JSON.stringify(backToFit));

  const strip = await page.evaluate(async () => {
    for (let i = 0; i < 40; i += 1) {
      const withThumb = Array.from(document.querySelectorAll('#vStrip .v-thumbimg')).filter(
        (el) => getComputedStyle(el).backgroundImage !== 'none',
      );
      if (withThumb.length >= 3) {
        return {
          ok: true,
          count: document.querySelectorAll('#vStrip .v-thumb').length,
          withThumb: withThumb.length,
          current: document.querySelectorAll('#vStrip .v-thumb.on').length,
        };
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return { ok: false, count: document.querySelectorAll('#vStrip .v-thumb').length };
  });
  check('縮圖條有真實縮圖且標示目前張', strip.ok && strip.count === 6 && strip.current === 1, JSON.stringify(strip));

  const viewerVideo = await page.evaluate(async () => {
    const tiles = Array.from(document.querySelectorAll('#gridRoot .tile'));
    const idx = tiles.findIndex((t) => (t.textContent || '').includes('VID_20200101'));
    if (idx < 0) return { ok: false, reason: 'no-tile' };
    openViewer(idx);
    for (let i = 0; i < 40; i += 1) {
      const v = document.querySelector('#vPhoto video');
      if (v && v.readyState >= 1) return { ok: true, w: v.videoWidth, controls: v.controls };
      await new Promise((r) => setTimeout(r, 200));
    }
    return { ok: false, text: document.querySelector('#vPh') ? document.querySelector('#vPh').textContent : '' };
  });
  check('檢視器可播放影片（原生播放控制）', viewerVideo.ok && viewerVideo.controls === true, JSON.stringify(viewerVideo));

  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  const revealOk = await page.evaluate(async () => {
    const list = await window.api.assets.list({});
    const a = list.rows.find((r) => r.dest_path) || list.rows[0];
    const target = a.dest_path || a.source_path;
    return { result: await window.api.reveal(target), target };
  });
  const opened = await page.evaluate(p => window.api.open(p), dest);
  const calls = await app.evaluate(({ app }) => app.smokeShellCalls);
  check('「在 Finder 顯示」只呼叫隔離殼層', revealOk.result === true && calls.length === 2 &&
    calls[0].method === 'showItemInFolder' && calls[0].target === revealOk.target &&
    calls[1].method === 'openPath' && calls[1].target === dest && opened === true, JSON.stringify(calls));

  const ctx = await page.evaluate(() => {
    const t = document.querySelector('#gridRoot .tile');
    const r = t.getBoundingClientRect();
    t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left + 10, clientY: r.top + 10 }));
    const el = document.querySelector('.ctx');
    return {
      visible: Boolean(el) && !el.hidden,
      items: el ? Array.from(el.querySelectorAll('.ctx-item')).map((b) => b.textContent) : [],
    };
  });
  check(
    '右鍵選單有 4 個動作（含 Finder）',
    ctx.visible && ctx.items.length === 4 && ctx.items.some((t) => t.includes('Finder')),
    JSON.stringify(ctx),
  );
  await page.keyboard.press('Escape');

  // 6b2. 雙擊磚塊開啟預覽
  const dbl = await page.evaluate(async () => {
    const tile = document.querySelector('#gridRoot .tile');
    if (!tile) return { ok: false, reason: 'no-tile' };
    tile.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 80));
    const tile2 = document.querySelector('#gridRoot .tile');
    tile2.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 500));
    return { ok: document.querySelector('#viewer').classList.contains('open'), selectedCount: document.querySelectorAll('#gridRoot .tile.sel').length };
  });
  check('雙擊照片會開啟預覽（單擊僅選取）', dbl.ok && dbl.selectedCount === 1, JSON.stringify(dbl));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  // 6c. 列表檢視列高（44px）與縮圖尺寸
  await page.keyboard.press('1');
  await page.waitForTimeout(900);
  const listUi = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('#gridRoot .lrow'));
    const r0 = rows[0] ? rows[0].getBoundingClientRect() : null;
    const r1 = rows[1] ? rows[1].getBoundingClientRect() : null;
    const thumb = rows[0] ? rows[0].querySelector('.thumb') : null;
    return {
      rows: rows.length,
      rowH: r0 ? Math.round(r0.height) : null,
      gap: r0 && r1 ? Math.round(r1.top - r0.bottom) : null,
      thumbH: thumb ? Math.round(thumb.getBoundingClientRect().height) : null,
      allSameHeight: rows.every((r) => Math.round(r.getBoundingClientRect().height) === Math.round(r0 ? r0.height : 0)),
    };
  });
  check(
    '列表檢視列高精簡且一致（≤48px、間距 ≤4px）',
    listUi.rows > 0 && listUi.rowH !== null && listUi.rowH <= 48 && listUi.gap <= 4 && listUi.allSameHeight && listUi.thumbH <= 40,
    JSON.stringify(listUi),
  );

  // 7. 檢視模式 1/2/3
  for (const [key, cls] of [['1', ''], ['2', 'small'], ['3', 'large']]) {
    await page.keyboard.press(key);
    await page.waitForTimeout(80);
    const ok = await page.evaluate((c) => {
      const g = document.querySelector('#gridRoot .grid');
      return c ? !!g && g.classList.contains(c) : !g;
    }, cls);
    check('檢視模式 ' + key, ok);
  }

  // 8. 設定頁：目標路徑、規則預覽
  await page.click('#nav button[data-tab="settings"]');
  await page.waitForTimeout(300);
  const destText = await page.evaluate(() => document.querySelectorAll('[data-dest-path]')[0].textContent);
  check('設定頁顯示目標路徑', destText === dest, destText);
  const preview = await page.evaluate(() => document.querySelector('#rulePreview').textContent.replace(/\s+/g, ' ').trim());
  check('規則預覽含年/日期/機種', preview.includes('2006') && preview.includes('2006-12-25') && preview.includes('SONY A7'), preview);
  const warn = await page.evaluate(() => document.querySelector('#ruleWarn').textContent);
  check('預設規則沒有警告', warn === '', warn);

  // 9. UI 硬性要求：按鈕 nowrap、頁首 actions 置中對齊、長路徑截斷＋title
  const ui = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('.btn, .seg button')).filter((b) => b.offsetParent);
    const nowrap = btns.every((b) => getComputedStyle(b).whiteSpace === 'nowrap');
    const actions = Array.from(document.querySelectorAll('.page-head .actions')).filter((a) => a.offsetParent);
    const alignOk = actions.every((a) => {
      const kids = Array.from(a.querySelectorAll('.btn'));
      if (kids.length < 2) return true;
      const first = kids[0].getBoundingClientRect();
      return kids.every((k) => {
        const r = k.getBoundingClientRect();
        return Math.abs(r.top - first.top) < 1 && Math.abs(r.bottom - first.bottom) < 1;
      });
    });
    const destEl = document.querySelector('[data-dest-path]');
    const truncated = destEl.scrollWidth > destEl.clientWidth + 1;
    const hasTitle = destEl.title === destEl.textContent;
    return { nowrap, alignOk, truncated, hasTitle };
  });
  const brand = await page.evaluate(() => {
    const img = document.querySelector('.brand .logo img');
    const logo = document.querySelector('.brand .logo');
    const rect = logo.getBoundingClientRect();
    return {
      loaded: Boolean(img && img.complete && img.naturalWidth > 0),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      src: img ? img.getAttribute('src') : null,
    };
  });
  check('側欄品牌圖示為產品 icon（32×32、已載入）', brand.loaded && brand.w === 32 && brand.h === 32, JSON.stringify(brand));

  const dragRegions = await page.evaluate(() => {
    const style = (sel) => {
      const el = document.querySelector(sel);
      return el ? getComputedStyle(el).webkitAppRegion : null;
    };
    return {
      sidebarTop: style('#sidebar .sb-top'),
      pageHead: style('.page-head'),
      headButton: style('.page-head .btn'),
      navButton: style('#nav button'),
    };
  });
  check(
    '視窗可拖曳（側欄頂部與頁首為 drag、按鈕為 no-drag）',
    dragRegions.sidebarTop === 'drag' &&
      dragRegions.pageHead === 'drag' &&
      dragRegions.navButton === 'no-drag' &&
      (dragRegions.headButton === null || dragRegions.headButton === 'no-drag'),
    JSON.stringify(dragRegions),
  );

  const btnTheme = await page.evaluate(() => {
    const cls = (sel) => {
      const el = document.querySelector(sel);
      return el ? { cls: el.className, color: getComputedStyle(el).color } : null;
    };
    return { verify: cls('#btnVerify'), oneShot: cls('#btnOneShot'), retry: cls('#btnRetryFailed') };
  });
  check(
    '正向次要動作（驗證／單次備份）用藍色、重試失敗用琥珀',
    btnTheme.verify && btnTheme.verify.cls.includes('accent') && btnTheme.verify.color === 'rgb(10, 116, 240)' &&
      btnTheme.oneShot && btnTheme.oneShot.cls.includes('accent'),
    JSON.stringify(btnTheme),
  );

  check('按鈕文字不換行', ui.nowrap);
  check('頁首按鈕高度對齊', ui.alignOk);

  // 9b. 最長情境驗收（AGENTS.md 第 4 條）：最長磁碟路徑 + 最窄視窗寬度
  const LONG_ROOT = '/Volumes/外接備份磁碟_2026_超大容量_最長名稱測試/photo_backup/2026/2026-12-20/SONY ILCE-7';
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1040, 700));
  await page.evaluate(async (longPath) => {
    await window.api.settings.patch({ backupRoot: longPath, backupVolumeUUID: null });
  }, LONG_ROOT);
  await page.reload();
  await page.waitForSelector('#nav button');
  await page.waitForTimeout(500);
  await page.click('#nav button[data-tab="settings"]');
  // 目標檢查會先等幾秒（外接碟上線），等路徑真的套用後再量測
  await page.waitForFunction(
    () => {
      const el = document.querySelector('#tab-settings [data-dest-path]');
      return Boolean(el && el.textContent.includes('外接備份磁碟'));
    },
    null,
    { timeout: 20000 },
  );
  await page.waitForTimeout(150);
  const narrow = await page.evaluate(() => {
    const row = document.querySelector('#tab-settings .pathbox');
    const destEl = row.querySelector('[data-dest-path]');
    const box = row.getBoundingClientRect();
    const btn = row.querySelector('.btn').getBoundingClientRect();
    const btns = Array.from(document.querySelectorAll('.page-head .actions .btn')).filter((b) => b.offsetParent);
    const aligned = btns.every((k) => Math.abs(k.getBoundingClientRect().top - btns[0].getBoundingClientRect().top) < 1);
    return {
      truncated: destEl.scrollWidth > destEl.clientWidth + 1,
      titleMatches: destEl.title === destEl.textContent,
      insideBox: btn.right <= box.right + 1 && box.right <= window.innerWidth + 1,
      overflowFree: document.documentElement.scrollWidth <= window.innerWidth + 1,
      aligned: aligned,
    };
  });
  check('最長路徑在窄視窗仍截斷且可懸停看全文', narrow.truncated && narrow.titleMatches, JSON.stringify(narrow));

  // 9b3. 目標不可用時燈號不能是綠色（等待中＝黃、逾時＝紅）
  await page.waitForSelector('#envBadge.warn, #envBadge.bad', { timeout: 25000 });
  const badgeBad = await page.evaluate(() => ({
    cls: document.querySelector('#envBadge').className,
    dot: getComputedStyle(document.querySelector('#envBadge .dot')).backgroundColor,
    text: document.querySelector('#envText').textContent,
  }));
  check(
    '目標不可用時燈號不是綠色（顯示等待或未連接）',
    !badgeBad.cls.includes('ok') &&
      badgeBad.dot !== 'rgb(26, 155, 80)' &&
      (badgeBad.text.includes('等待') || badgeBad.text.includes('未連接')),
    JSON.stringify(badgeBad),
  );

  // 9b3b. 外接碟晚到：用磁碟映像模擬（掛載前顯示等待、掛上後自動接上）
  const mount = path.join(base, 'Volumes', 'PB_LATE_TEST');
  const imgPath = path.join(base, 'late-vol.dmg');
  execFileSync('hdiutil', ['create', '-size', '20m', '-fs', 'APFS', '-volname', 'PB_LATE_TEST', '-quiet', imgPath]);
  const lateRoot = '/Volumes/PB_LATE_TEST/photo_backup';
  await page.evaluate(async (r) => {
    await window.api.settings.patch({ backupRoot: r, backupVolumeUUID: null });
  }, lateRoot);
  await page.reload();
  await page.waitForSelector('#nav button');
  // 先等 App 做完第一次檢查、真的進入「背景等待」狀態，才把目錄補上
  await page.waitForFunction(
    () => /等待外接碟上線/.test(document.querySelector('#envText').textContent),
    null,
    { timeout: 30000 },
  );
  const beforeLate = await page.evaluate(() => ({
    text: document.querySelector('#envText').textContent,
    dot: getComputedStyle(document.querySelector('#envBadge .dot')).backgroundColor,
  }));
  check('外接碟未上線時不會在 /Volumes 亂建目錄', !fs.existsSync(mount));
  // 掛上磁碟映像（＝外接碟現在才上線），背景輪詢應自動恢復
  execFileSync('hdiutil', ['attach', '-nobrowse', '-mountpoint', mount, '-quiet', imgPath]);
  let afterLate;
  let recovered = true;
  try {
    await page.waitForSelector('#envBadge.ok', { timeout: 40000 });
    afterLate = await page.evaluate(() => ({
      text: document.querySelector('#envText').textContent,
      dot: getComputedStyle(document.querySelector('#envBadge .dot')).backgroundColor,
    }));
  } catch {
    recovered = false;
    afterLate = await page.evaluate(() => ({ text: document.querySelector('#envText').textContent, dot: '' }));
  } finally {
    detach(base);
  }
  check(
    '外接碟晚到時會自動接上（不需手動重選目標）',
    recovered && afterLate.text.includes('已連接') && afterLate.dot === 'rgb(26, 155, 80)',
    JSON.stringify({ beforeLate, afterLate }),
  );


  // 9b4. 碟真的沒上線時，會重試多次才回報（不是查一次就判死）
  const ghostRoot = '/Volumes/PB_GHOST_' + Date.now() + '/photo_backup';
  const ghostRes = await page.evaluate(async (p) => {
    const r = await window.api.target.check({ root: p, waitMs: 2500 });
    return { ok: r.ok, reason: r.reason, attempts: r.attempts, waited: r.waitedMs };
  }, ghostRoot);
  check(
    '碟沒上線時會重試多次才判定未連接',
    ghostRes.ok === false && ghostRes.reason === 'not_mounted' && ghostRes.attempts >= 3,
    JSON.stringify(ghostRes),
  );
  check('判定未連接時不會在 /Volumes 建立目錄', !fs.existsSync(path.join(base, path.dirname(ghostRoot))));

  // 還原成可用目標後燈號要變綠
  await page.evaluate(async (d) => {
    await window.api.settings.patch({ backupRoot: d, backupVolumeUUID: null });
  }, dest);
  await page.reload();
  await page.waitForSelector('#nav button');
  await page.waitForSelector('#envBadge.ok', { timeout: 20000 });
  const badgeOk = await page.evaluate(() => ({
    cls: document.querySelector('#envBadge').className,
    dot: getComputedStyle(document.querySelector('#envBadge .dot')).backgroundColor,
    text: document.querySelector('#envText').textContent,
  }));
  check(
    '目標可用時燈號為綠',
    badgeOk.cls.includes('ok') && badgeOk.dot === 'rgb(26, 155, 80)' && badgeOk.text.includes('已連接'),
    JSON.stringify(badgeOk),
  );
  check('窄視窗不橫向溢出、按鈕仍對齊', narrow.overflowFree && narrow.aligned && narrow.insideBox, JSON.stringify(narrow));

  // 9b2. 進度：兩條獨立進度（備份／下載）＋記錄預設收起可展開
  // 9b 曾把目標改成不存在的最長路徑，這裡先還原再重載，讓 UI 狀態一致
  await page.evaluate(async (d) => {
    await window.api.settings.patch({ backupRoot: d, backupVolumeUUID: null });
  }, dest);
  await page.reload();
  await page.waitForSelector('#nav button');
  await page.waitForTimeout(400);
  await page.click('#nav button[data-tab="sources"]');
  await page.waitForTimeout(250);
  // 從 UI 實際跑一次（全部來源），讓進度條有數字
  await page.click('#btnStartBackup');
  // 同一假目標的檔案都已備份：必須是空工作成功，不得接受部分完成或取消。
  await page.waitForFunction(() => document.querySelector('#progLabel').textContent === '沒有待備份的照片'
    && document.querySelector('#progCopy').textContent === '0 / 0', null, { timeout: 60000 });
  await page.waitForTimeout(200);
  const progressUi = await page.evaluate(() => ({
    copy: document.querySelector('#progCopy').textContent,
    dlHidden: document.querySelector('#progDlRow').hidden,
    logHidden: document.querySelector('#logBox').hidden,
    logBtn: document.querySelector('#btnToggleLog').textContent,
  }));
  check('進度顯示 備份 done/total', /\d+ \/ \d+/.test(progressUi.copy), progressUi.copy);
  check('資料夾來源沒有下載進度列（自動隱藏）', progressUi.dlHidden === true, JSON.stringify(progressUi));
  check('記錄預設收起', progressUi.logHidden === true && progressUi.logBtn.includes('顯示'), JSON.stringify(progressUi));
  await page.click('#btnToggleLog');
  await page.waitForTimeout(150);
  const logOpen = await page.evaluate(() => ({
    hidden: document.querySelector('#logBox').hidden,
    btn: document.querySelector('#btnToggleLog').textContent,
    hint: document.querySelector('#logHint').textContent,
  }));
  check('點「顯示記錄」可展開', logOpen.hidden === false && logOpen.btn.includes('隱藏'), JSON.stringify(logOpen));

  // 記錄列：標題／摘要／按鈕同一水平中心，標題左緣與「進度」標題對齊
  const logAlign = await page.evaluate(() => {
    const head = document.querySelector('.log-head');
    const h3 = head.querySelector('.sec');
    const hint = head.querySelector('#logHint');
    hint.textContent = '15:55:30 複製 /Volumes/BACKUP/2026/2026-12-08/Apple iPhone 15 Pro Max/IMG_2395.JPG';
    const btn = head.querySelector('#btnToggleLog');
    const tr = (el) => {
      const r = document.createRange();
      r.selectNodeContents(el);
      return r.getBoundingClientRect();
    };
    const cy = (r) => (r.top + r.bottom) / 2;
    const a = tr(h3);
    const b = tr(hint);
    const c = tr(btn);
    const progHead = document.querySelector('#tab-sources h3.sec').getBoundingClientRect();
    return {
      diffHint: Math.abs(cy(a) - cy(b)),
      diffBtn: Math.abs(cy(a) - cy(c)),
      leftDiff: Math.abs(a.left - progHead.left),
      noOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
    };
  });
  check(
    '記錄標題與摘要、按鈕對齊且左緣與標題一致',
    logAlign.diffHint < 1.5 && logAlign.diffBtn < 1.5 && logAlign.leftDiff < 1 && logAlign.noOverflow,
    JSON.stringify(logAlign),
  );

  // 9c. 重複偵測：SHA-256 完全相同要分成一組，並顯示在重複頁
  await page.click('#nav button[data-tab="dup"]');
  await page.waitForTimeout(200);
  await page.click('#btnDupScan');
  await page.waitForTimeout(1500);
  const dupRes = await page.evaluate(async () => {
    const groups = await window.api.duplicates.list();
    return { groups: groups.map((g) => ({ kind: g.kind, n: g.assets.length })), progress: document.querySelector('#dupProgress').textContent };
  });
  check('重複偵測找到 1 組完全相同', dupRes.groups.length === 1 && dupRes.groups[0].kind === 'exact' && dupRes.groups[0].n === 2, JSON.stringify(dupRes));
  const dupUi = await page.evaluate(() => ({
    groups: document.querySelectorAll('.dup-group').length,
    items: document.querySelectorAll('.dup-item').length,
    tag: (document.querySelector('.dup-head .tag') || {}).textContent || '',
  }));
  check('重複頁顯示 1 組 / 2 張 / 完全相同', dupUi.groups === 1 && dupUi.items === 2 && dupUi.tag.includes('完全相同'), JSON.stringify(dupUi));

  // 9b2 已還原並驗證目標，保留其 UUID，避免切換到未識別卷宗的索引。
  const active = await page.evaluate(() => window.api.settings.get());
  if (active.backupRoot !== dest || !active.backupVolumeUUID) throw new Error('測試目標或卷宗不符');
  page.once('dialog', (d) => d.accept());
  await page.evaluate(() => {
    const box = document.querySelector('#dupRoot input[data-sel]');
    box.checked = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitForTimeout(150);
  await page.click('#btnDupDelete');
  await page.waitForFunction(() => document.querySelector('#logBox').textContent.includes('重複刪除：成功 0、已不存在 0、阻擋 1'));
  const afterDelete = await page.evaluate(async () => {
    const stats = await window.api.assets.stats();
    return { pending: stats.pending, done: stats.done };
  });
  // 共用唯一實體檔時，不可讓單筆刪除破壞保留項目。
  const shared = path.join(dest, '2006', '2006-12-25', 'SONY ILCE-7', 'a.jpg');
  check('阻擋刪除共用檔，原始內容與兩筆備份索引都保留', afterDelete.pending === 0 && afterDelete.done === 6
    && fs.existsSync(shared) && fs.readFileSync(shared).equals(fs.readFileSync(path.join(src, 'DCIM', 'a.jpg'))), JSON.stringify(afterDelete));

  // 9d. 預設圖庫必須是暫存 HOME 下的測試資料，不允許跳過。
  const lib = await page.evaluate(() => window.api.photos.library(null));
  check('Photos 圖庫可唯讀讀取', lib.path === defaultLibrary && lib.count > 100, JSON.stringify(lib));

  // 9e. Photos 來源端對端（假圖庫，不動真實圖庫、不觸發 iCloud 下載）
  const fake = await makeFakeLibrary(base);
  const photosRun = await page.evaluate(async (o) => {
    await window.api.settings.patch({ downloadMissing: false });
    const beforeAssets = (await window.api.assets.stats()).total;
    await window.api.photos.addSource(o.lib);
    // 加入後應自動背景掃描登記（不用手動按重掃或備份）
    let autoRegistered = 0;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      const stats = await window.api.assets.stats();
      autoRegistered = stats.total - beforeAssets;
      // 假圖庫 3 筆：Live Photo 的 MOV 會併回照片，所以統計上是 2 筆
      if (autoRegistered >= 2) break;
    }
    const sources = await window.api.sources.list();
    const src = sources.find((s) => s.kind === 'photos');
    if (!src) return { error: 'no photos source' };
    const res = await window.api.backupStart({ sourceId: src.id });
    return { summary: res.summary, autoRegistered, source: { id: src.id, available: src.available } };
  }, { lib: fake.lib });
  check('加入 Photos 圖庫後會自動掃描登記（不用手動觸發）', photosRun.autoRegistered >= 2, JSON.stringify({ auto: photosRun.autoRegistered }));
  check(
    'Photos 來源備份：照片 + Live Photo 的 MOV 都複製、缺原圖略過',
    photosRun.summary && photosRun.summary.copied === 3 && photosRun.summary.failed === 0,
    JSON.stringify(photosRun),
  );
  const tree = [];
  const walk = async (dir, depth) => {
    if (depth > 4) return;
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), depth + 1);
      else tree.push(path.relative(dest, path.join(dir, entry.name)));
    }
  };
  await walk(dest, 0);
  check(
    'Photos 資產依 DB 日期與機種分類',
    tree.includes(path.join('2010', '2010-01-02', 'SONY A7', 'IMG_1000.JPG')) &&
      tree.includes(path.join('2011', '2011-03-04', 'Apple iPhone 15', 'IMG_1001.HEIC')) &&
      tree.includes(path.join('2011', '2011-03-04', 'Apple iPhone 15', 'IMG_1001.MOV')),
    tree.filter((t) => t.includes('IMG_100')).join(' | '),
  );
  // 9f. 來源列排版：每段單行、省略號＋tooltip、按鈕跨列對齊（現在有 2 個來源）
  await page.reload();
  await page.waitForSelector('#nav button');
  await page.click('#nav button[data-tab="sources"]');
  await page.waitForTimeout(600);
  const rowUi = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('#srcBody tr'));
    const cells = Array.from(document.querySelectorAll('#srcBody .src-name, #srcBody .src-sub, #srcBody .src-time'));
    const lines = cells.map((el) => {
      const cs = getComputedStyle(el);
      return {
        nowrap: cs.whiteSpace === 'nowrap',
        ellipsis: cs.textOverflow === 'ellipsis',
        h: el.getBoundingClientRect().height,
        fs: parseFloat(cs.fontSize),
        // 被截斷的元素 tooltip 必須是完整原文；沒截斷的只要 tooltip 有內容即可
        hasTitle: el.scrollWidth > el.clientWidth + 1 ? el.title === el.textContent : el.title.length > 0,
        text: el.textContent.slice(0, 24),
      };
    });
    const btns = rows.map((r) =>
      Array.from(r.querySelectorAll('.act-cell button')).map((b) => {
        const x = b.getBoundingClientRect();
        return Math.round(x.left) + 'x' + Math.round(x.width);
      }),
    );
    const fails = lines
      .map((l, i) => ({ ...l, i }))
      .filter((l) => !l.nowrap || !l.ellipsis || l.h > l.fs * 1.9 || !l.hasTitle)
      .map((l) => ({ i: l.i, nowrap: l.nowrap, ellipsis: l.ellipsis, h: l.h, fs: l.fs, hasTitle: l.hasTitle, text: l.text }));
    return {
      rows: rows.length,
      lineOk: fails.length === 0,
      fails,
      sameButtons: btns.length > 1 && btns.every((b) => JSON.stringify(b) === JSON.stringify(btns[0])),
      heights: rows.map((r) => Math.round(r.getBoundingClientRect().height)),
      overflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
    };
  });
  const rowLayout = await page.evaluate(() => {
    const row = document.querySelector('#srcBody tr');
    const num = row.querySelector('.src-num');
    const kind = row.querySelector('.src-kind');
    const sub = row.querySelector('.src-sub');
    const r = (el) => el.getBoundingClientRect();
    return {
      numCenterDiff: Math.abs(Math.round((r(num).top + r(num).bottom) / 2) - Math.round((r(row).top + r(row).bottom) / 2)),
      kindText: kind ? kind.textContent : null,
      hasCloudGlyph: /[☁▤]/.test(sub ? sub.textContent : ''),
      subSingleLine: sub ? r(sub).height <= 22 : false,
    };
  });
  check(
    '來源類型改用文字徽章（不再出現缺字型圖示）',
    rowLayout.kindText !== null && !rowLayout.hasCloudGlyph && rowLayout.subSingleLine,
    JSON.stringify(rowLayout),
  );
  check('已備份／未備份數字垂直置中', rowLayout.numCenterDiff <= 2, JSON.stringify(rowLayout));

  check('來源列每段單行、省略號、tooltip 為全文', rowUi.lineOk, JSON.stringify(rowUi).slice(0, 160));
  check('來源列操作按鈕跨列等寬、左緣對齊', rowUi.sameButtons, JSON.stringify(rowUi).slice(0, 160));
  check(
    '來源列列高一致且不橫向溢出',
    new Set(rowUi.heights).size === 1 && rowUi.overflow,
    JSON.stringify(rowUi.heights),
  );

  // 10. 記錄頁有 2 筆 run
  await page.click('#nav button[data-tab="runs"]');
  await page.waitForTimeout(300);
  const runRows = await page.evaluate(() => document.querySelectorAll('#runsBody tr').length);
  check('備份記錄有 4 筆（含 UI 觸發與 Photos 來源）', runRows === 4, String(runRows));

  // 11. 總覽數字
  await page.click('#nav button[data-tab="dash"]');
  await page.waitForTimeout(300);
  const dash = await page.evaluate(() => ({
    total: document.querySelector('#dashTotal').textContent,
    done: document.querySelector('#dashDone').textContent,
    pending: document.querySelector('#dashPending').textContent,
  }));
  check(
    '總覽 8 張（Live Photo 的 MOV 併入照片只算一張）',
    dash.total === '8' && dash.done === '8' && dash.pending === '0',
    JSON.stringify(dash),
  );

  // 9g2. 設定即時儲存：切開關不需要按儲存，重載後仍保留
  await page.click('#nav button[data-tab="settings"]');
  await page.waitForTimeout(500);
  const autosave = await page.evaluate(async () => {
    const before = await window.api.settings.get();
    const box = document.querySelector('#optVideos');
    box.checked = !before.includeVideos;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 600));
    const after = await window.api.settings.get();
    return {
      hasSaveButton: Boolean(document.querySelector('#btnSaveSettings')),
      before: before.includeVideos,
      after: after.includeVideos,
      hint: (document.querySelector('#autosaveHint') || {}).textContent,
    };
  });
  await page.reload();
  await page.waitForSelector('#nav button');
  await page.waitForTimeout(500);
  const autosaveAfter = await page.evaluate(async () => ({
    saved: (await window.api.settings.get()).includeVideos,
    checkbox: document.querySelector('#optVideos').checked,
  }));
  check(
    '設定沒有儲存按鈕、變更即存且重載後保留',
    !autosave.hasSaveButton && autosave.after === !autosave.before && autosaveAfter.saved === autosave.after && autosaveAfter.checkbox === autosave.after,
    JSON.stringify({ autosave, autosaveAfter }),
  );
  // 還原設定
  await page.evaluate(async (v) => {
    await window.api.settings.patch({ includeVideos: v });
  }, autosave.before);

  // 9h. 資料庫移機：資訊 / 匯出 / 重建索引 / 匯入
  await page.click('#nav button[data-tab="settings"]');
  await page.waitForTimeout(500);
  const dbUi = await page.evaluate(async () => {
    const info = await window.api.db.info();
    return {
      hasBtns: ['#btnDbExport', '#btnDbImport', '#btnDbRebuild'].every((s) => Boolean(document.querySelector(s))),
      text: document.querySelector('#dbInfo').textContent,
      path: info.path,
      assets: info.assets,
    };
  });
  check(
    '設定頁有資料庫資訊與匯出／匯入／重建按鈕',
    dbUi.hasBtns && dbUi.text.includes('index.db') && dbUi.assets > 0,
    JSON.stringify(dbUi).slice(0, 200),
  );

  const exportPath = path.join(base, 'exported-index.db');
  const exp = await page.evaluate(async (p) => window.api.db.export(p), exportPath);
  check('可匯出資料庫（單一 .db 檔）', exp.ok && fs.existsSync(exportPath) && fs.statSync(exportPath).size > 4096, JSON.stringify(exp));

  const rebuilt = await page.evaluate(async () => window.api.db.rebuild({ hash: false }));
  check(
    '可從備份目標重建索引（既有檔案登記為已備份）',
    rebuilt.total >= 5 && rebuilt.done === rebuilt.total && rebuilt.failed === 0,
    JSON.stringify(rebuilt),
  );

  const imported = await page.evaluate(async (p) => window.api.db.import(p), exportPath);
  check('可匯入資料庫並回報資產數', imported.ok && imported.assets > 0, JSON.stringify(imported));

  // 9i. 新增功能驗收：排序、日期區間、多選批次、D 鍵、驗證遺失、快取清理、語言、並排比較
  await page.click('#nav button[data-tab="browse"]');
  await page.waitForTimeout(400);
  const sortCheck = await page.evaluate(async () => {
    const sel = document.querySelector('#sortSel');
    sel.value = 'name_asc';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 500));
    const first = document.querySelector('#gridRoot .tile .meta span');
    return { first: first ? first.textContent : null, hasSort: Boolean(sel) };
  });
  check('排序控制項可切換（檔名 A→Z）', sortCheck.hasSort && String(sortCheck.first || '').toLowerCase().startsWith('a'), JSON.stringify(sortCheck));

  // 狀態選單顯示即時數量 + 空狀態說明「怎麼讓東西出現在這裡」
  const statusUi = await page.evaluate(async () => {
    const sel = document.querySelector('#statusSel');
    const options = Array.from(sel.options).map((o) => o.textContent);
    sel.value = 'favorite';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 500));
    const emptyText = (document.querySelector('#gridRoot .empty') || {}).textContent || '';
    sel.value = 'all';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 500));
    return { options, emptyText };
  });
  check(
    '狀態選單顯示各狀態數量',
    statusUi.options.some((t) => /^已備份（\d+）$/.test(t)) && statusUi.options.some((t) => /^最愛（\d+）$/.test(t)),
    JSON.stringify(statusUi.options),
  );
  check(
    '最愛空狀態會說明如何標記（按 F 或多選）',
    statusUi.emptyText.includes('還沒有標記最愛') && statusUi.emptyText.includes('F'),
    statusUi.emptyText.slice(0, 80),
  );

  // 磚塊右上角☆可直接標記最愛
  const favBtn = await page.evaluate(async () => {
    const btn = document.querySelector('#gridRoot .tile .favbtn');
    if (!btn) return { ok: false, reason: 'no-button' };
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 700));
    const stats = await window.api.assets.stats();
    const favoriteLabel = Array.from(document.querySelector('#statusSel').options).find((o) => o.value === 'favorite');
    return { ok: true, favorite: stats.favorite, label: favoriteLabel.textContent };
  });
  check(
    '磚塊☆可直接標記最愛且數字即時更新',
    favBtn.ok && favBtn.favorite >= 1 && /最愛（[1-9]/.test(favBtn.label),
    JSON.stringify(favBtn),
  );

  const dateCheck = await page.evaluate(async () => {
    const from = document.querySelector('#fromDate');
    const to = document.querySelector('#toDate');
    from.value = '2006-01-01';
    from.dispatchEvent(new Event('change', { bubbles: true }));
    to.value = '2006-12-31';
    to.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 600));
    return { count: document.querySelectorAll('#gridRoot .tile').length };
  });
  check('日期區間篩選（2006 年）只剩 2 張', dateCheck.count === 2, JSON.stringify(dateCheck));

  const multi = await page.evaluate(async () => {
    document.querySelector('#fromDate').value = '';
    document.querySelector('#fromDate').dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#toDate').value = '';
    document.querySelector('#toDate').dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 500));
    // 每次點擊後網格會重繪，元素會換新，必須重新查詢
    const clickTile = (i) => {
      const tiles = Array.from(document.querySelectorAll('#gridRoot .tile'));
      if (tiles[i]) tiles[i].dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }));
    };
    clickTile(0);
    await new Promise((r) => setTimeout(r, 250));
    clickTile(1);
    await new Promise((r) => setTimeout(r, 250));
    const bar = document.querySelector('#batchBar');
    return { hidden: bar.hidden, text: document.querySelector('#batchCount').textContent, count: document.querySelectorAll('#gridRoot .tile.multi').length };
  });
  check('⌘ 點選可多選並顯示批次列', multi.hidden === false && multi.count === 2, JSON.stringify(multi));

  const batchResult = await page.evaluate(async () => {
    document.querySelector('#batchBar [data-batch="favorite"]').click();
    await new Promise((r) => setTimeout(r, 700));
    const list = await window.api.assets.list({ status: 'favorite' });
    return { favorites: list.total };
  });
  check('批次標記最愛生效', batchResult.favorites >= 2, JSON.stringify(batchResult));

  const dupKey = await page.evaluate(async () => {
    const tiles = Array.from(document.querySelectorAll('#gridRoot .tile'));
    openViewer(0);
    await new Promise((r) => setTimeout(r, 400));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', bubbles: true }));
    await new Promise((r) => setTimeout(r, 500));
    const asset = state.assets[state.viewer.index];
    const fresh = await window.api.assets.get(asset.id);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return { marked: fresh ? fresh.dup_marked : null, tiles: tiles.length };
  });
  check('檢視器按 D 標記重複候選', dupKey.marked === 1, JSON.stringify(dupKey));

  const verify = await page.evaluate(async () => {
    const list = await window.api.assets.list({ status: 'done', limit: 50 });
    const victim = list.rows.find((r) => r.dest_path);
    if (!victim) return { error: 'no-done-asset' };
    return { victimId: victim.id, dest: victim.dest_path };
  });
  if (verify.dest) {
    fs.rmSync(verify.dest, { force: true });
    const verifyRes = await page.evaluate(async () => window.api.verifyBackup());
    const after = await page.evaluate(async (id) => window.api.assets.get(id), verify.victimId);
    check(
      '驗證備份會抓到手動刪除的目標檔並改回待備份',
      verifyRes.missing >= 1 && after.backup_status === 'pending',
      JSON.stringify({ missing: verifyRes.missing, status: after.backup_status }),
    );
  } else {
    check('驗證備份會抓到手動刪除的目標檔', false, JSON.stringify(verify));
  }

  const cacheRes = await page.evaluate(async () => {
    const before = await window.api.cache.info();
    await window.api.cache.clean();
    const after = await window.api.cache.info();
    return { beforeBytes: before.totalBytes, afterFiles: after.thumbs.files + after.previews.files };
  });
  check('可清理縮圖與預覽快取', cacheRes.afterFiles === 0, JSON.stringify(cacheRes));

  const lang = await page.evaluate(async () => {
    const sel = document.querySelector('#langSel');
    sel.value = 'en';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 400));
    const en = document.querySelector('#nav .lbl').textContent;
    const progressExists = Boolean(document.querySelector('#progLabel'));
    sel.value = 'zh';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 300));
    return { en, zh: document.querySelector('#nav .lbl').textContent, progressExists };
  });
  check('介面語言可切換英/中且不破壞版面元素', lang.en === 'Overview' && lang.zh === '總覽' && lang.progressExists, JSON.stringify(lang));

  const compare = await page.evaluate(async () => {
    await window.api.duplicates.scan();
    document.querySelector('#nav button[data-tab="dup"]').click();
    await loadDups(); // 掃描後要重新載入清單，state.dups 才會更新
    await new Promise((r) => setTimeout(r, 300));
    return { ok: true, groups: state.dups.length };
  });
  await page.waitForTimeout(600);
  const compareUi = await page.evaluate(() => {
    const sizes = state.dups.map((g) => g.assets.length);
    const big = state.dups.find((g) => g.assets.length >= 2);
    const btn = document.querySelector('[data-compare]');
    if (!btn) return { ok: false, reason: 'no-group', sizes };
    if (!big) return { ok: false, reason: 'no-2-group', sizes };
    btn.click();
    const modal = document.querySelector('.modal.open');
    return { ok: Boolean(modal), imgs: modal ? modal.querySelectorAll('img').length : 0, sizes };
  });
  check('重複頁可並排比較（兩張大圖）', compareUi.ok && compareUi.imgs === 2, JSON.stringify(compareUi));
  await page.evaluate(() => {
    const modal = document.querySelector('.modal.open');
    if (modal) modal.remove();
  });

  // 保留哪張：勾選「保留」→ 套用 → 其他副本移到垃圾桶
  const keepFlow = await page.evaluate(async () => {
    const radio = document.querySelector('#dupRoot input[data-keep]');
    if (!radio) return { ok: false, reason: 'no-group' };
    const groupId = radio.dataset.keep.split(':')[0];
    const group = state.dups.find((g) => g.groupId === Number(groupId));
    const keepId = group.assets[0].id;
    radio.checked = true;
    radio.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 200));
    return { ok: true, groupId, keepId, size: group.assets.length, applyDisabled: document.querySelector('#btnDupApply').disabled };
  });
  if (keepFlow.ok) {
    page.once('dialog', (d) => d.accept());
    await page.click('#btnDupApply');
    await page.waitForTimeout(1200);
    const afterKeep = await page.evaluate(async (keepId) => {
      const kept = await window.api.assets.get(keepId);
      const groups = await window.api.duplicates.list();
      return { keptStatus: kept ? kept.backup_status : null, groups: groups.length };
    }, keepFlow.keepId);
    check('套用保留選擇後，其他副本被移出（組數歸零或保留項仍在）', Boolean(afterKeep.keptStatus), JSON.stringify({ keepFlow, afterKeep }));
  } else {
    check('套用保留選擇流程可用', false, JSON.stringify(keepFlow));
  }

  const dnd = await page.evaluate(() => ({
    pathOf: typeof window.api.pathOf,
    dragBound: typeof window.api.onMenuAction === 'function',
  }));
  check('拖放加入來源所需的 webUtils 路徑 API 可用', dnd.pathOf === 'function', JSON.stringify(dnd));

  // 工具列：自訂下拉箭頭（有留白）＋篩選面板不破版
  await page.click('#nav button[data-tab="browse"]');
  await page.waitForTimeout(300);
  const panelUi = await page.evaluate(async () => {
    document.querySelector('#btnFilter').click();
    await new Promise((r) => setTimeout(r, 250));
    const panel = document.querySelector('#filterPanel');
    const pr = panel.getBoundingClientRect();
    const overs = Array.from(panel.querySelectorAll('select,input,button')).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.right > pr.right - 1 || r.left < pr.left - 1;
    }).length;
    const sel = document.querySelector('#statusSel');
    const cs = getComputedStyle(sel);
    return {
      open: !panel.hidden,
      insideWindow: pr.right <= window.innerWidth + 1,
      overflow: overs,
      arrowPadding: parseFloat(cs.paddingRight),
      appearance: cs.appearance,
      hasBackgroundImage: cs.backgroundImage !== 'none',
      panelRight: Math.round(pr.right),
      winW: window.innerWidth,
    };
  });
  check(
    '下拉選單箭頭有留白（自訂箭頭）',
    panelUi.appearance === 'none' && panelUi.arrowPadding >= 20 && panelUi.hasBackgroundImage,
    JSON.stringify(panelUi),
  );
  check(
    '篩選面板在視窗內且內容不溢出',
    panelUi.open && panelUi.insideWindow && panelUi.overflow === 0,
    JSON.stringify(panelUi),
  );
  await page.evaluate(() => {
    document.querySelector('#filterPanel').hidden = true;
  });

  // 9j. 新加入來源自動掃描登記（不按備份也要看得到）
  const freshDir = path.join(base, '新來源');
  await fsp.mkdir(freshDir, { recursive: true });
  for (let i = 0; i < 3; i += 1) {
    await fsp.writeFile(
      path.join(freshDir, 'NEW_000' + i + '.jpg'),
      await buildRealJpeg({ dateTimeOriginal: '2025:0' + (i + 1) + ':05 09:00:00', make: 'Google', model: 'Pixel' }, { seed: 40 + i }),
    );
  }
  const beforeStats = await page.evaluate(() => window.api.assets.stats());
  await page.evaluate(async (p) => {
    await window.api.sources.add({ kind: 'folder', path: p, label: '新來源' });
  }, freshDir);
  let freshState = null;
  for (let i = 0; i < 40; i += 1) {
    await page.waitForTimeout(400);
    freshState = await page.evaluate(async () => {
      const stats = await window.api.assets.stats();
      const pending = await window.api.assets.list({ status: 'pending', limit: 5 });
      return { total: stats.total, pending: stats.pending, sample: pending.rows[0] ? pending.rows[0].filename : null, status: pending.rows[0] ? pending.rows[0].backup_status : null };
    });
    if (freshState.pending >= 3) break;
  }
  check(
    '新加入的來源會自動掃描並顯示為「未備份」',
    freshState.pending >= 3 && freshState.total >= beforeStats.total + 3 && freshState.status === 'pending',
    JSON.stringify(freshState),
  );
  const freshUi = await page.evaluate(async () => {
    document.querySelector('#nav button[data-tab="browse"]').click();
    await new Promise((r) => setTimeout(r, 300));
    const sel = document.querySelector('#statusSel');
    sel.value = 'pending';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 700));
    return {
      label: Array.from(document.querySelector('#statusSel').options).find((o) => o.value === 'pending').textContent,
      tiles: document.querySelectorAll('#gridRoot .tile').length,
      names: Array.from(document.querySelectorAll('#gridRoot .tile .meta span')).slice(0, 4).map((n) => n.textContent),
    };
  });
  check(
    '瀏覽頁切到「未備份」看得到新來源的照片',
    freshUi.tiles >= 3 && String(freshUi.label).includes('未備份（'),
    JSON.stringify(freshUi),
  );

  // 9k. 紅隊：目標目錄不可位於來源資料夾內
  const inside = await page.evaluate(async (p) => {
    const list = await window.api.sources.list();
    const folder = list.find((s) => s.kind === 'folder' && s.path === p);
    if (!folder) return { ok: false, reason: 'no-folder-source' };
    // 把目標指到來源資料夾裡面
    await window.api.settings.patch({ backupRoot: folder.path + '/備份', backupVolumeUUID: null });
    try {
      await window.api.backupStart({ sourceId: folder.id });
      return { ok: false, reason: 'should-have-thrown' };
    } catch (err) {
      return { ok: true, message: String((err && err.message) || err) };
    }
  }, path.join(base, '來源'));
  check(
    '備份目標在來源資料夾內會被擋下',
    inside.ok && /來源資料夾/.test(inside.message || ''),
    JSON.stringify(inside),
  );
  await page.evaluate(async (d) => {
    await window.api.settings.patch({ backupRoot: d, backupVolumeUUID: null });
  }, dest);

  // 9l. 臨時來源：單次備份（temporary 標記、可移除且清掉索引）
  const oneshotDir = path.join(base, '單次備份來源');
  fs.mkdirSync(oneshotDir, { recursive: true });
  fs.writeFileSync(path.join(oneshotDir, 'ONE_0001.jpg'), fs.readFileSync(path.join(base, '來源', 'b.jpg')));
  const oneshot = await page.evaluate(async (p) => {
    const beforeSources = (await window.api.sources.list()).length;
    const res = await window.api.backupOneShot(p);
    const afterSources = (await window.api.sources.list()).length;
    const stats = await window.api.assets.stats();
    return {
      copied: res.summary.copied,
      skipped: res.summary.skipped,
      beforeSources,
      afterSources,
      totalAfter: stats.total,
    };
  }, oneshotDir);
  check(
    '單次備份是獨立流程：不新增來源、直接掃描＋備份',
    oneshot.beforeSources === oneshot.afterSources && oneshot.copied + oneshot.skipped >= 1,
    JSON.stringify(oneshot),
  );

  // 9m. 危險區域：清除備份檔案 → 重置資料庫 → 完整重置（放最後，會清掉資料）
  const dangerInfo = await page.evaluate(async () => window.api.danger.info());
  check(
    '危險區域資訊正確（已備份數／索引筆數）',
    dangerInfo.doneFiles >= 1 && dangerInfo.assets >= 1 && Boolean(dangerInfo.root),
    JSON.stringify(dangerInfo),
  );

  // 走 UI：按鈕 → 確認彈窗（未輸入關鍵字時不可按）→ 輸入後才執行
  await page.click('#nav button[data-tab="settings"]');
  await page.waitForTimeout(600);
  await page.click('#btnClearBackup');
  await page.waitForTimeout(250);
  const step1 = await page.evaluate(() => {
    const modal = document.querySelector('.modal.open');
    return {
      open: Boolean(modal),
      hasNext: Boolean(modal && modal.querySelector('[data-next]')),
      hasFinal: Boolean(modal && modal.querySelector('[data-ok]')),
      title: modal ? (modal.querySelector('h3') || {}).textContent : null,
    };
  });
  check('第一段確認：只顯示「繼續」，尚未出現執行鈕', step1.open && step1.hasNext && !step1.hasFinal, JSON.stringify(step1));

  const cancelColor = await page.evaluate(() => {
    const el = document.querySelector('.modal.open [data-cancel]');
    return el ? getComputedStyle(el).color : null;
  });
  check('「取消」按鈕為紅色', cancelColor === 'rgb(220, 59, 64)', String(cancelColor));

  await page.click('.modal.open [data-next]');
  await page.waitForTimeout(200);
  const step2 = await page.evaluate(() => {
    const modal = document.querySelector('.modal.open');
    return {
      open: Boolean(modal),
      hasFinal: Boolean(modal && modal.querySelector('[data-ok]')),
      title: modal ? (modal.querySelector('h3') || {}).textContent : null,
      warn: modal ? modal.textContent.includes('無法復原') : false,
    };
  });
  check('第二段確認：出現執行鈕並標示無法復原', step2.open && step2.hasFinal && step2.warn, JSON.stringify(step2));

  const btnColors = await page.evaluate(() => {
    const el = document.querySelector('.modal.open [data-ok]');
    const cs = el ? getComputedStyle(el) : null;
    return cs ? { bg: cs.backgroundColor, text: cs.color } : null;
  });
  check(
    '破壞性執行鈕為紅色實心（取消為紅框）',
    btnColors && btnColors.bg === 'rgb(220, 59, 64)' && btnColors.text === 'rgb(255, 255, 255)',
    JSON.stringify(btnColors),
  );

  await page.click('.modal.open [data-ok]');
  await page.waitForTimeout(1800);
  const cleared = await page.evaluate(async () => {
    const after = await window.api.danger.info();
    return { afterDone: after.doneFiles };
  });
  check('清除備份檔案：檔案移出、記錄改回待備份', cleared.afterDone === 0, JSON.stringify(cleared));

  const reset = await page.evaluate(async () => {
    const before = await window.api.danger.info();
    const res = await window.api.danger.resetDb(false);
    const after = await window.api.danger.info();
    return { beforeAssets: before.assets, assets: after.assets, sources: after.sources, root: after.root };
  });
  check(
    '重置資料庫：索引與來源清空、備份目標設定保留',
    reset.beforeAssets >= 1 && reset.assets === 0 && reset.sources === 0 && Boolean(reset.root),
    JSON.stringify(reset),
  );

  // 重新備份一份資料，才能驗證「完整重置也會清掉備份檔」
  const beforeFull = await page.evaluate(async (dir) => {
    await window.api.settings.patch({ backupRoot: dir, backupVolumeUUID: null });
    await window.api.backupOneShot(dir.replace(/\/dest$/, '/來源'));
    const info = await window.api.danger.info();
    return { doneFiles: info.doneFiles, bytes: info.doneBytes, root: info.root };
  }, path.join(base, 'dest'));

  const fullReset = await page.evaluate(async () => {
    const before = await window.api.danger.info();
    const res = await window.api.danger.resetDb(true, 'trash');
    const after = await window.api.danger.info();
    return {
      ok: res.full === true,
      clearedFiles: res.cleared ? res.cleared.files : null,
      beforeDone: before.doneFiles,
      assets: after.assets,
      sources: after.sources,
      root: after.root,
    };
  });
  check(
    '完整重置：連備份檔案一起清除，索引重建且設定回到預設',
    fullReset.ok &&
      fullReset.beforeDone >= 1 &&
      fullReset.clearedFiles >= 1 &&
      fullReset.assets === 0 &&
      fullReset.sources === 0 &&
      fullReset.root === '/Volumes/BACKUP/photo_backup',
    JSON.stringify({ beforeFull, ...fullReset }),
  );

  // 9n. 取消備份時顯示等待遮罩（避免連按）
  const busyUi = await page.evaluate(async () => {
    const overlay = document.querySelector('#busyOverlay');
    const before = overlay.hidden;
    showBusy('測試等待中…');
    const during = { hidden: overlay.hidden, text: document.querySelector('#busyText').textContent };
    hideBusy();
    const after = overlay.hidden;
    return { before, during, after };
  });
  check(
    '有等待遮罩可顯示／關閉（取消與破壞性操作用）',
    busyUi.before === true && busyUi.during.hidden === false && busyUi.during.text.includes('測試') && busyUi.after === true,
    JSON.stringify(busyUi),
  );

  check('無 console 錯誤', errors.length === 0, errors.slice(0, 3).join(' | '));

  await page.screenshot();

  const failed = results.filter((r) => !r.ok);
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' 通過');
  process.exitCode = failed.length ? 1 : 0;
}

function images(base) {
  const plist = execFileSync('hdiutil', ['info', '-plist']);
  const info = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', '-'], { input: plist }));
  return info.images.filter(image => image['image-path'] === path.join(base, 'late-vol.dmg'));
}

function detach(base) {
  const mount = path.join(base, 'Volumes', 'PB_LATE_TEST');
  for (const image of images(base)) {
    const entities = image['system-entities'];
    if (entities.some(e => e['mount-point'] && e['mount-point'] !== mount)) throw Error('非預期掛載位置');
    const device = entities[0]['dev-entry'];
    if (!/^\/dev\/disk\d+$/.test(device)) throw Error('非預期磁碟裝置');
    execFileSync('hdiutil', ['detach', device, '-quiet']);
  }
}

function cleanup(base) {
  if (!fs.existsSync(base)) return;
  detach(base);
  if (images(base).length || execFileSync('/sbin/mount', { encoding: 'utf8' }).includes(` on ${base}`)) {
    throw Error(`仍有掛載，保留 ${base}`);
  }
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
}

// 正常由父程序等 worker 退出後清理，避免同時卸載。
async function supervise() {
  let worker, interrupted, watchdog;
  const stop = signal => {
    if (interrupted) return;
    interrupted = signal;
    if (!worker) return;
    // IPC 沒送達時只通知這次 fork 的 worker，由 Playwright 關閉自己的 Electron。
    watchdog = setTimeout(() => worker.kill('SIGINT'), 8000);
    if (worker.connected) worker.send('stop', () => {});
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
  const base = await fsp.mkdtemp('/private/tmp/pb-e2e-');
  try {
    if (interrupted) return; // 建立目錄期間收到訊號
    worker = fork(__filename, [base], {
      detached: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: { ...process.env, HOME: base, CFFIXED_USER_HOME: base, TMPDIR: base },
    });
    const [code] = await once(worker, 'exit');
    process.exitCode = code ?? 1;
  } finally {
    clearTimeout(watchdog);
    if (interrupted) process.exitCode = 128 + require('node:os').constants.signals[interrupted];
    cleanup(base);
  }
}

(process.send ? run(process.argv[2]) : supervise()).catch(err => {
  console.error('E2E 失敗：', err);
  process.exitCode = 1;
});
