'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { openIndex } = require('../core/indexdb');
const { createDeletionService } = require('../electron/services/deletion');
const { makeTempDir, cleanup } = require('./helpers/tmpdir');

async function fixture(t, names = ['a', 'b']) {
  const dir = await makeTempDir('pb-deletion-');
  const root = path.join(dir, 'target');
  const db = openIndex(':memory:');
  t.after(async () => { db.close(); await cleanup(dir); });
  await fs.mkdir(root);
  const src = db.upsertSource({ kind: 'folder', path: path.join(dir, 'src') });
  const calls = [];
  const service = options => createDeletionService({ db, root, trashItem: async file => {
    calls.push(file);
    await fs.rename(file, path.join(dir, `trash-${calls.length}`));
  }, ...options });
  const files = names.map(name => path.join(root, name));
  for (const [i, file] of files.entries()) {
    await fs.writeFile(file, 'data');
    db.upsertAsset({ source_id: src.id, source_path: path.join(src.path, `${i}`), filename: names[i],
      size: 4, backup_status: 'done', dest_path: file });
  }
  db.replaceDuplicateGroups([{ kind: 'exact', ids: [1, 2] }]);
  return { db, dir, root, files, calls, service, api: service() };
}

test('混選共用檔、被替換的檔案及正常檔，只移除正常檔', async t => {
  const { api, db, files, calls } = await fixture(t, ['a', 'a', 'b', 'c']);
  await fs.writeFile(files[2], 'replacement');
  assert.deepEqual(await api.batch({ ids: [1, 3, 4] }), { blocked: 2, deleted: 1, missing: 0 });
  assert.deepEqual(calls, [files[3]]);
  assert.equal(db.listDone().length, 3);
});

test('同大小替換保留檔不可套用；共用檔任一筆雜湊不符不可永久清除', async t => {
  const { api, db, files, calls } = await fixture(t, ['a', 'b', 'a']);
  db.setSha256(1, await require('../core/hash').sha256Text('data'));
  await fs.writeFile(files[0], 'oops');
  assert.equal((await api.apply({ keepId: 1, deleteIds: [2] })).blocked, 1);
  assert.deepEqual(calls, []);
  db.db.prepare('UPDATE assets SET sha256=NULL WHERE id=1').run();
  db.setSha256(3, await require('../core/hash').sha256Text('data'));
  await assert.rejects(api.clearForReset({ mode: 'permanent' }), /cleanup_failed/);
  assert.equal(await fs.readFile(files[0], 'utf8'), 'oops');
});

test('重建索引不是來源：可清除重建檔與原有備份，保留未登記檔', async t => {
  const { api, root, db } = await fixture(t);
  await fs.writeFile(path.join(root, 'rebuilt.jpg'), 'photo');
  const result = await require('../core/rebuild').rebuildFromTarget({ db, root, readMeta: false });
  assert.equal(result.done, 1);
  await fs.writeFile(path.join(root, 'unknown.jpg'), 'keep');
  assert.equal((await api.clearForReset()).files, 3);
  assert.deepEqual(await fs.readdir(root), ['unknown.jpg']);
});

test('與重建同名的真實來源仍保護整個資料夾', async t => {
  const { api, root, db, calls } = await fixture(t);
  db.upsertSource({ kind: 'folder', path: root, label: '備份目標（重建）' });
  assert.equal((await api.clear()).failed, 2);
  assert.deepEqual(calls, []);
});

test('單次備份的隱藏來源仍保護原檔所在資料夾', async t => {
  const { api, root, db, calls } = await fixture(t);
  const source = db.getOrCreateHiddenSource();
  db.upsertAsset({ source_id: source.id, source_path: path.join(root, 'original.jpg'), filename: 'original.jpg' });
  assert.equal((await api.batch({ ids: [1, 2] })).blocked, 2);
  assert.deepEqual(calls, []);
});

test('重建來源的非自指原檔及其他目標的自指檔仍受保護', async t => {
  const { api, root, dir, files, db, calls } = await fixture(t, ['a', 'b', 'c']);
  const current = db.getOrCreateRebuildSource(root);
  const other = db.getOrCreateRebuildSource(dir);
  db.db.prepare('UPDATE assets SET source_id=?, source_path=? WHERE id=1').run(current.id, files[1]);
  db.db.prepare('UPDATE assets SET source_id=?, source_path=dest_path WHERE id=3').run(other.id);
  assert.equal((await api.batch({ ids: [2, 3] })).blocked, 2);
  assert.deepEqual(calls, []);
});

test('索引記錄互相矛盾的卷宗 UUID，不能任選一顆執行清除', async t => {
  const { service, db, calls } = await fixture(t);
  db.db.prepare('UPDATE assets SET dest_volume_uuid=filename').run();
  const api = service({ probe: async () => ({ ok: true, uuid: 'a' }) });
  await assert.rejects(api.clearForReset(), /uuid_mismatch/);
  assert.deepEqual(calls, []);
});

test('混選中未記錄 UUID 的檔案仍須依同目標其他記錄核對卷宗', async t => {
  const { service, db, calls } = await fixture(t);
  db.db.prepare("UPDATE assets SET dest_volume_uuid='disk' WHERE id=2").run();
  for (const uuid of ['other', null]) {
    const api = service({ probe: async () => ({ ok: true, uuid }) });
    await assert.rejects(api.batch({ ids: [1, 99] }), /uuid_mismatch/);
  }
  assert.deepEqual(calls, []);
});

test('保留共用實體檔：套用、舊版刪除、批次均不動共用檔與索引', async t => {
  const { api, db, calls } = await fixture(t, ['a', 'a']);
  assert.equal((await api.apply({ keepId: 1, deleteIds: [2] })).blocked, 1);
  assert.equal((await api.remove({ assetIds: [2] })).blocked[0].reason, 'shared_file');
  assert.equal((await api.batch({ ids: [2] })).blocked, 1);
  assert.equal(db.listDone().length, 2);
  assert.equal(db.listDuplicateGroups().length, 1);
  assert.deepEqual(calls, []);
  assert.equal((await api.batch({ ids: [1, 2, 2] })).deleted, 2);
  assert.equal(calls.length, 1);
  assert.equal(db.listDone().length, 0);
});

test('過期或跨組、保留 ID 無效、保留檔已遺失，整批阻擋', async t => {
  const { api, files, calls, db } = await fixture(t, ['a', 'b', 'c']);
  for (const args of [{ keepId: 1, deleteIds: [2], groupId: 2 }, { keepId: 1, deleteIds: [3] },
    { keepId: 1, deleteIds: [1] }, { keepId: 99, deleteIds: [2] }]) assert.equal((await api.apply(args)).blocked, 1);
  assert.equal((await api.remove({ assetIds: [1, 2] })).blocked.length, 2);
  assert.equal((await api.remove({ assetIds: [3] })).blocked.length, 1);
  await fs.unlink(files[0]);
  assert.equal((await api.apply({ keepId: 1, deleteIds: [2] })).blocked, 1);
  assert.deepEqual(calls, []);
  assert.equal(db.listDone().length, 3);
});

test('一般操作無法指定永久刪除，成功才更新索引與群組', async t => {
  const { api, db, files, calls } = await fixture(t);
  const result = await api.apply({ keepId: 1, deleteIds: [2], mode: 'permanent' });
  assert.equal(result.kept, 1);
  assert.deepEqual(calls, [files[1]]);
  assert.equal(db.getAsset(1).backup_status, 'done');
  assert.equal(db.getAsset(2).backup_status, 'pending');
  assert.deepEqual(db.listDuplicateGroups(), []);
});

test('拒絕來源、根目錄、硬連結、符號連結及經連結跳出根目錄', async t => {
  const { api, db, dir, root, files, calls } = await fixture(t, ['a', 'b', 'c', 'd', 'e']);
  const outside = path.join(dir, 'outside');
  await fs.writeFile(outside, 'source');
  await fs.unlink(files[0]);
  await fs.symlink(outside, files[0]);
  await fs.link(files[1], path.join(dir, 'hard'));
  await fs.symlink(dir, path.join(root, 'link'));
  db.db.prepare('UPDATE assets SET dest_path=? WHERE id=3').run(path.join(root, 'link', 'outside'));
  db.db.prepare('UPDATE assets SET dest_path=? WHERE id=4').run(root);
  db.db.prepare('UPDATE assets SET source_path=? WHERE id=1').run(files[4]);
  assert.equal((await api.clear()).failed, 5);
  assert.equal((await api.batch({ ids: [1, 2, 3, 4, 5] })).blocked, 5);
  assert.deepEqual(calls, []);
  assert.equal(await fs.readFile(outside, 'utf8'), 'source');
});

test('不建立離線目標；UUID 不符、查不到及未掛載時不刪', async t => {
  const { service, dir, calls } = await fixture(t);
  const absent = path.join(dir, 'absent');
  await assert.rejects(service({ root: absent }).clearForReset(), { code: 'ENOENT' });
  await assert.rejects(fs.stat(absent), { code: 'ENOENT' });
  for (const info of [{ ok: false }, { ok: true, uuid: null }, { ok: true, uuid: 'other' }]) {
    const api = service({ expectedUuid: 'disk', probe: async () => info });
    await assert.rejects(api.batch({ ids: [1] }), /uuid_mismatch|not_mounted/);
  }
  assert.deepEqual(calls, []);
});

test('清除失敗或刪除中途取消，禁止後續重置', async t => {
  const { service, db } = await fixture(t);
  const failed = service({ trashItem: async () => { throw new Error('denied'); } });
  await assert.rejects(failed.clearForReset(), err => err.result.failed === 2);
  assert.equal(db.listDone().length, 2);
  const c = new AbortController();
  const mid = service({ trashItem: async file => { await fs.unlink(file); c.abort(); } });
  await assert.rejects(mid.clearForReset({ signal: c.signal }), err => err.result.cancelled && err.result.files === 1);
  assert.equal(db.listDone().length, 1);
});

test('其他目標仍引用同一檔案，當前目標不得刪除', async t => {
  const { db, root, dir, files, service, calls } = await fixture(t);
  const api = service({ probe: async () => ({ ok: true, uuid: 'disk' }) });
  db.db.prepare('DELETE FROM asset_copies').run(); // 排除初始舊版投影
  db.activateTarget(dir, 'disk');
  await assert.rejects(api.clearForReset(), /target_changed/);
  db.db.prepare("UPDATE assets SET dest_path=?, backup_status='done' WHERE id=1").run(files[1]);
  db.activateTarget(root, 'disk');
  db.db.prepare("UPDATE assets SET dest_path=?, backup_status='done' WHERE id=2").run(files[1]);
  assert.equal((await api.batch({ ids: [2] })).blocked, 1);
  assert.deepEqual(calls, []);
});

test('完整重置可選永久刪除，只刪索引內的共用檔一次', async t => {
  const { api, files, calls } = await fixture(t, ['a', 'a']);
  const result = await api.clearForReset({ mode: 'permanent' });
  assert.equal(result.ok, true);
  assert.equal(result.files, 1);
  await assert.rejects(fs.stat(files[0]), { code: 'ENOENT' });
  assert.deepEqual(calls, []);
});
