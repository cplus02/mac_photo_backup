'use strict';
// 重複照片偵測（SPEC §3 FR-4）
// 1) SHA-256 完全相同 → exact 群組
// 2) pHash（DCT 低頻 8x8）→ 漢明距離 + 尺寸/長寬比門檻 → union-find 分群
//    候選配對用 8 個位元組 bucket（漢明距離 < 8 時必定至少一個位元組相同），避免 O(n²) 全比對。

const { stat } = require('node:fs/promises');
const { isAbsolute } = require('node:path');
const { setImmediate: yieldTurn } = require('node:timers/promises');
const { sha256File } = require('./hash');
const { phash, imageInfo } = require('./image');

const DEFAULT_THRESHOLD = 10; // 64-bit pHash 的漢明距離門檻
const MAX_SIDE_RATIO = 1.35; // 長寬比差距超過這個值就不算同圖（裁切／不同方向的照片）
const MAX_DIM_DIFF = 0.3; // 長/寬任一差距超過 30% 視為不同尺寸

function normalizeHash(value) {
  if (typeof value !== 'string') return null;
  const hex = value.trim().toLowerCase();
  return /^[0-9a-f]{16}$/.test(hex) ? hex : null;
}

/** 兩個 64-bit hex 的漢明距離；格式不對回 Infinity。 */
function hamming(aHex, bHex) {
  const a = normalizeHash(aHex);
  const b = normalizeHash(bHex);
  if (!a || !b) return Infinity;
  let distance = 0;
  for (let i = 0; i < 16; i += 1) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) {
      distance += x & 1;
      x >>= 1;
    }
  }
  return distance;
}

function idOf(asset) {
  return Number(asset.id);
}

function dimensions(asset) {
  return { w: Number(asset.width) || 0, h: Number(asset.height) || 0 };
}

function sizeSimilar(a, b) {
  const da = dimensions(a);
  const db = dimensions(b);
  if (!da.w || !da.h || !db.w || !db.h) return true; // 缺尺寸就不擋
  const ratioA = da.w / da.h;
  const ratioB = db.w / db.h;
  const ratioGap = ratioA > ratioB ? ratioA / ratioB : ratioB / ratioA;
  if (ratioGap > MAX_SIDE_RATIO) return false;
  const dw = Math.abs(da.w - db.w) / Math.max(da.w, db.w);
  const dh = Math.abs(da.h - db.h) / Math.max(da.h, db.h);
  return dw <= MAX_DIM_DIFF && dh <= MAX_DIM_DIFF;
}

/** 簡易 union-find */
function makeUnionFind() {
  const parent = new Map();
  const find = (x) => {
    if (!parent.has(x)) parent.set(x, x);
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root);
    let cur = x;
    while (parent.get(cur) !== root) {
      const next = parent.get(cur);
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  // 合併時保留組內最大邊距，避免輸出時再同步掃描所有配對。
  const distances = new Map();
  const union = (a, b, distance = 0) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
    distances.set(rb, Math.max(distance, distances.get(ra) || 0, distances.get(rb) || 0));
  };
  return { find, union, maxDistance: (i) => distances.get(find(i)) || 0 };
}

/**
 * @param {Array} assets { id, source_path, filename, size, width, height, sha256, phash, phash2, ... }
 * @param {{threshold?:number, onProgress?:Function, signal?:AbortSignal}} options
 */
async function detectDuplicates(assets, options = {}) {
  const { threshold = DEFAULT_THRESHOLD, onProgress, onHash, signal } = options;
  const list = Array.isArray(assets) ? assets.filter((a) => a && a.id !== undefined) : [];
  const total = list.length;
  const aborted = () => Boolean(signal && signal.aborted);
  const skippedIds = new Set();
  const records = [];

  const report = (phase, done) => {
    if (typeof onProgress !== 'function') return;
    try {
      onProgress({ done, total, phase });
    } catch {
      /* 進度回呼出錯不影響偵測 */
    }
  };

  // ---- 1) SHA-256 ----
  report('hash', 0);
  for (const asset of list) {
    if (aborted()) break;
    const photos = asset.source_path?.startsWith('photos://');
    const file = photos ? asset.dest_path : asset.source_path;
    // Photos 沒有實體備份時，不可以舊快取認定仍有可處理的副本。
    if (photos && (typeof file !== 'string' || !isAbsolute(file) || !(await stat(file).catch(() => null))?.isFile())) {
      skippedIds.add(idOf(asset));
      records.push({ asset, id: idOf(asset), skipped: true });
      report('hash', records.length);
      continue;
    }
    let sha = typeof asset.sha256 === 'string' && asset.sha256 ? asset.sha256 : null;
    if (!sha) {
      try {
        sha = await sha256File(file);
      } catch {
        sha = null;
        skippedIds.add(idOf(asset));
      }
      if (sha && typeof onHash === 'function') {
        try {
          onHash({ id: idOf(asset), sha256: sha });
        } catch {
          /* 回寫失敗不影響偵測 */
        }
      }
    }
    records.push({
      asset, file,
      id: idOf(asset),
      sha,
      phash: normalizeHash(asset.phash2) || normalizeHash(asset.phash),
      width: Number(asset.width) || 0,
      height: Number(asset.height) || 0,
      skipped: false,
    });
    report('hash', records.length);
  }

  // ---- 2) pHash + 尺寸（缺的自己算）----
  if (!aborted()) {
    let done = 0;
    report('phash', 0);
    for (const record of records) {
      if (aborted()) break;
      if (!record.skipped && !record.phash) {
        const hex = await phash(record.file);
        if (hex) {
          record.phash = hex;
          if (typeof onHash === 'function') {
            try {
              onHash({ id: record.id, phash2: hex });
            } catch {
              /* 回寫失敗不影響偵測 */
            }
          }
        } else {
          record.skipped = true;
          skippedIds.add(record.id);
        }
      }
      if (!record.skipped && (!record.width || !record.height)) {
        const info = await imageInfo(record.file);
        if (info) {
          record.width = info.width;
          record.height = info.height;
        }
      }
      done += 1;
      report('phash', done);
    }
  }

  // ---- 3) 先以 SHA-256 把「完全相同」串起來（用同一張 union-find 圖）----
  const uf = makeUnionFind();
  const indexOfId = new Map();
  records.forEach((record, index) => {
    indexOfId.set(record.id, index);
    uf.find(index);
  });

  const bySha = new Map();
  for (const record of records) {
    if (!record.sha) continue;
    if (!bySha.has(record.sha)) bySha.set(record.sha, []);
    bySha.get(record.sha).push(record);
  }
  for (const members of bySha.values()) {
    for (let i = 1; i < members.length; i += 1) {
      uf.union(indexOfId.get(members[0].id), indexOfId.get(members[i].id));
    }
  }

  // ---- 4) 近似重複：LSH bucket + union-find ----
  let candidates = 0;
  const hashed = records.filter((r) => r.phash && !r.skipped);
  if (hashed.length > 1 && !aborted()) {
    let compared = 0;
    // 每個位元組一個 bucket 表；漢明距離 < 8 時至少有一個位元組完全相同
    const buckets = [];
    for (let b = 0; b < 8; b += 1) buckets.push(new Map());
    hashed.forEach((record, index) => {
      for (let b = 0; b < 8; b += 1) {
        const key = record.phash.slice(b * 2, b * 2 + 2);
        const map = buckets[b];
        const bucket = map.get(key);
        if (bucket) bucket.push(index);
        else map.set(key, [index]);
        uf.find(index);
      }
    });

    const seenPairs = new Set();
    const pairKey = (i, j) => (i < j ? i + ':' + j : j + ':' + i);
    compare: for (let b = 0; b < 8 && !aborted(); b += 1) {
      for (const bucket of buckets[b].values()) {
        if (bucket.length < 2) continue;
        for (let x = 0; x < bucket.length; x += 1) {
          for (let y = x + 1; y < bucket.length; y += 1) {
            if (signal && ++candidates % 4096 === 0) {
              await yieldTurn();
              if (aborted()) break compare;
            }
            const i = bucket[x];
            const j = bucket[y];
            const key = pairKey(i, j);
            if (seenPairs.has(key)) continue;
            seenPairs.add(key);
            const a = hashed[i];
            const bRec = hashed[j];
            if (a.sha && a.sha === bRec.sha) continue; // 完全相同的不重複算近似
            if (!sizeSimilar(a, bRec)) continue;
            const distance = hamming(a.phash, bRec.phash);
            compared += 1;
            if (distance <= threshold) {
              uf.union(indexOfId.get(a.id), indexOfId.get(bRec.id), distance);
            }
          }
        }
      }
      report('compare', compared);
    }

  }

  // ---- 5) 輸出：每個連通元件就是一個「重複組」----
  const groups = [];
  const components = new Map();
  records.forEach((record, index) => {
    const root = uf.find(index);
    if (!components.has(root)) components.set(root, []);
    components.get(root).push({ record, index });
  });
  for (const members of components.values()) {
    if (members.length < 2) continue;
    const shas = new Set(members.map((m) => m.record.sha).filter(Boolean));
    const allSameSha = shas.size === 1 && members.every((m) => m.record.sha);
    const maxDistance = uf.maxDistance(members[0].index);
    groups.push({
      kind: allSameSha ? 'exact' : 'similar',
      ids: members.map((m) => m.record.id),
      distance: allSameSha ? null : maxDistance,
      files: members.map((m) => m.record.asset),
    });
  }
  // 組內張數多的排前面，方便先處理最明顯的重複
  groups.sort((a, b) => b.ids.length - a.ids.length);

  const updated = records
    .filter((r) => r.sha || r.phash)
    .map((r) => ({ id: r.id, sha256: r.sha, phash2: r.phash }));

  return { groups, cancelled: aborted(), scanned: records.length, skipped: skippedIds.size, threshold, updated };
}

module.exports = { detectDuplicates, hamming, DEFAULT_THRESHOLD, sizeSimilar };
