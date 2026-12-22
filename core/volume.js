'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');

function exec(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 8000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve(stdout);
    });
  });
}

/**
 * 找出路徑所屬的掛載點。
 * diskutil info 只認裝置或掛載點，給它子目錄（例如 /Volumes/BACKUP/photo_backup）會回
 * 「Could not find disk」，因此一律先用 df 解析出掛載點再查。
 */
async function mountPointOf(targetPath) {
  try {
    // 路徑可能還沒建立（例如 /Volumes/BACKUP/photo_backup），往上找到既存的祖先再問
    let probe = String(targetPath);
    while (probe !== '/' && !(await pathExists(probe))) probe = path.dirname(probe);
    const out = await exec('df', ['-P', probe]);
    const lines = out.trim().split('\n');
    const cols = lines[lines.length - 1].trim().split(/\s+/);
    // df -P 輸出：Filesystem 1024-blocks Used Available Capacity Mounted-on
    return cols.length >= 6 ? cols.slice(5).join(' ') : null;
  } catch {
    return null;
  }
}

/** 用 diskutil 取得卷宗資訊（UUID 用來核對是不是同一顆外接碟）。 */
async function volumeInfo(targetPath) {
  try {
    const mountPoint = await mountPointOf(targetPath);
    const out = await exec('diskutil', ['info', mountPoint || targetPath]);
    const pick = (label) => {
      const m = new RegExp(`^\\s*${label}:\\s*(.+)$`, 'm').exec(out);
      return m ? m[1].trim() : null;
    };
    return {
      ok: true,
      name: pick('Volume Name'),
      mountPoint: pick('Mount Point'),
      uuid: pick('Volume UUID'),
      fs: pick('File System Personality'),
      device: pick('Device Node'),
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function statfsSync(targetPath) {
  try {
    const s = fs.statfsSync(targetPath);
    return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
  } catch {
    return { freeBytes: null, totalBytes: null };
  }
}

async function pathExists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 目標目錄不存在時嘗試建立——但只在「卷宗已經掛載」時才做。
 * /Volumes/<碟> 本身不存在代表外接碟沒接上，一律不建立（避免寫到內建碟）。
 */
async function tryCreateRoot(root, expectedUuid) {
  const parts = String(root).split('/').filter(Boolean);
  if (parts[0] === 'Volumes' && parts.length >= 2) {
    const volumePath = '/Volumes/' + parts[1];
    if (!(await pathExists(volumePath))) return { ok: false, mounted: false, reason: 'not_mounted', root };
  }
  let ancestor = path.dirname(String(root));
  while (ancestor !== '/' && !(await pathExists(ancestor))) ancestor = path.dirname(ancestor);
  const info = await volumeInfo(ancestor);
  if (!info.ok) return { ok: false, mounted: true, reason: 'volume_info_failed', root, error: info.error, info };
  // 先核對卷宗再建立目錄，避免在「換錯的碟」上留下空目錄
  if (expectedUuid && info.uuid && info.uuid !== expectedUuid) {
    return { ok: false, mounted: true, reason: 'uuid_mismatch', root, info, expectedUuid };
  }
  try {
    await fsp.mkdir(root, { recursive: true });
  } catch (err) {
    return { ok: false, mounted: true, reason: 'not_writable', root, error: String((err && err.message) || err), info };
  }
  return { ok: true, created: true, info };
}

/**
 * 寫入前驗證目標：路徑存在（或可安全建立）、屬於同一卷宗（UUID 相同）、可寫入。
 * 外接碟未連接時回傳 mounted:false —— 絕不改投其他位置。
 */
async function checkTarget(root, expectedUuid) {
  if (!root) return { ok: false, mounted: false, reason: 'no_target' };
  let created = false;
  try {
    const st = await fsp.stat(root);
    if (!st.isDirectory()) return { ok: false, mounted: false, reason: 'not_directory' };
  } catch {
    const made = await tryCreateRoot(root, expectedUuid);
    if (!made.ok) return made;
    created = true;
  }
  try {
    await fsp.access(root, fs.constants.W_OK);
  } catch {
    return { ok: false, mounted: true, reason: 'not_writable', root };
  }
  const info = await volumeInfo(root);
  const space = statfsSync(root);
  if (!info.ok) {
    // 取不到卷宗資訊（例如非 diskutil 管理的路徑）時，只有在需要核對 UUID 才算失敗
    if (expectedUuid) {
      return { ok: false, mounted: true, reason: 'volume_info_failed', root, error: info.error, ...space };
    }
    return { ok: true, mounted: true, info: null, reason: 'volume_info_unavailable', root, ...space };
  }
  if (expectedUuid && info.uuid && info.uuid !== expectedUuid) {
    return { ok: false, mounted: true, reason: 'uuid_mismatch', root, info, expectedUuid, ...space };
  }
  return { ok: true, mounted: true, info, ...space, root, created };
}

/**
 * 等待目標就緒：外接碟從插上到掛載完成需要幾秒，不要在第一次檢查失敗就判定不可用。
 * @param {string} root
 * @param {string|null} expectedUuid
 * @param {{timeoutMs?:number, intervalMs?:number, checkFn?:Function, onAttempt?:Function, signal?:AbortSignal}} opts
 */
async function waitForTarget(root, expectedUuid, opts = {}) {
  const { timeoutMs = 15000, intervalMs = 600, checkFn = checkTarget, onAttempt, signal } = opts;
  const startedAt = Date.now();
  let attempt = 1;
  let result;
  const runCheck = async () => {
    try {
      return await checkFn(root, expectedUuid);
    } catch (err) {
      return { ok: false, mounted: false, reason: 'check_failed', error: String((err && err.message) || err) };
    }
  };
  result = await runCheck();
  if (onAttempt) onAttempt({ attempt, result, elapsedMs: 0 });
  while (!result.ok && Date.now() - startedAt < timeoutMs) {
    if (signal && signal.aborted) break;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    if (signal && signal.aborted) break;
    attempt += 1;
    result = await runCheck();
    if (onAttempt) onAttempt({ attempt, result, elapsedMs: Date.now() - startedAt });
  }
  return { ...result, attempts: attempt, waitedMs: Date.now() - startedAt };
}

/** 目標不可位於來源資料夾內（避免遞迴複製）。 */
function isInside(parent, child) {
  const p = parent.endsWith('/') ? parent : `${parent}/`;
  return child === parent || child.startsWith(p);
}

/** 刪除不能沿用 checkTarget：拔掉磁碟時不可建立目錄，也不能把查不到 UUID 當作吻合。 */
async function deletionRoot(root, expectedUuid, probe = volumeInfo) {
  if (!root || !path.isAbsolute(root)) throw new Error('no_target');
  const absolute = path.resolve(root);
  const real = await fsp.realpath(absolute);
  const stat = await fsp.lstat(absolute);
  if (!stat.isDirectory() || real === '/' || real === '/Volumes') throw new Error('unsafe_root');
  const mount = /^\/Volumes\/[^/]+/.exec(absolute)?.[0] || /^\/Volumes\/[^/]+/.exec(real)?.[0];
  let uuid = null;
  if (mount || expectedUuid) {
    const info = await probe(real);
    if (!info.ok || (mount && info.mountPoint !== mount)) throw new Error('not_mounted');
    uuid = info.uuid;
    if (!uuid || (expectedUuid && uuid !== expectedUuid)) throw new Error('uuid_mismatch');
  }
  return { absolute, real, stat, uuid };
}

module.exports = { deletionRoot, volumeInfo, mountPointOf, checkTarget, waitForTarget, statfsSync, isInside };
