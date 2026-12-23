import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';

// Exercise the production CLI with a recorded package-manager boundary. No
// Electron or TypeScript results are claimed by this orchestration fixture.
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'panda-ci-local-'));
  const write = (name: string, content: string) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  };
  mkdirSync(join(dir, 'scripts'));
  copyFileSync('scripts/ci-local.cjs', join(dir, 'scripts/ci-local.cjs'));
  const scripts = { 'verify:a': 'pnpm build && electron scripts/verify-a.cjs', 'verify:b': 'pnpm build && electron scripts/verify-b.cjs' };
  write('package.json', JSON.stringify({ scripts }));
  write('pnpm-lock.yaml', 'fixture lock v1');
  write('tsconfig.json', '{}'); write('tsconfig.electron.json', '{}'); write('eslint.config.mjs', 'export default []');
  write('scripts/verify-a.cjs', ''); write('scripts/verify-b.cjs', '');
  write('node_modules/typescript/package.json', '{"version":"test"}'); write('node_modules/eslint/package.json', '{"version":"test"}');
  write('node_modules/.modules.yaml', 'fixture installed');
  write('.gitignore', '.cache/\nnode_modules/\ndist/\ndist-electron/\npublic/ignored.png\ncommands.log\n');
  write('fake-pnpm.cjs', `
const fs = require('node:fs'), path = require('node:path');
const a = process.argv.slice(2);
fs.appendFileSync('commands.log', JSON.stringify(a)+'\\n');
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
if (process.env.FAIL_TEST_CHECK === '1') process.exitCode=1;
`);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init'); git('config', 'user.name', 'CI Fixture'); git('config', 'user.email','fixture@example.test'); git('add','.'); git('commit','-m','fixture');
  const commands = (): string[][] => readFileSync(join(dir,'commands.log'),'utf8').trim().split('\n').map(line => JSON.parse(line));
  const run = (action: string[], env: Record<string,string> = {}) => {
    write('commands.log', '');
    // Windows environment names are case-insensitive. Remove inherited
    // NPM_EXECPATH before installing the fixture manager; otherwise Node's
    // child-process env sorting can keep the real pnpm instead of this one.
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !['npm_execpath', 'ci_no_cache', ...Object.keys(env).map(name => name.toLowerCase())].includes(key.toLowerCase())));
    execFileSync(process.execPath, [join(dir,'scripts/ci-local.cjs'), ...action], { cwd:dir,
      env:{...inherited, npm_execpath:join(dir,'fake-pnpm.cjs'), CI_NO_CACHE:'0', ...env}, stdio:'pipe' });
    return commands();
  };
  return { dir, write, run, commands, close: () => rmSync(dir, {recursive:true,force:true}) };
}

describe('Flash CI local calculation cache and verifier batch (FC14–FC17)', () => {
  it('reruns actual checks on cold/warm, isolates caches, invalidates changed lockfiles and recovers corruption', () => {
    const f = fixture();
    try {
      const cold = f.run(['types']);
      const warm = f.run(['types']);
      expect(warm).toEqual(cold);
      expect(cold).toHaveLength(2);
      const cacheFile = (args: string[]) => args[args.indexOf('--tsBuildInfoFile')+1]!;
      const renderer = cacheFile(cold[0]!);
      expect(renderer).not.toEqual(cacheFile(cold[1]!));
      writeFileSync(renderer, 'not json');
      expect(f.run(['types'])).toEqual(cold);
      expect(JSON.parse(readFileSync(renderer,'utf8'))).toEqual({fixture:true});
      writeFileSync(renderer, '{"version":"5.9.3","fileNames":["./index.ts"],"fileInfos":null}');
      expect(f.run(['types'])).toEqual(cold);
      expect(JSON.parse(readFileSync(renderer,'utf8'))).toEqual({fixture:true});
      f.write('pnpm-lock.yaml','fixture lock v2');
      expect(cacheFile(f.run(['types'])[0]!)).not.toBe(renderer);
      expect(f.run(['types'],{CI_NO_CACHE:'1'}).flat()).not.toContain('--incremental');
      expect(() => f.run(['types'],{FAIL_TEST_CHECK:'1'})).toThrow();
      expect(f.commands()).toHaveLength(1); // do not retry through a business diagnostic
    } finally { f.close(); }
  });

  it('shares one clean build only within a batch, rebuilds changed outputs and preserves dirty fallback', () => {
    const f = fixture();
    try {
      const names = ['verify','verify:a','verify:b'];
      expect(f.run(names)).toEqual([['build'],['exec','electron','scripts/verify-a.cjs'],['exec','electron','scripts/verify-b.cjs']]);
      expect(f.run(names,{MUTATE_TEST_OUTPUT:'1'})).toEqual([['build'],['exec','electron','scripts/verify-a.cjs'],['build'],['exec','electron','scripts/verify-b.cjs']]);
      expect(f.run(names,{CI_NO_CACHE:'1'})).toEqual([['run','verify:a'],['run','verify:b']]);
      expect(f.run(names,{SWITCH_TEST_SCRIPT:'1'})).toEqual([['build'],['exec','electron','scripts/verify-a.cjs'],['build'],['exec','electron','scripts/verify-b.cjs','alternate']]);
      f.write('public/ignored.png','untracked build input');
      expect(f.run(names)).toEqual([['run','verify:a'],['run','verify:b']]);
      rmSync(join(f.dir,'public/ignored.png'));
      f.write('pnpm-lock.yaml','changed candidate');
      expect(f.run(names)).toEqual([['run','verify:a'],['run','verify:b']]);
    } finally { f.close(); }
  });
});
