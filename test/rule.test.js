'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_TEMPLATE,
  TOKENS,
  sanitize,
  resolveToken,
  validateTemplate,
  buildDestSegments,
  normalizeTemplate,
} = require('../core/rule');

test('預設規則產生 年/日期/機種', () => {
  const meta = { date: '2006-12-25', camera: 'SONY A7', filename: 'IMG_0001.jpg', kind: 'photo' };
  assert.deepEqual(buildDestSegments(DEFAULT_TEMPLATE, meta), ['2006', '2006-12-25', 'SONY A7']);
});

test('沒有日期時走 UNKNOWN_YEAR', () => {
  const meta = { date: null, camera: 'SONY A7', filename: 'a.jpg', kind: 'photo' };
  assert.deepEqual(buildDestSegments(DEFAULT_TEMPLATE, meta), ['UNKNOWN_YEAR', 'UNKNOWN_DATE', 'SONY A7']);
});

test('token 解析與 fallback', () => {
  assert.equal(resolveToken('DATE', { date: '2022-01-20' }), '2022-01-20');
  assert.equal(resolveToken('YM', { date: '2022-01-20' }), '2022-01');
  assert.equal(resolveToken('CAMERA', {}), 'UNKNOWN_CAMERA');
  assert.equal(resolveToken('LENS', {}), 'UNKNOWN_LENS');
  assert.equal(resolveToken('CITY', {}), 'UNKNOWN_CITY');
  assert.equal(resolveToken('KIND', { kind: 'video' }), '影片');
  assert.equal(resolveToken('FILENAME', { filename: 'IMG_0001.jpg' }), 'IMG_0001');
  assert.equal(resolveToken('EXT', { filename: 'IMG_0001.JPG' }), 'JPG');
  assert.equal(resolveToken('SRC', { sourceLabel: 'Photos' }), 'Photos');
});

test('sanitize 清掉路徑不合法字元並收斂空白', () => {
  assert.equal(sanitize('A/B:C*D?'), 'A B C D');
  assert.equal(sanitize('  SONY   A7  '), 'SONY A7');
  assert.equal(sanitize('', 'UNKNOWN'), 'UNKNOWN');
  assert.equal(sanitize(null, 'UNKNOWN'), 'UNKNOWN');
});

test('段落內可混文字與 token', () => {
  const tpl = {
    segments: [
      { id: 's1', elements: [{ type: 'token', token: 'YYYY' }, { type: 'text', value: '-' }, { type: 'token', token: 'MM' }] },
      { id: 's2', elements: [{ type: 'token', token: 'KIND' }] },
    ],
  };
  assert.deepEqual(buildDestSegments(tpl, { date: '2022-01-20', kind: 'photo' }), ['2022-01', '照片']);
});

test('validateTemplate 回報警告代碼', () => {
  assert.deepEqual(validateTemplate(DEFAULT_TEMPLATE), []);
  assert.ok(validateTemplate({ segments: [] }).includes('empty_rule'));
  assert.ok(
    validateTemplate({ segments: [{ id: 'a', elements: [{ type: 'token', token: 'CAMERA' }] }] }).includes('no_date'),
  );
  assert.ok(
    validateTemplate({ segments: [{ id: 'a', elements: [{ type: 'token', token: 'DATE' }] }] }).includes('no_camera'),
  );
  assert.ok(
    validateTemplate({
      segments: [
        { id: 'a', elements: [{ type: 'token', token: 'DATE' }] },
        { id: 'b', elements: [{ type: 'token', token: 'DATE' }] },
      ],
    }).includes('duplicate_segment'),
  );
  assert.ok(
    validateTemplate({ segments: [{ id: 'a', elements: [] }, { id: 'b', elements: [{ type: 'token', token: 'DATE' }] }] }).includes(
      'empty_segment',
    ),
  );
});

test('normalizeTemplate 接受舊格式', () => {
  const tpl = normalizeTemplate([['YYYY', 'MM'], 'CAMERA']);
  assert.deepEqual(buildDestSegments(tpl, { date: '2022-01-20', camera: 'X' }), ['202201', 'X']);
  assert.equal(normalizeTemplate(null).segments.length, DEFAULT_TEMPLATE.segments.length);
});

test('TOKENS 數量與 SPEC 一致（14 個）', () => {
  assert.equal(TOKENS.length, 14);
});
