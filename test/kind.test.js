'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { kindOf, livePairs, isSupported } = require('../core/kind');

test('kindOf 依副檔名分類', () => {
  assert.equal(kindOf('a.jpg'), 'photo');
  assert.equal(kindOf('a.HEIC'), 'photo');
  assert.equal(kindOf('a.dng'), 'raw');
  assert.equal(kindOf('a.mov'), 'video');
  assert.equal(kindOf('Screenshot 2022-01-20 at 10.00.00.png'), 'screenshot');
  assert.equal(kindOf('unknown.xyz'), 'photo');
});

test('isSupported 過濾非媒體檔', () => {
  assert.equal(isSupported('a.jpg'), true);
  assert.equal(isSupported('a.mp4'), true);
  assert.equal(isSupported('a.txt'), false);
});

test('livePairs 認出同名 HEIC + MOV', () => {
  const live = livePairs(['p/IMG_0001.HEIC', 'p/IMG_0001.MOV', 'p/IMG_0002.JPG']);
  assert.equal(live.get('p/img_0001'), true);
  assert.equal(live.has('p/img_0002'), false);
});
