'use strict';
// core/duplicates.js：SHA-256 完全重複 + dHash 近似重複。測試影像用 sharp 現場產生。
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');
const { detectDuplicates, hamming } = require('../core/duplicates');
const { sha256File } = require('../core/hash');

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

const patternA = (x, y, w, h) =>
  40 + 60 * (y / h) + 200 * Math.exp(-(((x - 0.3 * w) ** 2 + (y - 0.3 * h) ** 2) / (2 * (0.18 * w) ** 2)));
const patternB = (x, y, w, h) =>
  40 + 60 * (x / w) + 190 * Math.exp(-(((x - 0.75 * w) ** 2 + (y - 0.7 * h) ** 2) / (2 * (0.16 * w) ** 2)));

/**
 * 1=原圖 2=位元相同副本 3=同圖縮小重壓（近似） 4=完全不同的圖 5=同圖但尺寸差七成 6=檔案不存在
 */
async function setup() {
  const dir = await makeTempDir('pb-dup-');
  const p = (name) => path.join(dir, name);
  await rawImage(160, 120, patternA).jpeg({ quality: 92 }).toFile(p('orig.jpg'));
  await fsp.copyFile(p('orig.jpg'), p('copy.jpg'));
  await rawImage(152, 114, patternA).jpeg({ quality: 45 }).toFile(p('near.jpg'));
  await rawImage(160, 120, patternB).jpeg({ quality: 92 }).toFile(p('different.jpg'));
  await rawImage(48, 36, patternA).jpeg({ quality: 92 }).toFile(p('tiny.jpg'));

  const assets = [
    { id: 1, source_path: p('orig.jpg'), filename: 'orig.jpg', width: 160, height: 120, sha256: null, phash: null },
    { id: 2, source_path: p('copy.jpg'), filename: 'copy.jpg', width: 160, height: 120, sha256: null, phash: null },
    { id: 3, source_path: p('near.jpg'), filename: 'near.jpg', width: 152, height: 114, sha256: null, phash: null },
    { id: 4, source_path: p('different.jpg'), filename: 'different.jpg', width: 160, height: 120, sha256: null, phash: null },
    { id: 5, source_path: p('tiny.jpg'), filename: 'tiny.jpg', width: 48, height: 36, sha256: null, phash: null },
    { id: 6, source_path: p('missing.jpg'), filename: 'missing.jpg', width: null, height: null, sha256: null, phash: null },
  ];
  return { dir, assets };
}

const idsOf = (group) => group.ids;
const inAnyGroup = (groups, id) => groups.some((g) => g.ids.includes(id));

test('Photos 從備份補算，缺檔即使有舊 hash 也不入組，尺寸取自實體檔', async (t) => {
  const { dir, assets } = await setup();
  t.after(() => cleanup(dir));
  const photo = (a) => ({ id: a.id, source_path: `photos://${a.id}`, dest_path: a.source_path });
  const sha256 = await sha256File(assets[0].source_path);
  const seen = [];
  const result = await detectDuplicates([
    { ...photo(assets[5]), sha256, phash2: 'a'.repeat(16) },
    assets[0], photo(assets[1]), photo(assets[2]), photo(assets[4]),
    { id: 7, source_path: 'photos://7', sha256 },
  ], { threshold: 6, onHash: (entry) => seen.push(entry) });
  assert.deepEqual(result.groups.map(idsOf), [[1, 2, 3]]);
  assert.equal(result.skipped, 2);
  assert.equal(result.cancelled, false);
  assert.ok(seen.some((e) => e.id === 2 && e.sha256 === sha256));
  assert.ok(seen.some((e) => e.id === 3 && e.phash2));
  assert.equal(result.groups[0].files[1].source_path, 'photos://2');
});

test('大量快取候選比較中可接收非同步取消，標記結果不可覆蓋完整群組', async () => {
  const assets = Array.from({ length: 150 }, (_, id) => ({
    id, sha256: String(id), phash2: 'a'.repeat(16), width: 100, height: 100,
  }));
  const controller = new AbortController();
  const result = await detectDuplicates(assets, {
    signal: controller.signal,
    onProgress: ({ phase, done }) => {
      if (phase === 'phash' && done === assets.length) setImmediate(() => controller.abort());
    },
  });
  assert.equal(result.cancelled, true);
});

test('缺檔後的相似組保留最大距離，含已連通成員之間的邊', async () => {
  const assets = ['0', '1', '6'].map((digit, id) => ({
    id, sha256: String(id), phash2: digit.padStart(16, '0'), width: 100, height: 100,
  }));
  const result = await detectDuplicates([{ id: 9, source_path: 'photos://9' }, ...assets]);
  assert.equal(result.groups[0].distance, 3);
});

test('hamming 計算 64-bit hex 距離', () => {
  assert.equal(hamming('0000000000000000', '0000000000000000'), 0);
  assert.equal(hamming('0000000000000000', '0000000000000001'), 1);
  assert.equal(hamming('fffffffffffffffe', 'ffffffffffffffff'), 1);
  assert.equal(hamming('0000000000000000', 'ffffffffffffffff'), 64);
  assert.equal(hamming('0f0f0f0f0f0f0f0f', 'f0f0f0f0f0f0f0f0'), 64);
  assert.equal(hamming('ABCDEF0123456789', 'abcdef0123456789'), 0); // hex 不分大小寫
  assert.equal(hamming(null, '0000000000000000'), Infinity);
  assert.equal(hamming('0000000000000000', 'zzzzzzzzzzzzzzzz'), Infinity);
});

test('偵測完全重複與近似重複，尺寸差距過大不誤判', async () => {
  const ctx = await setup();
  try {
    const result = await detectDuplicates(ctx.assets, { threshold: 6 });
    const exact = result.groups.filter((g) => g.kind === 'exact');
    const similar = result.groups.filter((g) => g.kind === 'similar');

    // 位元相同的副本 + 縮小重壓版會串成同一個「重複組」（內容不完全相同 → similar）
    assert.equal(exact.length, 0);
    assert.equal(similar.length, 1);
    assert.deepEqual(idsOf(similar[0]).slice().sort((a, b) => a - b), [1, 2, 3]);
    assert.equal(typeof similar[0].distance, 'number');
    assert.ok(similar[0].distance <= 6);
    assert.equal(similar[0].files.length, 3);

    // 完全不同的圖、尺寸差七成的同圖都不得入組
    assert.equal(inAnyGroup(result.groups, 4), false);
    assert.equal(inAnyGroup(result.groups, 5), false);

    // 不存在的檔案跳過並計數
    assert.equal(result.scanned, 6);
    assert.equal(result.skipped, 1);
  } finally {
    await cleanup(ctx.dir);
  }
});

test('threshold 收緊後不再合併近似重複', async () => {
  const ctx = await setup();
  try {
    const result = await detectDuplicates(ctx.assets, { threshold: 0 });
    const similar = result.groups.filter((g) => g.kind === 'similar');
    const exact = result.groups.filter((g) => g.kind === 'exact');
    assert.equal(similar.length, 0); // 重壓版距離 > 0，門檻 0 就分開
    assert.equal(exact.length, 1);
    assert.deepEqual(idsOf(exact[0]), [1, 2]);
  } finally {
    await cleanup(ctx.dir);
  }
});

test('已有 sha256 / phash 時不重複讀檔', async () => {
  const same = 'a'.repeat(64);
  const assets = [
    { id: 11, source_path: '/nowhere/a.jpg', sha256: same, phash: 'c0c0c0c0c0c0c0c0', width: 100, height: 100 },
    { id: 12, source_path: '/nowhere/b.jpg', sha256: same, phash: 'c0c0c0c0c0c0c0c0', width: 100, height: 100 },
  ];
  const result = await detectDuplicates(assets, { threshold: 6 });
  assert.equal(result.skipped, 0);
  const exact = result.groups.filter((g) => g.kind === 'exact');
  assert.equal(exact.length, 1);
  assert.deepEqual(idsOf(exact[0]), [11, 12]);
});

test('onProgress 回報 hash / phash 兩階段', async () => {
  const ctx = await setup();
  try {
    const events = [];
    await detectDuplicates(ctx.assets, { onProgress: (e) => events.push(e) });
    const phases = [...new Set(events.map((e) => e.phase))];
    assert.deepEqual(phases, ['hash', 'phash', 'compare']);
    for (const event of events) {
      assert.equal(event.total, 6);
      assert.ok(event.done >= 0 && event.done <= event.total);
    }
    const hashPhase = events.filter((e) => e.phase === 'hash');
    const phashPhase = events.filter((e) => e.phase === 'phash');
    assert.deepEqual(hashPhase.at(-1), { done: 6, total: 6, phase: 'hash' });
    assert.deepEqual(phashPhase.at(-1), { done: 6, total: 6, phase: 'phash' });
  } finally {
    await cleanup(ctx.dir);
  }
});

test('signal 中止時提早結束並回傳目前結果', async () => {
  const ctx = await setup();
  try {
    const pre = new AbortController();
    pre.abort();
    const early = await detectDuplicates(ctx.assets, { signal: pre.signal });
    assert.deepEqual(early.groups, []);
    assert.equal(early.scanned, 0);

    const controller = new AbortController();
    const partial = await detectDuplicates(ctx.assets, {
      signal: controller.signal,
      onProgress: (event) => {
        if (event.phase === 'hash' && event.done >= 2) controller.abort();
      },
    });
    assert.equal(partial.scanned, 2); // 只處理前兩張就中止
    const exact = partial.groups.filter((g) => g.kind === 'exact');
    assert.equal(exact.length, 1);
    assert.deepEqual(idsOf(exact[0]), [1, 2]);
    assert.equal(partial.groups.some((g) => g.kind === 'similar'), false);
  } finally {
    await cleanup(ctx.dir);
  }
});

test('sha256File 自行補算：完全相同者會被歸到同一組', async () => {
  const ctx = await setup();
  try {
    const result = await detectDuplicates(ctx.assets, { threshold: 6 });
    const group = result.groups.find((g) => g.ids.includes(1) && g.ids.includes(2));
    assert.ok(group, '1 與 2 應在同一組');
    const expected = await sha256File(ctx.assets[0].source_path);
    assert.equal(await sha256File(ctx.assets[1].source_path), expected);
    assert.deepEqual(group.ids.slice().sort((a, b) => a - b), [1, 2, 3]);
  } finally {
    await cleanup(ctx.dir);
  }
});

test('detectDuplicates：每算完一張就透過 onHash 回寫（可續跑）', async () => {
  const ctx = await setup();
  try {
    const seen = [];
    await detectDuplicates(ctx.assets, {
      threshold: 10,
      onHash: (entry) => seen.push(entry),
    });
    const ids = new Set(seen.map((e) => e.id));
    assert.ok(ids.has(1), '應回寫 id 1');
    assert.ok(seen.some((e) => e.sha256), '應包含 sha256');
    assert.ok(seen.some((e) => e.phash2), '應包含 phash2');
  } finally {
    await cleanup(ctx.dir);
  }
});
