'use strict';
// 備份路徑規則（SPEC FR-2）：段落 + token 組合，存 settings.rule_template

const path = require('node:path');

const TOKENS = [
  { id: 'YYYY', group: 'date', label: '年', sample: '2022' },
  { id: 'MM', group: 'date', label: '月', sample: '01' },
  { id: 'DD', group: 'date', label: '日', sample: '20' },
  { id: 'DATE', group: 'date', label: '日期', sample: '2022-01-20' },
  { id: 'YM', group: 'date', label: '年月', sample: '2022-01' },
  { id: 'MAKE', group: 'camera', label: '製造商', sample: 'SONY' },
  { id: 'MODEL', group: 'camera', label: '機型', sample: 'A7' },
  { id: 'CAMERA', group: 'camera', label: '相機', sample: 'SONY A7' },
  { id: 'LENS', group: 'camera', label: '鏡頭', sample: 'FE 55mm F1.8' },
  { id: 'CITY', group: 'other', label: '城市', sample: 'Taipei' },
  { id: 'KIND', group: 'other', label: '種類', sample: '照片' },
  { id: 'SRC', group: 'other', label: '來源', sample: 'Photos' },
  { id: 'FILENAME', group: 'other', label: '原檔名', sample: 'IMG_0001' },
  { id: 'EXT', group: 'other', label: '副檔名', sample: 'jpg' },
];

const TOKEN_IDS = new Set(TOKENS.map((t) => t.id));

const KIND_LABEL = { photo: '照片', video: '影片', raw: 'RAW', live: 'Live', screenshot: '截圖' };

const DEFAULT_TEMPLATE = {
  segments: [
    { id: 's1', elements: [{ type: 'token', token: 'YYYY' }] },
    { id: 's2', elements: [{ type: 'token', token: 'DATE' }] },
    { id: 's3', elements: [{ type: 'token', token: 'CAMERA' }] },
  ],
};

const seg = (token, id) => ({ id, elements: [{ type: 'token', token }] });

const TEMPLATES = {
  default: DEFAULT_TEMPLATE, // 年 / 日期 / 機種
  simple: { segments: [seg('YYYY', 's1'), seg('CAMERA', 's2')] }, // 年 / 機種
  dated: { segments: [seg('YM', 's1'), seg('DATE', 's2'), seg('KIND', 's3')] }, // 年月 / 日期 / 種類
  bykind: { segments: [seg('KIND', 's1'), seg('YYYY', 's2'), seg('CAMERA', 's3')] }, // 種類 / 年 / 機種
  detailed: { segments: [seg('YYYY', 's1'), seg('MM', 's2'), seg('CAMERA', 's3'), seg('CITY', 's4')] }, // 詳細
  flat: { segments: [seg('CAMERA', 's1')] }, // 扁平：僅機種
};

/** 檔名安全清理：去掉 macOS 不允許的字元、收斂空白。 */
function sanitize(value, fallback = '') {
  if (value === null || value === undefined) return fallback;
  const cleaned = String(value)
    // eslint-disable-next-line no-control-regex
    .replace(/[/:\\*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  return cleaned || fallback;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function resolveToken(token, meta) {
  const m = meta || {};
  const date = m.date || null;
  switch (token) {
    case 'YYYY':
      return date ? date.slice(0, 4) : 'UNKNOWN_YEAR';
    case 'MM':
      return date ? date.slice(5, 7) : 'UNKNOWN';
    case 'DD':
      return date ? date.slice(8, 10) : 'UNKNOWN';
    case 'DATE':
      return date || 'UNKNOWN_DATE';
    case 'YM':
      return date ? date.slice(0, 7) : 'UNKNOWN_YEAR';
    case 'MAKE':
      return m.make || 'UNKNOWN_MAKE';
    case 'MODEL':
      return m.model || 'UNKNOWN_CAMERA';
    case 'CAMERA':
      return m.camera || 'UNKNOWN_CAMERA';
    case 'LENS':
      return m.lens || 'UNKNOWN_LENS';
    case 'CITY':
      return m.city || 'UNKNOWN_CITY';
    case 'KIND':
      return KIND_LABEL[m.kind] || KIND_LABEL.photo;
    case 'SRC':
      return m.sourceLabel || 'UNKNOWN_SOURCE';
    case 'FILENAME':
      return path.basename(m.filename || '', path.extname(m.filename || ''));
    case 'EXT':
      return String(path.extname(m.filename || '').replace(/^\./, '') || 'bin');
    default:
      return '';
  }
}

/** 驗證規則，回傳警告代碼陣列（空陣列＝沒問題）。 */
function validateTemplate(template) {
  const tpl = template || DEFAULT_TEMPLATE;
  const segments = Array.isArray(tpl.segments) ? tpl.segments : [];
  const warnings = [];
  const texts = segments.map((seg) =>
    (seg.elements || [])
      .map((el) => (el.type === 'text' ? String(el.value || '') : `{{${el.token}}}`))
      .join('')
      .trim(),
  );
  if (segments.length === 0) warnings.push('empty_rule');
  if (texts.some((t) => t === '')) warnings.push('empty_segment');
  const seen = new Set();
  for (const t of texts) {
    if (!t) continue;
    if (seen.has(t)) {
      warnings.push('duplicate_segment');
      break;
    }
    seen.add(t);
  }
  const allTokens = segments.flatMap((seg) => (seg.elements || []).filter((e) => e.type === 'token').map((e) => e.token));
  if (!allTokens.some((t) => ['YYYY', 'DATE', 'YM'].includes(t))) warnings.push('no_date');
  if (!allTokens.some((t) => ['CAMERA', 'MODEL'].includes(t))) warnings.push('no_camera');
  return [...new Set(warnings)];
}

/** 規則 + 素材 metadata → 目錄段落陣列（例：['2022','2022-01-20','SONY A7']）。 */
function buildDestSegments(template, meta) {
  const tpl = template || DEFAULT_TEMPLATE;
  const segments = Array.isArray(tpl.segments) ? tpl.segments : [];
  const out = [];
  for (const seg of segments) {
    const raw = (seg.elements || [])
      .map((el) => (el.type === 'text' ? String(el.value || '') : resolveToken(el.token, meta)))
      .join('');
    const value = sanitize(raw);
    if (value) out.push(value);
  }
  return out;
}

function buildDestDir(root, template, meta) {
  return path.join(root, ...buildDestSegments(template, meta));
}

/** 寬鬆正規化：接受舊格式（token 字串或 [..] 陣列）轉成標準結構。 */
function normalizeTemplate(input) {
  if (!input) return DEFAULT_TEMPLATE;
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input);
    } catch {
      return DEFAULT_TEMPLATE;
    }
  }
  if (Array.isArray(input)) {
    return {
      segments: input.map((seg, i) => ({
        id: `s${i + 1}`,
        elements: (Array.isArray(seg) ? seg : [seg]).map((el) =>
          typeof el === 'string' && TOKEN_IDS.has(el)
            ? { type: 'token', token: el }
            : typeof el === 'string'
              ? { type: 'text', value: el }
              : el,
        ),
      })),
    };
  }
  if (!Array.isArray(input.segments)) return DEFAULT_TEMPLATE;
  return {
    segments: input.segments.map((seg, i) => ({
      id: seg.id || `s${i + 1}`,
      elements: Array.isArray(seg.elements) ? seg.elements : [],
    })),
  };
}

module.exports = {
  TOKENS,
  KIND_LABEL,
  DEFAULT_TEMPLATE,
  TEMPLATES,
  sanitize,
  resolveToken,
  validateTemplate,
  buildDestSegments,
  buildDestDir,
  normalizeTemplate,
  pad2,
};
