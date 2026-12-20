'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { waitForTarget, checkTarget } = require('../core/volume');

test('waitForTarget：外接碟晚到時會等到就緒，不會第一次失敗就判死', async () => {
  let calls = 0;
  const checkFn = async () => {
    calls += 1;
    if (calls < 3) return { ok: false, mounted: false, reason: 'not_mounted' };
    return { ok: true, mounted: true, freeBytes: 123 };
  };
  const attempts = [];
  const res = await waitForTarget('/Volumes/LATE', null, {
    timeoutMs: 2000,
    intervalMs: 20,
    checkFn,
    onAttempt: (info) => attempts.push(info.attempt),
  });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 3);
  assert.deepEqual(attempts, [1, 2, 3]);
  assert.equal(res.freeBytes, 123);
});

test('waitForTarget：逾時回傳最後一次結果並標記次數', async () => {
  const res = await waitForTarget('/Volumes/NEVER', null, {
    timeoutMs: 80,
    intervalMs: 20,
    checkFn: async () => ({ ok: false, mounted: false, reason: 'not_mounted' }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'not_mounted');
  assert.ok(res.attempts >= 2, 'attempts=' + res.attempts);
  assert.ok(res.waitedMs >= 60);
});

test('waitForTarget：check 丟錯視為未就緒，不讓例外中斷', async () => {
  const res = await waitForTarget('/bad', null, {
    timeoutMs: 60,
    intervalMs: 20,
    checkFn: async () => {
      throw new Error('boom');
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'check_failed');
});

test('waitForTarget：abort 後立刻停止等待', async () => {
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 40);
  const res = await waitForTarget('/Volumes/ABORT', null, {
    timeoutMs: 5000,
    intervalMs: 20,
    signal: controller.signal,
    checkFn: async () => ({ ok: false, mounted: false, reason: 'not_mounted' }),
  });
  assert.equal(res.ok, false);
  assert.ok(Date.now() - started < 1000, '應該在 abort 後馬上結束');
});

test('checkTarget：目標子目錄不存在時會自動建立（卷宗已掛載）', async () => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'pb-target-'));
  try {
    const deep = path.join(base, '外接碟', 'photo_backup', '2026');
    const res = await checkTarget(deep, null);
    assert.equal(res.ok, true);
    assert.equal(res.created, true);
    const st = await fsp.stat(deep);
    assert.equal(st.isDirectory(), true);
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});

test('checkTarget：/Volumes/<碟> 不存在時判定未連接，且不會建立目錄', async () => {
  const ghost = '/Volumes/PB_不存在的碟_' + Date.now() + '/photo_backup';
  const res = await checkTarget(ghost, null);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'not_mounted');
  await assert.rejects(() => fsp.stat(ghost));
});

test('checkTarget：卷宗 UUID 不同時擋下，也不在錯的碟上建目錄', async () => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'pb-uuid-'));
  try {
    const deep = path.join(base, '目標');
    const res = await checkTarget(deep, '00000000-0000-0000-0000-000000000000');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'uuid_mismatch');
    await assert.rejects(() => fsp.stat(deep));
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});
