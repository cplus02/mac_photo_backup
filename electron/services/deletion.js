'use strict';
const { unlink } = require('node:fs/promises');
const { deletionPlan, clearBackupData } = require('../../core/cleanup');

// 每次操作由主程序鎖定作業、取得當下的索引和設定；IPC 參數不得覆蓋這些依賴。
function createDeletionService({ db, root, expectedUuid, trashItem, probe }) {
  const options = { db, root, expectedUuid, probe };

  async function trash(ids, action, keepId, groupId) {
    const out = { deleted: [], blocked: [], missing: [] };
    if (!Array.isArray(ids) || !ids.length || !ids.every(id => Number.isSafeInteger(id) && id > 0)) throw new Error('invalid_ids');
    const selected = new Set(ids);
    const reject = reason => ({ ...out, blocked: [...selected].map(id => ({ id, reason })) });
    const plan = await deletionPlan(options, selected);
    if (action !== 'batch') {
      const groups = db.listDuplicateGroups();
      const keepers = new Set();
      if (action === 'apply') {
        if (!Number.isSafeInteger(keepId) || selected.has(keepId)) return reject('invalid_keep');
        // 舊版 IPC 沒有 groupId，仍必須與目前群組完整吻合，不能只核對部分成員。
        const matches = groups.filter(group => (groupId === undefined || group.groupId === groupId) &&
          group.assets.length === selected.size + 1 && group.assets.some(a => a.id === keepId) &&
          group.assets.every(a => a.id === keepId || selected.has(a.id)));
        if (matches.length !== 1) return reject('stale_group');
        keepers.add(keepId);
      } else {
        const found = new Set();
        for (const { assets } of groups) {
          const drops = assets.filter(a => selected.has(a.id));
          if (!drops.length) continue;
          const keep = assets.find(a => !selected.has(a.id));
          if (!keep) return reject('invalid_keep');
          keepers.add(keep.id);
          drops.forEach(a => found.add(a.id));
        }
        if (found.size !== selected.size) return reject('stale_group');
      }
      try {
        for (const id of keepers) {
          if ((await plan.inspect([plan.byId.get(id)], false)).missing) return reject('missing_keep');
        }
      } catch { return reject('invalid_keep'); }
    }

    const files = new Map();
    for (const id of selected) {
      const row = plan.byId.get(id);
      if (!row) {
        if (action !== 'batch') return reject('stale_group');
        out.blocked.push({ id, reason: 'not_backed_up' });
        continue;
      }
      if (!files.has(row.dest_path)) files.set(row.dest_path, []);
      files.get(row.dest_path).push(row);
    }
    for (const rows of files.values()) {
      const members = rows.map(row => row.id);
      try {
        if (rows.some(row => row.dest_volume_uuid && row.dest_volume_uuid !== plan.target.uuid)) throw new Error('uuid_mismatch');
        const { file, missing } = await plan.inspect(rows);
        if (!missing) await trashItem(file);
        plan.forget(members);
        out[missing ? 'missing' : 'deleted'].push(...members);
      } catch (err) {
        for (const id of members) out.blocked.push({ id, reason: err.message });
      }
    }
    return out;
  }

  function counts({ deleted, blocked, missing }) {
    return { deleted: deleted.length, blocked: blocked.length, missing: missing.length };
  }
  function clear({ mode = 'trash', signal, onEvent } = {}) {
    if (!['trash', 'permanent'].includes(mode)) throw new Error('invalid_mode');
    return clearBackupData({ ...options, signal, onEvent, deleteFn: mode === 'permanent' ? unlink : trashItem });
  }
  return {
    batch: async ({ ids }) => counts(await trash(ids, 'batch')),
    remove: ({ assetIds }) => trash(assetIds, 'remove'),
    async apply({ keepId, deleteIds, groupId }) {
      const result = await trash(deleteIds, 'apply', keepId, groupId);
      return { ...counts(result), kept: result.blocked.length ? null : keepId };
    },
    clear,
    async clearForReset(opts) {
      const result = await clear(opts);
      if (!result.ok || opts?.signal?.aborted) {
        throw Object.assign(new Error(result.cancelled ? 'cleanup_cancelled' : 'cleanup_failed'), { result });
      }
      return result;
    },
  };
}

module.exports = { createDeletionService };
