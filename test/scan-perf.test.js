'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { scanWithMeta } = require('../core/scanner');
const { buildJpeg } = require('./helpers/fixture');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');

test('同版本重用完整 EXIF，重新判斷 Live、標籤；變更版本、來源與失敗讀取需重讀', async t => {
  const root = await makeTempDir('pb-meta-');
  t.after(() => cleanup(root));
  const file = path.join(root, 'a.jpg');
  const jpeg = buildJpeg({ dateTimeOriginal: 'Synthetic Lens', width: 500, height: 300 });
  // 將 fixture 的 DateTimeOriginal ASCII tag 改成 LensModel。
  jpeg.writeUInt16LE(0xa434, jpeg.indexOf(Buffer.from([3, 0x90])));
  await fsp.writeFile(file, jpeg);
  const open = t.mock.method(fs, 'openSync');
  const opts = { db: {}, sourceId: 1 };
  const scan = async () => (await scanWithMeta(root, opts)).find(a => a.path === file);
  const reads = () => open.mock.calls.filter(c => c.arguments[0] === file).length;
  const first = await scan();
  assert.equal(first.lens, 'Synthetic Lens');
  assert.deepEqual(await scan(), first);
  await fsp.writeFile(path.join(root, 'a.mov'), 'live');
  opts.sourceLabel = 'new';
  assert.deepEqual(await scan(), { ...first, kind: 'live', sourceLabel: 'new' });
  assert.equal(reads(), 1);
  await fsp.utimes(file, 12345, 12345);
  await scan();
  assert.equal(reads(), 2);
  opts.sourceId++;
  await scan();
  assert.equal(reads(), 3);
  await fsp.writeFile(file, 'broken');
  assert.equal((await scan()).lens, null);
  await scan();
  assert.equal(reads(), 5);
});

test('資料夾 Live Photo 辨識大寫副檔名，配對影片保留原生播放器', async t => {
  const root = await makeTempDir('pb-live-');
  t.after(() => cleanup(root));
  for (const name of ['IMG_1.HEIC', 'img_1.mov', 'IMG_1.dng']) await fsp.writeFile(path.join(root, name), 'fixture');
  const files = await scanWithMeta(root);
  assert.deepEqual(Object.fromEntries(files.map(item => [item.filename, item.kind])), {
    'IMG_1.HEIC': 'live', 'img_1.mov': 'video', 'IMG_1.dng': 'raw',
  });
});

test('描述階段會讓出事件迴圈，取消後停止', async t => {
  const controller = new AbortController();
  t.mock.method(fsp, 'readdir', async () => Array.from({ length: 500 }, (_, i) => ({
    name: `${i}.png`, isDirectory: () => false, isFile: () => true,
  })));
  t.mock.method(fsp, 'stat', async () => ({ size: 1, mtimeMs: 12345 }));
  const assets = await scanWithMeta('/synthetic', {
    signal: controller.signal,
    onProgress: p => { if (p.described === 1) setImmediate(() => controller.abort()); },
  });
  assert.ok(assets.length > 0 && assets.length <= 256);
});
