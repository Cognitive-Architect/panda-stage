import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir, totalmem } from 'node:os';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// Exercise the production CLI with a recorded package-manager boundary. No
// Electron or TypeScript results are claimed by this orchestration fixture.
function fixture() {
  const started = performance.now();
  const dir = mkdtempSync(join(tmpdir(), 'panda-ci-local-'));
  const write = (name: string, content: string) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  };
  mkdirSync(join(dir, 'scripts'));
  for (const script of ['ci-local.cjs', 'ci-matrix.cjs', 'ci-timing.cjs']) {
    copyFileSync(join('scripts', script), join(dir, 'scripts', script));
  }
  const scripts = { 'verify:a': 'pnpm build && electron scripts/verify-a.cjs', 'verify:b': 'pnpm build && electron scripts/verify-b.cjs',
    'verify:alternate': 'pnpm build && electron scripts/verify-a.cjs alternate' };
  write('package.json', JSON.stringify({ scripts }));
  write('pnpm-lock.yaml', 'fixture lock v1');
  write('tsconfig.json', '{}'); write('tsconfig.electron.json', '{}'); write('eslint.config.mjs', 'export default []');
  write('scripts/verify-a.cjs', ''); write('scripts/verify-b.cjs', '');
  write('node_modules/typescript/package.json', '{"version":"test"}'); write('node_modules/eslint/package.json', '{"version":"test"}');
  write('node_modules/.modules.yaml', 'fixture installed');
  write('.gitignore', '.cache/\nnode_modules/\ndist/\ndist-electron/\npublic/ignored.png\ncommands.log\ncore\ncore.*\n');
  write('fake-pnpm.cjs', `
const fs = require('node:fs'), path = require('node:path');
const a = process.argv.slice(2);
if (process.env.PROBE_HEAP) fs.appendFileSync('heap.log', (process.env.NODE_OPTIONS || '')+'\\n');
fs.appendFileSync('commands.log', JSON.stringify(a)+'\\n');
if (process.env.ASSERT_VERIFIER_SLOT === '1') {
  const slot=JSON.parse(fs.readFileSync('.cache/flash-ci/verifier-output.lock','utf8'));
  if (slot.pid !== process.ppid || !Number.isFinite(Date.parse(slot.startedAt)) || !/^[a-f0-9]{64}$/.test(slot.session)) throw Error('missing owner metadata');
}
const write = (name, data) => { fs.mkdirSync(path.dirname(name), {recursive:true}); fs.writeFileSync(name,data); };
const cache = a.indexOf('--tsBuildInfoFile');
if (cache >= 0) { if (fs.existsSync(a[cache+1]) && JSON.parse(fs.readFileSync(a[cache+1], 'utf8')).fileInfos === null) throw Error('corrupt cache used'); write(a[cache+1], '{"fixture":true}'); }
if (a[0] === 'build') for (const name of ['dist/renderer/index.html','dist-electron/main/index.js',...['index','hidden','fla-parser','fla-static-snapshot','rehearsal-player'].map(n=>'dist-electron/preload/'+n+'.js')]) write(name, 'built');
if (process.env.MUTATE_TEST_OUTPUT === '1' && a.includes('scripts/verify-a.cjs')) write('dist/renderer/index.html','mutated');
if (process.env.SWITCH_TEST_SCRIPT === '1' && a.includes('scripts/verify-a.cjs')) {
  const p=JSON.parse(fs.readFileSync('package.json','utf8'));
  p.scripts['verify:b']='pnpm build && electron scripts/verify-b.cjs alternate';
  write('package.json',JSON.stringify(p));
  const git = require('node:child_process').execFileSync;
  git('git',['add','package.json']); git('git',['commit','-m','switched script']);
}
if (process.env.MUTATE_TEST_INPUT === '1' && a.includes('--tsBuildInfoFile')) write('tsconfig.json', '{"compilerOptions":{"strict":true}}');
if (a[0] === 'build' && fs.readFileSync('commands.log', 'utf8').trim().split('\\n').length === 1) {
  if (process.env.FAIL_FIRST_TEST_BUILD === '1') {
    console.error('original build failure after writing outputs');
    process.exitCode=8;
  }
  if (process.env.DRIFT_FIRST_TEST_BUILD === '1') write('pnpm-lock.yaml','changed candidate during preparation');
}
if (process.env.INTERRUPT_TEST_VERIFIER && a.includes('scripts/verify-a.cjs')) process.exitCode=Number(process.env.INTERRUPT_TEST_VERIFIER);
if (process.env.TERMINATE_TEST_VERIFIER && a.includes('scripts/verify-a.cjs')) {
  const signal=process.env.TERMINATE_TEST_VERIFIER;
  // POSIX exposes a terminated child's actual signal. On Windows use the
  // corresponding shell status (Node cannot self-send every POSIX signal).
  if (process.platform === 'win32') process.exitCode={SIGABRT:134,SIGKILL:137,SIGTERM:143}[signal];
  else process.kill(process.pid,signal);
}
if (process.env.FAIL_TEST_VERIFIER === '1' && (a.includes('scripts/verify-a.cjs') || a.includes('verify:a'))) {
  console.error('original verifier A assertion failure');
  process.exitCode=7;
}
if (process.env.FAIL_TEST_CHECK === '1') process.exitCode=1;
`);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init'); git('config', 'user.name', 'CI Fixture'); git('config', 'user.email','fixture@example.test'); git('add','.'); git('commit','-m','fixture');
  console.info('CI phase #2200 fixture', Math.round(performance.now() - started), 'ms');
  const commands = (): string[][] => readFileSync(join(dir,'commands.log'),'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  let lastOutput = '', lastError = '';
  const run = (action: string[], env: Record<string,string> = {}, expectedStatus = 0) => {
    const began = performance.now();
    write('commands.log', '');
    // Windows environment names are case-insensitive. Remove inherited
    // NPM_EXECPATH before installing the fixture manager; otherwise Node's
    // child-process env sorting can keep the real pnpm instead of this one.
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !['npm_execpath', 'ci_no_cache', 'ci_local_session', ...Object.keys(env).map(name => name.toLowerCase())].includes(key.toLowerCase())));
    const result = spawnSync(process.execPath, [join(dir,'scripts/ci-local.cjs'), ...action], { cwd:dir,
      env:{...inherited, npm_execpath:join(dir,'fake-pnpm.cjs'), CI_NO_CACHE:'0', ...env}, encoding: 'utf8' });
    if (result.error) throw result.error;
    lastOutput = result.stdout;
    lastError = result.stderr;
    console.info('CI phase #2200 CLI', action.join(' '), Math.round(performance.now() - began), 'ms',
      lastOutput.split('\n').filter(line => line.startsWith('Local observation')).map(line => {
        const row = JSON.parse(line.slice('Local observation '.length));
        return { check: row.check, elapsedMs: row.elapsedMs, status: row.status };
      }));
    expect(result.status, result.stderr).toBe(expectedStatus);
    return commands();
  };
  return { dir, write, run, commands, output: () => lastOutput, error: () => lastError, close: () => rmSync(dir, {recursive:true,force:true}) };
}

describe('Flash CI local calculation cache and verifier batch (FC14–FC17)', () => {
  it('checks both build targets using the native caches and scopes heap changes to the renderer', () => {
    const f = fixture();
    try {
      const original = '--enable-source-maps';
      const cold = f.run(['typecheck'], { PROBE_HEAP: '1', NODE_OPTIONS: original });
      expect(cold).toHaveLength(2);
      expect(cold[0]!.slice(0, 4)).toEqual(['exec', 'tsc', '--noEmit', '--incremental']);
      expect(cold[1]!.slice(0, 6)).toEqual(['exec', 'tsc', '-p', 'tsconfig.electron.json', '--noEmit', '--incremental']);
      const explicit = '--max-old-space-size=4608';
      expect(f.run(['typecheck'], { PROBE_HEAP: '1', NODE_OPTIONS: explicit })).toEqual(cold);
      const { rendererTypeHeapEnv } = createRequire(import.meta.url)('../../scripts/ci-matrix.cjs');
      const budget = rendererTypeHeapEnv({ NODE_OPTIONS: original }, totalmem());
      expect(readFileSync(join(f.dir, 'heap.log'), 'utf8').trim().split('\n'))
        .toEqual([budget.NODE_OPTIONS ?? original, original, explicit, explicit]);
      f.run(['typecheck'], { FAIL_TEST_CHECK: '1' }, 1);
      expect(f.commands()).toHaveLength(1);
    } finally { f.close(); }
  });

  it('reruns actual checks on cold/warm and isolates caches', () => {
    const f = fixture();
    try {
      const cold = f.run(['types']);
      const warm = f.run(['types']);
      expect(warm).toEqual(cold);
      expect(cold).toHaveLength(2);
      const cacheFile = (args: string[]) => args[args.indexOf('--tsBuildInfoFile')+1]!;
      const renderer = cacheFile(cold[0]!);
      expect(renderer).not.toEqual(cacheFile(cold[1]!));
    } finally { f.close(); }
  });

  it.each(['not json', '{"version":"5.9.3","fileNames":["./index.ts"],"fileInfos":null}'])('recovers corrupted calculation cache (%s)', content => {
    const f = fixture();
    try {
      const cold = f.run(['types']);
      const args = cold[0]!;
      const renderer = args[args.indexOf('--tsBuildInfoFile')+1]!;
      writeFileSync(renderer, content);
      expect(f.run(['types'])).toEqual(cold);
      expect(JSON.parse(readFileSync(renderer,'utf8'))).toEqual({fixture:true});
    } finally { f.close(); }
  });

  it('invalidates changed calculation inputs', () => {
    const f = fixture();
    try {
      const cacheFile = (args: string[]) => args[args.indexOf('--tsBuildInfoFile')+1]!;
      const renderer = cacheFile(f.run(['types'])[0]!);
      f.write('pnpm-lock.yaml','fixture lock v2');
      expect(cacheFile(f.run(['types'])[0]!)).not.toBe(renderer);
    } finally { f.close(); }
  });

  it('runs calculation checks with caching disabled', () => {
    const f = fixture();
    try {
      f.write('pnpm-lock.yaml','fixture lock v2');
      expect(f.run(['types']).flat()).toContain('--incremental');
      expect(f.run(['types'],{CI_NO_CACHE:'1'}).flat()).not.toContain('--incremental');
    } finally { f.close(); }
  });

  it('propagates a failing check without replay', () => {
    const f = fixture();
    try {
      f.write('pnpm-lock.yaml','fixture lock v2');
      expect(f.run(['types']).flat()).toContain('--incremental');
      f.run(['types'],{FAIL_TEST_CHECK:'1'}, 1);
      expect(f.commands()).toHaveLength(1); // do not retry through a business diagnostic
    } finally { f.close(); }
  });

  it('shares one clean build within a batch', () => {
    const f = fixture();
    try {
      const names = ['verify','verify:a','verify:b'];
      expect(f.run(names)).toEqual([['build'],['exec','electron','scripts/verify-a.cjs'],['exec','electron','scripts/verify-b.cjs']]);
    } finally { f.close(); }
  });

  it('runs the independent second verifier after the first fails on the same clean build', () => {
    const f = fixture();
    try {
      const names = ['verify','verify:a','verify:b'];
      expect(f.run(names, { FAIL_TEST_VERIFIER: '1' }, 1)).toEqual([
        ['build'], ['exec','electron','scripts/verify-a.cjs'], ['exec','electron','scripts/verify-b.cjs'],
      ]);
      expect(f.output()).toContain('"check":"verify:a","status":"failed"');
      expect(f.output()).toContain('"check":"verify:b","status":"passed-local"');
      expect(f.error()).toContain('original verifier A assertion failure');
      expect(f.error()).toContain('pnpm exec electron scripts/verify-a.cjs failed (7)');
      expect(existsSync(join(f.dir,'.cache/flash-ci/verifier-output.lock'))).toBe(false);
      expect(f.run(['verify','verify:a'])).toEqual([['build'],['exec','electron','scripts/verify-a.cjs']]);
    } finally { f.close(); }
  });

  it.each([
    [{ MUTATE_TEST_OUTPUT: '1' }, ['exec','electron','scripts/verify-b.cjs']],
    [{ SWITCH_TEST_SCRIPT: '1' }, ['exec','electron','scripts/verify-b.cjs','alternate']],
  ] as const)('does not loan stale outputs or commands after a failed verifier (%j)', (drift, second) => {
    const f = fixture();
    try {
      expect(f.run(['verify','verify:a','verify:b'], { FAIL_TEST_VERIFIER: '1', ...drift }, 1)).toEqual([
        ['build'], ['exec','electron','scripts/verify-a.cjs'], ['build'], second,
      ]);
      expect(f.output()).toContain('"check":"verify:a","status":"failed"');
      expect(f.output()).toContain('"check":"verify:b","status":"passed-local"');
      expect(f.error()).toContain('original verifier A assertion failure');
    } finally { f.close(); }
  });

  it('isolates failure on the standalone path as well', () => {
    const f = fixture();
    try {
      expect(f.run(['verify','verify:a','verify:b'], { CI_NO_CACHE: '1', FAIL_TEST_VERIFIER: '1' }, 1)).toEqual([
        ['run','verify:a'], ['run','verify:b'],
      ]);
      expect(f.output()).toContain('"check":"verify:a","status":"failed"');
      expect(f.output()).toContain('"check":"verify:b","status":"unverified-input"');
      expect(f.error()).toContain('original verifier A assertion failure');
    } finally { f.close(); }
  });

  it('keeps a consumer pending after producer failure and prepares the next independently', () => {
    const f = fixture();
    try {
      // The failing producer still writes apparently complete artifacts. None
      // may be loaned: only the next successful producer authorizes reuse.
      expect(f.run(['verify','verify:a','verify:b'], { FAIL_FIRST_TEST_BUILD: '1' }, 1)).toEqual([
        ['build'], ['build'], ['exec','electron','scripts/verify-b.cjs'],
      ]);
      expect(f.output()).toContain('"check":"build","status":"failed"');
      expect(f.output()).not.toContain('"check":"verify:a"');
      expect(f.output()).toContain('"check":"verify:b","status":"passed-local"');
      expect(f.error()).toContain('original build failure after writing outputs');
      expect(f.error()).toContain('verify:a: verification pending (preparation failed)');
      expect(existsSync(join(f.dir,'.cache/flash-ci/verifier-output.lock'))).toBe(false);
    } finally { f.close(); }
  });

  it('keeps the first consumer pending when its preparation drifts, then uses a standalone verifier', () => {
    const f = fixture();
    try {
      expect(f.run(['verify','verify:a','verify:b'], { DRIFT_FIRST_TEST_BUILD: '1' }, 1)).toEqual([
        ['build'], ['run','verify:b'],
      ]);
      expect(f.output()).toContain('"check":"build","status":"unverified-input"');
      expect(f.output()).not.toContain('"check":"verify:a"');
      expect(f.output()).toContain('"check":"verify:b","status":"unverified-input"');
      expect(f.error()).toContain('verify:a: verification pending (preparation failed)');
    } finally { f.close(); }
  });

  it.each([['SIGABRT',134], ['SIGKILL',137]] as const)('preserves independent execution after a consumer crash or unknown kill (%s)', (signal, exit) => {
    const f = fixture();
    try {
      expect(f.run(['verify','verify:a','verify:b'], { TERMINATE_TEST_VERIFIER: signal }, 1)).toEqual([
        ['build'], ['exec','electron','scripts/verify-a.cjs'], ['exec','electron','scripts/verify-b.cjs'],
      ]);
      expect(f.output()).toContain('"check":"verify:a","status":"failed"');
      expect(f.output()).toContain('"check":"verify:b","status":"passed-local"');
      expect(f.error()).toContain('pnpm exec electron scripts/verify-a.cjs failed (' + (process.platform === 'win32' ? exit : signal) + ')');
      expect(existsSync(join(f.dir,'.cache/flash-ci/verifier-output.lock'))).toBe(false);
    } finally { f.close(); }
  });

  it.each([
    ['INTERRUPT_TEST_VERIFIER','130'],
    ['TERMINATE_TEST_VERIFIER','SIGTERM'],
    ...(process.platform === 'win32' ? [['INTERRUPT_TEST_VERIFIER','0xC000013A']] as const : []),
  ] as const)('does not restart work after interruption and releases the slot for an explicit retry (%s %s)', (key, value) => {
    const f = fixture();
    try {
      expect(f.run(['verify','verify:a','verify:b'], { [key]: value }, 1)).toEqual([
        ['build'], ['exec','electron','scripts/verify-a.cjs'],
      ]);
      expect(f.output()).toContain('"check":"verify:a","status":"interrupted"');
      expect(f.error()).toContain('verification interrupted; remaining checks pending');
      expect(existsSync(join(f.dir,'.cache/flash-ci/verifier-output.lock'))).toBe(false);
      expect(f.run(['verify','verify:b'])).toEqual([['build'],['exec','electron','scripts/verify-b.cjs']]);
    } finally { f.close(); }
  });

  it('builds again in a new default verifier batch even with unchanged existing outputs', () => {
    const f = fixture();
    try {
      const names = ['verify','verify:a'];
      const commands = [['build'],['exec','electron','scripts/verify-a.cjs']];
      expect(f.run(names)).toEqual(commands);
      expect(f.run(names)).toEqual(commands);
    } finally { f.close(); }
  });

  it('rebuilds changed outputs before the next verifier', () => {
    const f = fixture();
    try {
      const names = ['verify','verify:a','verify:b'];
      expect(f.run(names,{MUTATE_TEST_OUTPUT:'1'}, 2)).toEqual([['build'],['exec','electron','scripts/verify-a.cjs'],['build'],['exec','electron','scripts/verify-b.cjs']]);
      expect(f.output()).toContain('"check":"verify:a","status":"unverified-input"');
      expect(f.output()).toContain('"check":"verify:b","status":"passed-local"');
    } finally { f.close(); }
  });

  it('runs each standalone verifier when cache is disabled', () => {
    const f = fixture();
    try {
      const names = ['verify','verify:a','verify:b'];
      expect(f.run(names,{CI_NO_CACHE:'1'})).toEqual([['run','verify:a'],['run','verify:b']]);
      expect(f.output()).toContain('"check":"verify:a","status":"unverified-input"');
    } finally { f.close(); }
  });

  it('changes verifier commands after a new commit and marks the earlier observation stale', () => {
    const f = fixture();
    try {
      const names = ['verify','verify:a','verify:b'];
      expect(f.run(names,{SWITCH_TEST_SCRIPT:'1'}, 2)).toEqual([['build'],['exec','electron','scripts/verify-a.cjs'],['build'],['exec','electron','scripts/verify-b.cjs','alternate']]);
      expect(f.output()).toContain('"status":"unverified-input"');
      expect(f.output()).toContain('"check":"verify:b","status":"passed-local"');
    } finally { f.close(); }
  });

  it('keeps standalone execution for ignored public inputs', () => {
    const f = fixture();
    try {
      const names = ['verify','verify:a','verify:b'];
      f.write('public/ignored.png','untracked build input');
      expect(f.run(names)).toEqual([['run','verify:a'],['run','verify:b']]);
    } finally { f.close(); }
  });

  it('keeps standalone execution for dirty project inputs', () => {
    const f = fixture();
    try {
      const names = ['verify','verify:a','verify:b'];
      f.write('pnpm-lock.yaml','changed candidate');
      expect(f.run(names)).toEqual([['run','verify:a'],['run','verify:b']]);
      expect(f.output()).toContain('"status":"unverified-input"');
    } finally { f.close(); }
  });

  it('does not attribute a check to the new input when editing changes it mid-run', () => {
    const f = fixture();
    try {
      expect(f.run(['types'], { MUTATE_TEST_INPUT: '1' }, 2)).toHaveLength(2);
      expect(f.output()).toContain('"check":"renderer-types","status":"unverified-input"');
      expect(f.output()).toContain('"check":"electron-types","status":"unverified-input"');
    } finally { f.close(); }
  });

  it('reports a matching cross-command build as shadow evidence but actually builds and runs every verifier', () => {
    const f = fixture();
    try {
      const sameSession = { CI_LOCAL_SESSION: 'test-same-session' };
      const names = ['verify','verify:a'];
      const commands = [['build'],['exec','electron','scripts/verify-a.cjs']];
      expect(f.run(names, sameSession)).toEqual(commands);
      expect(f.run(names, sameSession)).toEqual(commands);
      expect(f.output()).toContain('"status":"inputs-and-artifacts-match"');
      expect(f.output()).toContain('"commandMatches":true');
    } finally { f.close(); }
  });

  it.each([
    ['verify:b', ['scripts/verify-b.cjs']],
    ['verify:alternate', ['scripts/verify-a.cjs', 'alternate']],
  ] as const)('distinguishes a changed verifier script or argument list (%s)', (name, args) => {
    const f = fixture();
    try {
      const sameSession = { CI_LOCAL_SESSION: 'test-same-session' };
      expect(f.run(['verify','verify:a'], sameSession)).toEqual([['build'],['exec','electron','scripts/verify-a.cjs']]);
      expect(f.run(['verify',name], sameSession)).toEqual([['build'],['exec','electron',...args]]);
      expect(f.output()).toContain('"status":"missing-or-changed"');
      expect(f.output()).toContain('"commandMatches":false');
      expect(f.output()).toContain('"action":"build-normally"');
    } finally { f.close(); }
  });

  it('rejects a prior cross-command shadow with changed artifacts', () => {
    const f = fixture();
    try {
      const sameSession = { CI_LOCAL_SESSION: 'test-same-session' };
      const names = ['verify','verify:a'];
      const commands = [['build'],['exec','electron','scripts/verify-a.cjs']];
      expect(f.run(names, sameSession)).toEqual(commands);
      f.write('dist/renderer/index.html', 'external modification');
      expect(f.run(names, sameSession)).toEqual(commands);
      expect(f.output()).toContain('"status":"missing-or-changed"');
    } finally { f.close(); }
  });

  it('uses standalone execution instead of a prior cross-command shadow when caching is disabled', () => {
    const f = fixture();
    try {
      const sameSession = { CI_LOCAL_SESSION: 'test-same-session' };
      const names = ['verify','verify:a'];
      expect(f.run(names, sameSession)).toEqual([['build'],['exec','electron','scripts/verify-a.cjs']]);
      expect(f.run(names, { ...sameSession, CI_NO_CACHE: '1' })).toEqual([['run','verify:a']]);
    } finally { f.close(); }
  });

  it('does not write shared verifier outputs when another invocation holds the slot', () => {
    const f = fixture();
    try {
      const lock = join(f.dir,'.cache/flash-ci/verifier-output.lock');
      const metadata = JSON.stringify({ pid: process.pid, startedAt: '2026-12-24T00:00:00.000Z' });
      f.write('.cache/flash-ci/verifier-output.lock', metadata);
      expect(f.run(['verify','verify:a'], {}, 2)).toEqual([]);
      expect(readFileSync(lock, 'utf8')).toBe(metadata);
      expect(f.output()).toContain('PID ' + process.pid);
      expect(f.output()).toContain(lock);
      expect(f.output()).toContain('Verification pending');
      expect(f.run(['verify','verify:a'], { CI_NO_CACHE: '1' }, 2)).toEqual([]);
      expect(readFileSync(lock, 'utf8')).toBe(metadata);
    } finally { f.close(); }
  });

  it('reports an interrupted slot and allows an explicitly confirmed manual recovery', () => {
    const f = fixture();
    try {
      const lock = join(f.dir,'.cache/flash-ci/verifier-output.lock');
      f.write('.cache/flash-ci/verifier-output.lock', '');
      expect(f.run(['verify','verify:a'], {}, 2)).toEqual([]);
      expect(f.output()).toContain('owner unknown');
      expect(f.output()).toContain('after confirming no verifier/build process');
      // Manual recovery is safe in this fixture because no child owns the slot.
      rmSync(lock);
      expect(f.run(['verify','verify:a'], { ASSERT_VERIFIER_SLOT: '1', CI_LOCAL_SESSION: 'safe-manual-recovery' })).toEqual([['build'],['exec','electron','scripts/verify-a.cjs']]);
      expect(existsSync(lock)).toBe(false);
    } finally { f.close(); }
  });
});
