'use strict';
// 用 AppleScript（osascript）驅動 Photos 匯出原圖，觸發 iCloud 下載（SPEC §4 方案 C 補位）。
// POC 驗證：export {media item id "<UUID>"} to ... using originals true 會拉回真原圖。

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 60000;
const CHECK_TIMEOUT_MS = 20000;
const MAX_BUFFER = 8 * 1024 * 1024;
const { VIDEO_EXT, isSupported } = require('./kind');
const AUTOMATION_DENIED_RE = /not authorized to send apple events|errAEEventNotPermitted|-1743/i;
const APP_MISSING_RE = /application isn't running|-600|can't get application|Can.t get application|-10814/i;

/** AppleScript 字串字面值跳脫（反斜線、雙引號）。 */
function escapeAppleScriptString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** Photos 匯出腳本：以 UUID 指定單張、using originals true 取原圖。 */
function buildExportScript({ uuid, destDir }) {
  return [
    'tell application "Photos"',
    '  export {media item id "' + escapeAppleScriptString(uuid) + '"} to (POSIX file "' + escapeAppleScriptString(destDir) + '") using originals true',
    'end tell',
  ].join('\n');
}

/** 極輕量查詢：只取 App 名稱，用來驗證「自動化」授權。 */
function buildCheckScript() {
  return 'tell application "Photos" to get name';
}

/** 預設執行器：逾時主動 kill osascript。回傳 { stdout, stderr }，失敗以 reject 傳出。 */
function runOsaScript(script, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const child = execFile(
      'osascript',
      ['-e', script],
      { timeout: limit, killSignal: 'SIGKILL', maxBuffer: MAX_BUFFER },
      (error, stdout, stderr) => {
        if (error) {
          error.stderr = error.stderr || stderr || '';
          return finish(reject, error);
        }
        finish(resolve, { stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 程序已結束 */
      }
      finish(reject, Object.assign(new Error('osascript timeout'), { killed: true, code: 'TIMEOUT' }));
    }, limit);
  });
}

function isTimeoutError(error) {
  if (!error) return false;
  return error.killed === true || error.code === 'TIMEOUT' || error.code === 'ETIMEDOUT';
}

function messageOf(error) {
  if (!error) return '';
  const text = String(error.stderr || error.message || '').trim();
  return text.split('\n').filter(Boolean).pop() || '';
}

function errorCode(error) {
  const text = messageOf(error);
  if (isTimeoutError(error)) return 'timeout';
  if (AUTOMATION_DENIED_RE.test(text)) return 'automation-denied';
  if (APP_MISSING_RE.test(text)) return 'photos-unavailable';
  return text || 'osascript-failed';
}

async function listDir(dir) {
  try {
    return await fsp.readdir(dir);
  } catch {
    return [];
  }
}

/** 匯出後出現的新檔中排序：非影片優先（Live Photo 會匯出照片 + MOV），再取最大。 */
async function exportedFiles(dir, beforeNames, mediaOnly) {
  const before = new Set(beforeNames);
  const fresh = (await listDir(dir)).filter((name) => !before.has(name) && !name.startsWith('.') && (!mediaOnly || isSupported(name)));

  const described = [];
  for (const name of fresh) {
    const full = path.join(dir, name);
    try {
      const st = await fsp.lstat(full);
      if (!st.isFile()) continue;
      described.push({ name, full, size: st.size, mtimeMs: Math.round(st.mtimeMs), video: VIDEO_EXT.has(path.extname(name).toLowerCase()) });
    } catch {
      /* 匯出中途消失，忽略 */
    }
  }

  described.sort((l, r) => {
    if (l.video !== r.video) return l.video ? 1 : -1;
    return r.size - l.size;
  });
  return described;
}

/**
 * 匯出單張原圖（失敗/逾時不丟例外，回傳 error 字串）。
 * @param {{uuid:string, destDir:string, timeoutMs?:number, exec?:Function, allFiles?:boolean}} options
 *   allFiles=true 時成功結果另含 files: [{ name, path, size, mtimeMs }]（name 為改名前檔名）。
 *   exec 可注入替換 osascript 執行器（測試用），簽名同 runOsaScript。
 * @returns {Promise<{ok:boolean, path:string|null, size:number|null, error:string|null}>}
 */
async function exportOriginal({ uuid, destDir, timeoutMs = DEFAULT_TIMEOUT_MS, exec, allFiles = false } = {}) {
  if (!uuid || typeof uuid !== 'string' || path.basename(uuid) !== uuid || uuid === '..' || uuid === '.') throw new TypeError('exportOriginal: uuid 必須是字串');
  if (!destDir) throw new TypeError('exportOriginal: destDir 必須是路徑');
  const run = typeof exec === 'function' ? exec : runOsaScript;
  const target = path.resolve(String(destDir));

  await fsp.mkdir(target, { recursive: true });
  const before = await listDir(target);
  const script = buildExportScript({ uuid, destDir: target });

  try {
    await run(script, { timeoutMs });
  } catch (error) {
    return { ok: false, path: null, size: null, error: errorCode(error) };
  }

  const files = await exportedFiles(target, before, allFiles);
  const [exported] = files;
  if (!exported) {
    return { ok: false, path: null, size: null, error: 'exported-file-not-found' };
  }

  const ext = path.extname(exported.name);
  const finalPath = path.join(target, uuid + ext);
  if (finalPath !== exported.full) {
    await fsp.rm(finalPath, { force: true }).catch(() => {});
    await fsp.rename(exported.full, finalPath);
  }
  const result = { ok: true, path: finalPath, size: exported.size, error: null };
  // 舊呼叫端仍只看主檔；新流程需要改名前的原檔名來驗證配對。
  if (allFiles) {
    exported.full = finalPath;
    result.files = files.map(({ name, full, size, mtimeMs }) => ({ name, path: full, size, mtimeMs }));
  }
  return result;
}

// 逾時逐次加長：iCloud 大檔第一次常常撞 60 秒上限，但 Photos 會繼續在背景下載，
// 稍等再試通常就拿到了（實測同一張重試幾乎都是秒回）。
const RETRY_TIMEOUTS_MS = [60000, 180000, 300000];
const RETRYABLE_ERRORS = new Set(['timeout', 'exported-file-not-found']);

/**
 * 匯出原圖並在可重試的錯誤上退避重試（逾時／匯出後沒有檔案）。
 * @param {{uuid:string, destDir:string, timeouts?:number[], retryDelayMs?:number,
 *   allFiles?:boolean, exec?:Function, sleep?:Function, onRetry?:Function}} [options]
 * @returns {Promise<{ok:boolean, path:string|null, size:number|null, error:string|null, attempts:number}>}
 */
async function exportWithRetry(options = {}) {
  const {
    uuid,
    destDir,
    timeouts = RETRY_TIMEOUTS_MS,
    retryDelayMs = 5000,
    exec,
    allFiles,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    onRetry,
  } = options;
  const ladder = Array.isArray(timeouts) && timeouts.length ? timeouts : RETRY_TIMEOUTS_MS;
  let result = null;
  for (let i = 0; i < ladder.length; i += 1) {
    result = await exportOriginal({ uuid, destDir, timeoutMs: ladder[i], exec, allFiles });
    if (result.ok) return { ...result, attempts: i + 1 };
    if (!RETRYABLE_ERRORS.has(result.error)) return { ...result, attempts: i + 1 };
    if (i === ladder.length - 1) break;
    if (typeof onRetry === 'function') {
      await onRetry({ attempt: i + 1, of: ladder.length, error: result.error, nextTimeoutMs: ladder[i + 1], retryDelayMs });
    }
    await sleep(retryDelayMs);
  }
  return {
    ...(result || { ok: false, path: null, size: null, error: 'osascript-failed' }),
    attempts: ladder.length,
  };
}

/**
 * 驗證「自動化」授權是否已給（會啟動 Photos，僅做一次輕量查詢）。
 * @param {{timeoutMs?:number, exec?:Function}} [options]
 * @returns {Promise<{ok:boolean, error:string|null}>}
 */
async function checkAutomation({ timeoutMs = CHECK_TIMEOUT_MS, exec } = {}) {
  const run = typeof exec === 'function' ? exec : runOsaScript;
  try {
    await run(buildCheckScript(), { timeoutMs });
    return { ok: true, error: null };
  } catch (error) {
    return { ok: false, error: errorCode(error) };
  }
}

module.exports = { exportOriginal, exportWithRetry, checkAutomation };
