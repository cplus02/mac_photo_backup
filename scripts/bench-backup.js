'use strict';
// node scripts/bench-backup.js [小檔數 1..128]；--soak 使用暫存 SQLite，見 docs/VALIDATION.md。
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { openIndex } = require('../core/indexdb');
const { runBackup } = require('../core/backup');
const { scanWithMeta } = require('../core/scanner');
const { buildJpeg } = require('../test/helpers/fixture');

const { verifyBackup } = require('../core/verify');
const { setTimeout: sleep } = require('node:timers/promises');
const soak = process.argv[2] === '--soak';
const count = Number(process.argv[soak ? 4 : 2] ?? 32);
assert.ok(Number.isInteger(count) && count >= 1 && count <= 128, '小檔數須為 1..128');
const rows = 100000;

async function measure(stage, fn) {
  const start = performance.now();
  let last = start, maxLag = 0;
  function tick() {
    const now = performance.now();
    maxLag = Math.max(maxLag, now - last - 5);
    last = now;
  }
  const timer = setInterval(tick, 5);
  try {
    const result = await fn();
    tick(); // 同步工作結束前，timer 可能一次也沒跑到。
    console.log(JSON.stringify({ stage, ...result, ms: +(last - start).toFixed(2),
      maxLagMs: +maxLag.toFixed(2), rssMiB: +(process.memoryUsage().rss / 2 ** 20).toFixed(1) }));
  } finally { clearInterval(timer); }
}

async function cycle() {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'pb-soak-'));
  const src = path.join(base, 'src'), root = path.join(base, 'dest');
  const offline = path.join(base, 'offline'), index = path.join(base, 'index.db');
  let db;
  try {
    db = openIndex(index);
    await fsp.mkdir(src);
    await fsp.mkdir(root);
    const source = db.upsertSource({ kind: 'folder', path: src, label: 'soak' });
    for (let i = 0; i < count; i++) {
      await fsp.writeFile(path.join(src, `${i}.jpg`), buildJpeg({ model: `Camera-${i}` }, { padding: 4096 }));
    }
    const scan = async () => {
      const assets = await scanWithMeta(src, { db, sourceId: source.id });
      assert.equal(assets.length, count);
      return assets;
    };
    const backup = async opts => runBackup({ db, source, root, assets: await scan(), onlyPending: true, ...opts });
    const cut = Math.floor(count / 2);
    // 合成資料只有一個來源、一個目標，每張圖只會有一個版本和一份副本。
    async function audit(stage, done, runCount, physicalRoot = root) {
      const sql = db.db;
      assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), [], stage);
      const runs = db.listRuns(runCount + 1);
      assert.equal(runs.length, runCount, stage);
      assert.ok(runs.every(r => r.finished_at && r.source_id === source.id), `${stage}: unfinished/orphan run`);
      assert.equal(sql.prepare('SELECT count(*) n FROM assets').get().n, done, stage);
      assert.equal(sql.prepare('SELECT count(*) n FROM asset_copies').get().n, done, stage);
      const copies = sql.prepare(`SELECT a.source_path, a.dest_path FROM assets a
        JOIN asset_copies c ON c.asset_id=a.id AND c.source_version=a.source_version
        JOIN active_target t ON t.root=c.root AND t.uuid=c.uuid
        WHERE a.source_id=? AND t.root=? AND a.dest_path=c.dest_path
          AND a.backup_status='done' AND c.backup_status='done'`).all(source.id, root);
      assert.equal(copies.length, done, `${stage}: orphan asset/copy`);
      const files = await fsp.readdir(base, { recursive: true, withFileTypes: true });
      assert.ok(!files.some(f => /\.part(?:-|$)/.test(f.name)), `${stage}: leftover .part`);
      const sources = new Set(Array.from({ length: count }, (_, i) => path.join(src, `${i}.jpg`)));
      const expected = [...sources];
      for (const copy of copies) {
        assert.ok(sources.has(copy.source_path), stage);
        assert.ok(path.resolve(copy.dest_path).startsWith(root + path.sep), stage);
        expected.push(path.join(physicalRoot, path.relative(root, copy.dest_path)));
      }
      const actual = files.filter(f => !f.isDirectory() &&
        !(f.parentPath === base && /^index\.db(?:-wal|-shm|-journal)?$/.test(f.name)));
      assert.ok(actual.every(f => f.isFile()), stage);
      assert.deepEqual(actual.map(f => path.join(f.parentPath, f.name)).sort(), expected.sort(), stage);
    }
    const controller = new AbortController();
    const first = await backup({ signal: controller.signal, onEvent(event) {
      if (event.copied === cut) controller.abort();
    } });
    assert.deepEqual([first.interrupted, first.total, first.copied, first.failed], [true, count, cut, 0]);
    await audit('interrupted', cut, 1);
    db.close();
    db = null;
    await fsp.rename(root, offline);
    db = openIndex(index);
    assert.equal(db.listRuns()[0].note, 'interrupted');
    const absent = await verifyBackup({ db, root });
    assert.deepEqual([absent.offline, absent.total, absent.checked, absent.missing], [true, cut, 0, 0]);
    await audit('offline', cut, 1, offline);
    await fsp.rename(offline, root);
    for (const pending of [count - cut, 0]) {
      const result = await backup();
      assert.deepEqual([result.interrupted, result.total, result.copied, result.failed], [false, pending, pending, 0]);
      const runs = pending ? 2 : 3;
      await audit(pending ? 'resumed' : 'repeat', count, runs);
      const check = await verifyBackup({ db, root, mode: 'full' });
      assert.deepEqual([check.total, check.checked, check.skipped, check.missing, check.noBaseline,
        check.unknown, check.permissionDenied, check.offline, check.aborted], [count, count, 0, 0, 0, 0, 0, false, false]);
      await audit('verified', count, runs);
    }
    return { count, interruptedAfter: cut, resumed: count - cut, verified: count, repeatCopied: 0 };
  } finally {
    try { db?.close(); } finally { await fsp.rm(base, { recursive: true, force: true }); }
    await assert.rejects(fsp.stat(base), { code: 'ENOENT' });
  }
}

async function runSoak() {
  const seconds = Number(process.argv[3] ?? 10);
  const rssLimit = Number(process.argv[5] ?? 512);
  assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 86400, '秒數須為 1..86400');
  assert.ok(count >= 2 && process.argv.length <= 6, '--soak [秒數] [檔數 2..128] [RSS 上限 MiB]');
  assert.ok(Number.isSafeInteger(rssLimit) && rssLimit > 0, 'RSS 上限須為正整數');
  const deadline = performance.now() + seconds * 1000;
  let rounds = 0;
  do {
    const start = performance.now();
    await measure('soak', async () => {
      const result = await cycle();
      const peakMiB = process.resourceUsage().maxRSS / 1024;
      assert.ok(peakMiB <= rssLimit, `RSS 峰值 ${peakMiB} MiB 超過 ${rssLimit} MiB`);
      return { round: ++rounds, ...result, peakMiB, heapMiB: +(process.memoryUsage().heapUsed / 2 ** 20).toFixed(1) };
    });
    const next = start + 1000;
    if (next >= deadline) break;
    if (next > performance.now()) await sleep(Math.ceil(next - performance.now()));
  } while (performance.now() < deadline);
  console.log(JSON.stringify({ stage: 'soak-complete', rounds, seconds, rssLimit }));
}

async function main() {
  if (soak) return runSoak();
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'pb-bench-'));
  let db;
  try {
    db = openIndex(':memory:');
    const src = path.join(base, 'src'), root = path.join(base, 'dest');
    const synthetic = db.upsertSource({ kind: 'folder', path: path.join(base, 'virtual'), label: 'virtual' });
    await measure('sqlite-seed', () => {
      const insert = db.db.prepare(`INSERT INTO assets(source_id, source_path, filename, size, mtime, dest_path, backup_status)
        VALUES (?, ?, ?, 4096, 12345, ?, 'done')`);
      db.db.exec('BEGIN');
      for (let i = 0; i < rows; i++) insert.run(synthetic.id, `${i}.jpg`, `${i}.jpg`, `dest/${i}.jpg`);
      db.db.exec('COMMIT');
      const total = db.db.prepare('SELECT count(*) AS n FROM assets').get().n;
      assert.equal(total, rows);
      return { total };
    });
    await measure('incremental-version-check', () => {
      const versions = db.doneSourceVersions(synthetic.id);
      assert.equal(versions.size, rows);
      let pending = 0;
      for (let i = 0; i < rows; i++) {
        if (!db.isDoneVersion(versions.get(`${i}.jpg`), { size: 4096, mtimeMs: i % 100 ? 12345 : 12346 })) pending++;
      }
      assert.equal(pending, rows / 100);
      return { total: versions.size, pending };
    });
    await fsp.mkdir(src);
    await fsp.mkdir(root);
    const source = db.upsertSource({ kind: 'folder', path: src, label: 'small' });
    for (let i = 0; i < count; i++) {
      await fsp.writeFile(path.join(src, `${i}.jpg`), buildJpeg({ model: `Camera-${i}` }, { padding: 4096 }));
    }
    let assets;
    for (const stage of ['scan-cold', 'scan-warm']) {
      await measure(stage, async () => {
        assets = await scanWithMeta(src, { db, sourceId: source.id });
        assert.equal(assets.length, count);
        return { total: assets.length };
      });
    }
    await measure('backup', async () => {
      const { copied, failed } = await runBackup({ db, source, assets, root });
      assert.equal(failed, 0);
      assert.equal(copied, count);
      const files = await fsp.readdir(root, { recursive: true, withFileTypes: true });
      assert.equal(files.filter(f => f.isFile() && f.name.endsWith('.jpg')).length, count);
      return { copied, failed };
    });
  } finally {
    try { db?.close(); } finally { await fsp.rm(base, { recursive: true, force: true }); }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
