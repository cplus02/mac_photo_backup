'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');

// 手動分塊讀寫（1 MiB）：pipeline 搭配 autoClose:false 的 FileHandle 會等不到結束。
const CHUNK = 1024 * 1024;
// 不支援硬連結的檔案系統（ExFAT／FAT 等）才會走「排他建立最終檔」的回退路徑。
const NO_HARDLINK = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS']);
// 暫存檔名固定 41 字元且不含目標檔名：目標檔名再長也不會撞 NAME_MAX（255）。
const TMP_PREFIX = '.pb.part-';

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

function existsSync(p) {
  try {
    return require('node:fs').existsSync(p);
  } catch {
    return false;
  }
}

async function exists(p) {
  try {
    await fsp.access(p, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function existsWithSize(p, size) {
  try {
    const st = await fsp.stat(p);
    return st.isFile() && st.size === size;
  } catch {
    return false;
  }
}

/** lstat 不跟隨連結：斷掉的 symlink 也算被佔用；只有 ENOENT 才代表空位。 */
async function isOccupied(p) {
  try {
    await fsp.lstat(p);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

/** 同名不同內容時加尾碼：IMG_0001 (1).jpg —— 不覆蓋既有檔案。 */
async function uniqueTargetPath(dir, filename) {
  const ext = path.extname(filename);
  const base = path.basename(filename, ext);
  let candidate = path.join(dir, filename);
  let i = 1;
  while (await isOccupied(candidate)) {
    candidate = path.join(dir, `${base} (${i})${ext}`);
    i += 1;
  }
  return candidate;
}

function abortError(signal) {
  const err = new Error('copy aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  err.signal = signal?.reason;
  return err;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError(signal);
}

/** 從 source 串流寫入已開啟的 handle；回傳寫入位元數。 */
async function writeFrom(handle, sourcePath, signal) {
  const srcHandle = await fsp.open(sourcePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let pos = 0;
    for (;;) {
      throwIfAborted(signal);
      const { bytesRead } = await srcHandle.read(buf, 0, CHUNK, pos);
      if (!bytesRead) break;
      let off = 0;
      while (off < bytesRead) {
        const { bytesWritten } = await handle.write(buf, off, bytesRead - off, pos + off);
        if (!(bytesWritten > 0)) throw new Error(`short write: ${sourcePath} → ${pos + off} bytes`);
        off += bytesWritten;
      }
      pos += bytesRead;
    }
    return pos;
  } finally {
    await srcHandle.close().catch(() => {});
  }
}

function tempPath(dir) {
  return path.join(dir, `${TMP_PREFIX}${randomBytes(16).toString('hex')}`);
}

/** 從檔案重讀大小與 SHA-256（不是重算來源）；每輪都檢查取消。 */
async function readBack(filePath, signal) {
  const handle = await fsp.open(filePath, 'r');
  const hash = createHash('sha256');
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let pos = 0;
    for (;;) {
      throwIfAborted(signal);
      const { bytesRead } = await handle.read(buf, 0, CHUNK, pos);
      if (!bytesRead) break;
      hash.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return { size: pos, sha256: hash.digest('hex') };
  } finally {
    await handle.close().catch(() => {});
  }
}

function assertContent(src, actual, expectedSize, expectedHash) {
  if (expectedSize !== undefined && actual.size !== expectedSize) {
    throw new Error(`size mismatch: ${src} → ${actual.size} bytes (expected ${expectedSize})`);
  }
  if (expectedHash) {
    const want = String(expectedHash).toLowerCase();
    if (actual.sha256 !== want) {
      throw new Error(`sha256 mismatch: ${src} → ${actual.sha256} (expected ${want})`);
    }
  }
}

/**
 * 以仍開啟的 handle 重取 dev/ino 當憑據：ExFAT 空檔的 fstat 在 sync 前是暫定值
 * （實測 ino=-329n，sync 後同一 fd 才回真實值），拿 sync 前的快照比對路徑會全部誤判。
 * 取不到就沿用先前快照；錯誤吞掉，確保 close 不會被跳過。
 */
async function refreshId(handle, assign) {
  try {
    const st = await handle.stat({ bigint: true });
    assign({ dev: st.dev, ino: st.ino });
  } catch {
    // 保留舊快照：寧可之後保守拒絕提交，也不能漏關檔案
  }
}

/** 路徑上還是不是我們建立的那個檔（dev/ino 相符）。 */
async function isOwned(p, id) {
  if (!id) return false;
  try {
    const st = await fsp.lstat(p, { bigint: true });
    return st.isFile() && st.dev === id.dev && st.ino === id.ino;
  } catch {
    return false;
  }
}

/** 只清自己建立的檔：guard 通過且 dev/ino 仍相符才移除，不掃描別人的 .part。 */
async function discard(p, id, guard) {
  if (!id) return;
  try {
    if (typeof guard === 'function') await guard();
  } catch {
    return; // guard 失敗時狀態不明，保留現場讓上層處理
  }
  if (!(await isOwned(p, id))) return;
  await fsp.rm(p, { force: true }).catch(() => {});
}

/**
 * 提交前必過的三關：guard（目標身分）、未被取消、暫存仍是本次建立的那個檔。
 * 任何一關沒過都不准提交，避免取消或換檔時把別人的檔當成自己的。
 */
async function assertSubmittable(tmpPath, tmpId, guard, signal) {
  if (typeof guard === 'function') await guard();
  throwIfAborted(signal);
  if (!(await isOwned(tmpPath, tmpId))) throw new Error(`temp file replaced: ${tmpPath}`);
}

/**
 * 複製到同目錄的隱藏隨機 .pb.part- 暫存檔，驗證大小／SHA-256 後以硬連結原子提交。
 * 目的目錄必須由呼叫端先建立好（可一併做身分檢查），這裡不補建。
 * @param {string} src 來源檔
 * @param {string} destPath 目標檔（已存在就 EEXIST，不覆寫）
 * @param {number} [expectedSize] 預期大小
 * @param {string} [expectedHash] 預期 SHA-256
 * @param {{guard?:()=>Promise<void>|void, signal?:AbortSignal}} [options]
 * @returns {Promise<{path:string,size:number}>}
 */
async function copyFileAtomic(src, destPath, expectedSize, expectedHash, options = {}) {
  const { guard, signal } = options || {};
  const check = async () => {
    if (typeof guard === 'function') await guard();
  };
  const dir = path.dirname(destPath);
  const tmpPath = tempPath(dir);
  let tmpId = null;
  let finalId = null;
  let committed = false;

  await check();
  try {
    throwIfAborted(signal);
    const tmpHandle = await fsp.open(tmpPath, 'wx+');
    try {
      const st = await tmpHandle.stat({ bigint: true });
      tmpId = { dev: st.dev, ino: st.ino };
      await writeFrom(tmpHandle, src, signal);
      await tmpHandle.sync();
    } finally {
      // close 前用仍開啟的 handle 重取 dev/ino：寫入失敗或取消時也走這裡，
      // 清理憑據只能來自 handle，關閉後就不准從路徑認領。
      await refreshId(tmpHandle, (id) => { tmpId = id; });
      await tmpHandle.close().catch(() => {});
    }

    // 從暫存重讀驗證，避免寫入過程壞掉卻登記成成功。
    const verified = await readBack(tmpPath, signal);
    assertContent(src, verified, expectedSize, expectedHash);

    await assertSubmittable(tmpPath, tmpId, guard, signal);
    try {
      await fsp.link(tmpPath, destPath); // 原子提交；EEXIST 原樣往外丟，絕不 rename 覆寫
      // 反過來查目標：被交換過就留現場，絕不刪別人的檔。
      if (!(await isOwned(destPath, tmpId))) throw new Error(`target replaced after link: ${destPath}`);
      committed = true;
    } catch (err) {
      if (!NO_HARDLINK.has(err.code)) throw err;
      // ExFAT 等不支援硬連結：以 wx+ 排他建立最終檔，複製已驗證的暫存再 sync 重驗。
      // 開最終檔前重查一次：這一步之前可能已被取消或暫存被換掉。
      await assertSubmittable(tmpPath, tmpId, guard, signal);
      const handle = await fsp.open(destPath, 'wx+');
      try {
        const st = await handle.stat({ bigint: true });
        finalId = { dev: st.dev, ino: st.ino };
        await writeFrom(handle, tmpPath, signal);
        await handle.sync();
      } finally {
        // 同上：最終檔的提交／清除憑據取 sync 後、關閉前的 dev/ino。
        await refreshId(handle, (id) => { finalId = id; });
        await handle.close().catch(() => {});
      }
      assertContent(src, await readBack(destPath, signal), expectedSize, expectedHash);
      if (!(await isOwned(destPath, finalId))) throw new Error(`target replaced before commit: ${destPath}`);
      throwIfAborted(signal);
      committed = true;
    }

    return { path: destPath, size: verified.size };
  } catch (err) {
    if (finalId) await discard(destPath, finalId, guard);
    if (tmpId) await discard(tmpPath, tmpId, guard);
    throw err;
  } finally {
    if (committed && tmpId) await discard(tmpPath, tmpId, guard);
  }
}

module.exports = { ensureDir, exists, existsSync, existsWithSize, uniqueTargetPath, copyFileAtomic };
