'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { openIndex } = require('../core/indexdb');
const { runBackupLanes } = require('../core/backup');
const { DEFAULT_TEMPLATE } = require('../core/rule');
const { buildRealJpeg } = require('./helpers/realJpeg');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setupBase() {
  const base = await makeTempDir('pb-lanes-');
  const src = path.join(base, 'src');
  const dest = path.join(base, 'dest');
  const stage = path.join(base, 'stage');
  await fsp.mkdir(src, { recursive: true });
  await fsp.mkdir(dest, { recursive: true });
  await fsp.mkdir(stage, { recursive: true });
  const db = openIndex(path.join(base, 'index.db'));
  const source = db.upsertSource({ kind: 'photos', path: '/fake/library.photoslibrary', label: 'Photos' });
  return { base, src, dest, stage, db, source };
}

function assetOf(filePath, name, date) {
  return {
    path: filePath,
    relPath: name,
    filename: name,
    ext: path.extname(name).toLowerCase(),
    size: 0,
    mtimeMs: 0,
    date: date || '2022-01-20',
    dateSource: 'db',
    make: 'SONY',
    model: 'A7',
    camera: 'SONY A7',
    kind: 'photo',
  };
}

test('雙軌：既有照片備份與缺圖下載同時進行（複製不必等下載全部完成）', async () => {
  const ctx = await setupBase();
  try {
    const existingFile = path.join(ctx.src, 'existing.jpg');
    await fsp.writeFile(existingFile, await buildRealJpeg({ dateTimeOriginal: '2022:01:20 10:00:00', make: 'SONY', model: 'A7' }, { seed: 11 }));
    const existing = assetOf(existingFile, 'existing.jpg');
    existing.size = (await fsp.stat(existingFile)).size;

    const downloads = [
      { uuid: 'D1', filename: 'dl1.jpg', kind: 'photo' },
      { uuid: 'D2', filename: 'dl2.jpg', kind: 'photo' },
      { uuid: 'D3', filename: 'dl3.jpg', kind: 'photo' },
    ];
    const timeline = [];
    const downloadFn = async (item) => {
      await sleep(60);
      const target = path.join(ctx.stage, item.uuid, item.filename);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, await buildRealJpeg({ dateTimeOriginal: '2023:02:03 09:00:00', make: 'Canon', model: 'R5' }, { seed: 20 + Number(item.uuid.slice(1)) }));
      const st = await fsp.stat(target);
      timeline.push({ event: 'downloaded', uuid: item.uuid, t: Date.now() });
      const asset = assetOf(target, item.filename, '2023-02-03');
      asset.size = st.size;
      asset.camera = 'Canon R5';
      asset.make = 'Canon';
      asset.model = 'R5';
      return asset;
    };

    const copiedAt = [];
    const summary = await runBackupLanes({
      db: ctx.db,
      source: ctx.source,
      assets: [existing],
      downloads,
      downloadFn,
      root: ctx.dest,
      template: DEFAULT_TEMPLATE,
      onEvent: (e) => {
        if (e.type === 'file') copiedAt.push({ file: e.dest, t: Date.now() });
      },
    });

    assert.equal(summary.total, 4);
    assert.equal(summary.copied, 4);
    assert.equal(summary.downloaded, 3);
    assert.equal(summary.failed, 0);

    // 既有照片不用等下載：第一個 copy 事件一定早於最後一個下載完成
    assert.ok(copiedAt.length === 4);
    const lastDownload = timeline[timeline.length - 1].t;
    const firstCopy = copiedAt[0].t;
    assert.ok(firstCopy <= lastDownload, '既有照片的複製應該與下載並行，而不是等下載全部結束');

    // 檔案都落在規則路徑
    await fsp.access(path.join(ctx.dest, '2022', '2022-01-20', 'SONY A7', 'existing.jpg'));
    await fsp.access(path.join(ctx.dest, '2023', '2023-02-03', 'Canon R5', 'dl1.jpg'));
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});

test('雙軌：進度事件同時帶複製與下載計數', async () => {
  const ctx = await setupBase();
  try {
    const downloads = [{ uuid: 'X1', filename: 'x1.jpg' }, { uuid: 'X2', filename: 'x2.jpg' }];
    const progress = [];
    const downloadFn = async (item) => {
      const target = path.join(ctx.stage, item.uuid, item.filename);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, 'not-a-real-image-' + item.uuid);
      const st = await fsp.stat(target);
      const asset = assetOf(target, item.filename, '2024-05-06');
      asset.size = st.size;
      return asset;
    };
    const summary = await runBackupLanes({
      db: ctx.db,
      source: ctx.source,
      assets: [],
      downloads,
      downloadFn,
      root: ctx.dest,
      template: DEFAULT_TEMPLATE,
      onEvent: (e) => {
        if (e.type === 'progress') progress.push(e);
      },
    });
    assert.equal(summary.copied, 2);
    assert.ok(progress.length >= 3);
    const last = progress[progress.length - 1];
    assert.equal(typeof last.rateBytesPerSec, 'number');
    assert.ok(last.elapsedMs >= 0);
    assert.equal(last.download.total, 2);
    assert.equal(last.download.done, 2);
    assert.equal(last.copy.total, 2);
    assert.equal(last.copy.done, 2);
    // 下載完成的進度一定早於對應的複製完成
    const firstDownloaded = progress.find((p) => p.download.done === 1);
    assert.ok(firstDownloaded);
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});

test('雙軌：下載失敗不影響其他資產，並計入 downloadFailed', async () => {
  const ctx = await setupBase();
  try {
    const file = path.join(ctx.src, 'ok.jpg');
    await fsp.writeFile(file, 'data');
    const asset = assetOf(file, 'ok.jpg');
    asset.size = (await fsp.stat(file)).size;
    const downloads = [{ uuid: 'BAD' }, { uuid: 'BAD2' }];
    const summary = await runBackupLanes({
      db: ctx.db,
      source: ctx.source,
      assets: [asset],
      downloads,
      downloadFn: async () => null,
      root: ctx.dest,
      template: DEFAULT_TEMPLATE,
    });
    assert.equal(summary.copied, 1);
    assert.equal(summary.downloaded, 0);
    assert.equal(summary.downloadFailed, 2);
    assert.equal(summary.failed, 0);
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});

test('雙軌：取消後停止且標記中斷', async () => {
  const ctx = await setupBase();
  try {
    const controller = new AbortController();
    const downloads = Array.from({ length: 20 }, (_, i) => ({ uuid: 'U' + i }));
    let started = 0;
    const summary = await runBackupLanes({
      db: ctx.db,
      source: ctx.source,
      assets: [],
      downloads,
      downloadFn: async (item) => {
        started += 1;
        if (started === 2) controller.abort();
        await sleep(10);
        return null;
      },
      root: ctx.dest,
      template: DEFAULT_TEMPLATE,
      signal: controller.signal,
    });
    assert.equal(summary.interrupted, true);
    assert.ok(started < downloads.length, '取消後不應把全部下載跑完，實際 ' + started);
    const runs = ctx.db.listRuns();
    assert.equal(runs[0].note, 'interrupted');
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});

test('雙軌：背壓限制待複製佇列（不會先下載全部才開始複製）', async () => {
  const ctx = await setupBase();
  try {
    const downloads = Array.from({ length: 12 }, (_, i) => ({ uuid: 'Q' + i, filename: 'q' + i + '.jpg' }));
    let maxQueueAhead = 0;
    let downloaded = 0;
    let copied = 0;
    const downloadFn = async (item) => {
      downloaded += 1;
      maxQueueAhead = Math.max(maxQueueAhead, downloaded - copied);
      const target = path.join(ctx.stage, item.uuid, item.filename);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, 'unique-content-' + item.uuid);
      const st = await fsp.stat(target);
      const asset = assetOf(target, item.filename, '2025-01-01');
      asset.size = st.size;
      return asset;
    };
    const summary = await runBackupLanes({
      db: ctx.db,
      source: ctx.source,
      assets: [],
      downloads,
      downloadFn,
      root: ctx.dest,
      template: DEFAULT_TEMPLATE,
      queueLimit: 3,
      pollMs: 5,
      onEvent: (e) => {
        if (e.type === 'file') copied = e.copied;
      },
    });
    assert.equal(summary.copied, 12);
    assert.ok(maxQueueAhead <= 6, '下載不應遠遠超前複製，實際最大超前 ' + maxQueueAhead);
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});

test('雙軌：本機資產很多時，下載 lane 也要立刻開跑（背壓不能把整批本機算進去）', async () => {
  const ctx = await setupBase();
  try {
    const assets = [];
    for (let i = 0; i < 80; i += 1) {
      const file = path.join(ctx.src, 'local-' + i + '.jpg');
      await fsp.writeFile(file, 'local-content-' + i);
      const st = await fsp.stat(file);
      const a = assetOf(file, 'local-' + i + '.jpg', '2022-01-20');
      a.size = st.size;
      assets.push(a);
    }
    const downloads = [{ uuid: 'L1', filename: 'cloud-1.jpg' }, { uuid: 'L2', filename: 'cloud-2.jpg' }];
    let copied = 0;
    let firstDownloadAtCopied = null;
    let lastDownloadAtCopied = null;
    const summary = await runBackupLanes({
      db: ctx.db,
      source: ctx.source,
      assets,
      downloads,
      downloadFn: async (item) => {
        await sleep(30);
        const target = path.join(ctx.stage, item.uuid, item.filename);
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.writeFile(target, 'cloud-content-' + item.uuid);
        const st = await fsp.stat(target);
        const a = assetOf(target, item.filename, '2023-04-05');
        a.size = st.size;
        return a;
      },
      root: ctx.dest,
      template: DEFAULT_TEMPLATE,
      queueLimit: 4,
      pollMs: 5,
      onEvent: (e) => {
        if (e.type === 'file') copied = e.copied;
        if (e.type === 'download') {
          if (firstDownloadAtCopied === null) firstDownloadAtCopied = copied;
          lastDownloadAtCopied = copied;
        }
      },
    });
    assert.equal(summary.copied, 82);
    assert.ok(firstDownloadAtCopied !== null, '應該至少有一次下載事件');
    // 舊版把 80 張本機資產塞進同一個佇列，下載要等佇列排空到 4 張才開始（≈第 76 張）
    assert.ok(
      firstDownloadAtCopied <= 30,
      '下載應在備份初期就開始（實際第一次下載時已複製 ' + firstDownloadAtCopied + ' 張）',
    );
    assert.ok(
      lastDownloadAtCopied < 80,
      '下載應與複製交錯完成，而不是等本機全部複製完（最後一次下載時已複製 ' + lastDownloadAtCopied + ' 張）',
    );
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});

test('雙軌：目標還沒就緒時先下載缺圖，碟上線後才開始複製', async () => {
  const ctx = await setupBase();
  try {
    const downloads = [
      { uuid: 'W1', filename: 'w1.jpg' },
      { uuid: 'W2', filename: 'w2.jpg' },
    ];
    const events = [];
    let targetResolvedAt = null;
    const downloadFn = async (item) => {
      await sleep(20);
      const target = path.join(ctx.stage, item.uuid, item.filename);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, 'content-' + item.uuid);
      const st = await fsp.stat(target);
      const asset = assetOf(target, item.filename, '2024-03-03');
      asset.size = st.size;
      return asset;
    };
    const summary = await runBackupLanes({
      db: ctx.db,
      source: ctx.source,
      assets: [],
      downloads,
      downloadFn,
      root: ctx.dest,
      template: DEFAULT_TEMPLATE,
      ensureTarget: async () => {
        await sleep(150); // 模擬外接碟晚 150ms 才上線
        targetResolvedAt = Date.now();
        return { ok: true, mounted: true, freeBytes: 10 ** 12, info: { uuid: 'FAKE-UUID' } };
      },
      onEvent: (e) => {
        if (e.type === 'download') events.push({ type: 'download', t: Date.now() });
        if (e.type === 'file') events.push({ type: 'file', t: Date.now() });
      },
    });

    assert.equal(summary.copied, 2);
    const firstDownload = events.find((e) => e.type === 'download');
    const firstCopy = events.find((e) => e.type === 'file');
    assert.ok(firstDownload, '應該有下載事件');
    assert.ok(firstCopy, '應該有複製事件');
    assert.ok(firstDownload.t < targetResolvedAt, '下載必須早於目標就緒（下載先行）');
    assert.ok(firstCopy.t >= targetResolvedAt, '複製必須等目標就緒');
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});

test('onlyPending：已備份的不再重跑，只處理待備份（總數＝待處理筆數）', async () => {
  const ctx = await setupBase();
  try {
    const doneFile = path.join(ctx.src, 'done.jpg');
    const newFile = path.join(ctx.src, 'new.jpg');
    await fsp.writeFile(doneFile, await buildRealJpeg({ dateTimeOriginal: '2022:01:20 10:00:00', make: 'SONY', model: 'A7' }, { seed: 31 }));
    await fsp.writeFile(newFile, await buildRealJpeg({ dateTimeOriginal: '2022:01:21 10:00:00', make: 'SONY', model: 'A7' }, { seed: 32 }));
    const doneAsset = assetOf(doneFile, 'done.jpg');
    doneAsset.size = (await fsp.stat(doneFile)).size;

    // 第一次：done.jpg 正常備份
    const first = await runBackupLanes({
      db: ctx.db,
      source: ctx.source,
      assets: [doneAsset],
      downloads: [],
      root: ctx.dest,
      template: DEFAULT_TEMPLATE,
      onlyPending: true,
    });
    assert.equal(first.copied, 1);

    // 第二次：done.jpg 已登記完成，不該再被 stat／重跑
    const newAsset = assetOf(newFile, 'new.jpg');
    newAsset.size = (await fsp.stat(newFile)).size;
    const events = [];
    const second = await runBackupLanes({
      db: ctx.db,
      source: ctx.source,
      assets: [doneAsset, newAsset],
      downloads: [],
      root: ctx.dest,
      template: DEFAULT_TEMPLATE,
      onlyPending: true,
      onEvent: (e) => events.push(e),
    });

    assert.equal(second.total, 1);
    assert.equal(second.copied, 1);
    assert.equal(second.skipped, 0);
    const pendingOnly = events.find((e) => e.type === 'pending_only');
    assert.ok(pendingOnly, '應該發出 pending_only 事件');
    assert.deepEqual(
      { total: pendingOnly.total, pending: pendingOnly.pending, skipped: pendingOnly.skipped },
      { total: 2, pending: 1, skipped: 1 },
    );
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});

test('雙軌：目標一直不就緒時回報 target_error（下載不會無限跑）', async () => {
  const ctx = await setupBase();
  try {
    const downloads = Array.from({ length: 5 }, (_, i) => ({ uuid: 'N' + i }));
    await assert.rejects(
      () =>
        runBackupLanes({
          db: ctx.db,
          source: ctx.source,
          assets: [],
          downloads,
          // 下載成功才會有東西要複製；此時才需要目標，目標不就緒就要擋下
          downloadFn: async (item) => {
            const target = path.join(ctx.stage, item.uuid + '.jpg');
            await fsp.mkdir(path.dirname(target), { recursive: true });
            await fsp.writeFile(target, 'n-' + item.uuid);
            const st = await fsp.stat(target);
            const asset = assetOf(target, item.uuid + '.jpg', '2024-01-01');
            asset.size = st.size;
            return asset;
          },
          root: ctx.dest,
          template: DEFAULT_TEMPLATE,
          ensureTarget: async () => ({ ok: false, mounted: false, reason: 'not_mounted' }),
        }),
      (err) => err.code === 'not_mounted',
    );
  } finally {
    ctx.db.close();
    await cleanup(ctx.base);
  }
});
