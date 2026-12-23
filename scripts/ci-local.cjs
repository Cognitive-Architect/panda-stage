const { createHash } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');

function pnpm(args) {
  const manager = process.env.npm_execpath;
  if (!manager) throw Error('Invoke through the pnpm ci:* commands');
  const jsEntry = /\.(?:c|m)?js$/i.test(manager);
  const result = spawnSync(jsEntry ? process.execPath : manager, jsEntry ? [manager, ...args] : args, { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`pnpm ${args.join(' ')} failed (${result.status ?? 'signal'})`);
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

function check(task) {
  if (!['renderer-types', 'electron-types', 'lint'].includes(task)) throw Error(`Unknown local check: ${task}`);
  withCalculationCache(task, file => {
    if (task === 'lint') pnpm(['exec', 'eslint', '.', ...(file ? ['--cache', '--cache-strategy', 'content', '--cache-location', file] : [])]);
    else pnpm(['exec', 'tsc', ...(task === 'electron-types' ? ['-p', 'tsconfig.electron.json'] : []), '--noEmit',
      ...(file ? ['--incremental', '--tsBuildInfoFile', file] : [])]);
  });
}

function cleanCandidate() {
  // Reuse only within this invocation, for a clean exact Git candidate.
  // Dirty or unknown states run original standalone verifier commands instead.
  try {
    if (execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: root, encoding: 'utf8' }).trim()) return null;
    // Vite copies public inputs even when a local file is ignored by Git.
    if (execFileSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--', 'public'], { cwd: root, encoding: 'utf8' }).trim()) return null;
    return [
      execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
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

function verifyBatch(names) {
  if (!names.length) throw Error('Usage: pnpm ci:verify verify:workbench verify:docked-shots');
  const currentScripts = () => JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts;
  for (const name of names) verifierArgs(name, currentScripts());
  let loan = null;
  for (const name of names) {
    const candidate = cleanCandidate();
    // A prior verifier may have changed or switched commits; resolve the
    // actual current command again instead of retaining stale arguments.
    const args = verifierArgs(name, currentScripts());
    if (process.env.CI_NO_CACHE === '1' || !candidate || !args) {
      loan = null;
      pnpm(['run', name]);
      continue;
    }
    if (!loan || loan.candidate !== candidate || loan.artifacts !== buildFingerprint()) {
      pnpm(['build']);
      const artifacts = buildFingerprint();
      if (cleanCandidate() !== candidate || !artifacts) {
        throw Error('Candidate or build outputs changed during preparation; run the standalone verifier');
      }
      loan = { candidate, artifacts };
    } else console.log(`Reusing exact in-session build for ${name}`);
    pnpm(['exec', 'electron', ...args]);
  }
}

function main() {
  const [action, ...args] = process.argv.slice(2);
  if (action === 'types') { check('renderer-types'); check('electron-types'); }
  else if (action === 'lint') check('lint');
  else if (action === 'verify') verifyBatch(args);
  else throw Error(`Unknown local CI action: ${action}`);
}

if (require.main === module) main();
module.exports = { inputKey, withCalculationCache, buildFingerprint, verifierArgs };
