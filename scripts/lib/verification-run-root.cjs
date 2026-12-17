'use strict';

const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

function verificationRunRoot(override, name) {
  if (override) return resolve(override);
  if (process.platform === 'win32') return join('D:\\PandaStage-Acceptance', name);
  return mkdtempSync(join(tmpdir(), 'panda-' + name + '-'));
}

module.exports = { verificationRunRoot };
