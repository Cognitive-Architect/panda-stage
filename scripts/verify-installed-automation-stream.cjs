'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { statSync } = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');

// Only two reads. Send B after A, without closing stdin, so buffering until
// EOF cannot satisfy the check. This probe does not open or edit the Project.
async function verifyStream(child) {
  const lines = createInterface({ input: child.stdout });
  const reader = lines[Symbol.asyncIterator]();
  const exit = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  let timeout;
  const failure = new Promise((_, reject) => {
    child.once('error', reject);
    child.stdin.once('error', reject);
    timeout = setTimeout(() => reject(new Error('Timed out waiting for two open-stdin replies and a clean exit')), 15_000);
  });
  async function exchange(id, command) {
    child.stdin.write(JSON.stringify({ id, command, timings: true }) + '\n');
    const line = await reader.next();
    assert(!line.done, `${id}: stream closed or did not reply while stdin was open`);
    const response = JSON.parse(line.value);
    assert.equal(response.id, id, 'A response must carry its own request ID');
    assert.equal(response.result?.ok, true, `${id}: read failed (${response.result?.code ?? 'missing result'})`);
    assert.equal(child.stdin.writableEnded, false);
    return response;
  }
  const check = async () => {
    const a = await exchange('session-a', { name: 'session.info' });
    const b = await exchange('project-b', { name: 'query', target: { kind: 'project' } });
    assert.equal(typeof a.result.data?.sessionId, 'string');
    assert.equal(b.result.data?.session?.sessionId, a.result.data.sessionId, 'The two replies must identify the same desktop session');
    assert.equal(a.timing?.reusedConnection, false);
    assert.equal(b.timing?.reusedConnection, true);
    child.stdin.end();
    const outcome = await exit;
    assert.deepEqual(outcome, { code: 0, signal: null });
    assert.equal((await reader.next()).done, true, 'No additional response is expected');
    // Return only evidence, not local session or Project details.
    return {
      replies: [a, b].map(({ id, timing }) => ({ id, ok: true, stdinOpen: true, reusedConnection: timing.reusedConnection })),
      exitCode: outcome.code,
    };
  };
  try {
    return await Promise.race([check(), failure]);
  } finally {
    clearTimeout(timeout);
    lines.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.destroy();
      child.kill();
    }
  }
}

function packagedProbeEnvironment(source, launcher, sessionFile) {
  const systemRoot = Object.entries(source).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1];
  assert(systemRoot && path.win32.isAbsolute(systemRoot), 'Expected an absolute Windows SystemRoot');
  const result = Object.fromEntries(Object.entries(source).filter(([key]) =>
    !['PATH', 'NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE'].includes(key.toUpperCase())));
  return { ...result, PATH: [path.win32.join(systemRoot, 'System32'), systemRoot].join(';'),
    PANDA_STREAM_PROBE_LAUNCHER: launcher, PANDA_STREAM_PROBE_SESSION: sessionFile };
}

async function main([installPath, sessionPath, ...extra]) {
  assert.equal(process.platform, 'win32', 'Use the installed Windows launcher for this check');
  assert(installPath && sessionPath && !extra.length,
    'Usage: node scripts/verify-installed-automation-stream.cjs <install directory> <session file>');
  const launcher = path.resolve(installPath, 'resources', 'automation', 'panda-live.cmd');
  const sessionFile = path.resolve(sessionPath);
  for (const file of [launcher, sessionFile]) assert(statSync(file).isFile(), 'Expected an installed launcher and a session file');
  // Paths are expanded once from the child environment, inside cmd quotes.
  // Keep delayed expansion off so directory names containing ! remain literal.
  const env = packagedProbeEnvironment(process.env, launcher, sessionFile);
  const systemDirectory = env.PATH.split(';')[0];
  const child = spawn(path.join(systemDirectory, 'cmd.exe'), [
    '/d', '/s', '/v:off', '/c', '""%PANDA_STREAM_PROBE_LAUNCHER%" --session-file "%PANDA_STREAM_PROBE_SESSION%" stream"',
  ], {
    windowsHide: true, windowsVerbatimArguments: true, stdio: ['pipe', 'pipe', 'ignore'],
    cwd: systemDirectory, env,
  });
  console.log(JSON.stringify(await verifyStream(child)));
}

if (require.main === module) void main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
module.exports = { verifyStream, packagedProbeEnvironment };
