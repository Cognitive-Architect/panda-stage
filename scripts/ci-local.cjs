const { createHash } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { totalmem } = require('node:os');
const { rendererTypeHeapEnv } = require('./ci-matrix.cjs');
const root = path.resolve(__dirname, '..');

function pnpm(args, extraEnv) {
  const manager = process.env.npm_execpath;
  if (!manager) throw Error('Invoke through the pnpm ci:* commands');
  const jsEntry = /\.(?:c|m)?js$/i.test(manager);
  const result = spawnSync(jsEntry ? process.execPath : manager, jsEntry ? [manager, ...args] : args, {
    cwd: root, stdio: 'inherit', env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const error = Error(`pnpm ${args.join(' ')} failed (${result.status ?? result.signal ?? 'signal'})`);
    // Only interrupt/terminate (or their conventional shell exit statuses)
    // stop the batch. Other signals are child failures, not proof that the
    // batch was cancelled: SIGKILL can also be an OOM kill, for example.
    const windowsCtrlC = process.platform === 'win32' && result.status === 0xC000013A; // STATUS_CONTROL_C_EXIT
    error.interrupted = windowsCtrlC || ['SIGINT', 'SIGTERM'].includes(result.signal) || [130, 143].includes(result.status);
    throw error;
  }
}

function inputKey(task) {
  // Namespace *calculation* caches by local toolchain, platform and configs.
  // The native tools still inspect source/dependency changes and run checks.
  const hash = createHash('sha256').update(JSON.stringify([task, process.version, process.platform, process.arch]));
  const files = ['package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'tsconfig.electron.json', 'eslint.config.mjs',
    'node_modules/.modules.yaml', 'node_modules/.pnpm/lock.yaml'];
  for (const file of files) {
    hash.update(file);
    if (existsSync(path.join(root, file))) hash.update(readFileSync(path.join(root, file)));
  }
  const tool = task === 'lint' ? 'eslint' : 'typescript';
  hash.update(readFileSync(path.join(root, 'node_modules', tool, 'package.json')));
  return hash.digest('hex').slice(0, 24);
}

function withCalculationCache(task, execute) {
  if (process.env.CI_NO_CACHE === '1') return execute(null);
  let file, lock, digestFile, descriptor;
  try {
    const dir = path.join(root, '.cache', 'flash-ci', inputKey(task));
    mkdirSync(dir, { recursive: true });
    file = path.join(dir, task === 'lint' ? 'eslint.json' : `${task}.tsbuildinfo`);
    lock = file + '.lock';
    digestFile = file + '.sha256';
    descriptor = openSync(lock, 'wx');
    if (existsSync(file)) {
      // Cache integrity is distinct from successful validation. A valid JSON
      // document can still be damaged internally; require the digest of our
      // last completed native invocation, not merely successful JSON parsing.
      try {
        const data = readFileSync(file);
        JSON.parse(data.toString('utf8'));
        if (readFileSync(digestFile, 'utf8') !== createHash('sha256').update(data).digest('hex')) throw Error('Cache integrity mismatch');
      } catch { rmSync(file, { force: true }); rmSync(digestFile, { force: true }); }
    }
  } catch (error) {
    if (descriptor !== undefined) { closeSync(descriptor); rmSync(lock, { force: true }); }
    console.log(`Calculation cache unavailable/occupied (${error.code ?? 'invalid cache'}); checking cold`);
    return execute(null);
  }
  try {
    const result = execute(file);
    // Native tool success is the result; checksum write failure only disables
    // reuse on the next invocation. Never promote a checksum to a pass receipt.
    try {
      if (existsSync(file)) writeFileSync(digestFile, createHash('sha256').update(readFileSync(file)).digest('hex'));
    } catch { /* next invocation recomputes when checksum is absent or mismatched */ }
    return result;
  } finally {
    closeSync(descriptor);
    rmSync(lock, { force: true });
  }
}

// Endpoint observations, not proof of an immutable build: a dirty or unknown
// input is useful for diagnosis but never a receipt for a Git candidate.
function observedCheck(label, execute, loan = undefined) {
  const before = cleanCandidate();
  const start = performance.now();
  let passed = false;
  let interrupted = false;
  try {
    const result = execute();
    passed = true;
    return result;
  } catch (error) {
    interrupted = error?.interrupted === true;
    throw error;
  } finally {
    const after = cleanCandidate();
    // A standalone verifier builds and runs inside one command, so there
    // is no observed artifact loan. Its exit stays useful, not candidate proof.
    const artifactContinuity = loan === undefined ? 'not-applicable' : !loan ? 'unknown'
      : loan.artifacts === buildFingerprint() ? 'matched' : 'changed-or-missing';
    const verified = before && before === after && (loan === undefined ||
      (loan && loan.candidate === before && artifactContinuity === 'matched'));
    const status = interrupted ? 'interrupted' : !passed ? 'failed' : verified ? 'passed-local' : 'unverified-input';
    console.log('Local observation ' + JSON.stringify({ check: label, status,
      beforeHead: before?.split(':')[0] ?? null, afterHead: after?.split(':')[0] ?? null,
      elapsedMs: Math.round(performance.now() - start), artifactContinuity,
      evidence: 'endpoint observation only; not a reusable CI pass' }));
    if (passed && ((before && before !== after) || (loan && !verified))) process.exitCode ||= 2;
  }
}

function check(task) {
  if (!['renderer-types', 'electron-types', 'lint'].includes(task)) throw Error(`Unknown local check: ${task}`);
  withCalculationCache(task, file => {
    if (task === 'lint') pnpm(['exec', 'eslint', '.', ...(file ? ['--cache', '--cache-strategy', 'content', '--cache-location', file] : [])]);
    else pnpm(['exec', 'tsc', ...(task === 'electron-types' ? ['-p', 'tsconfig.electron.json'] : []), '--noEmit',
      ...(file ? ['--incremental', '--tsBuildInfoFile', file] : [])],
      task === 'renderer-types' ? rendererTypeHeapEnv(process.env, totalmem()) : undefined);
  });
}

function cleanCandidate() {
  // Reuse only within this invocation, for a clean exact Git candidate.
  // Dirty or unknown states run original standalone verifier commands instead.
  try {
    // Porcelain v2 includes HEAD in the same sample as the worktree.
    // Keep all before/after samples, even when they are only milliseconds apart.
    const status = execFileSync('git', ['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--untracked-files=all'],
      { cwd: root, encoding: 'utf8' }).split(/\r?\n/u);
    if (status.some(line => line && !line.startsWith('# '))) return null;
    const head = status.find(line => line.startsWith('# branch.oid '))?.slice('# branch.oid '.length);
    if (!head || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)) return null;
    // Vite copies public inputs even when a local file is ignored by Git.
    if (lstatSync(path.join(root, 'public'), { throwIfNoEntry: false }) &&
        execFileSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--', 'public'], { cwd: root, encoding: 'utf8' }).trim()) return null;
    return [
      head,
      inputKey('renderer-types'), inputKey('electron-types'),
      ...['.env', '.env.local', '.env.production', '.env.production.local'].map(file => existsSync(path.join(root, file))
        ? createHash('sha256').update(readFileSync(path.join(root, file))).digest('hex') : ''),
    ].join(':');
  } catch { return null; }
}

function buildFingerprint() {
  const hash = createHash('sha256');
  // Scope the fingerprint to existing build artifacts only, never the repo or
  // user's projects. Missing or mutable outputs invalidate the in-session loan.
  const visit = dir => {
    for (const file of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, file.name);
      hash.update(path.relative(root, full) + '\0');
      if (file.isDirectory()) visit(full);
      else if (file.isFile()) hash.update(readFileSync(full));
      else throw Error('Unsupported build artifact type');
    }
  };
  try {
    for (const required of ['dist/renderer/index.html', 'dist-electron/main/index.js', ...['index', 'hidden', 'fla-parser', 'fla-static-snapshot', 'rehearsal-player'].map(n => `dist-electron/preload/${n}.js`)]) {
      if (!statSync(path.join(root, required)).isFile()) return null;
    }
    visit(path.join(root, 'dist/renderer')); visit(path.join(root, 'dist-electron'));
    return hash.digest('hex');
  } catch { return null; }
}

function verifierArgs(name, scripts) {
  if (!/^verify:[a-zA-Z0-9:_-]+$/.test(name) || typeof scripts[name] !== 'string') throw Error(`Unknown verifier: ${name}`);
  const match = /^pnpm build && electron (scripts\/[\w./-]+\.cjs)(?: ([\w .-]+))?$/.exec(scripts[name]);
  if (!match || match[1].split('/').includes('..') || !existsSync(path.join(root, match[1]))) return null;
  return [match[1], ...(match[2] ? match[2].split(/\s+/) : [])];
}

// Dist artifacts are writable and cannot be loaned to competing ci:verify
// invocations. A held lock is not a test failure or permission to remove it.
function withVerifierSlot(execute) {
  const dir = path.join(root, '.cache', 'flash-ci');
  const lock = path.join(dir, 'verifier-output.lock');
  let descriptor;
  try {
    mkdirSync(dir, { recursive: true });
    descriptor = openSync(lock, 'wx');
    writeFileSync(descriptor, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(),
      session: process.env.CI_LOCAL_SESSION ? createHash('sha256').update(process.env.CI_LOCAL_SESSION).digest('hex') : null }));
  } catch (error) {
    if (descriptor !== undefined) {
      closeSync(descriptor);
      try { rmSync(lock, { force: true }); } catch { /* report the path below */ }
    }
    let owner = 'owner unknown';
    try {
      const info = lstatSync(lock);
      if (info.isFile() && info.size <= 8192) {
        const record = JSON.parse(readFileSync(lock, 'utf8'));
        if (Number.isSafeInteger(record?.pid) && record.pid > 0) owner = 'PID ' + record.pid;
        if (typeof record?.startedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(record.startedAt)) owner += ', created ' + record.startedAt;
      }
    } catch { /* interrupted owner may not have written a complete record */ }
    console.log('Verifier outputs unavailable (' + (error.code ?? 'unknown') + '; ' + owner + '). Verification pending. Lock: ' + lock);
    console.log('Retry when free or use isolated checkout/build outputs. If abandoned, manually remove this lock only after confirming no verifier/build process (including child processes) uses these outputs; do not remove it based on PID alone.');
    process.exitCode ||= 2;
    return;
  }
  try { return execute(); }
  finally { closeSync(descriptor); rmSync(lock, { force: true }); }
}

// Optional, bounded same-session comparison only. A match does not allow
// skipping a build: the environment and artifacts may still be mutable.
function takePreviousBuild() {
  // A single replaceable record bounds disk use even across many sessions.
  const file = path.join(root, '.cache', 'flash-ci', 'build-shadow.json');
  let previous = null;
  try { if (statSync(file).size <= 8192) previous = JSON.parse(readFileSync(file, 'utf8')); }
  catch { /* missing or malformed source is not reusable */ }
  try { rmSync(file, { force: true }); } catch { return null; }
  if (process.env.CI_NO_CACHE === '1' || !process.env.CI_LOCAL_SESSION) return null;
  return { file, previous };
}

function observePreviousBuild(candidate, args, shadow) {
  if (!shadow || !candidate || !args) return null;
  const identity = createHash('sha256').update(JSON.stringify([candidate, process.env.CI_LOCAL_SESSION,
    process.execPath, process.version, process.platform, process.arch,
    // Environment is hashed, never logged or persisted as raw values.
    Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b))])).digest('hex');
  // Compare the parsed Electron script and ordered arguments independently
  // from candidate/environment and artifacts. Older records lack this proof.
  const commandIdentity = createHash('sha256').update(JSON.stringify(args)).digest('hex');
  const commandMatches = typeof shadow.previous?.commandIdentity === 'string'
    ? shadow.previous.commandIdentity === commandIdentity : null;
  const artifacts = buildFingerprint();
  console.log('Build shadow ' + JSON.stringify({ candidateHead: candidate.split(':')[0],
    status: shadow.previous?.identity === identity && commandMatches && artifacts && shadow.previous.artifacts === artifacts
      ? 'inputs-and-artifacts-match' : 'missing-or-changed', commandMatches, action: 'build-normally' }));
  return { file: shadow.file, identity, commandIdentity };
}

function recordBuildShadow(shadow, artifacts, candidate) {
  if (!shadow || !artifacts || cleanCandidate() !== candidate || buildFingerprint() !== artifacts) return;
  const temporary = shadow.file + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify({ identity: shadow.identity, commandIdentity: shadow.commandIdentity, artifacts }));
    renameSync(temporary, shadow.file);
  } catch { /* optional timing/identity record only */ }
  finally { try { rmSync(temporary, { force: true }); } catch { /* optional */ } }
}

function reportVerifierFailure(name, error, pending = false) {
  if (error?.interrupted) {
    console.error(`${name}: verification interrupted; remaining checks pending`);
    throw error;
  }
  // Real failure must remain nonzero even when later observations pass or
  // an earlier observation was merely unverified (exit 2).
  process.exitCode = 1;
  console.error(`${name}: ${pending ? 'verification pending (preparation failed)' : 'verification failed'}`, error);
}

function verifyBatch(names) {
  if (!names.length) throw Error('Usage: pnpm ci:verify verify:workbench verify:docked-shots');
  const currentScripts = () => JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts;
  for (const name of names) verifierArgs(name, currentScripts());
  const previous = takePreviousBuild();
  let loan = null;
  let shadow = null;
  for (const name of names) {
    let command;
    try {
      const candidate = cleanCandidate();
      // A prior verifier may have changed or switched commits; resolve the
      // actual current command again instead of retaining stale arguments.
      const args = verifierArgs(name, currentScripts());
      if (process.env.CI_NO_CACHE === '1' || !candidate || !args) {
        loan = null;
        shadow = null;
        command = ['run', name];
      } else {
        if (!loan || loan.candidate !== candidate || loan.artifacts !== buildFingerprint()) {
          // Invalidate before running any producer. A failed or drifting
          // build cannot authorize a consumer, even if old files remain.
          loan = null;
          shadow = observePreviousBuild(candidate, args, previous);
          observedCheck('build', () => pnpm(['build']));
          const artifacts = buildFingerprint();
          if (cleanCandidate() !== candidate || !artifacts) {
            throw Error('Candidate or build outputs changed during preparation; run the standalone verifier');
          }
          loan = { candidate, artifacts };
        } else console.log(`Reusing exact in-session build for ${name}`);
        command = ['exec', 'electron', ...args];
      }
    } catch (error) {
      loan = null;
      shadow = null;
      reportVerifierFailure(name, error, true);
      // This consumer never ran. Independently prepare the next one; do not
      // replay the failed producer for this consumer or use a stale loan.
      continue;
    }
    try {
      observedCheck(name, () => pnpm(command), loan);
    } catch (error) {
      reportVerifierFailure(name, error);
      // Consumer failure alone does not invalidate a build. The next loop
      // rechecks candidate, command and artifact fingerprint before reuse.
    }
  }
  if (loan) recordBuildShadow(shadow, loan.artifacts, loan.candidate);
}

function main() {
  const [action, ...args] = process.argv.slice(2);
  if (action === 'types' || action === 'typecheck') {
    for (const task of ['renderer-types', 'electron-types']) {
      // A normal build needs compiler diagnostics, without Git candidate tracking.
      if (action === 'typecheck') check(task);
      else observedCheck(task, () => check(task));
    }
  } else if (action === 'lint') observedCheck('lint', () => check('lint'));
  else if (action === 'verify') withVerifierSlot(() => verifyBatch(args));
  else throw Error(`Unknown local CI action: ${action}`);
}

if (require.main === module) main();
module.exports = { inputKey, withCalculationCache, buildFingerprint, verifierArgs };
