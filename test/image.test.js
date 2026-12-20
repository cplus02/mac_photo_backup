'use strict';
// core/image.js：縮圖、dHash、EXIF 取出。測試影像用 sharp 現場產生，不依賴外部檔案。
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');
const { isAvailable, imageInfo, makeThumb, dhash, exifBuffer } = require('../core/image');
const { hamming } = require('../core/duplicates');

const HEX16 = /^[0-9a-f]{16}$/;

function rawImage(width, height, fn) {
  const buf = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const v = Math.max(0, Math.min(255, Math.round(fn(x, y, width, height))));
      const i = (y * width + x) * 3;
      buf[i] = v;
      buf[i + 1] = v;
      buf[i + 2] = v;
    }
  }
  return sharp(buf, { raw: { width, height, channels: 3 } });
}

// A：柔和漸層 + 左上亮塊（模擬一般照片）；B：方向與亮塊位置都不同
const patternA = (x, y, w, h) =>
  40 + 60 * (y / h) + 200 * Math.exp(-(((x - 0.3 * w) ** 2 + (y - 0.3 * h) ** 2) / (2 * (0.18 * w) ** 2)));
const patternB = (x, y, w, h) =>
  40 + 60 * (x / w) + 190 * Math.exp(-(((x - 0.75 * w) ** 2 + (y - 0.7 * h) ** 2) / (2 * (0.16 * w) ** 2)));

async function setup() {
  const dir = await makeTempDir('pb-image-');
  const full = path.join(dir, 'full.jpg');
  const copy = path.join(dir, 'copy.jpg');
  const near = path.join(dir, 'near.jpg');
  const other = path.join(dir, 'other.jpg');

  await rawImage(160, 120, patternA).jpeg({ quality: 92 }).toFile(full);
  await fsp.copyFile(full, copy);
  // 同圖縮小重壓（尺寸差約 5%）
  await rawImage(152, 114, patternA).jpeg({ quality: 45 }).toFile(near);
  await rawImage(160, 120, patternB).jpeg({ quality: 92 }).toFile(other);

  return { dir, full, copy, near, other };
}

test('isAvailable 在裝好 sharp 的環境回 true', async () => {
  assert.equal(await isAvailable(), true);
});

test('imageInfo 讀出尺寸與格式，壞檔回 null', async () => {
  const ctx = await setup();
  try {
    assert.deepEqual(await imageInfo(ctx.full), { width: 160, height: 120, format: 'jpeg' });
    assert.equal(await imageInfo(path.join(ctx.dir, 'no-such.jpg')), null);
    const textPath = path.join(ctx.dir, 'note.txt');
    await fsp.writeFile(textPath, 'not an image');
    assert.equal(await imageInfo(textPath), null);
  } finally {
    await cleanup(ctx.dir);
  }
});

test('makeThumb 產生 jpeg 縮圖（自動建目錄、不留 .tmp）', async () => {
  const ctx = await setup();
  try {
    const out = path.join(ctx.dir, 'cache', 'deep', 'full.jpg');
    const result = await makeThumb(ctx.full, out);
    assert.equal(result.ok, true);
    assert.equal(result.path, out);
    assert.equal(result.error, null);

    const meta = await sharp(out).metadata();
    assert.equal(meta.format, 'jpeg');
    assert.ok(meta.width <= 320 && meta.height <= 320);
    assert.deepEqual(
      { width: meta.width, height: meta.height },
      { width: 160, height: 120 }, // 不放大原圖，160x120 保持原尺寸
    );

    const entries = await fsp.readdir(path.dirname(out));
    assert.deepEqual(entries, ['full.jpg']); // 沒有殘留 .tmp
  } finally {
    await cleanup(ctx.dir);
  }
});

test('makeThumb 依 size 縮放且不放大原圖', async () => {
  const ctx = await setup();
  try {
    const small = path.join(ctx.dir, 'small.jpg');
    const r1 = await makeThumb(ctx.full, small, { size: 64 });
    assert.equal(r1.ok, true);
    let meta = await sharp(small).metadata();
    assert.deepEqual({ width: meta.width, height: meta.height }, { width: 64, height: 48 });
    assert.ok((await fsp.stat(small)).size < (await fsp.stat(ctx.full)).size);

    const tinySrc = path.join(ctx.dir, 'tiny.jpg');
    await rawImage(40, 30, patternA).jpeg().toFile(tinySrc);
    const keep = path.join(ctx.dir, 'keep.jpg');
    const r2 = await makeThumb(tinySrc, keep, { size: 320 });
    assert.equal(r2.ok, true);
    meta = await sharp(keep).metadata();
    assert.deepEqual({ width: meta.width, height: meta.height }, { width: 40, height: 30 });
  } finally {
    await cleanup(ctx.dir);
  }
});

test('makeThumb 對非影像檔回 ok:false 且不留下半檔', async () => {
  const ctx = await setup();
  try {
    const bad = path.join(ctx.dir, 'broken.jpg');
    await fsp.writeFile(bad, Buffer.from('definitely not a jpeg'));
    const out = path.join(ctx.dir, 'out', 'broken.jpg');
    const result = await makeThumb(bad, out);
    assert.equal(result.ok, false);
    assert.equal(result.path, null);
    assert.equal(typeof result.error, 'string');
    assert.ok(result.error.length > 0);
    await assert.rejects(fsp.stat(out));
    await assert.rejects(fsp.stat(`${out}.tmp`));
  } finally {
    await cleanup(ctx.dir);
  }
});

test('dhash 產生 16 碼小寫 hex，且同圖重壓距離 <= 門檻', async () => {
  const ctx = await setup();
  try {
    const hex = await dhash(ctx.full);
    assert.match(hex, HEX16);
    assert.equal(hex, hex.toLowerCase());
    assert.equal(await dhash(ctx.copy), hex); // 位元完全相同 → 同 hash
    assert.equal(hamming(hex, hex), 0);

    const nearDistance = hamming(hex, await dhash(ctx.near));
    assert.ok(nearDistance <= 6, `同圖縮小重壓距離應 <= 6，實得 ${nearDistance}`);

    const otherDistance = hamming(hex, await dhash(ctx.other));
    assert.ok(otherDistance > 6, `不同圖距離應 > 6，實得 ${otherDistance}`);
  } finally {
    await cleanup(ctx.dir);
  }
});

test('dhash 對 PNG 可用，對非影像檔回 null', async () => {
  const ctx = await setup();
  try {
    const png = path.join(ctx.dir, 'pic.png');
    await rawImage(160, 120, patternA).png().toFile(png);
    assert.match(await dhash(png), HEX16);

    const text = path.join(ctx.dir, 'note.txt');
    await fsp.writeFile(text, 'plain text');
    assert.equal(await dhash(text), null);
    assert.equal(await dhash(path.join(ctx.dir, 'missing.jpg')), null);
  } finally {
    await cleanup(ctx.dir);
  }
});

test('exifBuffer 抽出 JPEG 的 EXIF，沒有 EXIF 回 null', async () => {
  const ctx = await setup();
  try {
    const withExif = path.join(ctx.dir, 'exif.jpg');
    await rawImage(160, 120, patternA)
      .withExif({ IFD0: { Make: 'TestMake', Model: 'TestModel' } })
      .jpeg()
      .toFile(withExif);

    const buf = await exifBuffer(withExif);
    assert.ok(Buffer.isBuffer(buf));
    assert.equal(buf.toString('latin1', 0, 4), 'Exif');
    assert.ok(buf.includes(Buffer.from('TestModel', 'latin1')));

    assert.equal(await exifBuffer(ctx.full), null); // 無 EXIF
    assert.equal(await exifBuffer(path.join(ctx.dir, 'missing.jpg')), null);
  } finally {
    await cleanup(ctx.dir);
  }
});
