'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');
const { ensureBackupDir, checkBackupDir } = require('../core/backup-path');

async function fixture(t) {
  const base = await makeTempDir('pb-path-');
  const root = path.join(base, 'root');
  await fsp.mkdir(root);
  t.after(() => cleanup(base));
  return { base, root };
}

const quiet = async () => {};

test('越界路徑拒絕且不建立、不核對身分', async t => {
  const { base, root } = await fixture(t);
  const targets = [
    path.join(base, 'outside'),
    path.join(root, '..', 'outside'),
    `${root}-extra`,
    path.join(root, 'sub', '..', '..', 'outside'),
  ];
  for (const fn of [ensureBackupDir, checkBackupDir]) {
    for (const target of targets) {
      let checks = 0;
      await assert.rejects(fn(root, target, async () => { checks += 1; }), { message: 'outside_backup_root' });
      assert.equal(checks, 0);
      assert.equal(fs.existsSync(target), false);
    }
  }
});

test('根目錄本身通過，前綴碰撞仍越界', async t => {
  const { root } = await fixture(t);
  let checks = 0;
  assert.equal(await ensureBackupDir(root, root, async () => { checks += 1; }), undefined);
  assert.equal(await checkBackupDir(root, `${root}${path.sep}`, async () => { checks += 1; }), undefined);
  assert.equal(checks, 2);
  await assert.rejects(ensureBackupDir(root, `${root}-extra`, async () => { checks += 1; }), { message: 'outside_backup_root' });
  assert.equal(checks, 2);
  assert.equal(fs.existsSync(`${root}-extra`), false);
});

test('符號連結拒絕且不跟隨建立', async t => {
  const { base, root } = await fixture(t);
  const outside = path.join(base, 'outside');
  const real = path.join(base, 'real');
  await fsp.mkdir(outside);
  await fsp.mkdir(real);
  await fsp.symlink(outside, path.join(root, 'link'));
  const linkedRoot = path.join(base, 'linked-root');
  await fsp.symlink(real, linkedRoot);
  for (const fn of [ensureBackupDir, checkBackupDir]) {
    await assert.rejects(fn(root, path.join(root, 'link'), quiet), { message: 'symlink' });
    await assert.rejects(fn(root, path.join(root, 'link', 'child'), quiet), { message: 'symlink' });
    await assert.rejects(fn(linkedRoot, path.join(linkedRoot, 'child'), quiet), { message: 'symlink' });
  }
  assert.equal(fs.existsSync(path.join(outside, 'child')), false);
  assert.equal(fs.existsSync(path.join(real, 'child')), false);
});

test('路徑上的一般檔拒絕', async t => {
  const { root } = await fixture(t);
  await fsp.writeFile(path.join(root, 'file'), 'x');
  for (const fn of [ensureBackupDir, checkBackupDir]) {
    await assert.rejects(fn(root, path.join(root, 'file'), quiet), { message: 'not_directory' });
    await assert.rejects(fn(root, path.join(root, 'file', 'child'), quiet), { message: 'not_directory' });
  }
  assert.equal(fs.existsSync(path.join(root, 'file', 'child')), false);
});

test('根目錄消失時不重建，身分失敗優先', async t => {
  const { root } = await fixture(t);
  const child = path.join(root, 'photo_backup', '2024');
  await fsp.rm(root, { recursive: true });
  await assert.rejects(ensureBackupDir(root, child, async () => { throw new Error('volume_gone'); }), { message: 'volume_gone' });
  await assert.rejects(checkBackupDir(root, child, async () => { throw new Error('volume_gone'); }), { message: 'volume_gone' });
  assert.equal(fs.existsSync(root), false);
  await assert.rejects(ensureBackupDir(root, child, quiet), { message: 'missing_directory' });
  await assert.rejects(checkBackupDir(root, root, quiet), { message: 'missing_directory' });
  assert.equal(fs.existsSync(root), false);
  assert.equal(fs.existsSync(path.dirname(child)), false);
});

test('check 缺目錄拒絕且不呼叫 mkdir', async t => {
  const { root } = await fixture(t);
  const dest = path.join(root, '2024');
  const mkdir = fsp.mkdir;
  let called = 0;
  t.mock.method(fsp, 'mkdir', async (...args) => {
    called += 1;
    return mkdir.apply(fsp, args);
  });
  await assert.rejects(checkBackupDir(root, dest, quiet), { message: 'missing_directory' });
  assert.equal(called, 0);
  assert.equal(fs.existsSync(dest), false);
});

test('建立前與結束都核對身分，且只單層 mkdir', async t => {
  const { root } = await fixture(t);
  const dest = path.join(root, '2024', '2024-01-02');
  const seen = [];
  const mkdir = fsp.mkdir;
  t.mock.method(fsp, 'mkdir', async (dir, opts) => {
    assert.notEqual(opts?.recursive, true);
    assert.equal(fs.existsSync(path.dirname(dir)), true);
    return mkdir.call(fsp, dir);
  });
  const result = await ensureBackupDir(root, dest, async () => { seen.push(fs.existsSync(dest)); });
  assert.equal(result, undefined);
  assert.deepEqual(seen, [false, false, true]);
  assert.equal(fs.lstatSync(dest).isDirectory(), true);
  assert.equal(fs.lstatSync(dest).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(dest).dev, fs.lstatSync(root).dev);
  const again = [];
  await ensureBackupDir(root, dest, async () => { again.push(fs.existsSync(dest)); });
  assert.deepEqual(again, [true]);
});

test('身分在建立前失敗則一層都不建', async t => {
  const { root } = await fixture(t);
  const year = path.join(root, '2024');
  await assert.rejects(ensureBackupDir(root, path.join(year, '01'), async () => {
    assert.equal(fs.existsSync(year), false);
    throw new Error('volume_gone');
  }), { message: 'volume_gone' });
  assert.equal(fs.existsSync(year), false);
});

test('中途身分失敗不再往下建', async t => {
  const { root } = await fixture(t);
  const year = path.join(root, '2024');
  const dest = path.join(year, '01');
  let n = 0;
  await assert.rejects(ensureBackupDir(root, dest, async () => {
    n += 1;
    if (n === 2) throw new Error('volume_gone');
  }), { message: 'volume_gone' });
  assert.equal(fs.existsSync(year), true);
  assert.equal(fs.existsSync(dest), false);
  assert.equal(fs.lstatSync(year).isSymbolicLink(), false);
});

test('跨裝置目錄拒絕且不往下建立', async t => {
  const { root } = await fixture(t);
  const mnt = path.join(root, 'mnt');
  await fsp.mkdir(mnt);
  const real = fsp.lstat.bind(fsp);
  t.mock.method(fsp, 'lstat', async target => {
    const st = await real(target);
    if (target !== mnt) return st;
    const bump = typeof st.dev === 'bigint' ? 1n : 1;
    return new Proxy(st, {
      get(obj, prop, receiver) {
        if (prop === 'dev') return obj.dev + bump;
        const value = Reflect.get(obj, prop, receiver);
        return typeof value === 'function' ? value.bind(obj) : value;
      },
    });
  });
  for (const fn of [ensureBackupDir, checkBackupDir]) {
    await assert.rejects(fn(root, mnt, quiet), { message: 'cross_device' });
    await assert.rejects(fn(root, path.join(mnt, 'child'), quiet), { message: 'cross_device' });
  }
  assert.equal(fs.existsSync(path.join(mnt, 'child')), false);
});
