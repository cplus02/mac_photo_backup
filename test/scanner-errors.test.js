'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { scanWithMeta } = require('../core/scanner');
const { rebuildFromTarget } = require('../core/rebuild');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');

async function fixture(t) {
  const root = await makeTempDir('pb-errors-');
  t.after(() => cleanup(root));
  await fsp.writeFile(path.join(root, 'ok.png'), 'test');
  const rows = [], errors = [];
  const db = { upsertSource: () => ({ id: 1 }), upsertAsset: row => rows.push(row) };
  return { root, db, rows, errors, onError: e => errors.push(e) };
}

test('不存在的根目錄通知後拋出原錯誤', async t => {
  const { root, errors, onError } = await fixture(t);
  const missing = path.join(root, 'missing');
  await assert.rejects(scanWithMeta(missing, { onError }), { code: 'ENOENT' });
  assert.equal(errors[0].path, missing);
  assert.equal(errors[0].fatal, true);
});

test('子目錄與 stat 失敗通知並累計，仍保留可讀檔案', async t => {
  const opts = await fixture(t);
  const dir = path.join(opts.root, 'blocked');
  const file = path.join(opts.root, 'bad.png');
  await fsp.mkdir(dir);
  await fsp.writeFile(file, 'test');
  for (const [op, target] of [['readdir', dir], ['stat', file]]) {
    const original = fsp[op];
    t.mock.method(fsp, op, async (p, ...args) => {
      if (p === target) throw Object.assign(new Error('blocked'), { code: 'EACCES' });
      return original(p, ...args);
    });
  }
  const res = await rebuildFromTarget({ ...opts, computeHash: false });
  assert.equal(res.done, 1);
  assert.equal(res.scanFailed, 2);
  assert.equal(res.failed, 2);
  assert.deepEqual(opts.errors.map(e => e.operation).sort(), ['readdir', 'stat']);
});

test('hash 讀取失敗不登記已備份', async t => {
  const opts = await fixture(t);
  const res = await rebuildFromTarget({ ...opts, hashFn: async () => { throw new Error('read'); } });
  assert.equal(opts.rows.length, 0);
  assert.equal(res.done, 0);
  assert.equal(res.failed, 1);
  assert.equal(opts.errors[0].operation, 'hash');
});

test('掃描前取消不建立來源，hash 中取消不寫入資產', async t => {
  const opts = await fixture(t);
  const c = new AbortController();
  const res = await rebuildFromTarget({ ...opts, signal: c.signal, hashFn: async () => { c.abort(); return 'hash'; } });
  assert.equal(opts.rows.length, 0);
  assert.equal(res.aborted, true);
  const early = await rebuildFromTarget({ ...opts, signal: c.signal, db: {} });
  assert.equal(early.sourceId, null);
  assert.equal(early.aborted, true);
});
