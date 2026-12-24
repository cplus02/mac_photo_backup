'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');
const path = require('node:path');
const { waitForTarget, checkTarget, assertTargetIdentity } = require('../core/volume');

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
  const base = await makeTempDir('pb-target-');
  try {
    const deep = path.join(base, '外接碟', 'photo_backup', '2026');
    const res = await checkTarget(deep, null);
    assert.equal(res.ok, true);
    assert.equal(res.created, true);
    const st = await fsp.stat(deep);
    assert.equal(st.isDirectory(), true);
  } finally {
    await cleanup(base);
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
  const base = await makeTempDir('pb-uuid-');
  try {
    const deep = path.join(base, '目標');
    const res = await checkTarget(deep, '00000000-0000-0000-0000-000000000000');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'uuid_mismatch');
    await assert.rejects(() => fsp.stat(deep));
  } finally {
    await cleanup(base);
  }
});

/** mock 版 volumeInfo：不碰真的 diskutil，用來固定「UUID 缺失／不符／相符」三種回應。 */
const mockVolume = (uuid, extra = {}) => async () => ({
  ok: true,
  name: 'MOCK',
  mountPoint: '/Volumes/MOCK',
  uuid,
  fs: 'APFS',
  device: '/dev/disk9s1',
  ...extra,
});

// 已綁定 expectedUuid 時，diskutil 成功卻回報沒有 UUID 代表無法確認是不是同一顆碟，一律拒絕。
// reason 沿用 uuid_mismatch（UI 已有對應文案），另以 uuidMissing 標記真正原因。
const MISSING_UUID = '00000000-0000-0000-0000-00000000dead';

test('checkTarget：已綁定 UUID 但 diskutil 查不到 UUID（目錄已存在）→ 拒絕', async () => {
  const base = await makeTempDir('pb-nouuid-');
  try {
    const root = path.join(base, '目標');
    await fsp.mkdir(root);
    const res = await checkTarget(root, MISSING_UUID, mockVolume(null));
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'uuid_mismatch');
    assert.equal(res.uuidMissing, true);
  } finally {
    await cleanup(base);
  }
});

test('checkTarget：已綁定 UUID 但查不到 UUID 時不得建立目錄', async () => {
  const base = await makeTempDir('pb-nouuid2-');
  try {
    const root = path.join(base, '外接碟', 'photo_backup');
    const res = await checkTarget(root, MISSING_UUID, mockVolume(null));
    assert.equal(res.ok, false);
    assert.equal(res.uuidMissing, true);
    await assert.rejects(() => fsp.stat(root), '不能在無法確認 UUID 的狀態下建立目錄');
  } finally {
    await cleanup(base);
  }
});

test('checkTarget：mock UUID 不符 → uuid_mismatch 且不建立目錄', async () => {
  const base = await makeTempDir('pb-mockbad-');
  try {
    const root = path.join(base, '外接碟', 'photo_backup');
    const res = await checkTarget(root, MISSING_UUID, mockVolume('11111111-1111-1111-1111-111111111111'));
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'uuid_mismatch');
    assert.equal(res.uuidMissing, undefined);
    await assert.rejects(() => fsp.stat(root));
  } finally {
    await cleanup(base);
  }
});

test('checkTarget：mock UUID 相符 → 通過並可建立目錄', async () => {
  const base = await makeTempDir('pb-mockok-');
  try {
    const root = path.join(base, '外接碟', 'photo_backup');
    const res = await checkTarget(root, MISSING_UUID, mockVolume(MISSING_UUID));
    assert.equal(res.ok, true);
    assert.equal(res.created, true);
    assert.equal(res.info.uuid, MISSING_UUID);
    assert.equal((await fsp.stat(root)).isDirectory(), true);
  } finally {
    await cleanup(base);
  }
});

test('assertTargetIdentity：同一個目錄 → 檢查通過，且不會建立目錄', async () => {
  const base = await makeTempDir('pb-ident-');
  try {
    const root = path.join(base, '目標');
    await fsp.mkdir(root);
    const check = await assertTargetIdentity(root, MISSING_UUID, mockVolume(MISSING_UUID));
    const res = await check();
    const st = await fsp.lstat(root);
    assert.equal(res.dev, st.dev);
    assert.equal(res.ino, st.ino);

    const ghost = path.join(base, '不存在的目標');
    await assert.rejects(() => assertTargetIdentity(ghost, null, mockVolume(null)));
    await assert.rejects(() => fsp.stat(ghost), 'assertTargetIdentity 不得建立目錄');
  } finally {
    await cleanup(base);
  }
});

test('assertTargetIdentity：路徑被換成 symlink → 拋 ENODEV', async () => {
  const base = await makeTempDir('pb-ident-link-');
  try {
    const root = path.join(base, '目標');
    const other = path.join(base, '其他');
    await fsp.mkdir(root);
    await fsp.mkdir(other);
    const check = await assertTargetIdentity(root, null, mockVolume(null));
    await fsp.rm(root, { recursive: true });
    await fsp.symlink(other, root);
    await assert.rejects(() => check(), (err) => err.code === 'ENODEV');
  } finally {
    await cleanup(base);
  }
});

test('assertTargetIdentity：目錄被換成另一個目錄（dev/ino 改變）→ 拋 ENODEV', async () => {
  const base = await makeTempDir('pb-ident-swap-');
  try {
    const root = path.join(base, '目標');
    const replacement = path.join(base, '替換');
    await fsp.mkdir(root);
    await fsp.mkdir(replacement);
    const captured = await fsp.lstat(root);
    const swapped = await fsp.lstat(replacement);
    assert.notEqual(swapped.ino, captured.ino, '前置條件：兩個目錄的 inode 必須不同');
    const check = await assertTargetIdentity(root, null, mockVolume(null));
    await fsp.rm(root, { recursive: true });
    await fsp.rename(replacement, root);
    await assert.rejects(() => check(), (err) => err.code === 'ENODEV');
  } finally {
    await cleanup(base);
  }
});

test('assertTargetIdentity：已綁定 UUID 時，查不到或不同都在擷取階段擋下', async () => {
  const base = await makeTempDir('pb-ident-uuid-');
  try {
    const root = path.join(base, '目標');
    await fsp.mkdir(root);
    await assert.rejects(
      () => assertTargetIdentity(root, MISSING_UUID, mockVolume(null)),
      (err) => err.code === 'ENODEV',
    );
    await assert.rejects(
      () => assertTargetIdentity(root, MISSING_UUID, mockVolume('11111111-1111-1111-1111-111111111111')),
      (err) => err.code === 'ENODEV',
    );
    const check = await assertTargetIdentity(root, MISSING_UUID, mockVolume(MISSING_UUID));
    await check();
  } finally {
    await cleanup(base);
  }
});
