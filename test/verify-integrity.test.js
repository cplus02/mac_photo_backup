'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');
const fsp = require('node:fs/promises');
const { sha256Text } = require('../core/hash');
const { verifyBackup } = require('../core/verify');

async function fixture(t, count) {
  const root = await makeTempDir('pb-verify-');
  t.after(() => cleanup(root));
  const sha256 = await sha256Text('abc');
  const rows = Array.from({ length: count }, (_, id) => ({ id, dest_path: `${root}/${id}`, size: 3, sha256 }));
  const marked = [];
  const db = { listDone: () => rows, markMissing: id => marked.push(id) };
  return { root, rows, marked, run: opts => verifyBackup({ db, root, ...opts }) };
}

test('完整模式辨識同大小損壞，缺基準不改索引', async t => {
  const { rows, marked, run } = await fixture(t, 4);
  rows[1].sha256 = null;
  await Promise.all(['bad', 'bad', 'abc'].map((data, i) => fsp.writeFile(rows[i].dest_path, data)));
  await run();
  assert.deepEqual(marked, [3]);
  marked.length = 0;
  const r = await run({ mode: 'full' });
  assert.deepEqual(marked.sort(), [0, 3]);
  assert.deepEqual([r.hashMismatch, r.noBaseline, r.missingFiles], [1, 1, 1]);
});

test('無權限、未知錯誤不改索引，EIO 停止後續驗證', async t => {
  const { root, marked, run } = await fixture(t, 100);
  const stat = fsp.stat;
  const errors = ['EACCES', 'ELOOP', 'EIO'];
  t.mock.method(fsp, 'stat', async file => {
    if (file === root) return stat(file);
    throw Object.assign(new Error(), { code: errors.shift() || 'EIO' });
  });
  const r = await run({ concurrency: 1 });
  assert.equal(marked.length, 0);
  assert.deepEqual([r.permissionDenied, r.unknown, r.offline, r.checked], [1, 1, true, 3]);
});

test('驗證期間根目錄消失，大量 ENOENT 不可改待備份', async t => {
  const { root, rows, marked, run } = await fixture(t, 200);
  await fsp.writeFile(rows[0].dest_path, 'abc');
  const stat = fsp.stat;
  t.mock.method(fsp, 'stat', async file => {
    if (file === rows[1].dest_path) await cleanup(root);
    return stat(file);
  });
  const r = await run({ concurrency: 1 });
  assert.equal(marked.length, 0);
  assert.ok(r.offline && r.checked < 200);
});

test('完整模式可在讀檔中途取消', async t => {
  const { rows, marked, run } = await fixture(t, 1);
  await fsp.writeFile(rows[0].dest_path, 'bad');
  const controller = new AbortController();
  const open = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (...args) => {
    const stream = open(...args);
    stream.once('data', () => controller.abort());
    return stream;
  });
  const r = await run({ mode: 'full', signal: controller.signal });
  assert.ok(r.aborted);
  assert.deepEqual(marked, []);
});
