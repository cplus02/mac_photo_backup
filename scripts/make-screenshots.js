'use strict';
// 產生示範素材（自繪漸層／幾何圖形，不使用任何私人照片或 Apple 素材），並拍下各頁截圖。
const { _electron: electron } = require('playwright');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { buildJpeg } = require('../test/helpers/fixture');

const OUT = path.join(__dirname, '..', 'docs', 'screenshots');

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

(async () => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'pb-shots-'));
  const src = path.join(base, 'DCIM');
  const dest = path.join(base, 'BACKUP');
  const ud = path.join(base, 'ud');
  await fsp.mkdir(src, { recursive: true });
  await fsp.mkdir(dest, { recursive: true });
  await fsp.mkdir(OUT, { recursive: true });

  for (let i = 0; i < 28; i += 1) {
    const name = 'IMG_' + String(1000 + i) + '.JPG';
    await fsp.writeFile(path.join(src, name), await makeArt(i));
  }
  // 兩張完全相同的副本（測重複）
  await fsp.copyFile(path.join(src, 'IMG_1003.JPG'), path.join(src, 'IMG_1003-複本.JPG'));

  const app = await electron.launch({
    args: ['.'],
    cwd: path.join(__dirname, '..'),
    env: Object.assign({}, process.env, { PHOTO_BACKUP_USER_DATA: ud }),
  });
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
    await page.screenshot({ path: path.join(OUT, name + '.png') });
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

  await app.close();
  await fsp.rm(base, { recursive: true, force: true });

  // 縮成 1440 寬 JPEG，控制 repo 大小
  for (const name of await fsp.readdir(OUT)) {
    if (!name.endsWith('.png')) continue;
    const src = path.join(OUT, name);
    const out = path.join(OUT, name.replace(/\.png$/, '.jpg'));
    await sharp(src).resize({ width: 1440 }).jpeg({ quality: 88, mozjpeg: true }).toFile(out);
    await fsp.rm(src);
  }
  const files = (await fsp.readdir(OUT)).map((f) => f + ' ' + Math.round(fs.statSync(path.join(OUT, f)).size / 1024) + 'KB');
  console.log('files: ' + files.join(', '));
})().catch((e) => { console.error('FAIL', e && e.message); process.exit(1); });
