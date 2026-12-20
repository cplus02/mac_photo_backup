'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const dir = path.join(__dirname, '..', 'docs', 'screenshots');
(async () => {
  for (const name of await fsp.readdir(dir)) {
    if (!name.endsWith('.png')) continue;
    const src = path.join(dir, name);
    const out = path.join(dir, name.replace(/\.png$/, '.jpg'));
    await sharp(src).resize({ width: 1440 }).jpeg({ quality: 88, mozjpeg: true }).toFile(out);
    await fsp.rm(src);
    const kb = Math.round(fs.statSync(out).size / 1024);
    console.log(name.replace(/\.png$/, '.jpg') + ' ' + kb + 'KB');
  }
})().catch((e) => { console.error('FAIL', e && e.message); process.exit(1); });
