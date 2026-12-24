'use strict';
/* 照片備份 renderer：只透過 preload 的 window.api 與主程序溝通 */

const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));
const esc = (s) =>
  String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const KIND_TEXT = { photo: '照片', video: '影片', raw: 'RAW', live: 'Live', screenshot: '截圖' };

const state = {
  settings: null,
  rule: { tokens: [], templates: {}, kindLabels: {} },
  target: null,
  sources: [],
  assets: [],
  total: 0,
  tree: { rows: [], total: 0 },
  loadingMore: false,
  // App 啟動自動重掃整批進行中：只鎖每列操作與互斥按鈕、顯示取消鈕，不佔用手動備份。
  startupScan: false,
  stats: null,
  runs: [],
  filter: { status: 'all', kind: 'all', search: '', year: '', date: '', camera: '', from: '', to: '', sort: 'date_desc' },
  selected: new Set(),
  dupKeep: new Map(),
  lang: 'zh',
  view: 'large',
  sel: -1,
  expanded: new Set(),
  treeNodes: [],
  treeSel: -1,
  viewer: { open: false, index: 0, info: false, zoom: 'fit' },
  ctxAsset: null,
  gridLimit: 300,
  dups: [],
  dupSelection: new Set(),
  ruleDraft: { segments: [], active: 0 },
  get busy() { return !!workflow.job; },
};

/* ---------- 格式化 ---------- */
function fmtBytes(n) {
  if (n === null || n === undefined) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return (i === 0 ? v : v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)) + ' ' + units[i];
}
const fmtNum = (n) => Number(n || 0).toLocaleString('zh-Hant');
function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function fmtDuration(startIso, endIso) {
  if (!startIso || !endIso) return '—';
  const ms = new Date(endIso) - new Date(startIso);
  if (!(ms > 0)) return '—';
  const s = Math.round(ms / 1000);
  return s >= 60 ? Math.floor(s / 60) + 'm ' + (s % 60) + 's' : s + 's';
}
const fileUrl = (p) => 'file://' + encodeURI(p).replace(/#/g, '%23').replace(/\?/g, '%3F');

function setText(sel, text) {
  $$(sel).forEach((node) => {
    node.textContent = text;
  });
  $$(sel).forEach((node) => {
    node.title = text;
  });
}

/* ---------- 頁籤 ---------- */
function switchTab(name) {
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + name));
  if (name === 'browse') renderBrowse();
  if (name === 'dash') renderDash();
  if (name === 'runs') renderRuns();
  if (name === 'settings') renderSettings();
}

/* ---------- 資料載入 ---------- */
async function refreshAll() {
  const settings = await window.api.settings.get();
  // 外接碟上線要時間：首次檢查會等幾秒再判定，避免一開 App 就閃紅燈
  const [target, sources, stats, runs] = await Promise.all([
    window.api.target.check({ waitMs: settings.targetCheckWaitMs ?? 4000 }),
    window.api.sources.list(),
    window.api.assets.stats(),
    window.api.runs(),
  ]);
  state.settings = settings;
  state.ruleDraft = { segments: JSON.parse(JSON.stringify(settings.ruleTemplate.segments)), active: 0 };
  state.target = target;
  state.sources = sources;
  state.stats = stats;
  state.runs = runs;
  renderTargets();
  renderNav();
  renderSources();
  renderDash();
  renderRuns();
  renderSettings();
  await Promise.all([loadAssets(), loadDups(), refreshRetryButton(sources)]);
}

const PAGE_SIZE = 300;

/** 載入清單（append = 接續下一頁，捲到底自動載入；不再有 2000 筆上限）。 */
async function loadAssets({ append = false } = {}) {
  const f = state.filter;
  const offset = append ? state.assets.length : 0;
  const treeFilter = { status: f.status, kind: f.kind, search: f.search, from: f.from, to: f.to };
  const [list, tree] = await Promise.all([
    window.api.assets.list({
      status: f.status,
      kind: f.kind,
      search: f.search,
      year: f.year,
      date: f.date,
      camera: f.camera,
      from: f.from,
      to: f.to,
      sort: f.sort,
      limit: PAGE_SIZE,
      offset,
    }),
    window.api.treeCounts(treeFilter),
  ]);
  state.assets = append ? state.assets.concat(list.rows) : list.rows;
  state.total = list.total;
  state.tree = tree;
  if (!append) {
    state.sel = -1;
    state.gridLimit = PAGE_SIZE;
  }
  state.gridLimit = Math.max(state.gridLimit, state.assets.length);
  renderNav();
  renderBrowse();
  updateStatusBar();
  updateStatusLabels();
}

/* ---------- 目標 / 環境 ---------- */
// 外接碟可能比 App 慢上線：背景每 5 秒重試，接上就自動恢復（不用手動重選目標）
let targetPollTimer = null;
let targetMissingSince = 0;

function stopTargetPoll() {
  if (targetPollTimer) {
    clearInterval(targetPollTimer);
    targetPollTimer = null;
  }
}

function startTargetPoll() {
  if (targetPollTimer) return;
  if (!targetMissingSince) targetMissingSince = Date.now();
  const interval = (state.settings && state.settings.targetPollMs) || 5000;
  targetPollTimer = setInterval(async () => {
    if (state.busy) return; // 備份過程自己會等，不重複檢查
    try {
      const t = await window.api.target.check({ waitMs: 1500 });
      state.target = t;
      renderTargets();
      if (t.ok) {
        stopTargetPoll();
        log('備份目標已連接：' + ((state.settings && state.settings.backupRoot) || ''));
        await refreshAll();
      }
    } catch {
      /* 下一輪再試 */
    }
  }, interval);
}
function renderTargets() {
  const target = state.target || {};
  const root = (state.settings && state.settings.backupRoot) || '—';
  setText('[data-dest-path]', root);
  const waiting = !target.ok && (target.reason === 'not_mounted' || target.reason === 'not_directory') && targetMissingSince && Date.now() - targetMissingSince < 120000;
  const pill = target.ok ? '可用' : waiting ? '等待中' : target.reason === 'not_mounted' || target.reason === 'not_directory' ? '未連接' : '不可用';
  $$('[data-dest-pill]').forEach((node) => {
    node.textContent = t(pill);
    node.className = 'pill ' + (target.ok ? 'ok' : waiting ? 'warn' : target.reason === 'not_mounted' || target.reason === 'not_directory' ? 'bad' : 'warn');
  });
  const meta = target.ok
    ? (target.info && target.info.name ? target.info.name : '本機') + ' · 剩餘 ' + fmtBytes(target.freeBytes)
    : target.reason === 'not_mounted'
      ? '外接碟未連接：接上後重新整理即可'
      : '目標無法使用：' + (target.reason || '未知');
  setText('[data-dest-meta]', meta);

  // 側欄燈號：綠=可用、黃=等待中／檢查中、紅=逾時仍找不到
  const badge = $('#envBadge');
  badge.classList.remove('ok', 'warn', 'bad');
  const unavailable = target.reason === 'not_mounted' || target.reason === 'not_directory';
  const waitingMs = targetMissingSince ? Date.now() - targetMissingSince : 0;
  const giveUpMs = 120000; // 等超過 2 分鐘才轉紅
  const stillWaiting = !target.ok && unavailable && waitingMs < giveUpMs;
  badge.classList.add(target.ok ? 'ok' : stillWaiting ? 'warn' : 'bad');
  const env = $('#envText');
  const reasonText = {
    not_mounted: '備份目標未連接',
    not_directory: '目標路徑不是資料夾',
    uuid_mismatch: '目標磁碟與先前不同，請重新指定',
    not_writable: '目標不可寫入',
    volume_info_failed: '讀不到目標磁碟資訊',
  };
  env.textContent = target.ok
    ? '備份目標已連接'
    : stillWaiting
      ? '等待外接碟上線…（' + Math.round(waitingMs / 1000) + 's）'
      : reasonText[target.reason] || '備份目標不可用：' + (target.reason || '未知');
  const waited = target.attempts > 1 ? '（檢查 ' + target.attempts + ' 次、' + Math.round((target.waitedMs || 0) / 1000) + ' 秒）' : '';
  env.title = env.textContent + waited + (root ? ' · ' + root : '');
  badge.title = env.title;

  // 目標還沒就緒 → 背景持續重試，接上自動恢復
  if (!target.ok) {
    startTargetPoll();
  } else {
    targetMissingSince = 0;
    stopTargetPoll();
  }

  $('#dashSpace').textContent = target.ok ? fmtBytes(target.freeBytes) : '—';
  setText('#dashSpaceNote', target.ok ? root : meta);

  const tree = $('#dashTree');
  const segs = window.__lastPreviewSegments || [];
  tree.innerHTML = segs.length
    ? '<span class="y">' + esc(segs[0]) + '/</span><br>&nbsp;&nbsp;' + esc(segs[1] || '') + '/<br>&nbsp;&nbsp;&nbsp;&nbsp;<span class="cam">' + esc(segs[2] || '') + '/</span> IMG_0001.jpg …'
    : '—';
}

function renderNav() {
  $('#navSources').textContent = state.sources.filter((s) => s.enabled).length || '—';
  $('#navAssets').textContent = state.stats ? fmtNum(state.stats.total) : '—';
  $('#navDup').textContent = '—';
}

/* ---------- 總覽 ---------- */
function renderDash() {
  const st = state.stats || { total: 0, done: 0, pending: 0, doneBytes: 0, pendingBytes: 0 };
  $('#dashTotal').textContent = fmtNum(st.total);
  $('#dashKinds').textContent = st.total ? '已備份 ' + fmtNum(st.done) + ' · 待備份 ' + fmtNum(st.pending) : '尚未掃描';
  $('#dashDone').textContent = fmtNum(st.done);
  $('#dashDoneNote').textContent = fmtBytes(st.doneBytes) + (st.total ? ' · ' + ((st.done / st.total) * 100).toFixed(1) + '%' : '');
  $('#dashPending').textContent = fmtNum(st.pending);
  $('#dashPendingNote').textContent = fmtBytes(st.pendingBytes);
  const body = $('#dashSources');
  body.innerHTML = state.sources.length
    ? state.sources
        .map((s) => {
          const pill = s.enabled ? '<span class="pill ok">已啟用</span>' : '<span class="pill mut">已停用</span>';
          return (
            '<tr><td><div class="src-name" title="' + esc(s.label || s.path) + '">' + esc(s.label || s.path) + '</div>' +
            '<div class="src-sub" title="' + esc(s.path) + '">' + esc(s.path) + '</div></td>' +
            '<td><div class="src-status">' + pill + '</div></td>' +
            '<td class="mono src-num">' + esc(s.last_scanned_at ? fmtScanTime(s.last_scanned_at).replace('掃描 ', '') : '—') + '</td></tr>'
          );
        })
        .join('')
    : '<tr><td class="empty" colspan="3">尚未新增來源，按「管理來源」加入資料夾</td></tr>';
}

/* ---------- 備份來源 ---------- */
// 掃描時間縮短到「今天 15:23 / 12-20 15:23」，避免狀態欄折行
function fmtScanTime(iso) {
  if (!iso) return t('尚未掃描');
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '尚未掃描';
  const p = (n) => String(n).padStart(2, '0');
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return t('掃描') + ' ' + (sameDay ? t('今天') : p(d.getMonth() + 1) + '-' + p(d.getDate())) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function renderSources() {
  // 整批自動重掃時逐列重掃／移除會和批次衝突，先鎖住（不影響備份）。
  const rowLock = state.startupScan ? ' disabled' : '';
  const rows = state.sources.map((s) => {
    const kindTag = (s.kind === 'photos' ? 'Photos' : t('資料夾')) + (s.temporary ? ' · ' + t('臨時') : '');
    const kindClass = s.kind === 'photos' ? 'photos' : 'folder';
    const pill = !s.enabled
      ? '<span class="pill mut">' + t('已停用') + '</span>'
      : s.available === false
        ? '<span class="pill bad">' + t('未連接') + '</span>'
        : '<span class="pill ok">' + t('可用') + '</span>';
    const when = fmtScanTime(s.last_scanned_at);
    const label = s.label || s.path;
    const sub = kindTag + ' · ' + s.path;
    return (
      '<tr><td><div class="src-name" title="' + esc(label) + '">' + esc(label) + '</div>' +
      '<div class="src-sub" title="' + esc(sub) + '"><span class="src-kind ' + kindClass + '" title="' + esc(kindTag) + '">' + esc(kindTag) + '</span><span title="' + esc(s.path) + '">' + esc(s.path) + '</span></div></td>' +
      '<td><div class="src-status">' + pill + '</div><div class="src-time" title="' + esc(s.last_scanned_at ? fmtTime(s.last_scanned_at) : t('尚未掃描')) + '">' + esc(when) + '</div></td>' +
      '<td class="mono src-num">' + fmtNum(s.done) + '</td>' +
      '<td class="mono src-num">' + fmtNum(s.pending) + '</td>' +
      '<td><div class="act-cell">' +
      '<button class="btn small act-a ' + (s.enabled ? 'warn' : '') + '" data-act="toggle" data-id="' + s.id + '">' + (s.enabled ? '<i class="fa-solid fa-pause"></i> ' + t('停用') : '<i class="fa-solid fa-play"></i> ' + t('啟用')) + '</button>' +
      '<button class="btn small act-b" data-act="rescan" data-id="' + s.id + '"' + rowLock + '><i class="fa-solid fa-arrows-rotate"></i> ' + t('重掃') + '</button>' +
      '<button class="btn small primary pri" data-act="backup" data-id="' + s.id + '"><i class="fa-solid fa-cloud-arrow-up"></i> ' + t('備份') + '</button>' +
      '<button class="btn small act-a cancel" data-act="remove" data-id="' + s.id + '"' + rowLock + '><i class="fa-solid fa-trash-can"></i> ' + t('移除') + '</button>' +
      '</div></td></tr>'
    );
  });
  $('#srcBody').innerHTML = rows.length ? rows.join('') : '<tr><td class="empty" colspan="5">尚未新增來源</td></tr>';
}

/* ---------- 記錄 ---------- */
function renderRuns() {
  const rows = state.runs.map((r) => {
    const incomplete = !r.finished_at || r.note === 'interrupted';
    const partial = r.failed > 0 || r.copied + r.skipped < r.total || r.note === 'partial';
    const status = incomplete ? t('未完成') : partial ? t('部分完成') : t('完成');
    const res = '<span class="pill ' + (incomplete || partial ? 'warn' : 'ok') + '" title="' + status + '">' + status + '</span>';
    const src = state.sources.find((s) => s.id === r.source_id);
    return (
      '<tr><td class="mono">' + esc(fmtTime(r.started_at)) + '</td><td title="' + esc(src ? src.path : '') + '">' + esc(src ? src.label : '—') +
      '</td><td class="mono">' + fmtNum(r.copied) + '</td><td class="mono">' + fmtNum(r.skipped) + '</td><td class="mono">' + fmtNum(r.failed) +
      '</td><td class="mono">' + fmtDuration(r.started_at, r.finished_at) + '</td><td>' + res + '</td></tr>'
    );
  });
  $('#runsBody').innerHTML = rows.length ? rows.join('') : '<tr><td class="empty" colspan="7">還沒有備份记录</td></tr>';
}

/* ---------- 記錄串流 ---------- */
const logLines = [];
function log(text, cls) {
  const stamp = new Date().toLocaleTimeString('zh-Hant', { hour12: false });
  logLines.push({ stamp: stamp, text: text, cls: cls || '' });
  if (logLines.length > 200) logLines.shift();
  paintLog();
}
function paintLog() {
  const html = logLines.length
    ? logLines
        .map((l) => '<span class="dim">[' + esc(l.stamp) + ']</span> <span class="' + esc(l.cls) + '">' + esc(l.text) + '</span>')
        .join('<br>')
    : '<span class="dim">—</span>';
  $('#logBox').innerHTML = html;
  $('#dashLog').innerHTML = html;
  $('#logBox').scrollTop = $('#logBox').scrollHeight;
  const last = logLines[logLines.length - 1];
  const hint = $('#logHint');
  hint.textContent = last ? last.stamp + ' ' + last.text : '';
  hint.title = hint.textContent;
}

/* ---------- 照片瀏覽 ---------- */
function buildTree() {
  const years = new Map();
  for (const row of (state.tree && state.tree.rows) || []) {
    const year = row.year;
    const date = row.date;
    const camera = row.camera;
    if (!years.has(year)) years.set(year, new Map());
    const dates = years.get(year);
    if (!dates.has(date)) dates.set(date, new Map());
    const cams = dates.get(date);
    cams.set(camera, (cams.get(camera) || 0) + row.n);
  }
  const nodes = [];
  const yearKeys = Array.from(years.keys()).sort().reverse();
  for (const y of yearKeys) {
    const dates = years.get(y);
    const yearCount = Array.from(dates.values()).reduce((s, m) => s + Array.from(m.values()).reduce((x, n) => x + n, 0), 0);
    const expanded = state.expanded.has(y);
    nodes.push({ key: 'y:' + y, level: 0, label: y, count: yearCount, expanded: expanded, year: y, date: '', camera: '', caret: expanded ? '▾' : '▸' });
    if (!expanded) continue;
    for (const d of Array.from(dates.keys()).sort().reverse()) {
      const cams = dates.get(d);
      const dateCount = Array.from(cams.values()).reduce((x, n) => x + n, 0);
      const dExpanded = state.expanded.has(y + '|' + d);
      nodes.push({ key: 'd:' + d, level: 1, label: d, count: dateCount, expanded: dExpanded, year: y, date: d, camera: '', caret: dExpanded ? '▾' : '▸' });
      if (!dExpanded) continue;
      for (const c of Array.from(cams.keys()).sort()) {
        nodes.push({ key: 'c:' + d + '|' + c, level: 2, label: c, count: cams.get(c), expanded: false, year: y, date: d, camera: c, caret: '' });
      }
    }
  }
  state.treeNodes = nodes;
}

function renderTree() {
  const root = $('#treeRoot');
  const treeTotal = (state.tree && state.tree.total) || 0;
  const html = ['<div class="tnode" data-idx="-1" title="清除篩選"><span class="caret"></span><span class="tlabel">全部照片</span><span class="tcount">' + fmtNum(treeTotal) + '</span></div>'];
  state.treeNodes.forEach((n, i) => {
    html.push(
      '<div class="tnode lv' + n.level + (state.treeSel === i ? ' sel' : '') + '" data-idx="' + i + '" title="' + esc(n.label) + '">' +
        '<span class="caret">' + esc(n.caret) + '</span><span class="tlabel">' + esc(n.label) + '</span>' +
        '<span class="tcount">' + fmtNum(n.count) + '</span></div>',
    );
  });
  root.innerHTML = html.join('');
}

function applyTreeFilter(node) {
  if (!node) {
    state.filter.year = '';
    state.filter.date = '';
    state.filter.camera = '';
  } else {
    state.filter.year = node.year;
    state.filter.date = node.date;
    state.filter.camera = node.camera;
  }
  state.sel = -1;
  loadAssets();
}

function nodeHtml(a, idx, view, topPx) {
  const kind = KIND_TEXT[a.kind] || '照片';
  const isSel = idx === state.sel ? ' sel' : '';
  const isMulti = state.selected.has(a.id) ? ' multi' : '';
  const ext = (a.filename || '').split('.').pop().toUpperCase();
  const thumb = a.kind === 'video'
    ? '<div class="ph ph-video" data-video="' + a.id + '">▶ ' + esc(ext) + '</div>'
    : '<div class="ph" data-thumb="' + a.id + '">' + esc(ext) + '</div>';
  const badges =
    (a.backup_status === 'done' ? '' : '<span class="badge dup">未備份</span>') +
    (a.favorite ? '<span class="badge fav">★</span>' : '');
  if (view === 'list') {
    const pos = topPx === undefined ? '' : ' style="top:' + topPx + 'px"';
    return (
      '<div class="lrow vrow' + isSel + isMulti + '" data-idx="' + idx + '"' + pos + '>' +
      '<div class="thumb" style="position:relative">' + thumb + '</div>' +
      '<span class="nm" title="' + esc(a.source_path) + '">' + esc(a.filename) + '</span>' +
      '<span class="kindcell"><span class="kind">' + esc(kind) + '</span></span>' +
      '<span class="mut dim">' + esc(a.width ? a.width + '×' + a.height : '—') + '</span>' +
      '<span class="mut sz">' + fmtBytes(a.size) + '</span>' +
      '<span><span class="pill ' + (a.backup_status === 'done' ? 'ok' : a.backup_status === 'failed' ? 'bad' : 'mut') + '">' +
      (a.backup_status === 'done' ? '已備份' : a.backup_status === 'failed' ? '失敗' : '待備份') + '</span></span></div>'
    );
  }
  return (
    '<div class="tile' + isSel + isMulti + '" data-idx="' + idx + '">' +
    '<button class="favbtn' + (a.favorite ? ' on' : '') + '" data-fav="' + a.id + '" title="' + (a.favorite ? '取消最愛' : '標記最愛') + '">' + '<i class="' + (a.favorite ? 'fa-solid' : 'fa-regular') + ' fa-star"></i></button>' +
    badges + thumb +
    '<div class="meta"><span title="' + esc(a.filename) + '">' + esc(a.filename) + '</span><span>' + esc(kind) + '</span></div></div>'
  );
}

const VROW_H = 47; // 44px 列高 + 3px 間距

function renderGrid() {
  const root = $('#gridRoot');
  const view = state.view;
  if (!state.assets.length) {
    root.className = '';
    root.style.height = '';
    const hint = EMPTY_HINTS[state.filter.status];
  root.innerHTML = hint
    ? '<div class="empty"><b>' + esc(hint.title) + '</b>' + esc(hint.body) + '</div>'
    : '<div class="empty"><b>沒有符合條件的照片</b>先到「備份來源」新增來源並執行備份，index 有資料後就會出現在這裡。</div>';
    return;
  }
  if (view === 'list') {
    root.className = 'listwrap';
    renderListWindow();
    return;
  }
  root.className = '';
  root.style.height = '';
  const limit = Math.min(state.gridLimit, state.assets.length);
  const groups = new Map();
  for (let i = 0; i < limit; i += 1) {
    const a = state.assets[i];
    const key = a.captured_at || 'UNKNOWN_YEAR';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ a: a, i: i });
  }
  const html = [];
  for (const [key, items] of groups) {
    const first = items[0].a;
    const gpath = [first.captured_at ? first.captured_at.slice(0, 4) : 'UNKNOWN_YEAR', first.captured_at || 'UNKNOWN_DATE', first.camera_model || 'UNKNOWN_CAMERA'].join('/');
    html.push('<div class="group-head"><b>' + esc(key) + '</b><span class="gpath" title="' + esc(gpath) + '">' + esc(gpath) + '</span><span class="cnt">' + fmtNum(items.length) + ' 張</span></div>');
    html.push('<div class="grid' + (view === 'small' ? ' small' : view === 'large' ? ' large' : '') + '">');
    html.push(items.map((it) => nodeHtml(it.a, it.i, view)).join(''));
    html.push('</div>');
  }
  if (limit < state.assets.length) {
    html.push('<div class="empty">已顯示 ' + fmtNum(limit) + ' / ' + fmtNum(state.assets.length) + ' 張，繼續往下捲動會自動載入</div>');
  }
  root.innerHTML = html.join('');
  requestThumbs();
  requestVideoThumbs();
}

// 列表檢視只畫可見範圍，上萬筆也不會卡
function renderListWindow() {
  const root = $('#gridRoot');
  const scroller = $('#gridScroll');
  const total = state.assets.length;
  const viewH = scroller.clientHeight || 640;
  const top = scroller.scrollTop;
  const start = Math.max(0, Math.floor(top / VROW_H) - 4);
  const end = Math.min(total, start + Math.ceil(viewH / VROW_H) + 8);
  const rows = [];
  for (let i = start; i < end; i += 1) rows.push(nodeHtml(state.assets[i], i, 'list', i * VROW_H));
  root.style.height = total * VROW_H + 'px';
  root.innerHTML = rows.join('');
  requestThumbs();
  requestVideoThumbs();
}

function renderBrowse() {
  buildTree();
  renderTree();
  renderGrid();
  updateStatusBar();
}

/** 狀態選單顯示即時數量，讓使用者知道切過去會看到什麼。 */
function updateStatusLabels() {
  const sel = $('#statusSel');
  if (!sel || !state.stats) return;
  const s = state.stats;
  const labels = {
    all: '全部狀態（' + fmtNum(s.total) + '）',
    pending: '未備份（' + fmtNum(s.pending) + '）',
    done: '已備份（' + fmtNum(s.done) + '）',
    favorite: '最愛（' + fmtNum(s.favorite || 0) + '）',
    duplicate: '重複照片（' + fmtNum(s.duplicateAssets || 0) + '）',
    dupMarked: '重複候選（' + fmtNum(s.dupMarked || 0) + '）',
  };
  for (const option of sel.options) {
    const text = labels[option.value];
    if (text) option.textContent = text;
  }
}

/** 各篩選的空狀態說明（順便告訴使用者怎麼產生這些項目）。 */
const EMPTY_HINTS = {
  pending: {
    title: '目前沒有未備份的照片',
    body: '新加入的來源、或目標檔案被手動刪除（可到來源頁按「驗證備份」檢查）時，會出現在這裡。',
  },
  done: { title: '還沒有已備份的照片', body: '在來源頁按「開始備份」，完成的照片就會出現在這裡。' },
  favorite: {
    title: '還沒有標記最愛',
    body: '開大圖後按 F，或在網格上按 ⌘／Shift 多選後按批次列的「★ 最愛」。',
  },
  duplicate: {
    title: '目前沒有偵測到重複',
    body: '到「重複照片」頁按「重新偵測」，會用 SHA-256 與 pHash 比對。',
  },
  dupMarked: {
    title: '還沒有標記重複候選',
    body: '開大圖後按 D 可把這張標成重複候選。',
  },
};

function updateStatusBar() {
  $('#sbCount').textContent = fmtNum(state.total) + ' 張' + (state.selected.size ? '（已選 ' + state.selected.size + '）' : '');
  updateBatchBar();
  const a = state.assets[state.sel];
  $('#sbSel').textContent = a ? a.filename + (a.captured_at ? ' · ' + a.captured_at : '') : '—';
  $('#sbSel').title = a ? a.source_path : '';
}

/* ---------- 縮圖 ---------- */
const thumbCache = new Map();
let lastClick = { idx: -1, at: 0 };

/** 只更新選取樣式，不重建 DOM——否則第二次點擊會落在新元素，dblclick 永遠不會觸發。 */
function paintSelection() {
  $$('#gridRoot [data-idx]').forEach((el) => {
    const idx = Number(el.dataset.idx);
    const asset = state.assets[idx];
    el.classList.toggle('sel', idx === state.sel);
    el.classList.toggle('multi', asset ? state.selected.has(asset.id) : false);
  });
}

async function requestThumbs(selector) {
  const els = $$(selector || '#gridRoot [data-thumb]').filter((el) => !el.dataset.done);
  let cursor = 0;
  const worker = async () => {
    while (cursor < els.length) {
      const el = els[cursor];
      cursor += 1;
      el.dataset.done = '1';
      const id = Number(el.dataset.thumb);
      let thumbPath = thumbCache.get(id);
      if (thumbPath === undefined) {
        try {
          thumbPath = await window.api.assets.thumb(id);
        } catch {
          thumbPath = null;
        }
        thumbCache.set(id, thumbPath);
      }
      if (!thumbPath) continue;
      el.textContent = '';
      el.style.backgroundImage = 'url("' + fileUrl(thumbPath).replace(/"/g, '%22') + '")';
      el.style.backgroundSize = 'cover';
      el.style.backgroundPosition = 'center';
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

let videoObserver = null;
function ensureVideoObserver() {
  if (videoObserver || typeof IntersectionObserver !== 'function') return videoObserver;
  videoObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const el = entry.target;
        videoObserver.unobserve(el);
        loadVideoTile(el);
      }
    },
    { root: null, rootMargin: '300px' },
  );
  return videoObserver;
}

/** 影片首格：只有進入（或接近）視窗時才建立 <video>，避免大量解碼器拖慢介面。 */
async function loadVideoTile(el) {
  if (!el || el.dataset.done) return;
  el.dataset.done = '1';
  const id = Number(el.dataset.video);
  const p = await mediaPath(id);
  if (!p) return;
  el.textContent = '';
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.preload = 'metadata';
  v.src = fileUrl(p) + '#t=0.4';
  v.addEventListener(
    'error',
    () => {
      v.remove();
      el.textContent = '▶ 無法預覽';
      el.dataset.broken = '1';
    },
    { once: true },
  );
  el.appendChild(v);
}

function requestVideoThumbs(selector) {
  const els = $$(selector || '#gridRoot [data-video]').filter((el) => !el.dataset.observed);
  const observer = ensureVideoObserver();
  for (const el of els) {
    el.dataset.observed = '1';
    if (observer) observer.observe(el);
    else loadVideoTile(el);
  }
}

/* ---------- 檢視器 ---------- */
const ZOOM_STEPS = [1, 1.5, 2, 3, 4]; // 相對「實際大小」的倍率；預設為符合視窗
function isFit() {
  return state.viewer.zoom === 'fit';
}
const mediaCache = new Map();
const previewCache = new Map();

async function mediaPath(id) {
  if (mediaCache.has(id)) return mediaCache.get(id);
  try {
    const res = await window.api.assets.media(id);
    const p = res ? res.path : null;
    mediaCache.set(id, p);
    return p;
  } catch {
    mediaCache.set(id, null);
    return null;
  }
}

async function previewPath(id) {
  if (previewCache.has(id)) return previewCache.get(id);
  try {
    const p = await window.api.assets.preview(id, 1600);
    previewCache.set(id, p);
    return p;
  } catch {
    previewCache.set(id, null);
    return null;
  }
}

// Chromium 解不開的格式：直接走預覽圖，避免先失敗一次
const PREVIEW_EXT = new Set(['heic', 'heif', 'tif', 'tiff', 'dng', 'cr2', 'cr3', 'nef', 'arw', 'raf', 'rw2', 'orf', 'srw', 'pef']);
function needsPreview(asset) {
  const ext = String(asset.filename || '').split('.').pop().toLowerCase();
  return PREVIEW_EXT.has(ext) || asset.kind === 'raw';
}

function loadImage(url) {
  return new Promise((resolve) => {
    const img = document.createElement('img');
    const timer = setTimeout(() => resolve(null), 8000);
    img.addEventListener('load', () => {
      clearTimeout(timer);
      resolve(img);
    }, { once: true });
    img.addEventListener('error', () => {
      clearTimeout(timer);
      resolve(null);
    }, { once: true });
    img.src = url;
  });
}

/** 依容器大小與原始尺寸算出顯示寬度（fit 不放大超過原圖，避免模糊）。 */
function layoutMedia() {
  const photo = $('#vPhoto');
  const img = photo.querySelector('img');
  const video = photo.querySelector('video');
  const zoomLbl = $('#vZoom');
  const mode = state.viewer.zoom;

  if (!img && !video) {
    if (zoomLbl) zoomLbl.textContent = '100%';
    return;
  }
  const natW = img ? img.naturalWidth : video.videoWidth;
  const natH = img ? img.naturalHeight : video.videoHeight;
  if (!natW || !natH) return; // 還在載入

  let targetW;
  if (mode === 'fit') {
    const availW = Math.max(photo.clientWidth - 12, 80);
    const availH = Math.max(photo.clientHeight - 12, 80);
    const scale = Math.min(availW / natW, availH / natH, 1);
    targetW = Math.round(natW * scale);
    if (zoomLbl) zoomLbl.textContent = '符合視窗';
  } else {
    targetW = Math.round(natW * mode);
    if (zoomLbl) zoomLbl.textContent = Math.round(mode * 100) + '%';
  }
  const el = img || video;
  el.style.width = targetW + 'px';
  el.style.height = 'auto';
  const btn = $('#vScale');
  if (btn) {
    btn.textContent = mode === 'fit' ? '⤢ 符合視窗' : '1:1 實際大小';
    btn.title = '目前 ' + (mode === 'fit' ? '符合視窗' : Math.round(mode * 100) + '%') + '（按 0 符合視窗、1 實際大小）';
  }
}

// 相容舊呼叫名稱：0 = 符合視窗
function applyZoom() {
  layoutMedia();
}

function setZoom(mode) {
  state.viewer.zoom = mode;
  layoutMedia();
}

function cycleScale() {
  state.viewer.zoom = isFit() ? 1 : 'fit';
  layoutMedia();
}

function zoomStep(delta) {
  const current = isFit() ? 0 : state.viewer.zoom;
  let idx = ZOOM_STEPS.findIndex((v) => v >= current) ;
  if (idx < 0) idx = ZOOM_STEPS.length - 1;
  const next = ZOOM_STEPS[Math.min(Math.max(idx + delta, 0), ZOOM_STEPS.length - 1)];
  setZoom(next);
}

function openViewer(index) {
  const i = typeof index === 'number' ? index : state.sel;
  if (i < 0 || i >= state.assets.length) return;
  state.viewer.open = true;
  state.viewer.index = i;
  state.viewer.zoom = 'fit';
  state.sel = i;
  $('#viewer').classList.add('open');
  renderViewer();
  renderGrid();
  updateStatusBar();
}

function closeViewer() {
  if (!state.viewer.open) return;
  state.viewer.open = false;
  renderToken++;
  stopViewerVideo();
  $('#viewer').classList.remove('open');
  renderGrid();
  // 等淡出結束再清掉大圖（.2s 轉場 + 緩衝），避免關閉瞬間閃一下空白
  setTimeout(() => {
    if (state.viewer.open) return;
    const canvas = $('#vCanvas');
    $$('.v-live,img,video', canvas).forEach((n) => n.remove());
    const ph = $('#vPh');
    if (ph) {
      ph.hidden = false;
      ph.textContent = '—';
    }
  }, 260);
}

function step(delta) {
  const next = state.viewer.index + delta;
  if (next < 0 || next >= state.assets.length) return;
  state.viewer.index = next;
  state.viewer.zoom = 'fit';
  state.sel = next;
  renderViewer();
  renderGrid();
  updateStatusBar();
}

let renderToken = 0; // 快速開關／切換時，避免前一次的非同步載入又塞一張圖進來

function stopViewerVideo() {
  const video = $('#vCanvas video');
  if (!video) return;
  video.pause();
  video.remove();
  video.removeAttribute('src');
  video.load();
}

// 靜態圖固定尺寸；使用者主動播放時才載入配對影片，不在縮圖或切換時自動播放。
async function enableLivePhoto(id, img, token) {
  let path;
  try { path = await window.api.assets.liveVideo(id); } catch { return; }
  if (!path || token !== renderToken || !state.viewer.open || !img.isConnected) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'v-live';
  const badge = document.createElement('span');
  badge.textContent = 'LIVE';
  img.replaceWith(button);
  button.append(img, badge);
  function setAction(playing, failed = false) {
    const label = failed ? t('無法播放 Live Photo') : playing ? t('停止 Live Photo（L）') : t('播放 Live Photo（L）');
    button.title = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', String(playing));
    button.disabled = failed;
  }
  setAction(false);
  button.addEventListener('click', () => {
    if (token !== renderToken) return;
    if (button.querySelector('video')) {
      stopViewerVideo();
      setAction(false);
      return;
    }
    const video = document.createElement('video');
    video.playsInline = true;
    video.disablePictureInPicture = true;
    const finish = (failed) => {
      if (token !== renderToken || !video.isConnected) return;
      stopViewerVideo();
      setAction(false, failed);
    };
    video.addEventListener('playing', () => video.classList.add('playing'), { once: true });
    video.addEventListener('ended', () => finish(false), { once: true });
    video.addEventListener('error', () => finish(true), { once: true });
    button.insertBefore(video, badge);
    setAction(true);
    video.src = fileUrl(path);
    video.play().catch(() => finish(true));
  });
}

async function renderViewer() {
  const a = state.assets[state.viewer.index];
  if (!a) return;
  const token = (renderToken += 1);
  $('#vTitle').textContent = a.filename;
  $('#vTitle').title = a.filename;
  $('#vCounter').textContent = state.viewer.index + 1 + ' / ' + state.assets.length;

  const canvas = $('#vCanvas');
  stopViewerVideo();
  $$('.v-live,img', canvas).forEach((n) => n.remove());
  const ph = $('#vPh');
  ph.hidden = false;
  ph.textContent = '載入中…';

  if (a.kind === 'video') {
    const src = await mediaPath(a.id);
    if (token !== renderToken) return;
    if (src) {
      const video = document.createElement('video');
      video.controls = true;
      video.playsInline = true;
      video.preload = 'metadata';
      video.src = fileUrl(src);
      video.style.cssText = 'border-radius:10px;background:#000';
      video.addEventListener('loadedmetadata', () => {
        if (token !== renderToken) return;
        ph.hidden = true;
        layoutMedia();
      }, { once: true });
      video.addEventListener('error', () => {
        if (token !== renderToken) return;
        video.remove();
        ph.hidden = false;
        ph.textContent = '無法播放此影片';
      }, { once: true });
      canvas.appendChild(video);
      video.play().catch(() => {});
    } else {
      ph.textContent = '找不到影片檔（來源與備份都不存在）';
    }
  } else {
    let img = null;
    if (!needsPreview(a)) {
      const src = await mediaPath(a.id);
      if (token !== renderToken) return;
      if (src) img = await loadImage(fileUrl(src));
      if (token !== renderToken) return;
    }
    if (!img) {
      const pv = await previewPath(a.id);
      if (token !== renderToken) return;
      if (pv) img = await loadImage(fileUrl(pv));
      if (token !== renderToken) return;
    }
    if (img) {
      img.alt = a.filename;
      img.style.cssText = 'border-radius:10px';
      canvas.appendChild(img);
      ph.hidden = true;
      if (a.kind === 'live') enableLivePhoto(a.id, img, token);
    } else {
      ph.textContent = '無法預覽（' + (KIND_TEXT[a.kind] || '照片') + '）';
    }
  }

  const info = $('#vInfo');
  info.hidden = !state.viewer.info;
  if (state.viewer.info) {
    const rows = [
      ['檔名', a.filename],
      ['種類', KIND_TEXT[a.kind] || '照片'],
      ['拍攝日期', (a.captured_at || '—') + (a.date_source ? '（' + a.date_source + '）' : '')],
      ['機種', a.camera_model || '—'],
      ['尺寸', a.width ? a.width + ' × ' + a.height : '—'],
      ['大小', fmtBytes(a.size)],
      ['狀態', a.backup_status === 'done' ? '已備份' : a.backup_status === 'failed' ? '失敗' : '待備份'],
      ['來源', a.source_path],
      ['備份位置', a.dest_path || '—'],
    ];
    info.innerHTML =
      '<h4>資訊</h4><dl>' +
      rows.map((r) => '<dt>' + esc(r[0]) + '</dt><dd title="' + esc(r[1]) + '">' + esc(r[1]) + '</dd>').join('') +
      '</dl>';
  }
  $('#vFav').innerHTML = a.favorite ? '<i class="fa-solid fa-star"></i> ' + t('已標記') : '<i class="fa-regular fa-star"></i> ' + t('最愛');

  // 縮圖條：真的縮圖，影片用 ▶ 代表
  $('#vStrip').innerHTML = state.assets
    .map((x, i) => {
      const on = i === state.viewer.index ? ' on' : '';
      return (
        '<div class="v-thumb' + on + '" data-i="' + i + '" title="' + esc(x.filename) + '">' +
        (x.kind === 'video' ? '<span class="v-play">▶</span>' : '<div class="v-thumbimg" data-thumb="' + x.id + '"></div>') +
        '</div>'
      );
    })
    .join('');
  // 縮圖列與資訊欄會改變可用空間，排好後再計算符合視窗的尺寸。
  applyZoom();
  requestThumbs('#vStrip [data-thumb]');
  const current = $('#vStrip .v-thumb.on');
  if (current && current.scrollIntoView) current.scrollIntoView({ inline: 'center', block: 'nearest' });

  // 預先載入前後各一張，切換時不用等
  [state.viewer.index + 1, state.viewer.index - 1].forEach((i) => {
    const next = assetsAt(i);
    if (next && next.kind !== 'video') {
      if (needsPreview(next)) previewPath(next.id);
      else mediaPath(next.id);
    }
  });
}

function assetsAt(i) {
  return state.assets[i];
}

/* ---------- Finder 顯示與右鍵選單 ---------- */
function assetTargetPath(asset) {
  if (!asset) return null;
  if (asset.dest_path) return asset.dest_path;
  const src = asset.source_path || '';
  if (src && !src.startsWith('photos://')) return src;
  return null;
}

async function revealAsset(asset) {
  const target = assetTargetPath(asset);
  if (!target) {
    log('這個項目還沒有實體檔案（尚未備份）');
    return;
  }
  await window.api.reveal(target);
}

async function toggleFavorite(asset) {
  if (!asset) return;
  const next = !asset.favorite;
  await window.api.assets.setFavorite(asset.id, next);
  asset.favorite = next ? 1 : 0;
  renderGrid();
  if (state.viewer.open) $('#vFav').textContent = asset.favorite ? '★ 已標記' : '☆ 最愛';
}

let ctxEl = null;
function hideCtxMenu() {
  if (ctxEl) ctxEl.hidden = true;
}

function buildCtxMenu() {
  if (ctxEl) return ctxEl;
  ctxEl = document.createElement('div');
  ctxEl.className = 'ctx';
  ctxEl.hidden = true;
  ctxEl.addEventListener('click', (e) => {
    const item = e.target.closest('[data-ctx]');
    if (!item || item.disabled) return;
    const action = item.dataset.ctx;
    const asset = state.ctxAsset;
    hideCtxMenu();
    if (!asset) return;
    if (action === 'reveal') revealAsset(asset);
    else if (action === 'open') {
      const p = assetTargetPath(asset);
      if (p) window.api.open(p);
    } else if (action === 'view') {
      const idx = state.assets.findIndex((x) => x.id === asset.id);
      if (idx >= 0) openViewer(idx);
    } else if (action === 'fav') toggleFavorite(asset);
  });
  document.body.appendChild(ctxEl);
  document.addEventListener('click', (e) => {
    if (ctxEl && !ctxEl.hidden && !ctxEl.contains(e.target)) hideCtxMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideCtxMenu();
  });
  window.addEventListener('resize', hideCtxMenu);
  return ctxEl;
}

function showCtxMenu(x, y, asset) {
  buildCtxMenu();
  state.ctxAsset = asset;
  const hasFile = Boolean(assetTargetPath(asset));
  ctxEl.innerHTML = [
    { act: 'view', label: '開啟大圖' },
    { act: 'reveal', label: '在 Finder 顯示', disabled: !hasFile },
    { act: 'open', label: '用預設程式開啟', disabled: !hasFile },
    { act: 'fav', label: asset.favorite ? '取消最愛' : '標記最愛' },
  ]
    .map(
      (it) =>
        '<button class="ctx-item" data-ctx="' + it.act + '"' + (it.disabled ? ' disabled' : '') + '>' + esc(it.label) + '</button>',
    )
    .join('');
  ctxEl.hidden = false;
  const rect = ctxEl.getBoundingClientRect();
  ctxEl.style.left = Math.max(6, Math.min(x, window.innerWidth - rect.width - 8)) + 'px';
  ctxEl.style.top = Math.max(6, Math.min(y, window.innerHeight - rect.height - 8)) + 'px';
}

/* ---------- 設定：規則編輯 ---------- */
function tokenInfo(id) {
  return state.rule.tokens.find((t) => t.id === id) || { id: id, label: id, sample: '' };
}

function renderPalette() {
  const groups = [['date', '日期'], ['camera', '相機'], ['other', '其他']];
  $('#tokenPalette').innerHTML = groups
    .map((g) => {
      const toks = state.rule.tokens.filter((t) => t.group === g[0]);
      return (
        '<div class="pal-group"><span class="pal-label">' + g[1] + '</span>' +
        toks.map((t) => '<button class="tok" draggable="true" data-token="' + esc(t.id) + '" title="' + esc(t.sample) + '">' + esc(t.label) + '<span class="tv">' + esc(t.sample.slice(0, 8)) + '</span></button>').join('') +
        '</div>'
      );
    })
    .join('');
  $$('#tokenPalette .tok').forEach((btn) => {
    btn.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/x-token', btn.dataset.token);
      e.dataTransfer.effectAllowed = 'copy';
    });
    btn.addEventListener('click', () => addToken(btn.dataset.token));
  });
}

function renderSegments() {
  const wrap = $('#ruleSegments');
  const segs = state.ruleDraft.segments;
  const html = [];
  segs.forEach((seg, i) => {
    const chips = (seg.elements || [])
      .map((el, j) => {
        if (el.type === 'token') {
          return '<span class="tok in" title="' + esc(tokenInfo(el.token).sample) + '">' + esc(tokenInfo(el.token).label) + '<button class="tokx" data-rm="' + i + ':' + j + '" title="移除">✕</button></span>';
        }
        return '<span class="tokin-text"><input class="segtext" data-txt="' + i + ':' + j + '" value="' + esc(el.value || '') + '" placeholder="文字"><button class="tokx" data-rm="' + i + ':' + j + '" title="移除">✕</button></span>';
      })
      .join('');
    html.push(
      '<span class="segbox' + (state.ruleDraft.active === i ? ' active' : '') + '" data-seg="' + i + '" draggable="true"' +
        ' style="width:auto">' +
        '<span class="segdrag" title="拖曳排序">⠿</span>' +
        (chips || '<span class="segempty">（空段落）</span>') +
        '<input class="segtext" data-addtext="' + i + '" placeholder="+ 文字" style="width:52px">' +
        '<button class="segx" data-rmseg="' + i + '" title="刪除段落">✕</button></span>',
    );
    if (i < segs.length - 1) html.push('<span class="rule-sep">›</span>');
  });
  html.push('<button class="seg-addbtn" id="segAdd">＋ 段落</button>');
  wrap.innerHTML = html.join('');
  bindSegmentEvents();
}

function bindSegmentEvents() {
  const wrap = $('#ruleSegments');
  $$('.segbox', wrap).forEach((box) => {
    const idx = Number(box.dataset.seg);
    box.addEventListener('click', (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'BUTTON') return;
      state.ruleDraft.active = idx;
      renderSegments();
      updatePreview();
    });
    box.addEventListener('dragover', (e) => {
      e.preventDefault();
      box.classList.add('drag-over');
    });
    box.addEventListener('dragleave', () => box.classList.remove('drag-over'));
    box.addEventListener('drop', (e) => {
      e.preventDefault();
      box.classList.remove('drag-over');
      const token = e.dataTransfer.getData('text/x-token');
      if (token) {
        state.ruleDraft.active = idx;
        addToken(token);
        return;
      }
      const from = e.dataTransfer.getData('text/x-seg');
      if (from !== '' && from !== undefined) moveSegment(Number(from), idx);
    });
    box.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/x-seg', String(idx));
    });
  });
  $$('[data-rm]', wrap).forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const parts = btn.dataset.rm.split(':').map(Number);
      state.ruleDraft.segments[parts[0]].elements.splice(parts[1], 1);
      renderSegments();
      updatePreview();
      scheduleSaveRule();
    });
  });
  $$('[data-rmseg]', wrap).forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      state.ruleDraft.segments.splice(Number(btn.dataset.rmseg), 1);
      state.ruleDraft.active = 0;
      renderSegments();
      updatePreview();
      scheduleSaveRule();
    });
  });
  $$('[data-txt]', wrap).forEach((input) => {
    input.addEventListener('input', () => {
      const parts = input.dataset.txt.split(':').map(Number);
      state.ruleDraft.segments[parts[0]].elements[parts[1]].value = input.value;
      updatePreview();
      scheduleSaveRule();
    });
  });
  $$('[data-addtext]', wrap).forEach((input) => {
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const i = Number(input.dataset.addtext);
      const value = input.value.trim();
      if (!value) return;
      state.ruleDraft.segments[i].elements.push({ type: 'text', value: value });
      input.value = '';
      renderSegments();
      updatePreview();
      scheduleSaveRule();
    });
  });
  const add = $('#segAdd');
  if (add) {
    add.addEventListener('click', () => {
      state.ruleDraft.segments.push({ id: 's' + Date.now(), elements: [] });
      state.ruleDraft.active = state.ruleDraft.segments.length - 1;
      renderSegments();
      updatePreview();
  scheduleSaveRule();
    });
  }
}

function addToken(token) {
  const segs = state.ruleDraft.segments;
  if (!segs.length) segs.push({ id: 's' + Date.now(), elements: [] });
  const idx = Math.min(state.ruleDraft.active || 0, segs.length - 1);
  segs[idx].elements.push({ type: 'token', token: token });
  renderSegments();
  updatePreview();
  scheduleSaveRule();
}

function moveSegment(from, to) {
  const segs = state.ruleDraft.segments;
  if (from === to || from < 0 || from >= segs.length) return;
  const [item] = segs.splice(from, 1);
  segs.splice(to, 0, item);
  state.ruleDraft.active = to;
  renderSegments();
  updatePreview();
  scheduleSaveRule();
}

let previewTimer = null;
function updatePreview() {
  if (previewTimer) clearTimeout(previewTimer);
  previewTimer = setTimeout(async () => {
    const res = await window.api.rulePreview({ template: { segments: state.ruleDraft.segments } });
    window.__lastPreviewSegments = res.segments;
    $('#rulePreview').innerHTML =
      res.segments.length
        ? '<span class="y">' + esc(res.segments[0]) + '/</span>' +
          (res.segments.length > 1 ? '<br>&nbsp;&nbsp;' + esc(res.segments.slice(1).join('/')) + '/' : '') +
          '<br>&nbsp;&nbsp;&nbsp;&nbsp;IMG_0001.jpg'
        : '<span class="dim">（沒有段落，檔案會全部放在根目錄）</span>';
    const warnMap = {
      empty_rule: '規則為空',
      empty_segment: '有空段落',
      duplicate_segment: '段落重複',
      no_date: '沒有日期欄位',
      no_camera: '沒有機種欄位',
    };
    const warn = res.warnings.map((w) => warnMap[w] || w).join(' · ');
    $('#ruleWarn').textContent = warn;
    $('#ruleWarn').style.color = warn ? 'var(--amber)' : '';
    renderTargets();
  }, 120);
}

function renderShortcuts() {
  const rows = [
    ['網格', '↑ ↓ ← →', '移動選取'],
    ['網格', 'Space / Enter', '開大圖檢視器'],
    ['網格', '1 / 2 / 3', '列表 / 小網格 / 大網格'],
    ['網格', 'V', '循環切換檢視模式'],
    ['網格', '⌘F', '跳到搜尋框'],
    ['樹狀側欄', '↑ ↓', '移動節點並即時篩選'],
    ['樹狀側欄', '→ / ←', '展開 / 收合'],
    ['樹狀側欄', 'Esc', '回照片網格'],
    ['檢視器', 'Space / Esc', '關閉檢視器'],
    ['檢視器', '→ ↓ / ← ↑', '下一張 / 上一張'],
    ['檢視器', 'PgUp / PgDn', '前 / 後 10 張'],
    ['檢視器', 'Home / End', '第一張 / 最後一張'],
    ['檢視器', 'I', '切換資訊欄'],
    ['檢視器', 'F', '標記最愛'],
  ];
  $('#shortcutCard').innerHTML =
    '<table style="border:none;box-shadow:none"><tbody>' +
    rows.map((r) => '<tr><td style="width:90px">' + esc(r[0]) + '</td><td style="width:150px"><kbd>' + esc(r[1]) + '</kbd></td><td>' + esc(r[2]) + '</td></tr>').join('') +
    '</tbody></table>';
}

async function renderDbInfo() {
  try {
    const info = await window.api.db.info();
    const el = $('#dbInfo');
    const text =
      '位置：' + info.path + '（' + fmtBytes(info.size) + '）· ' + fmtNum(info.assets) + ' 筆資產、' + fmtNum(info.sources) + ' 個來源';
    el.textContent = text;
    el.title = text;
  } catch (err) {
    $('#dbInfo').textContent = '讀不到資料庫資訊：' + String((err && err.message) || err);
  }
}

function renderSettings() {
  if (!state.settings) return;
  renderDbInfo();
  renderDangerInfo();
  renderPalette();
  renderSegments();
  renderShortcuts();
  $('#optVideos').checked = state.settings.includeVideos !== false;
  $('#optScanPhotosOnStartup').checked = state.settings.scanPhotosOnStartup === true;
  $('#optScanFoldersOnStartup').checked = state.settings.scanFoldersOnStartup === true;
  $('#optDownload').checked = state.settings.downloadMissing !== false;
  $('#optDhash').checked = state.settings.dhashThreshold !== null;
  updatePreview();
}

/* ---------- 備份流程 ---------- */
const workflow = new Workflow();

function progressLabel(text) {
  const el = $('#progLabel');
  el.title = el.textContent = text;
}

function setBusy(kind, label) {
  if (kind) workflow.begin(kind);
  else workflow.job = null;
  const btn = $('#btnStartBackup');
  const cancel = ['backup', 'scan', 'oneshot', 'rebuild'].includes(kind);
  btn.disabled = !!kind && !cancel;
  btn.innerHTML = cancel ? '<i class="fa-solid fa-stop"></i> ' + t('取消') : '<i class="fa-solid fa-play"></i> ' + t('開始備份');
  btn.classList.toggle('primary', !cancel);
  btn.classList.toggle('cancel', cancel);
  btn.title = cancel ? t('取消') : t('開始備份');
  document.body.classList.toggle('busy', !!kind);
  if (label) {
    progressLabel(label);
    updateProgress({});
  }
}

async function cancelJob() {
  if (!workflow.cancel()) return;
  $('#btnStartBackup').disabled = true;
  if (workflow.job.kind === 'duplicates') dupProgress(t('正在停止…'));
  else progressLabel(t('正在停止…'));
  if (!workflow.job.stopWaiting) {
    try { await window.api.backupCancel(); }
    catch (err) { log(t('取消失敗') + ': ' + err.message, 'warn'); }
  }
}

/** 兩條進度：備份（已處理/總數）與下載（已下載/總數）。 */
function updateProgress(p) {
  if (!p) return;
  const c = p.copy || { done: 0, total: 0, copied: 0, skipped: 0, failed: 0 };
  const d = p.download || { done: 0, total: 0, failed: 0 };
  const cTotal = c.total || 0;
  const cPct = cTotal ? Math.floor((c.done / cTotal) * 100) : 0;
  $('#progBar').style.width = cPct + '%';
  $('#progCopy').textContent = fmtNum(c.done) + ' / ' + fmtNum(cTotal) + (cTotal ? '（' + cPct + '%）' : '');
  $('#progCopy').title = $('#progCopy').textContent + ' · ' + t('新增') + ' ' + fmtNum(c.copied) + ' · ' + t('略過') + ' ' + fmtNum(c.skipped) + ' · ' + t('失敗') + ' ' + fmtNum(c.failed);

  if (p.rateBytesPerSec || p.etaMs) {
    const rateText = p.rateBytesPerSec ? fmtBytes(p.rateBytesPerSec) + '/s' : '';
    const etaText = p.etaMs ? '剩餘 ' + fmtEta(p.etaMs) : '';
    const extra = [rateText, etaText].filter(Boolean).join(' · ');
    if (extra) progressLabel(extra);
  }
  const dTotal = d.total || 0;
  $('#progDlRow').hidden = dTotal === 0;
  if (dTotal) {
    // 失敗的不能算成「已下載」：進度只計成功，失敗另外標出來
    const dFailed = d.failed || 0;
    const dOk = Math.max((d.done || 0) - dFailed, 0);
    const dPct = Math.floor((dOk / dTotal) * 100);
    $('#progDlBar').style.width = dPct + '%';
    $('#progDl').textContent =
      fmtNum(dOk) + ' / ' + fmtNum(dTotal) + ' (' + dPct + '%)' + (dFailed ? ' · ' + t('失敗') + ' ' + fmtNum(dFailed) : '');
    $('#progDl').title = $('#progDl').textContent;
  }
}

function fmtEta(ms) {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return sec + ' 秒';
  const min = Math.floor(sec / 60);
  if (min < 60) return min + ' 分';
  return Math.floor(min / 60) + ' 時 ' + (min % 60) + ' 分';
}

function setProgress(done, total, text) {
  updateProgress({ copy: { done: done, total: total, copied: 0, skipped: 0, failed: 0 } });
  if (text) $('#progLabel').textContent = text;
}

function pairedVideoNote(count) {
  return count ? t('（含 {n} 支 Live Photo 配對影片）').replace('{n}', fmtNum(count)) : '';
}

function scanFileProgress(evt) {
  if (workflow.job?.cancelled) return;
  const stage = evt.type === 'registering' ? t('登記檔案…') : t('整理圖庫檔案…');
  progressLabel(stage + ' ' + fmtNum(evt.done) + ' / ' + fmtNum(evt.total) + pairedVideoNote(evt.pairedVideos));
}

function reportScan(result, cancelled = false, errors = result.scanErrors) {
  const incomplete = cancelled || result.interrupted || result.aborted;
  const parts = [incomplete ? t('未完成') : errors ? t('部分完成') : t('完成')];
  // 中斷或失敗時，主圖和影片不一定都登記成功，不能直接相減。
  if (result.pairedVideos && !incomplete && !errors) {
    parts.push(t('{n} 個項目').replace('{n}', fmtNum(result.total - result.pairedVideos)));
  }
  parts.push(t('{n} 個檔案').replace('{n}', fmtNum(result.total)) + pairedVideoNote(result.pairedVideos));
  const summary = parts.join(' · ');
  progressLabel(summary);
  log(t('掃描') + ' · ' + summary + (errors ? ' · ' + t('掃描失敗') + ' ' + fmtNum(errors) : ''));
}

async function startScan(sourceId) {
  if (state.busy) return;
  setBusy('scan', t('掃描中…'));
  switchTab('sources');
  try {
    const res = await window.api.scan(sourceId);
    reportScan(res, workflow.job.cancelled, res.scanErrors || workflow.job.scanErrors);
  } catch (err) {
    progressLabel(t('掃描失敗'));
    log(t('掃描失敗') + ': ' + String(err.message || err), 'warn');
  }
  setBusy(false);
  await refreshAll();
}

async function startBackup(sourceId, retryList) {
  if (state.busy) return sourceId == null ? cancelJob() : undefined;
  const list = retryList || (sourceId ? state.sources.filter((s) => s.id === sourceId) : state.sources.filter((s) => s.enabled));
  if (!list.length) {
    log('沒有可備份的來源，請先新增資料夾來源');
    switchTab('sources');
    return;
  }
  if (!state.target || !state.target.ok) {
    const why = state.target && state.target.reason === 'not_mounted' ? '備份目標未連接（外接碟是否插上？）' : '備份目標無法使用';
    log(why, 'ok');
    switchTab('settings');
    return;
  }
  logLines.length = 0;
  paintLog();
  setBusy('backup', workflow.scan ? t('等待掃描…') : t('開始備份'));
  switchTab('sources');
  const job = workflow.job;
  try {
    await workflow.run(list, s => {
      progressLabel(t('掃描中…'));
      updateProgress({});
      log(t('掃描') + ': ' + (s.label || s.path));
      return window.api.backupStart({ sourceId: s.id, failedOnly: !!retryList });
    }, reportSource, err => log(t('備份失敗') + ': ' + String(err.message || err), 'warn'));
    const status = job.cancelled ? t('未完成') : job.partial ? t('部分完成') : job.hasWork ? t('完成') : t('沒有待備份的照片');
    progressLabel(status);
    if (list.length > 1) log(status, job.cancelled || job.partial ? 'warn' : 'ok');
  } finally {
    setBusy(false);
  }
  await refreshAll();
  updatePreview();
}

/** 下載失敗原因講成人看得懂的話：錯誤碼來自 core/applescript.js 的 errorCode()。 */
const DOWNLOAD_ERROR_TEXT = {
  'exported-file-not-found': 'Photos 沒有匯出檔案（匯出資料夾權限或 iCloud 狀態）',
  timeout: '匯出逾時（iCloud 下載太慢）',
  'automation-denied': '沒有「自動化 › Photos」權限',
  'photos-unavailable': 'Photos 不在執行中或無法呼叫',
};
function downloadErrorText(code) {
  if (state.lang === 'en') return code || 'Unknown';
  if (!code) return '未知';
  return DOWNLOAD_ERROR_TEXT[code] || String(code);
}

function reportSource(s) {
  const job = workflow.job;
  const progress = Workflow.progress(s, job.downloadTotal);
  updateProgress(progress);
  const partial = s.failed || s.downloadFailed || s.scanErrors || job.scanErrors || progress.copy.done < s.total;
  if (partial) job.partial = true;
  const status = s.interrupted || job.cancelled ? t('未完成') : partial ? t('部分完成') : s.total ? t('完成') : t('沒有待備份的照片');
  job.hasWork ||= s.total > 0;
  progressLabel(status);
  log(status + ' · ' + [[t('新增'), s.copied], [t('略過'), s.skipped], [t('已下載'), s.downloaded],
    [t('下載失敗'), s.downloadFailed], [t('掃描失敗'), s.scanErrors || job.scanErrors], [t('複製失敗'), s.failed]]
    .filter(([, n], i) => i < 2 || n).map(([label, n]) => label + ' ' + fmtNum(n)).join(' · '),
    partial || s.interrupted || job.cancelled ? 'warn' : 'ok');
  job.scanErrors = 0;
}

function scanError(evt) {
  // App 啟動自動重掃整批的錯誤只記錄，不計入手動備份的失敗數／部分完成判定。
  if (workflow.job && !workflow.job.stopWaiting && !state.startupScan) workflow.job.scanErrors++;
  log(t('掃描失敗') + ': ' + (evt.path || '') + ' ' + (evt.message || evt.error || evt.code), 'warn');
}

/** 自動重掃期間暫時停用的互斥／危險操作按鈕（不禁用開始備份、取消重掃與設定）。 */
const STARTUP_SCAN_LOCKS = ['#btnVerify', '#btnDbRebuild', '#btnDbImport', '#btnDupScan', '#btnPickRoot', '#btnAddSource', '#btnAddPhotos',
  '#btnClearBackup', '#btnResetDb', '#btnResetAll'];
// 只記下這次停用的按鈕，復原時才不會把原本就禁用的按鈕打開。
const startupScanLocked = new Set();

/** 依參數停用或復原互斥按鈕；選單等繞過點擊的路徑由 verifyBackup() 另外擋掉。 */
function lockStartupScanButtons(running) {
  for (const sel of STARTUP_SCAN_LOCKS) {
    const btn = $(sel);
    if (!btn) continue;
    if (running) {
      if (btn.disabled) continue;
      btn.disabled = true;
      startupScanLocked.add(sel);
    } else if (startupScanLocked.delete(sel)) {
      btn.disabled = false;
    }
  }
}

/** 整批自動重掃期間：顯示取消鈕並鎖住每列重掃／移除；不動 busy、不切頁。 */
function setStartupScanRunning(running) {
  state.startupScan = !!running;
  lockStartupScanButtons(state.startupScan);
  const btn = $('#btnCancelStartupScan');
  if (btn) {
    btn.hidden = !running;
    btn.disabled = false;
  }
  renderSources();
}

/** 整批結束只摘要一次（批次末尾才刷新），取消或失敗要標成未完成／部分完成。 */
function reportStartupScan(evt) {
  const cancelled = !!(evt.interrupted || evt.cancelled);
  const failed = evt.failed || 0;
  const status = cancelled ? t('未完成') : failed ? t('部分完成') : t('完成');
  const counts = evt.total ? t('已重掃 {n} / {m} 個來源').replace('{n}', fmtNum(evt.scanned || 0)).replace('{m}', fmtNum(evt.total)) : '';
  const summary = [status, counts, failed ? t('掃描失敗') + ' ' + fmtNum(failed) : ''].filter(Boolean).join(' · ');
  // 手動備份正在等這批掃描時，別把它的進度標籤蓋掉。
  if (!workflow.job) progressLabel(summary);
  log(t('掃描') + ' · ' + summary, cancelled || failed ? 'warn' : '');
}

function setWaitingVerify(waiting) {
  const job = workflow.job;
  if (!job || job.cancelled || (!waiting && !job.waitingVerify)) return;
  job.waitingVerify = waiting;
  progressLabel(t(waiting ? '等待背景驗證…' : '掃描中…'));
}

function handleBackupEvent(evt) {
  if (!evt || !evt.type) return;
  switch (evt.type) {
    case 'waiting_verify':
      setWaitingVerify(true);
      break;
    case 'waiting_scan':
      progressLabel(t('等待掃描…'));
      break;
    case 'scan_error':
      scanError(evt);
      break;
    case 'scan':
      setWaitingVerify(false);
      log('開始掃描…');
      break;
    case 'collecting':
      scanFileProgress(evt);
      break;
    case 'waiting_target':
      $('#progLabel').textContent = '等待備份目標上線…';
      log('等待備份目標上線：' + (evt.root || ''));
      break;
    case 'target_waiting':
      if (evt.attempt > 1) {
        $('#progLabel').textContent = '等待備份目標上線…（' + Math.round((evt.elapsedMs || 0) / 1000) + 's）';
      }
      break;
    case 'pending_only':
      // 已備份的不再重跑：這裡只告知略過幾筆，確認檔案還在請用「驗證備份」
      if (evt.skipped > 0) log('只備份未處理的 ' + fmtNum(evt.pending) + ' 筆（已備份 ' + fmtNum(evt.skipped) + ' 筆略過）');
      break;
    case 'progress':
      if (workflow.job && evt.download) workflow.job.downloadTotal = evt.download.total;
      updateProgress(evt);
      break;
    case 'file':
      log('複製 ' + evt.dest);
      break;
    case 'skip':
      break;
    case 'dedupe':
      log('相同內容略過：' + evt.asset);
      break;
    case 'plan':
      log('規劃：' + evt.dest);
      break;
    case 'library':
      log(
        '圖庫清單：' + fmtNum(evt.total) + ' 筆' +
          (evt.available !== undefined ? '（本機 ' + fmtNum(evt.available) + '、待下載 ' + fmtNum(evt.missing) + '）' : ''),
      );
      break;
    case 'download':
      log('下載完成：' + (evt.filename || evt.uuid));
      break;
    case 'download_retry':
      log('重試下載 ' + evt.attempt + '/' + evt.of + '：' + evt.uuid + '（' + downloadErrorText(evt.error) + '）');
      break;
    case 'download_error':
      log(t('下載失敗') + ': ' + evt.uuid + ' (' + downloadErrorText(evt.error) + ')', 'warn');
      break;
    case 'download_summary':
      log(
        t('下載失敗') + ' ' + fmtNum(evt.total) + ': ' +
          evt.byReason.map((r) => downloadErrorText(r.reason) + ' ×' + fmtNum(r.count)).join('、'),
        'warn',
      );
      break;
    case 'error':
      log(t('複製失敗') + ': ' + evt.error + ' (' + evt.asset + ')', 'warn');
      break;
    case 'target_error':
      log('目標無法使用：' + evt.reason);
      break;
    case 'space_error':
      log('空間不足：需要 ' + fmtBytes(evt.required) + '，可用 ' + fmtBytes(evt.free));
      break;
    // Invocation results, not per-source done events, drive the batch.
    default:
      break;
  }
}

/* ---------- 重複照片 ---------- */
function updateDupNav() {
  const el = $('#navDup');
  const n = state.dups.length;
  el.textContent = n ? n + ' 組' : '—';
  el.classList.toggle('warn', n > 0);
}

async function loadDups() {
  try {
    state.dups = await window.api.duplicates.list();
  } catch {
    state.dups = [];
  }
  renderDups();
  updateDupNav();
}

function renderDups() {
  const root = $('#dupRoot');
  if (!state.dups.length) {
    root.innerHTML = '<div class="empty"><b>目前沒有偵測到重複</b>按「重新偵測」以 SHA-256（完全相同）與 dHash（畫面幾乎相同）比對 index 內的照片。</div>';
    return;
  }
  root.innerHTML = state.dups
    .map((g) => {
      const tag = g.kind === 'exact'
        ? '<span class="tag exact">完全相同</span>'
        : '<span class="tag">畫面近似 · 距離 ' + (g.distance === null || g.distance === undefined ? '?' : g.distance) + '</span>';
      const items = g.assets
        .map((a) => {
          const kept = state.dupKeep.get(g.groupId) === a.id;
          const sel = kept ? ' sel kept' : state.dupSelection.has(a.id) ? ' sel' : '';
          const ext = (a.filename || '').split('.').pop().toUpperCase();
          return (
            '<label class="dup-item' + sel + '" data-id="' + a.id + '">' +
            '<input type="checkbox" data-sel="' + a.id + '"' + (state.dupSelection.has(a.id) ? ' checked' : '') + '>' +
            '<label class="keep"><input type="radio" name="keep-' + g.groupId + '" data-keep="' + g.groupId + ':' + a.id + '"' + (kept ? ' checked' : '') + '>保留</label>' +
            '<div class="th" data-thumb="' + a.id + '">' + esc(ext) + '</div>' +
            '<div class="info" title="' + esc(a.source_path) + '"><div class="nm" title="' + esc(a.filename) + '">' + esc(a.filename) + '</div>' +
            '<div class="mut">' + fmtBytes(a.size) + ' · ' + (a.width ? a.width + '×' + a.height : '—') + ' · ' + esc(a.captured_at || '—') + '</div>' +
            '<div class="mut" title="' + esc(a.dest_path || '') + '">' + (a.backup_status === 'done' ? '已備份' : '待備份') + '</div></div></label>'
          );
        })
        .join('');
      return (
        '<div class="dup-group"><div class="dup-head"><b>第 ' + g.groupId + ' 組</b>' + tag +
        '<button class="btn small" data-compare="' + g.groupId + '">並排比較</button>' +
        '<span class="spacer"></span><span class="mono" style="color:var(--dim)">' + g.assets.length + ' 張</span></div>' +
        '<div class="dup-items">' + items + '</div></div>'
      );
    })
    .join('');
  requestThumbs('#dupRoot [data-thumb]');
  updateDupApply();
}

function dupProgress(text) {
  const el = $('#dupProgress');
  el.title = el.textContent = text;
}

async function scanDuplicates() {
  if (state.busy) return workflow.job.kind === 'duplicates' ? cancelJob() : undefined;
  setBusy('duplicates');
  const hadSelection = state.dupKeep.size || state.dupSelection.size;
  state.dupKeep.clear();
  state.dupSelection.clear();
  if (hadSelection && state.dups.length) renderDups();
  $('#dupRoot').inert = true;
  $('#btnDupDelete').disabled = true;
  $('#btnDupDelete').textContent = t('刪除勾選（備份區）');
  updateDupApply();
  const btn = $('#btnDupScan');
  btn.classList.toggle('cancel', true);
  btn.lastChild.nodeValue = ' ' + t('取消');
  dupProgress(t('偵測中…'));
  try {
    const res = await window.api.duplicates.scan();
    if (res.cancelled || res.summary?.interrupted) {
      dupProgress(t('已取消偵測，保留原有群組'));
      return;
    }
    dupProgress(`${t('完成')} · ${t('掃描')} ${fmtNum(res.scanned)} · ${t('重複群組')} ${res.groups} · ${t('略過')} ${fmtNum(res.skipped)}`);
    await loadDups();
  } catch (err) {
    dupProgress(workflow.job.cancelled ? t('已取消偵測，保留原有群組') : t('偵測失敗') + ': ' + String(err.message || err));
  } finally {
    setBusy(false);
    $('#dupRoot').inert = false;
    btn.classList.toggle('cancel', false);
    btn.lastChild.nodeValue = ' ' + t('重新偵測');
  }
}

async function rebuildIndex(hash) {
  if (state.busy) return;
  switchTab('sources');
  setBusy('rebuild', t('重建索引中…'));
  try {
    const res = await window.api.db.rebuild({ hash });
    const cancelled = res.aborted || res.summary?.interrupted;
    const status = cancelled ? t('索引重建已取消') : !res.failed ? t('索引重建完成')
      : res.done ? t('索引重建部分完成') : t('重建索引失敗');
    const text = `${status} · ${fmtNum(res.done || 0)} / ${fmtNum(res.total || 0)} · ${t('雜湊')} ${fmtNum(res.hashed || 0)} · ${t('失敗')} ${fmtNum(res.failed || 0)}`;
    progressLabel(text);
    log(text, cancelled || res.failed ? 'warn' : 'ok');
    await refreshAll();
    if (!hash) await renderDangerInfo();
  } catch (err) {
    const text = workflow.job.cancelled ? t('索引重建已取消') : t('重建索引失敗') + ': ' + String(err.message || err);
    progressLabel(text);
    log(text, 'warn');
  } finally {
    setBusy(false);
  }
}

async function deleteDuplicates() {
  const ids = Array.from(state.dupSelection);
  if (!ids.length) return;
  const ok = window.confirm('確定刪除備份目標區的 ' + ids.length + ' 個檔案？\n\n來源端（Photos／原始資料夾）不會被刪除，只刪備份目標區的副本。');
  if (!ok) return;
  const res = await window.api.duplicates.remove(ids);
  log('重複刪除：成功 ' + res.deleted.length + '、已不存在 ' + res.missing.length + '、阻擋 ' + res.blocked.length);
  state.dupSelection.clear();
  thumbCache.clear();
  await refreshAll();
  await loadDups();
}

/* ---------- 事件綁定 ---------- */
function bindUi() {
  $$('#nav button').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
  $$('[data-goto]').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.goto)));

  $('#btnAddSource').addEventListener('click', async () => {
    const dir = await window.api.pickDir();
    if (!dir) return;
    try {
      await window.api.sources.add({ kind: 'folder', path: dir });
      log('已新增來源：' + dir);
      await refreshAll();
    } catch (err) {
      log('新增來源失敗：' + String((err && err.message) || err));
    }
  });

  // 單次備份：獨立流程，不建立可見來源、也不需要備份後刪除
  $('#btnOneShot').addEventListener('click', async () => {
    const dir = await window.api.pickDir();
    if (!dir) return;
    if (state.busy) {
      log('有工作進行中，請先等它結束');
      return;
    }
    log(t('單次備份') + ': ' + dir);
    switchTab('sources');
    setBusy('oneshot', t('開始備份'));
    try {
      const res = await window.api.backupOneShot(dir);
      reportSource(res.summary);
      thumbCache.clear();
      await refreshAll();
    } catch (err) {
      progressLabel(t('備份失敗'));
      log(t('備份失敗') + ': ' + String(err.message || err), 'warn');
    } finally {
      setBusy(false);
    }
  });

  $('#btnAddPhotos').addEventListener('click', async () => {
    try {
      const lib = await window.api.photos.library(null);
      if (!lib.exists) {
        if (lib.reason === 'permission_denied') {
          log('需要「全磁碟存取」權限才能讀 Photos 圖庫：系統設定 › 隱私權與安全性 › 全磁碟存取，加入「照片備份」');
          window.alert('需要「全磁碟存取」權限\n\n系統設定 › 隱私權與安全性 › 全磁碟存取 › 加入「照片備份」，重新啟動 App 後再試。');
        } else {
          log('找不到 Photos 圖庫：' + (lib.path || ''));
        }
        return;
      }
      if (!window.confirm('加入 Photos 圖庫來源？\n\n' + lib.path + '\n共 ' + fmtNum(lib.count) + ' 筆，其中 ' + fmtNum(lib.missing) + ' 筆原圖不在本機（備份時會自動下載）。')) return;
      await window.api.photos.addSource(lib.path);
      log('已加入 Photos 圖庫：' + fmtNum(lib.count) + ' 筆');
      await refreshAll();
    } catch (err) {
      log('加入 Photos 來源失敗：' + String((err && err.message) || err));
    }
  });

  $('#srcBody').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const act = btn.dataset.act;
    if (state.startupScan && (act === 'remove' || act === 'rescan')) return; // 整批自動重掃中
    if (act === 'remove') {
      const src = state.sources.find((s) => s.id === id);
      if (!window.confirm('移除來源「' + ((src && (src.label || src.path)) || id) + '」？\n索引內此來源的資料也會一併移除，備份目標區的檔案不受影響。')) return;
      await window.api.sources.remove(id);
      await refreshAll();
    } else if (act === 'toggle') {
      const src = state.sources.find((s) => s.id === id);
      await window.api.sources.setEnabled(id, !src.enabled);
      await refreshAll();
    } else if (act === 'rescan') {
      startScan(id);
    } else if (act === 'backup') {
      startBackup(id);
    }
  });

  $('#btnToggleLog').addEventListener('click', () => {
    const box = $('#logBox');
    box.hidden = !box.hidden;
    $('#btnToggleLog').lastChild.nodeValue = ' ' + t(box.hidden ? '顯示記錄' : '隱藏記錄');
  });

  $('#btnRecheckTarget').addEventListener('click', async () => {
    const badge = $('#envBadge');
    badge.classList.remove('ok', 'bad');
    badge.classList.add('warn');
    $('#envText').textContent = '檢查備份目標…';
    const res = await window.api.target.check({ waitMs: 20000 });
    log(
      res.ok
        ? '備份目標已就緒' + (res.attempts > 1 ? '（等了 ' + Math.round(res.waitedMs / 1000) + ' 秒）' : '')
        : '備份目標仍不可用：' + (res.reason || '未知'),
    );
    await refreshAll();
  });

  $('#btnDbExport').addEventListener('click', async () => {
    const res = await window.api.db.export();
    if (res.canceled) return;
    log('資料庫已匯出：' + res.path + '（' + fmtBytes(res.size) + '）');
  });

  $('#btnDbImport').addEventListener('click', async () => {
    const ok = window.confirm(
      '匯入會覆蓋目前的資料庫（現有檔案會先備份成 index.db.bak-時間戳）。\n\n建議在「新電腦」上使用：先匯入舊機的資料庫，再按「從備份目標重建索引」補齊路徑。\n\n要繼續嗎？',
    );
    if (!ok) return;
    try {
      const res = await window.api.db.import();
      if (res.canceled) return;
      log('資料庫已匯入：' + fmtNum(res.assets) + ' 筆資產、' + fmtNum(res.sources) + ' 個來源，改寫 ' + res.remapped + ' 筆路徑');
      thumbCache.clear();
      previewCache.clear();
      mediaCache.clear();
      await refreshAll();
    } catch (err) {
      log('匯入失敗：' + String((err && err.message) || err));
    }
  });

  $('#btnDbRebuild').addEventListener('click', async () => {
    if (state.busy) return;
    const root = state.settings?.backupRoot || '';
    if (window.confirm(t('掃描備份目標並登記既有備份？計算 SHA-256 可能需要一些時間，可取消。') + '\n\n' + root)) await rebuildIndex(true);
  });

  $('#btnDupScan').addEventListener('click', scanDuplicates);
  $('#btnDupDelete').addEventListener('click', deleteDuplicates);
  $('#btnDupApply').addEventListener('click', applyDupKeep);

  $('#dupRoot').addEventListener('change', (e) => {
    const radio = e.target.closest('input[data-keep]');
    if (!radio) return;
    const [groupId, assetId] = radio.dataset.keep.split(':').map(Number);
    state.dupKeep.set(groupId, assetId);
    renderDups();
  });
  $('#dupRoot').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-compare]');
    if (!btn) return;
    const group = state.dups.find((g) => g.groupId === Number(btn.dataset.compare));
    if (group) showDupCompare(group);
  });

  $('#btnVerify').addEventListener('click', verifyBackup);
  $('#btnRetryFailed').addEventListener('click', retryFailed);
  $('#btnCacheClean').addEventListener('click', cleanCache);
  $('#btnClearBackup').addEventListener('click', clearBackupFiles);
  $('#btnResetDb').addEventListener('click', () => resetDatabase({ full: false }));
  $('#btnResetAll').addEventListener('click', () => resetDatabase({ full: true }));
  $('#langSel').addEventListener('change', async (e) => {
    const lang = e.target.value;
    await window.api.settings.patch({ lang });
    applyLanguage(lang);
  });

  $('#batchBar').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-batch]');
    if (btn) runBatch(btn.dataset.batch);
  });

  $('#dupRoot').addEventListener('change', (e) => {
    const box = e.target.closest('input[data-sel]');
    if (!box) return;
    const id = Number(box.dataset.sel);
    if (box.checked) state.dupSelection.add(id);
    else state.dupSelection.delete(id);
    const item = box.closest('.dup-item');
    if (item) item.classList.toggle('sel', box.checked);
    $('#btnDupDelete').disabled = state.dupSelection.size === 0;
    $('#btnDupDelete').textContent = state.dupSelection.size
      ? '刪除勾選（' + state.dupSelection.size + '）'
      : '刪除勾選（備份區）';
  });

  let scrollFrame = null;
  $('#gridScroll').addEventListener('scroll', () => {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = null;
      const scroller = $('#gridScroll');
      if (state.view === 'list') {
        renderListWindow();
      }
      const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 800;
      if (nearBottom && state.assets.length < state.total && !state.loadingMore) {
        state.loadingMore = true;
        loadAssets({ append: true })
          .catch(() => {})
          .finally(() => {
            state.loadingMore = false;
          });
      }
    });
  });

  $('#btnStartBackup').addEventListener('click', () => startBackup(null));
  $('#btnCancelStartupScan').addEventListener('click', async () => {
    if (!state.startupScan) return;
    // 只取消 App 啟動掃描批次；不可用 backupCancel，否則會誤取消手動備份。
    $('#btnCancelStartupScan').disabled = true;
    progressLabel(t('正在停止…'));
    try { await window.api.cancelStartupScan(); }
    catch (err) { log(t('取消失敗') + ': ' + err.message, 'warn'); }
  });
  $('#btnRefresh').addEventListener('click', () => loadAssets());

  $('#statusSel').addEventListener('change', (e) => {
    state.filter.status = e.target.value;
    state.sel = -1;
    state.selected.clear();
    loadAssets();
  });
  $('#kindSel').addEventListener('change', (e) => {
    state.filter.kind = e.target.value;
    state.sel = -1;
    state.selected.clear();
    loadAssets();
  });

  // 篩選面板（排序、日期）
  const filterPanel = $('#filterPanel');
  $('#btnFilter').addEventListener('click', (e) => {
    e.stopPropagation();
    filterPanel.hidden = !filterPanel.hidden;
  });
  document.addEventListener('click', (e) => {
    if (!filterPanel.hidden && !e.target.closest('.filter-wrap')) filterPanel.hidden = true;
  });
  $('#btnClearFilter').addEventListener('click', () => {
    state.filter.from = '';
    state.filter.to = '';
    state.filter.sort = 'date_desc';
    state.selected.clear();
    $('#fromDate').value = '';
    $('#toDate').value = '';
    $('#sortSel').value = 'date_desc';
    state.sel = -1;
    loadAssets();
  });
  $('#segView').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    setView(b.dataset.v);
  });
  let searchTimer = null;
  $('#q').addEventListener('input', (e) => {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.filter.search = e.target.value.trim();
      state.sel = -1;
      state.selected.clear();
      loadAssets();
    }, 220);
  });

  $('#treeRoot').addEventListener('click', (e) => {
    const node = e.target.closest('.tnode');
    if (!node) return;
    const idx = Number(node.dataset.idx);
    if (idx === -1) {
      state.treeSel = -1;
      applyTreeFilter(null);
      renderTree();
      return;
    }
    state.treeSel = idx;
    const n = state.treeNodes[idx];
    if (n.caret) {
      if (state.expanded.has(n.year + (n.date ? '|' + n.date : ''))) state.expanded.delete(n.year + (n.date ? '|' + n.date : ''));
      else state.expanded.add(n.year + (n.date ? '|' + n.date : ''));
      renderBrowse();
    }
    applyTreeFilter(n);
    renderTree();
  });

  $('#btnExpandAll').addEventListener('click', () => {
    state.treeNodes.forEach((n) => {
      if (n.caret) state.expanded.add(n.year + (n.date ? '|' + n.date : ''));
    });
    renderBrowse();
  });
  $('#btnCollapseAll').addEventListener('click', () => {
    state.expanded.clear();
    renderBrowse();
  });

  $('#gridRoot').addEventListener('click', (e) => {
    const fav = e.target.closest('[data-fav]');
    if (fav) {
      e.stopPropagation();
      const id = Number(fav.dataset.fav);
      const asset = state.assets.find((a) => a.id === id);
      if (asset) {
        toggleFavorite(asset).then(async () => {
          state.stats = await window.api.assets.stats();
          updateStatusLabels();
          renderGrid();
        });
      }
      return;
    }
    const item = e.target.closest('[data-idx]');
    if (!item) return;
    const idx = Number(item.dataset.idx);
    const asset = state.assets[idx];
    if (!asset) return;

    // 手動雙擊偵測（即使 DOM 被換掉也能開預覽）
    const now = Date.now();
    const isDouble = lastClick.idx === idx && now - lastClick.at < 350;
    lastClick = { idx: isDouble ? -1 : idx, at: now };

    if (e.metaKey || e.ctrlKey || e.shiftKey) {
      if (state.selected.has(asset.id)) state.selected.delete(asset.id);
      else state.selected.add(asset.id);
    } else {
      state.selected.clear();
      state.sel = idx;
    }
    paintSelection();
    updateStatusBar();
    updateBatchBar();

    if (isDouble) openViewer(idx);
  });
  $('#gridRoot').addEventListener('dblclick', (e) => {
    const item = e.target.closest('[data-idx]');
    if (!item) return;
    openViewer(Number(item.dataset.idx));
  });

  $('#vScale').addEventListener('click', cycleScale);

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    if (!state.viewer.open) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => layoutMedia(), 120);
  });

  $('#vReveal').addEventListener('click', () => {
    const a = state.assets[state.viewer.index];
    if (a) revealAsset(a);
  });

  $('#vClose').addEventListener('click', closeViewer);
  $('#vInfoBtn').addEventListener('click', () => {
    state.viewer.info = !state.viewer.info;
    renderViewer();
  });
  $('#vFav').addEventListener('click', async () => {
    const a = state.assets[state.viewer.index];
    if (!a) return;
    await toggleFavorite(a);
    renderViewer();
  });

  // 右鍵選單：網格／列表／檢視器／縮圖條
  const onCtx = (e) => {
    const item = e.target.closest('[data-idx]');
    if (!item) return;
    e.preventDefault();
    const a = state.assets[Number(item.dataset.idx)];
    if (!a) return;
    state.sel = Number(item.dataset.idx);
    renderGrid();
    showCtxMenu(e.clientX, e.clientY, a);
  };
  $('#gridRoot').addEventListener('contextmenu', onCtx);
  $('#vPhoto').addEventListener('contextmenu', (e) => {
    if (!state.viewer.open) return;
    e.preventDefault();
    const a = state.assets[state.viewer.index];
    if (a) showCtxMenu(e.clientX, e.clientY, a);
  });
  $('#vStrip').addEventListener('contextmenu', (e) => {
    const t = e.target.closest('[data-i]');
    if (!t) return;
    e.preventDefault();
    const a = state.assets[Number(t.dataset.i)];
    if (a) showCtxMenu(e.clientX, e.clientY, a);
  });
  $('#vStrip').addEventListener('click', (e) => {
    const t = e.target.closest('[data-i]');
    if (!t) return;
    state.viewer.index = Number(t.dataset.i);
    state.sel = state.viewer.index;
    renderViewer();
    renderGrid();
    updateStatusBar();
  });

  $('#btnPickRoot').addEventListener('click', async () => {
    const dir = await window.api.pickDir();
    if (!dir) return;
    await window.api.settings.patch({ backupRoot: dir, backupVolumeUUID: null });
    const checked = await window.api.target.check({ root: dir });
    if (checked.ok && checked.info && checked.info.uuid) await window.api.settings.patch({ backupVolumeUUID: checked.info.uuid });
    await refreshAll();
    log('備份目標改為：' + dir);
  });

  $('#presetRow').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-preset]');
    if (!b) return;
    const tpl = state.rule.templates[b.dataset.preset];
    if (!tpl) return;
    state.ruleDraft.segments = JSON.parse(JSON.stringify(tpl.segments));
    state.ruleDraft.active = 0;
    renderSegments();
    updatePreview();
  });

  bindAutosave();
}

function setView(view) {
  state.view = view;
  $$('#segView button').forEach((b) => b.classList.toggle('on', b.dataset.v === view));
  renderGrid();
}

/* ---------- 鍵盤 ---------- */
function gridColumns() {
  if (state.view === 'list') return 1;
  const tiles = $$('#gridRoot .tile');
  if (!tiles.length) return 1;
  const top = tiles[0].offsetTop;
  let cols = 0;
  for (const t of tiles) {
    if (t.offsetTop === top) cols += 1;
    else break;
  }
  return Math.max(cols, 1);
}

function moveSel(delta) {
  if (!state.assets.length) return;
  const next = Math.min(Math.max(state.sel + delta, 0), state.assets.length - 1);
  state.sel = next;
  renderGrid();
  updateStatusBar();
  const node = $('#gridRoot [data-idx="' + next + '"]');
  if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest' });
}

document.addEventListener('keydown', (e) => {
  const tag = (e.target && e.target.tagName) || '';
  const typing = tag === 'INPUT' || tag === 'TEXTAREA';

  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    switchTab('browse');
    $('#q').focus();
    $('#q').select();
    return;
  }

  if (state.viewer.open) {
    if ((e.key === 'l' || e.key === 'L') && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (!e.repeat) $('#vCanvas .v-live')?.click();
    } else if (e.key === ' ' || e.key === 'Escape') {
      e.preventDefault();
      closeViewer();
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault();
      step(1);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      step(-1);
    } else if (e.key === 'PageDown') {
      e.preventDefault();
      step(10);
    } else if (e.key === 'PageUp') {
      e.preventDefault();
      step(-10);
    } else if (e.key === 'Home') {
      e.preventDefault();
      step(-state.viewer.index);
    } else if (e.key === 'End') {
      e.preventDefault();
      step(state.assets.length - 1 - state.viewer.index);
    } else if (e.key === 'i' || e.key === 'I') {
      state.viewer.info = !state.viewer.info;
      renderViewer();
    } else if (e.key === 'd' || e.key === 'D') {
      const asset = state.assets[state.viewer.index];
      if (asset) {
        const next = !asset.dup_marked;
        asset.dup_marked = next ? 1 : 0;
        window.api.assets.batch([asset.id], next ? 'dupMark' : 'unmark').then(async () => {
          log((next ? '標記為重複候選：' : '取消重複候選：') + asset.filename);
          renderViewer();
          state.stats = await window.api.assets.stats();
          updateStatusLabels();
        });
      }
    } else if (e.key === 'f' || e.key === 'F') {
      $('#vFav').click();
    } else if (e.key === '+' || e.key === '=') {
      zoomStep(1);
    } else if (e.key === '-' || e.key === '_') {
      zoomStep(-1);
    } else if (e.key === '0') {
      setZoom('fit');
    } else if (e.key === '1') {
      setZoom(1);
    }
    return;
  }

  if (typing) {
    if (e.key === 'Escape') e.target.blur();
    return;
  }

  const browseActive = $('#tab-browse').classList.contains('active');
  const treeFocused = document.activeElement === $('#treePanel');

  if (treeFocused) {
    const nodes = $$('#treeRoot .tnode');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const cur = state.treeSel;
      const next = Math.min(Math.max(cur + (e.key === 'ArrowDown' ? 1 : -1), -1), state.treeNodes.length - 1);
      state.treeSel = next;
      renderTree();
      if (next >= 0) applyTreeFilter(state.treeNodes[next]);
      return;
    }
    if (e.key === 'ArrowRight' && state.treeSel >= 0) {
      e.preventDefault();
      const n = state.treeNodes[state.treeSel];
      if (n.caret) {
        state.expanded.add(n.year + (n.date ? '|' + n.date : ''));
        renderBrowse();
      }
      return;
    }
    if (e.key === 'ArrowLeft' && state.treeSel >= 0) {
      e.preventDefault();
      const n = state.treeNodes[state.treeSel];
      const key = n.year + (n.date ? '|' + n.date : '');
      if (state.expanded.has(key)) {
        state.expanded.delete(key);
        renderBrowse();
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      $('#gridScroll').focus();
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      applyTreeFilter(state.treeSel >= 0 ? state.treeNodes[state.treeSel] : null);
      return;
    }
  }

  if (!browseActive) return;

  if (e.key === ' ' || e.key === 'Enter') {
    e.preventDefault();
    openViewer(state.sel >= 0 ? state.sel : 0);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    if (state.sel < 0) moveSel(1);
    else moveSel(1);
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    moveSel(-1);
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    moveSel(gridColumns());
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    moveSel(-gridColumns());
  } else if (e.key === '1') {
    setView('list');
  } else if (e.key === '2') {
    setView('small');
  } else if (e.key === '3') {
    setView('large');
  } else if (e.key === 'v' || e.key === 'V') {
    setView(state.view === 'large' ? 'small' : state.view === 'small' ? 'list' : 'large');
  }
});

/* ---------- 多選 / 批次操作 ---------- */
function selectedAssets() {
  return state.assets.filter((a) => state.selected.has(a.id));
}

function updateBatchBar() {
  const bar = $('#batchBar');
  if (!bar) return;
  const n = state.selected.size;
  bar.hidden = n === 0;
  if (n) $('#batchCount').textContent = '已選 ' + n + ' 張';
}

async function runBatch(action) {
  const ids = Array.from(state.selected);
  if (!ids.length) return;
  if (action === 'clear') {
    state.selected.clear();
    renderGrid();
    updateBatchBar();
    return;
  }
  if (action === 'trash') {
    const ok = window.confirm('把備份目標區的 ' + ids.length + ' 個檔案移到垃圾桶？（來源端不會被刪除）');
    if (!ok) return;
  }
  const res = await window.api.assets.batch(ids, action);
  if (action === 'trash') {
    log('批次刪除：移到垃圾桶 ' + res.deleted + '、已不存在 ' + (res.missing || 0) + '、阻擋 ' + (res.blocked || 0));
  } else {
    log('批次更新 ' + (res.updated || ids.length) + ' 張');
  }
  state.selected.clear();
  thumbCache.clear();
  await refreshAll();
}

/* ---------- 排序 / 日期區間 ---------- */
function bindFilterControls() {
  const sortSel = $('#sortSel');
  if (sortSel) {
    sortSel.value = state.filter.sort || 'date_desc';
    sortSel.addEventListener('change', () => {
      state.filter.sort = sortSel.value;
      state.sel = -1;
      state.selected.clear();
      loadAssets();
    });
  }
  for (const [id, key] of [['fromDate', 'from'], ['toDate', 'to']]) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.value = state.filter[key] || '';
    el.addEventListener('change', () => {
      state.filter[key] = el.value;
      state.sel = -1;
      state.selected.clear();
      loadAssets();
    });
  }
}

/* ---------- 重複頁：保留哪張 + 並排比較 ---------- */
function renderDupKeep(group) {
  return group.assets
    .map((a) => {
      const kept = state.dupKeep.get(group.groupId) === a.id;
      return (
        '<label class="keep"><input type="radio" name="keep-' + group.groupId + '" data-keep="' + group.groupId + ':' + a.id + '"' +
        (kept ? ' checked' : '') + '>保留</label>'
      );
    })
    .join('');
}

function updateDupApply() {
  const btn = $('#btnDupApply');
  if (!btn) return;
  const n = state.dupKeep.size;
  btn.disabled = n === 0;
  btn.title = btn.textContent = t('套用保留選擇') + (n ? ' (' + n + ')' : '');
}

async function applyDupKeep() {
  if (state.busy || !state.dupKeep.size) return;
  const plan = Workflow.keepPlan(state.dups, state.dupKeep);
  if (!plan) {
    state.dupKeep.clear();
    updateDupApply();
    const msg = t('選擇已過期，請重新選取');
    $('#dupProgress').title = $('#dupProgress').textContent = msg;
    return;
  }
  const totalDelete = plan.reduce((sum, p) => sum + p.deleteIds.length, 0);
  const ok = window.confirm(
    '保留 ' + plan.length + ' 張、把備份目標區的 ' + totalDelete + ' 個檔案移到垃圾桶？\n\n來源端（Photos／原始資料夾）不會被刪除。',
  );
  if (!ok) return;
  let deleted = 0;
  let blocked = 0;
  for (const item of plan) {
    const res = await window.api.duplicates.apply(item.keepId, item.deleteIds);
    deleted += res.deleted + (res.missing || 0);
    blocked += res.blocked || 0;
  }
  log('套用保留選擇：移到垃圾桶 ' + deleted + '、阻擋 ' + blocked);
  state.dupKeep.clear();
  thumbCache.clear();
  await refreshAll();
  await loadDups();
}

function showDupCompare(group) {
  const modal = document.createElement('div');
  modal.className = 'modal open';
  const items = group.assets.slice(0, 2);
  modal.innerHTML =
    '<div class="box" style="width:min(920px,92vw)"><h3 class="sec" style="margin-top:0">並排比較</h3>' +
    '<div class="dup-compare">' +
    items
      .map(
        (a) =>
          '<figure><img data-thumb="' + a.id + '" alt=""><figcaption title="' + esc(a.source_path) + '">' +
          esc(a.filename) + ' · ' + fmtBytes(a.size) + ' · ' + (a.width ? a.width + '×' + a.height : '—') + ' · ' +
          esc(a.captured_at || '—') + '</figcaption></figure>',
      )
      .join('') +
    '</div><div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">' +
    '<button class="btn cancel" data-close-modal><i class="fa-solid fa-xmark"></i> 關閉</button></div></div>';
  modal.addEventListener('click', (e) => {
    if (e.target === modal || e.target.closest('[data-close-modal]')) modal.remove();
  });
  document.body.appendChild(modal);
  requestThumbs('.modal [data-thumb]');
}

/* ---------- 驗證備份 / 失敗重試 ---------- */
function verifyBackup() {
  const dialog = $('#verifyDialog');
  // 自動重掃進行中不開放驗證；菜單觸發不經過按鈕的 disabled，要在這裡擋。
  if (state.startupScan || state.busy || dialog.open) return;
  dialog.returnValue = '';
  dialog.onclose = () => {
    if (['quick', 'full'].includes(dialog.returnValue)) runVerification(dialog.returnValue === 'full');
  };
  dialog.showModal();
}

async function runVerification(full) {
  if (state.busy) return;
  switchTab('sources');
  setBusy('verify', t('驗證備份'));
  try {
    const res = await window.api.verify({ full });
    const incomplete = res.offline || res.aborted || res.skipped === true || res.checked < res.total;
    const partial = res.missing || res.noBaseline || res.permissionDenied || res.unknown;
    const status = incomplete ? t('未完成') : partial ? t('部分完成') : t('完成');
    const details = [[t('待重備'), res.missing], [t('遺失'), res.missingFiles], [t('大小不符'), res.sizeMismatch],
      [t('內容不符'), res.hashMismatch], [t('無比對基準'), res.noBaseline],
      [t('權限不足'), res.permissionDenied], [t('無法檢查'), res.unknown],
      [t('略過'), typeof res.skipped === 'number' && res.skipped]];
    const text = [t('驗證備份'), status, fmtNum(res.checked || 0) + ' / ' + fmtNum(res.total || 0),
      ...details.filter(([, n]) => n).map(([label, n]) => label + ' ' + fmtNum(n))];
    if (res.offline) text.push(t('未連接'));
    progressLabel(text.join(' · '));
    log(text.join(' · '), incomplete || partial ? 'warn' : 'ok');
    await refreshAll();
  } catch (err) {
    progressLabel(t('驗證失敗'));
    log(t('驗證失敗') + ': ' + String(err.message || err), 'warn');
  } finally {
    setBusy(false);
  }
}

function renderRetryLabel(count) {
  const btn = $('#btnRetryFailed');
  btn.dataset.count = count;
  btn.className = 'btn' + (count ? ' warn' : '');
  btn.disabled = count === 0;
  btn.textContent = '↻ ' + t('重試失敗') + (count ? ` (${count})` : '');
}

async function refreshRetryButton(sources) {
  try {
    const { count } = await retryTargets(sources);
    renderRetryLabel(count);
  } catch { /* 計數失敗時保留原狀，按下重試會再查一次。 */ }
}

async function retryTargets(sources) {
  const enabled = sources.filter(s => s.enabled && !s.hidden);
  const counts = await Promise.all(enabled.map(s => window.api.assets.failed(s.id)));
  return { list: enabled.filter((s, i) => counts[i] > 0), count: counts.reduce((a, b) => a + b, 0) };
}

async function retryFailed() {
  if (state.busy) return;
  setBusy('retry');
  let targets;
  try {
    targets = await retryTargets(state.sources);
    if (!targets.count) {
      renderRetryLabel(0);
      progressLabel(t('沒有失敗的項目'));
      return;
    }
    if (!window.confirm(t('只重試已啟用來源的 {n} 筆失敗項目？').replace('{n}', targets.count))) return;
  } catch (err) {
    progressLabel(t('無法重試'));
    log(t('無法重試') + ': ' + String(err.message || err), 'warn');
    return;
  } finally {
    setBusy(false);
  }
  await startBackup(null, targets.list);
}

/* ---------- 快取清理 ---------- */
async function renderCacheInfo() {
  const el = $('#cacheInfo');
  if (!el) return;
  try {
    const info = await window.api.cache.info();
    const text =
      '縮圖 ' + fmtNum(info.thumbs.files) + ' 張（' + fmtBytes(info.thumbs.bytes) + '）· 大圖預覽 ' +
      fmtNum(info.previews.files) + ' 個（' + fmtBytes(info.previews.bytes) + '）· 合計 ' + fmtBytes(info.totalBytes);
    el.textContent = text;
    el.title = text;
  } catch {
    el.textContent = '—';
  }
}

async function cleanCache() {
  const ok = window.confirm('清掉縮圖與大圖預覽快取？下次瀏覽會重新產生（不會動到備份檔案）。');
  if (!ok) return;
  await window.api.cache.clean();
  thumbCache.clear();
  previewCache.clear();
  mediaCache.clear();
  log('已清理快取');
  await renderCacheInfo();
  renderGrid();
}

/* ---------- 拖放資料夾加入來源 ---------- */
function bindDragDrop() {
  const zone = document.body;
  const stop = (e) => {
    e.preventDefault();
    e.stopPropagation();
  };
  zone.addEventListener('dragover', (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    }
  });
  zone.addEventListener('drop', async (e) => {
    const files = e.dataTransfer && e.dataTransfer.files;
    if (!files || !files.length) return;
    stop(e);
    const entry = files[0];
    const full = window.api.pathOf ? window.api.pathOf(entry) : entry.path;
    if (!full) return;
    try {
      const isLibrary = /\.photoslibrary$/i.test(full);
      if (isLibrary) await window.api.photos.addSource(full);
      else await window.api.sources.add({ kind: 'folder', path: full, temporary: true });
      log('已加入來源（臨時，可在來源頁移除）：' + full);
      await refreshAll();
    } catch (err) {
      log('加入來源失敗：' + String((err && err.message) || err));
    }
  });
}

/* ---------- 介面語言 ---------- */
const I18N_EN = {
  '刪除勾選（備份區）': 'Delete selected backups',
  '未完成': 'Incomplete', '部分完成': 'Partially complete', '完成': 'Complete',
  '掃描': 'Scan', '掃描中…': 'Scanning…', '等待掃描…': 'Waiting for scan…', '正在停止…': 'Stopping…',
  '等待背景驗證…': 'Waiting for background verification…',
  '登記檔案…': 'Registering files…', '整理圖庫檔案…': 'Collecting library files…', '開始掃描來源：': 'Scanning source: ',
  '{n} 個項目': 'Items: {n}', '{n} 個檔案': 'Files: {n}',
  '（含 {n} 支 Live Photo 配對影片）': ' (Live Photo videos: {n})',
  '掃描失敗': 'Scan failed', '備份失敗': 'Backup failed', '下載失敗': 'Download failed', '複製失敗': 'Copy failed',
  '取消失敗': 'Cancellation failed', '新增': 'Added', '略過': 'Skipped', '已下載': 'Downloaded',
  '選擇已過期，請重新選取': 'Selection expired. Select again.',
  '快速驗證': 'Quick', '完整驗證': 'Full', '驗證失敗': 'Verification failed',
  '快速驗證檢查檔案是否存在及大小。完整驗證另比對 SHA-256，需時較久。': 'Quick checks file presence and size. Full also compares SHA-256 hashes and takes longer.',
  '待重備': 'Needs backup', '無比對基準': 'No baseline', '權限不足': 'Permission denied', '無法檢查': 'Unknown errors',
  '遺失': 'Missing', '大小不符': 'Size mismatch', '內容不符': 'Hash mismatch', '沒有待備份的照片': 'Nothing to back up',
  '總覽': 'Overview',
  '備份來源': 'Sources',
  '照片瀏覽': 'Browse',
  '重複照片': 'Duplicates',
  '備份記錄': 'History',
  '備份目標與選項': 'Target & Options',
  '管理來源': 'Manage sources',
  '開始備份': 'Start backup',
  '取消': 'Cancel',
  '進度': 'Progress',
  '備份': 'Backup',
  '下載': 'Downloads',
  '記錄': 'Log',
  '顯示記錄': 'Show log',
  '隱藏記錄': 'Hide log',
  '重試失敗': 'Retry failed', '無法重試': 'Retry failed to start', '沒有失敗的項目': 'No failed items',
  '只重試已啟用來源的 {n} 筆失敗項目？': 'Retry only the {n} failed items from enabled sources?',
  '掃描備份目標並登記既有備份？計算 SHA-256 可能需要一些時間，可取消。': 'Scan the destination and index existing backups? Computing SHA-256 may take a while. You can cancel.',
  '索引中沒有可清除的備份。要掃描備份目標重建索引嗎？': 'No indexed backups to remove. Scan the destination to rebuild the index?',
  '重建索引中…': 'Rebuilding index…', '索引重建已取消': 'Index rebuild cancelled', '雜湊': 'Hashed',
  '索引重建部分完成': 'Index rebuild partially complete', '索引重建完成': 'Index rebuild complete', '重建索引失敗': 'Index rebuild failed',
  '偵測中…': 'Scanning for duplicates…', '偵測失敗': 'Duplicate scan failed', '重複群組': 'Duplicate groups',
  '已取消偵測，保留原有群組': 'Scan cancelled. Previous groups kept.',
  '單次備份': 'One-time backup', 'Photos 圖庫': 'Photos Library', '重新檢查': 'Recheck', '變更…': 'Change…',
  '尚未掃描': 'Not scanned', '今天': 'Today', '臨時': 'Temporary', '未備份': 'Pending',
  '等待中': 'Waiting', '不可用': 'Unavailable',
  '選一個資料夾，掃描＋備份一次就好，不留長期來源': 'Scan and back up a folder once without adding a permanent source.',
  '驗證備份': 'Verify backup',
  '重新偵測': 'Rescan duplicates',
  '套用保留選擇': 'Apply keep choice',
  '資料庫與移機': 'Database & migration',
  '匯出資料庫': 'Export database',
  '匯入資料庫': 'Import database',
  '從備份目標重建索引': 'Rebuild index from target',
  '快取': 'Cache',
  '清理縮圖與預覽快取': 'Clear thumbnail & preview cache',
  '介面語言': 'Language',
  '鍵盤快捷鍵': 'Keyboard shortcuts',
  '選項': 'Options',
  '預覽': 'Preview',
  '資料夾分類規則（拖拉欄位組合）': 'Folder rule (drag fields)',
  '照片總數（index）': 'Total photos',
  '已備份': 'Backed up',
  '待備份': 'Pending',
  '備份目標空間': 'Free space on target',
  '來源': 'Source',
  '狀態': 'Status',
  '操作': 'Actions',
  '最近一次備份': 'Last backup',
  '備份目標': 'Backup target',
  "資料夾": "Folder",
  "已停用": "Disabled",
  "未連接": "Not mounted",
  "可用": "Ready",
  "停用": "Disable",
  "啟用": "Enable",
  "重掃": "Rescan",
  "移除": "Remove",
  "已標記": "Favorited",
  "最愛": "Favorite",
  "失敗": "Failed",
  "待備份": "Pending",
  "完全相同": "Identical",
  "重複候選": "Dup candidate",
  '播放 Live Photo（L）': 'Play Live Photo (L)',
  '停止 Live Photo（L）': 'Stop Live Photo (L)',
  '無法播放 Live Photo': 'Unable to play Live Photo',
  '啟動時自動重掃照片圖庫': 'Rescan Photos library on launch',
  '啟動時自動重掃資料夾來源': 'Rescan folder sources on launch',
  '僅重掃已啟用的常駐來源，不會下載或備份。': 'Only rescans enabled permanent sources; nothing is downloaded or backed up.',
  '取消自動重掃': 'Cancel startup rescan',
  '自動重掃已啟用來源': 'Rescanning enabled sources', '{n} 個來源': '{n} sources',
  '已重掃 {n} / {m} 個來源': 'Rescanned {n} / {m} sources',
};

function t(zh) {
  if (state.lang !== 'en') return zh;
  return I18N_EN[zh] || zh;
}

let i18nKeys = [];
function collectI18nKeys() {
  i18nKeys = [];
  const selectors = ['#nav .lbl', '.page-head h2', '.sources-table thead th', 'h3.sec', '#btnToggleLog', '#btnVerify', '#btnRetryFailed', '#btnDupScan', '#btnDupApply'];
  for (const sel of selectors) {
    $$(sel).forEach((el) => {
      if (el.querySelector('*')) return; // 內含其他元素（例如進度標籤）就不要整段覆蓋
      if (el.dataset.i18nKey === undefined) el.dataset.i18nKey = el.textContent.trim();
      if (!i18nKeys.includes(el.dataset.i18nKey)) i18nKeys.push(el.dataset.i18nKey);
    });
  }
}

function applyLanguage(lang) {
  state.lang = lang === 'en' ? 'en' : 'zh';
  if (!i18nKeys.length) collectI18nKeys();
  const dict = state.lang === 'en' ? I18N_EN : null;
  for (const sel of ['#nav .lbl', '.page-head h2', '.sources-table thead th', 'h3.sec', '#btnToggleLog', '#btnVerify', '#btnRetryFailed', '#btnDupScan', '#btnDupApply']) {
    $$(sel).forEach((el) => {
      const key = el.dataset.i18nKey;
      if (!key || el.querySelector('*')) return;
      el.textContent = dict ? dict[key] || key : key;
    });
  }
  document.documentElement.lang = state.lang === 'en' ? 'en' : 'zh-Hant';
  for (const [selector, label] of [['#verifyTitle', '驗證備份'], ['#verifyHelp', '快速驗證檢查檔案是否存在及大小。完整驗證另比對 SHA-256，需時較久。'],
    ['#verifyDialog [value=cancel]', '取消'], ['#verifyDialog [value=quick]', '快速驗證'], ['#verifyDialog [value=full]', '完整驗證']]) {
    const el = $(selector);
    el.title = el.textContent = t(label);
  }
  for (const [selector, key] of [['#btnDbRebuild', '從備份目標重建索引'], ['#btnDupScan', workflow.job?.kind === 'duplicates' ? '取消' : '重新偵測'], ['#btnVerify', '驗證備份'], ['#btnAddPhotos', 'Photos 圖庫'], ['#btnAddSource', '資料夾'],
    ['#btnOneShot', '單次備份'], ['#btnRecheckTarget', '重新檢查'], ['#tab-sources [data-goto=settings]', '變更…'],
    ['#btnToggleLog', $('#logBox').hidden ? '顯示記錄' : '隱藏記錄']]) {
    $(selector).lastChild.nodeValue = ' ' + t(key);
  }
  for (const [selector, key] of [['#lblScanPhotosOnStartup', '啟動時自動重掃照片圖庫'], ['#lblScanFoldersOnStartup', '啟動時自動重掃資料夾來源'],
    ['#startupScanNote', '僅重掃已啟用的常駐來源，不會下載或備份。'], ['#btnCancelStartupScan', '取消自動重掃']]) {
    const el = $(selector);
    if (el) el.textContent = t(key);
  }
  // 說明文字在窄版會截斷，tooltip 必須是同語言全文。
  const startupNote = $('#startupScanNote');
  if (startupNote) startupNote.title = t('僅重掃已啟用的常駐來源，不會下載或備份。');
  if (!state.dupSelection.size) $('#btnDupDelete').textContent = t('刪除勾選（備份區）');
  $('#btnVerify').title = t('驗證備份');
  $('#btnOneShot').title = t('選一個資料夾，掃描＋備份一次就好，不留長期來源');
  $('#tab-sources .pathbox > span').textContent = t('備份目標');
  $('#tab-sources h3.sec').firstChild.nodeValue = t('進度') + ' ';
  $('#tab-sources .prog-lbl').textContent = t('備份');
  $('#progDlRow .prog-lbl').textContent = t('下載');
  renderRetryLabel(Number($('#btnRetryFailed').dataset.count));
  renderSources();
  renderTargets();
  if (!state.busy) {
    $('#btnStartBackup').title = t('開始備份');
    $('#btnStartBackup').innerHTML = '<i class="fa-solid fa-play"></i> ' + t('開始備份');
  }
}

/* ---------- 危險區域 ---------- */
async function renderDangerInfo() {
  const el = $('#dangerInfo');
  if (!el) return;
  try {
    const info = await window.api.danger.info();
    const text =
      '備份目標 ' + (info.root || '—') + ' · 已備份 ' + fmtNum(info.doneFiles) + ' 個檔案（' + fmtBytes(info.doneBytes) +
      '）· 索引 ' + fmtNum(info.assets) + ' 筆 · 來源 ' + fmtNum(info.sources) + ' 個 · 記錄 ' + fmtNum(info.runs) + ' 筆';
    el.textContent = text;
    el.title = text;
  } catch {
    el.textContent = '—';
  }
}

/** 破壞性操作的兩段式確認：第一次看影響範圍，第二次才真正執行（不需打字）。 */
function confirmTwice(message, { confirmLabel = '確定執行', title = '確認執行' } = {}) {
  return new Promise((resolve) => {
    const modal = document.createElement('div');
    modal.className = 'modal open';
    let step = 1;

    const body = () =>
      '<h3 class="sec" style="margin-top:0">' +
      esc(step === 1 ? title : '最後確認') +
      '</h3>' +
      '<p style="white-space:pre-wrap;color:var(--dim);font-size:12.5px;line-height:1.7;margin:0 0 10px">' +
      esc(message) +
      '</p>' +
      (step === 2
        ? '<p style="color:var(--red);font-size:12.5px;margin:0 0 4px">按下「' + esc(confirmLabel) + '」會立即執行，無法復原。</p>'
        : '') +
      '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px">' +
      '<button class="btn cancel" data-cancel>' + (step === 1 ? '取消' : '上一步') + '</button>' +
      (step === 1
        ? '<button class="btn primary" data-next>繼續</button>'
        : '<button class="btn danger" data-ok>' + esc(confirmLabel) + '</button>') +
      '</div>';

    const finish = (value) => {
      document.removeEventListener('keydown', onKey, true);
      modal.remove();
      resolve(value);
    };

    const paint = () => {
      modal.innerHTML = '<div class="box" style="width:min(520px,92vw)">' + body() + '</div>';
      modal.querySelector('[data-cancel]').addEventListener('click', () => {
        if (step === 1) finish(false);
        else {
          step = 1;
          paint();
        }
      });
      const next = modal.querySelector('[data-next]');
      if (next) {
        next.addEventListener('click', () => {
          step = 2;
          paint();
          modal.querySelector('[data-ok]').focus();
        });
      }
      const ok = modal.querySelector('[data-ok]');
      if (ok) ok.addEventListener('click', () => finish(true));
    };

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    };
    modal.addEventListener('click', (e) => {
      if (e.target === modal) finish(false);
    });
    document.addEventListener('keydown', onKey, true);
    paint();
    document.body.appendChild(modal);
  });
}

async function clearBackupFiles() {
  const info = await window.api.danger.info();
  const mode = $('#clearMode').value;
  const modeText = mode === 'permanent' ? '永久刪除（無法復原）' : '移到垃圾桶';
  if (!info.doneFiles) {
    // 之前只寫進（預設收起的）記錄，使用者會以為按鈕壞了
    if (window.confirm(t('索引中沒有可清除的備份。要掃描備份目標重建索引嗎？'))) await rebuildIndex(false);
    return;
  }
  const ok = await confirmTwice(
    '即將把備份目標中 ' + fmtNum(info.doneFiles) + ' 個檔案（' + fmtBytes(info.doneBytes) + '）' + modeText +
      '，索引記錄會改回待備份。\n來源端（Photos／原始資料夾）不會被刪除。',
    { title: '清除已備份檔案', confirmLabel: '確定清除' },
  );
  if (!ok) return;
  $('#btnClearBackup').disabled = true;
  showBusy('正在清除備份檔案…');
  $('#progLabel').textContent = '清除備份檔案…';
  try {
    const res = await window.api.danger.clearBackup(mode);
    log(
      '清除完成：' + fmtNum(res.files) + ' 個檔案（' + fmtBytes(res.bytes) + '）、釋放空目錄 ' + fmtNum(res.removedDirs) +
        (res.failed ? '、失敗 ' + fmtNum(res.failed) : '') + (res.dbBackup ? '（索引已備份：' + res.dbBackup + '）' : ''),
      'ok',
    );
    thumbCache.clear();
    previewCache.clear();
    mediaCache.clear();
    await refreshAll();
    await renderDangerInfo();
  } catch (err) {
    log('清除失敗：' + String((err && err.message) || err));
  } finally {
    hideBusy();
    $('#btnClearBackup').disabled = false;
    $('#progLabel').textContent = '';
  }
}

async function resetDatabase({ full = false } = {}) {
  const info = await window.api.danger.info();
  const NL = String.fromCharCode(10);
  const mode = $('#clearMode').value;
  const modeText = mode === 'permanent' ? '永久刪除（無法復原）' : '移到垃圾桶';
  const lines = full
    ? [
        '完整重置會：',
        '① 把備份目標中 ' + fmtNum(info.doneFiles) + ' 個檔案（' + fmtBytes(info.doneBytes) + '）' + modeText,
        '② 刪除索引（資產、重複組、記錄）、來源與所有偏好設定（備份目標回到預設）。',
      ]
    : ['重置會刪除索引（資產、重複組、備份記錄）與來源，設定保留；備份目標裡的檔案不會被刪除。'];
  const ok = await confirmTwice(lines.join(NL) + NL + NL + '目前索引 ' + fmtNum(info.assets) + ' 筆。', {
    title: full ? '完整重置' : '重置資料庫',
    confirmLabel: full ? '確定完整重置' : '確定重置',
  });
  if (!ok) return;
  const btn = full ? $('#btnResetAll') : $('#btnResetDb');
  btn.disabled = true;
  try {
    const res = await window.api.danger.resetDb(full, mode);
    log(
      (full ? '完整重置完成' : '資料庫已重置') + '：索引 ' + fmtNum(res.assets || 0) + ' 筆' +
        (res.cleared ? '、已清除備份檔案 ' + fmtNum(res.cleared.files) + ' 個（' + fmtBytes(res.cleared.bytes) + '）' : ''),
    );
    state.selected.clear();
    thumbCache.clear();
    previewCache.clear();
    mediaCache.clear();
    await refreshAll();
    await renderDangerInfo();
  } catch (err) {
    log('重置失敗：' + String((err && err.message) || err));
  } finally {
    btn.disabled = false;
  }
}
/* ---------- 設定自動儲存（macOS 慣例：改了就存） ---------- */
let settingsSaveTimer = null;

async function saveSettingsPatch(patch, label) {
  try {
    const next = await window.api.settings.patch(patch);
    state.settings = next;
    if ('includeVideos' in patch) await refreshRetryButton(state.sources);
    return next;
  } catch (err) {
    log('儲存設定失敗：' + String((err && err.message) || err));
    return null;
  }
}

/** 規則編輯是連續動作，等停手 500ms 再存，避免每個字都寫一次資料庫。 */
function scheduleSaveRule() {
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = setTimeout(() => {
    saveSettingsPatch({ ruleTemplate: { segments: state.ruleDraft.segments } }, '已儲存規則');
  }, 500);
}

function bindAutosave() {
  for (const [id, key] of [
    ['optVideos', 'includeVideos'],
    ['optScanPhotosOnStartup', 'scanPhotosOnStartup'],
    ['optScanFoldersOnStartup', 'scanFoldersOnStartup'],
    ['optDownload', 'downloadMissing'],
    ['optDhash', 'dhashThreshold'],
  ]) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.addEventListener('change', () => {
      let value = el.checked;
      if (key === 'dhashThreshold') value = el.checked ? 10 : null;
      saveSettingsPatch({ [key]: value });
    });
  }
}
/* ---------- 等待遮罩（避免連按） ---------- */
function showBusy(text) {
  const el = $('#busyOverlay');
  if (!el) return;
  $('#busyText').textContent = text || '處理中…';
  el.hidden = false;
}

function hideBusy() {
  const el = $('#busyOverlay');
  if (el) el.hidden = true;
}

/** 包住短時間的破壞性／等待型操作：顯示遮罩、鎖住重複點擊、結束後關閉。 */
async function withBusy(text, fn) {
  showBusy(text);
  try {
    return await fn();
  } finally {
    hideBusy();
  }
}
/* ---------- 啟動 ---------- */
async function boot() {
  const info = await window.api.appInfo();
  $('#footVer').textContent = info.version;
  state.rule = await window.api.ruleMeta();

  window.api.onScanEvent((evt) => {
    if (evt.type === 'startup_start') {
      // 整批自動重掃：顯示取消鈕、鎖列操作，但不 busy、不切頁、不影響開始備份。
      setStartupScanRunning(true);
      workflow.scanStarted();
      log(t('自動重掃已啟用來源') + ' · ' + t('{n} 個來源').replace('{n}', fmtNum(evt.total)));
      if (!workflow.job) progressLabel(t('掃描中…'));
      return;
    }
    if (evt.type === 'startup_end') {
      setStartupScanRunning(false);
      reportStartupScan(evt);
      workflow.scanEnded(); // 批次結束才放行等待中的備份
      refreshAll().catch(() => {});
      return;
    }
    if (evt.type === 'waiting_verify') return setWaitingVerify(true);
    if (evt.type === 'start') {
      setWaitingVerify(false);
      workflow.scanStarted();
    }
    // 整批自動重掃時，單筆 done/error/fatal 只代表一個來源，不能提早解除等待。
    if (!state.startupScan && (evt.type === 'done' || evt.type === 'error' || evt.fatal)) workflow.scanEnded();
    if (evt.type === 'scan_error' || evt.type === 'error') scanError(evt);
    if (evt.type === 'collecting' || evt.type === 'registering') {
      scanFileProgress(evt);
    } else if (evt.type === 'progress' && evt.described) {
      setProgress(evt.described, evt.total, '掃描中' + (evt.downloaded ? '（已下載 ' + evt.downloaded + '）' : ''));
    }
    else if (evt.type === 'progress' && evt.scanned) setProgress(0, 0, '已掃描 ' + fmtNum(evt.scanned) + ' 個檔案');
    else if (evt.type === 'start') log(t('開始掃描來源：') + (evt.label || ''));
    else if (evt.type === 'pruned') {
      log('已清理 ' + fmtNum(evt.removed) + ' 個失效的臨時來源（' + (evt.paths || []).join('、') + '）');
    } else if (evt.type === 'done') {
      // 整批自動重掃避免逐來源 refreshAll，統一在 startup_end 刷新。
      if (!state.startupScan) {
        if (!state.busy) reportScan(evt);
        refreshAll().catch(() => {});
      }
    }
  });
  window.api.onBackupEvent(handleBackupEvent);
  window.api.db.onEvent((evt) => {
    if (evt.type === 'scan_error') scanError(evt);
    if (evt.type === 'progress') {
      progressLabel(t('重建索引中…') + ' ' + fmtNum(evt.done) + ' / ' + fmtNum(evt.total));
    }
  });
  window.api.duplicates.onEvent((evt) => {
    if (evt.type === 'progress') dupProgress(t('偵測中…') + ' ' + fmtNum(evt.done || 0) + ' / ' + fmtNum(evt.total || 0));
  });

  bindUi();
  bindFilterControls();
  bindDragDrop();
  collectI18nKeys();
  window.api.onMenuAction(async (action) => {
    if (action === 'verify') verifyBackup();
    else if (action === 'cache-clean') cleanCache();
    else if (action === 'open-target') {
      const root = state.settings && state.settings.backupRoot;
      if (root) window.api.open(root);
    } else if (action === 'export-db') $('#btnDbExport').click();
    else if (action === 'import-db') $('#btnDbImport').click();
  });
  window.api.danger.onEvent((evt) => {
    if (evt.type === 'progress') {
      $('#progLabel').textContent = '清除備份檔案… ' + fmtNum(evt.files) + ' / ' + fmtNum(evt.total);
    } else if (evt.type === 'done') {
      $('#progLabel').textContent = '';
    }
  });
  window.api.onVerifyEvent((evt) => {
    if (evt.type === 'progress') {
      const job = workflow.job;
      if (job && !job.cancelled && (job.kind === 'verify' || job.waitingVerify)) {
        progressLabel(t(job.waitingVerify ? '等待背景驗證…' : '驗證備份') + ' · ' + fmtNum(evt.checked) + ' / ' + fmtNum(evt.total));
      }
    } else if (evt.type === 'done' && workflow.job?.kind !== 'verify' && evt.missing) {
      log(t('待重備') + ': ' + fmtNum(evt.missing), 'warn');
    }
  });
  await refreshAll();
  applyLanguage((state.settings && state.settings.lang) || 'zh');
  const langSel = $('#langSel');
  if (langSel) langSel.value = (state.settings && state.settings.lang) || 'zh';
  renderCacheInfo();
  if (!state.sources.length) switchTab('sources');
}

boot().catch((err) => {
  log('啟動失敗：' + String((err && err.message) || err));
});
