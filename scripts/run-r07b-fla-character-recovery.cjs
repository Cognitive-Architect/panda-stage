#!/usr/bin/env node
'use strict';

// Runs the two R07-B phases with one fresh, owned acceptance directory.
// `break` creates the directory; `resolve` reuses only that same run. The
// parent process propagates the first failing phase exit code, so a resolve
// failure can never be reported as a passing verifier.

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const script = path.join(root, 'scripts', 'verify-r07b-fla-character-recovery.cjs');
const electron = require('electron');
if (typeof electron !== 'string') {
  throw new Error('The R07-B runner must be started with Node, not Electron.');
}
const stamp = new Date().toISOString().replace(/[-:TZ.]/gu, '').slice(0, 14).toLowerCase();
const runId = `r07b-run-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
const env = { ...process.env, PANDA_R07B_RUN_ID: runId };
delete env.ELECTRON_RUN_AS_NODE;

for (const phase of ['break', 'followup', 'resolve']) {
  const result = spawnSync(electron, [script, `--phase=${phase}`], {
    cwd: root,
    env,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log(`R07-B verifier passed in run directory ${runId}`);
