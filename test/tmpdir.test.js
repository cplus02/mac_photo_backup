'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');

test('暫存目錄：最後一次清理後解除監聽，重複清理不碰同名新目錄', async t => {
  const listeners = () => ['exit', 'SIGINT', 'SIGTERM'].map(s => process.listeners(s));
  const before = listeners();
  const dir = await makeTempDir();
  await cleanup(dir);
  assert.deepEqual(listeners(), before);
  fs.mkdirSync(dir);
  t.after(() => fs.rmdirSync(dir));
  await cleanup(dir);
  assert.ok(fs.existsSync(dir));
});

for (const kind of ['目錄', '符號連結']) {
  test(`暫存目錄：首次清理保留替換的${kind}與內容`, async t => {
    const dir = await makeTempDir();
    const moved = `${dir}-moved`;
    fs.renameSync(dir, moved);
    t.after(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(moved, { recursive: true, force: true });
    });
    if (kind === '目錄') fs.mkdirSync(dir);
    else fs.symlinkSync(moved, dir);
    fs.writeFileSync(`${dir}/keep`, 'keep');
    cleanup(dir);
    assert.equal(fs.readFileSync(`${dir}/keep`, 'utf8'), 'keep');
  });
}

test('暫存目錄：拒絕離開暫存根目錄的前綴，保留模擬跨裝置掛載點', async t => {
  await assert.rejects(makeTempDir('../outside-'), /Invalid temp directory prefix/);
  const dir = await makeTempDir();
  t.after(() => fs.rmdirSync(dir));
  const stat = fs.statSync;
  const mock = t.mock.method(fs, 'statSync', (...args) => {
    const parent = stat(...args);
    return { dev: parent.dev + 1n };
  });
  cleanup(dir);
  mock.mock.restore();
  assert.ok(fs.existsSync(dir));
});

test('暫存目錄：準備失敗、斷言失敗與中斷只清理子行程自建目錄', async t => {
  const root = await makeTempDir();
  t.after(() => cleanup(root));
  fs.mkdirSync(`${root}/pb-photos-keep`);
  for (const mode of ['setup', 'assert', 'SIGINT', 'SIGTERM']) {
    const result = spawnSync(process.execPath, ['-e', `
      const { makeTempDir } = require('./helpers/tmpdir');
      (async () => {
        await makeTempDir('pb-photos-');
        await makeTempDir('pb-mig-');
        const mode = process.argv[1];
        if (mode === 'setup') throw Error('setup failed');
        if (mode === 'assert') require('node:assert').fail('assert failed');
        setInterval(() => {}, 1000);
        process.kill(process.pid, mode);
      })();
    `, mode], { cwd: __dirname, env: { ...process.env, TMPDIR: root, NODE_DISABLE_COMPILE_CACHE: '1' }, timeout: 5000, encoding: 'utf8' });
    assert.ifError(result.error);
    if (mode.startsWith('SIG')) assert.equal(result.signal, mode);
    else {
      assert.equal(result.status, 1);
      assert.match(result.stderr, new RegExp(`${mode} failed`));
    }
    assert.deepEqual(fs.readdirSync(root), ['pb-photos-keep']);
  }
});
