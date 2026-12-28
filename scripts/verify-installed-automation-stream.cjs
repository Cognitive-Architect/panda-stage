'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { existsSync, statSync } = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');

async function checkLauncher(child, timeoutMs, timeoutMessage, check) {
  const lines = createInterface({ input: child.stdout });
  const reader = lines[Symbol.asyncIterator]();
  const exit = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  let timeout;
  const failure = new Promise((_, reject) => {
    child.once('error', reject);
    child.stdin.once('error', reject);
    timeout = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
  });
  async function cleanExit() {
    child.stdin.end();
    const outcome = await exit;
    assert.deepEqual(outcome, { code: 0, signal: null });
    assert.equal((await reader.next()).done, true, 'No additional response is expected');
    return outcome.code;
  }
  try {
    return await Promise.race([check(reader, cleanExit), failure]);
  } finally {
    clearTimeout(timeout);
    lines.close();
    if (child.exitCode === null && child.signalCode === null) {
      // The packaged editor started by the stream is detached. Only the
      // launcher probe is disposed here, never a running editor window.
      child.stdin.destroy();
      child.kill();
    }
  }
}

// Only two reads. Send B after A without closing stdin, so buffering until
// EOF cannot satisfy the check. Neither mode opens or edits a Project.
async function verifyStream(child, { cold = false } = {}) {
  return checkLauncher(child, cold ? 25_000 : 15_000,
    'Timed out waiting for two open-stdin replies and a clean exit', async (reader, cleanExit) => {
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
      const a = await exchange('session-a', { name: 'session.info' });
      const identity = a.result.data;
      assert.equal(typeof identity?.sessionId, 'string');
      if (cold) {
        assert(a.timing?.startedEditor === true, 'The launcher did not prove it started this editor');
        assert(identity.editorReady === true && identity.stream === true, 'The new desktop stream is not ready');
        assert(identity.sessionId && Number.isSafeInteger(identity.protocol) && identity.protocol > 0 &&
          typeof identity.appVersion === 'string' && identity.appVersion, 'Missing editor identity');
      }
      const b = cold
        ? await exchange('capability-b', { name: 'capabilities', prefix: 'state', limit: 1 })
        : await exchange('project-b', { name: 'query', target: { kind: 'project' } });
      if (cold) {
        const result = b.result.data;
        assert(result?.sessionId === identity.sessionId && result.protocol === identity.protocol &&
          result.appVersion === identity.appVersion, 'The new editor identity changed between replies');
        assert(result.commands?.some(command => command.name === 'state' && command.registered === true &&
          command.availability?.status === 'blocked' && command.availability.reason === 'NO_PROJECT'),
        'Cold acceptance requires a ready editor with no Project opened');
        assert(Number.isFinite(a.timing.startupToReadyMs) && a.timing.startupToReadyMs >= 0, 'Missing launcher startup timing');
      } else {
        assert.equal(b.result.data?.session?.sessionId, identity.sessionId, 'The two replies must identify the same desktop session');
      }
      assert.equal(a.timing?.reusedConnection, false);
      assert.equal(b.timing?.reusedConnection, true);
      const exitCode = await cleanExit();
      // Return evidence, not local session or Project details.
      return {
        replies: [a, b].map(({ id, timing }) => ({ id, ok: true, stdinOpen: true, reusedConnection: timing.reusedConnection })),
        exitCode,
        ...(cold && { startedEditor: true, editorReady: true, openedProject: false, startupToReadyMs: a.timing.startupToReadyMs }),
      };
    });
}

async function verifyColdStream(launch) {
  await checkLauncher(launch('sessions'), 15_000, 'Timed out checking for an already running desktop', async (reader, cleanExit) => {
    const response = await reader.next();
    assert(!response.done, 'The installed launcher did not return a session list');
    const result = JSON.parse(response.value);
    assert(result.ok === true && Array.isArray(result.data?.sessions), 'The installed launcher did not confirm which sessions are live');
    assert(result.data.sessions.length === 0,
      'Cold acceptance requires no live desktop session. Use a dedicated test account or run the warm check instead.');
    await cleanExit();
  });
  return { noLiveSessionsAtPreflight: true, ...await verifyStream(launch('stream'), { cold: true }) };
}

function packagedProbeEnvironment(source, launcher, sessionFile) {
  const systemRoot = Object.entries(source).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1];
  assert(systemRoot && path.win32.isAbsolute(systemRoot), 'Expected an absolute Windows SystemRoot');
  const result = Object.fromEntries(Object.entries(source).filter(([key]) =>
    !['PATH', 'NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE', 'PANDA_STREAM_PROBE_SESSION',
      'PANDA_STREAM_PROBE_LAUNCHER'].includes(key.toUpperCase())));
  return { ...result, PATH: [path.win32.join(systemRoot, 'System32'), systemRoot].join(';'),
    PANDA_STREAM_PROBE_LAUNCHER: launcher, ...(sessionFile && { PANDA_STREAM_PROBE_SESSION: sessionFile }) };
}

async function timedSessionInfo(launch) {
  const start = performance.now();
  return checkLauncher(launch(), 15000, 'Timed out waiting for session.info', async (reader, cleanExit) => {
    const line = await reader.next();
    const ms = +(performance.now() - start).toFixed(2);
    assert(!line.done);
    const result = JSON.parse(line.value);
    assert.equal(result.ok, true);
    await cleanExit();
    return { result, ms };
  });
}

async function main([installPath, sessionPath, ...extra]) {
  assert.equal(process.platform, 'win32', 'Use the installed Windows launcher for this check');
  assert(installPath && sessionPath && !extra.length,
    'Usage: node scripts/verify-installed-automation-stream.cjs <install directory> <session file | --cold>');
  const launcher = path.resolve(installPath, 'resources', 'automation', 'panda-live.cmd');
  const cold = sessionPath === '--cold';
  const sessionFile = cold ? undefined : path.resolve(sessionPath);
  assert(statSync(launcher).isFile(), 'Expected an installed launcher');
  if (sessionFile) assert(statSync(sessionFile).isFile(), 'Expected a live session file');
  // Paths are expanded once from the child environment, inside cmd quotes.
  // Keep delayed expansion off so directory names containing ! remain literal.
  const env = packagedProbeEnvironment(process.env, launcher, sessionFile);
  const systemDirectory = env.PATH.split(';')[0];
  const launch = mode => {
    const commands = {
      info: '""%PANDA_STREAM_PROBE_LAUNCHER%" --session-file "%PANDA_STREAM_PROBE_SESSION%" session.info"',
      sessions: '""%PANDA_STREAM_PROBE_LAUNCHER%" sessions"',
      stream: '""%PANDA_STREAM_PROBE_LAUNCHER%" stream"',
      warm: '""%PANDA_STREAM_PROBE_LAUNCHER%" --session-file "%PANDA_STREAM_PROBE_SESSION%" stream"' };
    return spawn(path.join(systemDirectory, 'cmd.exe'), ['/d', '/s', '/v:off', '/c', commands[mode]], {
      windowsHide: true, windowsVerbatimArguments: true, stdio: ['pipe', 'pipe', 'ignore'], cwd: systemDirectory, env,
    });
  };
  const mini = path.join(path.dirname(launcher), 'native', 'panda-live.exe');
  let single;
  if (sessionFile && existsSync(mini)) {
    const cmd = await timedSessionInfo(() => launch('info'));
    const exe = await timedSessionInfo(() => spawn(mini, ['--session-file', sessionFile, 'session.info'],
      { windowsHide: true, cwd: systemDirectory, env }));
    assert.deepEqual(exe.result, cmd.result);
    single = { cmdMs: cmd.ms, exeMs: exe.ms, bytes: statSync(mini).size };
  }
  const result = cold ? await verifyColdStream(launch) : await verifyStream(launch('warm'));
  console.log(JSON.stringify(single ? { ...result, single } : result));
}

if (require.main === module) void main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
module.exports = { verifyStream, verifyColdStream, packagedProbeEnvironment };
