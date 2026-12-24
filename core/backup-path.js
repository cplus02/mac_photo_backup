'use strict';
// 備份子目錄必須落在既有根目錄內。逐層 lstat，拒絕符號連結、非目錄與跨裝置；
// 缺層只建一層，建立前與結束都核對卷宗身分，避免拔碟後把根目錄建到內建碟。
const fsp = require('node:fs/promises');
const path = require('node:path');

function segmentsInside(root, dir) {
  if (typeof root !== 'string' || typeof dir !== 'string' || !root || !dir) {
    throw new Error('outside_backup_root');
  }
  const rel = path.relative(root, dir);
  if (rel === '') return [];
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('outside_backup_root');
  }
  const parts = rel.split(path.sep);
  if (parts.some(part => !part || part === '.' || part === '..')) throw new Error('outside_backup_root');
  return parts;
}

function assertDir(st, rootDev) {
  if (st.isSymbolicLink()) throw new Error('symlink');
  if (!st.isDirectory()) throw new Error('not_directory');
  if (rootDev !== null && st.dev !== rootDev) throw new Error('cross_device');
}

async function walk(root, dir, checkIdentity, create) {
  const parts = segmentsInside(root, dir);
  let current = root;
  let rootDev = null;
  for (let i = 0; i <= parts.length; i += 1) {
    if (i > 0) current = path.join(root, ...parts.slice(0, i));
    let st;
    try {
      st = await fsp.lstat(current);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      if (!create || i === 0) {
        await checkIdentity();
        throw new Error('missing_directory');
      }
      await checkIdentity();
      const parent = await fsp.lstat(path.dirname(current));
      assertDir(parent, rootDev);
      await fsp.mkdir(current);
      st = await fsp.lstat(current);
    }
    assertDir(st, i === 0 ? null : rootDev);
    if (i === 0) rootDev = st.dev;
  }
  await checkIdentity();
}

async function ensureBackupDir(root, dir, checkIdentity) {
  await walk(root, dir, checkIdentity, true);
}

async function checkBackupDir(root, dir, checkIdentity) {
  await walk(root, dir, checkIdentity, false);
}

module.exports = { ensureBackupDir, checkBackupDir };
