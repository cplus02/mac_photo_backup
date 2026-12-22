'use strict';
// 產生示範素材（自繪漸層／幾何圖形，不使用任何私人照片或 Apple 素材），並拍下各頁截圖。
const { fork } = require('node:child_process');
const { once } = require('node:events');
const fsp = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const { buildJpeg } = require('../test/helpers/fixture');

// 取 fixture 產生的 APP1(Exif) 片段，塞進真正可解碼的 JPEG
function app1Segment(dateTimeOriginal, make, model) {
  const jpeg = buildJpeg({ dateTimeOriginal, make, model }, { padding: 0 });
  const len = jpeg.readUInt16BE(4) + 2;
  return jpeg.subarray(2, 2 + len);
}

async function makeArt(seed, w = 900, h = 675) {
  const hue = (seed * 47) % 360;
  const svg = `<svg width="${w}" height="${h}">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="hsl(${hue},72%,62%)"/>
        <stop offset="55%" stop-color="hsl(${(hue + 40) % 360},66%,48%)"/>
        <stop offset="100%" stop-color="hsl(${(hue + 90) % 360},58%,32%)"/>
      </linearGradient>
    </defs>
    <rect width="100%" height="100%" fill="url(#g)"/>
    <circle cx="${w * (0.2 + (seed % 5) * 0.15)}" cy="${h * 0.35}" r="${w * 0.22}" fill="rgba(255,255,255,.28)"/>
    <circle cx="${w * 0.72}" cy="${h * (0.45 + (seed % 3) * 0.12)}" r="${w * 0.13}" fill="rgba(0,0,0,.22)"/>
    <path d="M0 ${h} L${w * 0.45} ${h * 0.55} L${w} ${h}" fill="rgba(0,0,0,.18)"/>
    <rect x="0" y="${h * 0.86}" width="${w}" height="${h * 0.14}" fill="rgba(0,0,0,.25)"/>
  </svg>`;
  const base = await sharp(Buffer.from(svg)).jpeg({ quality: 86 }).toBuffer();
  const exif = app1Segment(
    `2024:${String(9 + Math.floor(seed / 9)).padStart(2, '0')}:${String(3 + (seed % 3)).padStart(2, '0')} 1${seed % 10}:2${seed % 6}:00`,
    ['SONY', 'Canon', 'FUJIFILM', 'Apple'][seed % 4],
    ['ILCE-7M3', 'EOS R5', 'X-T5', 'iPhone 15 Pro'][seed % 4],
  );
  return Buffer.concat([base.subarray(0, 2), exif, base.subarray(2)]);
}

async function capture(base) {
  const { _electron: electron } = require('playwright');
  let app, closing, cancelled = false;
  const close = () => closing ??= app.close();
  process.on('message', () => {
    cancelled = true;
    if (app) close().catch(console.error);
  });
  process.channel.unref();
  const src = path.join(base, 'DCIM');
  const dest = path.join(base, 'BACKUP');
  const ud = path.join(base, 'userData');
  for (const dir of ['DCIM', 'BACKUP', 'userData', 'Pictures', 'Volumes', 'Trash']) {
    await fsp.mkdir(path.join(base, dir));
  }

  for (let i = 0; i < 28; i += 1) {
    if (cancelled) return;
    const name = 'IMG_' + String(1000 + i) + '.JPG';
    await fsp.writeFile(path.join(src, name), await makeArt(i));
  }
  // 兩張完全相同的副本（測重複）
  await fsp.copyFile(path.join(src, 'IMG_1003.JPG'), path.join(src, 'IMG_1003-複本.JPG'));

  if (cancelled) return;
  app = await electron.launch({
    args: [path.join(__dirname, 'smoke-main.js'), '--user-data-dir=' + ud],
    cwd: path.join(__dirname, '..'),
    env: { HOME: base, CFFIXED_USER_HOME: base, TMPDIR: base, PATH: process.env.PATH, PHOTO_BACKUP_USER_DATA: ud },
  });
  let shots;
  try { if (!cancelled) shots = await capturePages(app, src, dest); }
  finally { await close(); }
  if (!cancelled) process.send(shots);
}

async function capturePages(app, src, dest) {
  const shots = new Map();
  const page = await app.firstWindow();
  await page.waitForSelector('#nav button');
  await page.evaluate(async (o) => {
    await window.api.settings.patch({ backupRoot: o.dest, backupVolumeUUID: null });
    await window.api.sources.add({ kind: 'folder', path: o.src, label: 'DCIM（示範）' });
    const list = await window.api.sources.list();
    await window.api.backupStart({ sourceId: list[0].id });
    await window.api.duplicates.scan();
  }, { src, dest });
  await page.reload();
  await page.waitForSelector('#nav button');
  await page.waitForTimeout(1200);

  const shoot = async (name, tab, prep) => {
    await page.click(`#nav button[data-tab="${tab}"]`);
    await page.waitForTimeout(900);
    if (prep) await prep();
    await page.waitForTimeout(1200);
    const png = await page.screenshot();
    const jpeg = await sharp(png).resize({ width: 1440 }).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
    shots.set(name + '.jpg', jpeg);
    console.log('shot ' + name);
  };

  await shoot('overview', 'dash');
  await shoot('sources', 'sources');
  await shoot('browse', 'browse', async () => {
    await page.evaluate(() => document.querySelector('#gridRoot .tile')?.scrollIntoView());
    await page.waitForTimeout(2000);
  });
  await shoot('viewer', 'browse', async () => {
    await page.evaluate(() => openViewer(0));
    await page.waitForTimeout(1500);
  });
  await page.evaluate(() => document.querySelector('#vClose')?.click());
  await shoot('duplicates', 'dup');
  await shoot('runs', 'runs');
  await shoot('settings', 'settings');

  return shots;
}

// 與 smoke.js 一樣，由父程序處理中斷與清理，避免 Playwright 提早結束程序。
async function supervise() {
  let worker, interrupted, shots;
  const stop = signal => {
    if (interrupted) return;
    interrupted = signal;
    process.exitCode = signal === 'SIGINT' ? 130 : 143;
    if (worker?.connected) worker.send('stop', () => {});
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const base = await fsp.mkdtemp('/private/tmp/pb-e2e-');
  try {
    if (interrupted) return;
    worker = fork(__filename, [base], {
      detached: true, serialization: 'advanced', stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: { ...process.env, HOME: base, CFFIXED_USER_HOME: base, TMPDIR: base },
    });
    worker.once('message', result => { shots = result; });
    const [code] = await once(worker, 'exit');
    if (interrupted) return;
    if (code !== 0 || !shots) throw Error('截圖未完成');
  } finally {
    await fsp.rm(base, { recursive: true, force: true, maxRetries: 3 });
  }

  if (interrupted) return;
  const out = path.join(__dirname, '..', 'docs', 'screenshots');
  await fsp.mkdir(out, { recursive: true });
  const stage = await fsp.mkdtemp(path.join(out, '.shots-'));
  try {
    for (const [name, jpeg] of shots) await fsp.writeFile(path.join(stage, name), jpeg);
    if (interrupted) return;
    for (const name of shots.keys()) await fsp.rename(path.join(stage, name), path.join(out, name));
  } finally {
    await fsp.rm(stage, { recursive: true, force: true });
  }
  console.log('screenshots: ' + out);
}

(process.send ? capture(process.argv[2]) : supervise()).catch(error => {
  console.error('FAIL', error.message);
  process.exitCode ||= 1;
});
