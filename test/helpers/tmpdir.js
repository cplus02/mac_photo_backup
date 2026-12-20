'use strict';
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

async function makeTempDir(prefix = 'pb-test-') {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function cleanup(dir) {
  await fsp.rm(dir, { recursive: true, force: true });
}

module.exports = { makeTempDir, cleanup };
