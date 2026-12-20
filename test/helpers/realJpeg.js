'use strict';
// 測試用：用 sharp 產生「真的可解碼」的 JPEG，再把 EXIF APP1 塞進 SOI 之後。
// 合成的最小 JPEG（test/helpers/fixture.js）只適合測 EXIF 解析，影像解碼器會拒絕。
const sharp = require('sharp');
const { buildJpeg } = require('./fixture');

/** 取出現成 fixture 的 APP1 片段（SOI 之後、影像資料之前）。 */
function app1Segment(dateTimeOriginal, make, model) {
  const jpeg = buildJpeg({ dateTimeOriginal, make, model }, { padding: 0 });
  // buildJpeg = SOI(2) + APP1(4 + payload) + padding + EOI(2)
  const len = jpeg.readUInt16BE(4) + 2; // marker 2 bytes + length value
  return jpeg.subarray(2, 2 + len);
}

/** 固定種子的偽隨機紋理：純色圖 dHash 會全部相同，測近似重複一定要有紋理。 */
function texturedRaw(width, height, seed) {
  const buf = Buffer.alloc(width * height * 3);
  let state = seed * 2654435761 % 2147483647;
  for (let i = 0; i < width * height; i += 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    const v = state % 256;
    buf[i * 3] = v;
    buf[i * 3 + 1] = (v * 3) % 256;
    buf[i * 3 + 2] = (v * 7) % 256;
  }
  return buf;
}

async function buildRealJpeg(exif, { width = 320, height = 240, seed = 1 } = {}) {
  const base = await sharp(texturedRaw(width, height, seed), { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 90 })
    .toBuffer();
  const app1 = app1Segment(exif.dateTimeOriginal, exif.make, exif.model);
  return Buffer.concat([base.subarray(0, 2), app1, base.subarray(2)]);
}

module.exports = { buildRealJpeg };
