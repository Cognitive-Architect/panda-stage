import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import pkg from '../../package.json';
import { DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';

const require = createRequire(import.meta.url);
const { load } = require('js-yaml') as { load: (text: string) => {
  files: string[];
  extraResources: { from: string; to: string }[];
} };
const { runDesktopAutomationCli } = require('../../scripts/panda-live.cjs') as {
  runDesktopAutomationCli(args: string[], output: Writable): Promise<number>;
};

it('packages the fixed launcher, CLI script and actual skill next to installed app resources', () => {
  const config = load(readFileSync('electron-builder.yml', 'utf8'));
  expect(config.files).toContain(pkg.main);
  expect(config.extraResources).toEqual(expect.arrayContaining([
    { from: 'resources/automation/panda-live.cmd', to: 'automation/panda-live.cmd' },
    { from: 'scripts/panda-live.cjs', to: 'automation/panda-live.cjs' },
    { from: 'resources/skills/panda-stage-animation', to: 'skills/panda-stage-animation' },
  ]));
  expect(readFileSync('resources/automation/panda-live.cmd', 'utf8')).toContain(
    '"%~dp0..\\..\\Panda Stage.exe" --panda-stage-cli -- %*',
  );
  const skill = readFileSync('resources/skills/panda-stage-animation/SKILL.md', 'utf8');
  expect(load(skill.split('---')[1]!)).toMatchObject({ name: 'panda-stage-animation', description: expect.any(String) });
  expect(pkg.scripts['automation:cli']).toBe('node scripts/panda-live.cjs');
});

it('parses the installed skill request examples with the live command schema', () => {
  const root = 'resources/skills/panda-stage-animation';
  const skill = readFileSync(path.join(root, 'SKILL.md'), 'utf8');
  const examples = [...skill.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/gu)];
  expect(examples).toHaveLength(3);
  for (const [, example] of examples) expect(DesktopAutomationSocketCommandSchema.parse(JSON.parse(example!))).toMatchObject({ name: 'query' });
  expect(readFileSync(path.join(root, 'command-reference.md'), 'utf8')).toContain('library.search');
});

it('routes a packaged CLI request to the bundled client before initializing the editor', async () => {
  const resourcesPath = path.join(os.tmpdir(), '动画工作台 custom install', 'resources');
  const sessionFile = path.join(os.tmpdir(), '用户 sessions', 'session.json');
  const app = { isPackaged: true, exit: vi.fn() };
  const run = vi.fn(async () => 1);
  const requirePackaged = vi.fn((id: string) => {
    if (id === 'electron') return { app };
    if (id === 'node:path') return path;
    if (id === path.join(resourcesPath, 'automation', 'panda-live.cjs')) return { runDesktopAutomationCli: run };
    throw new Error(`Unexpected import: ${id}`);
  });
  const argv = ['Panda Stage.exe', '--panda-stage-cli', '--', '--session-file', sessionFile, 'state'];
  const stdout = { write: vi.fn() };
  const stdin = { on: vi.fn() };
  runInNewContext(readFileSync(pkg.main, 'utf8'), {
    require: requirePackaged, process: { argv, resourcesPath, platform: 'win32', stdout, stdin },
  });
  expect(run).toHaveBeenCalledExactlyOnceWith(
    ['--session-file', sessionFile, 'state'], stdout, stdin, expect.any(Function),
  );
  expect(requirePackaged).not.toHaveBeenCalledWith('node:child_process');
  expect(requirePackaged).not.toHaveBeenCalledWith('../dist-electron/main/index.js');
  await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
});

it.each([[true, ['Panda Stage.exe']], [false, ['electron', '--panda-stage-cli', '--', 'sessions']]] as const)(
  'uses ordinary startup outside packaged CLI mode (%s)',
  (isPackaged, argv) => {
    const requireBootstrap = vi.fn((id: string) => id === 'electron' ? { app: { isPackaged } } : path);
    runInNewContext(readFileSync(pkg.main, 'utf8'), { require: requireBootstrap, process: { argv } });
    expect(requireBootstrap.mock.calls.map(([id]) => id)).toEqual([
      'electron', 'node:path', '../dist-electron/main/index.js',
    ]);
  },
);

it('returns one written JSON line and the correct exit code from the same client in both launch modes', async () => {
  let raw = '';
  const output = new Writable({ write(chunk, _encoding, callback) {
    setImmediate(() => { raw += chunk.toString(); callback(); });
  } });
  expect(await runDesktopAutomationCli([], output)).toBe(1);
  expect(raw.trim().split('\n')).toHaveLength(1);
  expect(JSON.parse(raw)).toMatchObject({ ok: false, code: 'CLI_ERROR' });
  raw = '';
  expect(await runDesktopAutomationCli(['--session-dir', path.join(os.tmpdir(), 'absent-测试-desktop-session'), 'sessions'], output)).toBe(0);
  expect(raw.trim().split('\n')).toHaveLength(1);
  expect(JSON.parse(raw)).toEqual({ ok: true, data: { sessions: [] } });
});

it('can follow the director guide and all its local reading links from an installed skill offline', () => {
  const root = path.resolve('resources/skills/panda-stage-animation');
  const entry = path.join(root, 'SKILL.md');
  const guide = path.join(root, 'director/README.md');
  const pending = new Set([entry]);
  for (const file of pending) {
    const page = readFileSync(file, 'utf8');
    for (const [, target] of page.matchAll(/\]\(([^)#]+\.md)(?:#[^)]*)?\)/gu)) {
      if (/^https?:/u.test(target!)) continue;
      const linked = path.resolve(path.dirname(file), target!);
      expect(linked.startsWith(root + path.sep), file).toBe(true);
      pending.add(linked);
    }
  }
  expect(pending.has(guide)).toBe(true);
});

it('ships an independently callable study skill that opens the same offline lessons', () => {
  const config = load(readFileSync('electron-builder.yml', 'utf8'));
  const entry = config.extraResources.find(item => item.to === 'skills/panda-stage-director-study');
  expect(entry).toBeDefined();
  const study = readFileSync(path.join(entry!.from, 'SKILL.md'), 'utf8');
  expect(load(study.split('---')[1]!)).toMatchObject({ name: 'panda-stage-director-study' });
  const route = study.match(/\]\(([^)]+\/learn\.md)\)/u)?.[1];
  expect(route).toBeTruthy();
  const lessons = config.extraResources.find(item => item.to === 'skills/panda-stage-animation')!;
  expect(path.join(entry!.to, route!)).toBe(path.join(lessons.to, 'director/learn.md'));
  expect(readFileSync(path.join(lessons.from, 'director/learn.md'), 'utf8').trim()).not.toBe('');
});
