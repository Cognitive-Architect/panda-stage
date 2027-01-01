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

const config = load(readFileSync('electron-builder.yml', 'utf8'));

function readInstalledSkill(name: string) {
  const resource = config.extraResources.find(item => item.to === 'skills/' + name);
  if (!resource) throw new Error('Missing packaged skill ' + name);
  const text = readFileSync(path.join(resource.from, 'SKILL.md'), 'utf8');
  expect(load(text.split('---')[1]!)).toMatchObject({ name, description: expect.any(String) });
  return { ...resource, text };
}

it('packages the fixed launcher, CLI script and actual skill next to installed app resources', () => {
  expect(config.files).toContain(pkg.main);
  expect(config.extraResources).toEqual(expect.arrayContaining([
    { from: 'resources/automation/panda-live.cmd', to: 'automation/panda-live.cmd' },
    { from: 'scripts/panda-live.cjs', to: 'automation/panda-live.cjs' },
    { from: 'resources/skills/panda-stage-animation', to: 'skills/panda-stage-animation' },
  ]));
  const launcher = readFileSync('resources/automation/panda-live.cmd', 'utf8');
  expect(launcher).toContain('set "ELECTRON_RUN_AS_NODE=1"');
  expect(launcher).toContain('"%~dp0..\\..\\Panda Stage.exe" "%~dp0panda-live.cjs" %*');
  readInstalledSkill('panda-stage-animation');
  expect(pkg.scripts['automation:cli']).toBe('node scripts/panda-live.cjs');
});

it('keeps the preview installer, launch program and profile separate from the production app', () => {
  const preview = require('../../scripts/arsenal-preview-config.cjs');
  expect(preview.appId).toBe('com.pandastage.arsenal.preview');
  expect(preview.productName).toBe('Panda Stage Arsenal');
  expect(preview.extraMetadata.productName).toBe(preview.productName);
  const launcher = preview.extraResources.find((r: { to: string }) => r.to === 'automation/panda-live.cmd');
  expect(readFileSync(launcher.from, 'utf8')).toContain(preview.productName + '.exe');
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
  const startPackagedEditor = vi.fn();
  const requirePackaged = vi.fn((id: string) => {
    if (id === 'electron') return { app };
    if (id === 'node:path') return path;
    if (id === path.join(resourcesPath, 'automation', 'panda-live.cjs')) return { runDesktopAutomationCli: run, startPackagedEditor };
    throw new Error(`Unexpected import: ${id}`);
  });
  const argv = ['Panda Stage.exe', '--panda-stage-cli', '--', '--session-file', sessionFile, 'state'];
  const stdout = { write: vi.fn() };
  const stdin = { on: vi.fn() };
  runInNewContext(readFileSync(pkg.main, 'utf8'), {
    require: requirePackaged, process: { argv, resourcesPath, platform: 'win32', stdout, stdin },
  });
  expect(run).toHaveBeenCalledExactlyOnceWith(
    ['--session-file', sessionFile, 'state'], stdout, stdin, startPackagedEditor,
  );
  expect(requirePackaged).not.toHaveBeenCalledWith('node:child_process');
  expect(requirePackaged).not.toHaveBeenCalledWith('../dist-electron/main/index.js');
  expect(requirePackaged).not.toHaveBeenCalledWith('../dist-electron/main/bundle.js');
  await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
});

const installedExe = 'C:\\动画工具\\Panda Stage.exe';
const installedCli = 'C:\\动画工具\\resources\\automation\\panda-live.cjs';
const sourceCli = 'C:\\dev\\scripts\\panda-live.cjs';
it.each([
  { mode: 'headless build', exe: installedExe, script: installedCli, electron: true, bundled: true },
  { mode: 'installed launcher', exe: installedExe, script: installedCli, electron: true, bundled: true },
  { mode: 'Arsenal preview', exe: 'C:\\动画工具\\Panda Stage Arsenal.exe', script: installedCli, electron: true, bundled: true },
  { mode: 'external preview', exe: 'C:\\动画工具\\Panda Stage Arsenal.exe', script: sourceCli, electron: true, bundled: false },
  { mode: 'Node', exe: 'C:\\node.exe', script: sourceCli, electron: false, bundled: false },
  { mode: 'development Electron', exe: 'C:\\dev\\node_modules\\electron\\dist\\electron.exe', script: sourceCli, electron: true, bundled: false },
  { mode: 'external script', exe: installedExe, script: sourceCli, electron: true, bundled: false },
  { mode: 'other executable', exe: 'C:\\动画工具\\electron.exe', script: installedCli, electron: true, bundled: false },
])('only installed production and stream launch the intended worker or editor without Node mode ($mode)', async ({ exe, script, electron, bundled, mode }) => {
  const env = { APPDATA: 'C:\\Test User', ELECTRON_RUN_AS_NODE: '1' };
  const spawn = vi.fn(() => { throw new Error('No test editor'); });
  const launcher = { exports: {} };
  const directories: string[] = [];
  const gate = { once: vi.fn(), listen: (_: string, ready: () => void) => ready(), close: vi.fn() };
  const imports = Object.assign((id: string) => {
    if (id === 'node:child_process') return { spawn };
    if (id === 'node:fs/promises') return { readdir: async (dir: string) => { directories.push(dir); return []; } };
    if (id === 'node:net') return { createServer: () => gate };
    return require(id);
  }, { main: launcher });
  const stdout = vi.fn((_line: string, done: () => void) => done());
  runInNewContext(readFileSync('scripts/panda-live.cjs', 'utf8'), {
    require: imports, module: launcher, __filename: script, console, process: {
      platform: 'win32', versions: electron ? { electron: '43' } : {}, execPath: exe, env,
      argv: [exe, script, mode === 'headless build' ? 'episode.build' : 'stream'], stdout: { write: stdout },
    },
  });
  await vi.waitFor(() => expect(stdout).toHaveBeenCalledOnce());
  if (bundled) {
    if (exe.endsWith('Arsenal.exe')) expect([...new Set(directories)]).toEqual([path.join(env.APPDATA, 'Panda Stage Arsenal')]);
    expect(spawn).toHaveBeenCalledExactlyOnceWith(exe, mode === 'headless build' ? ['--episode-worker'] : [], expect.objectContaining({
      env: { APPDATA: env.APPDATA }, stdio: 'ignore', detached: true,
    }));
    expect(gate.close).toHaveBeenCalledOnce();
  } else {
    expect(spawn).not.toHaveBeenCalled();
    expect(JSON.parse(stdout.mock.calls[0]![0])).toMatchObject({ ok: false, code: 'SESSION_REQUIRED' });
  }
});

it.each([
  { script: installedCli, platform: 'win32', override: 'C:\\untrusted\\ffmpeg.exe', expected: 'C:\\动画工具\\resources\\media\\ffmpeg.exe', installed: true },
  { script: installedCli, platform: 'win32', override: undefined, expected: 'C:\\动画工具\\resources\\media\\ffmpeg.exe', installed: true },
  { script: sourceCli, platform: 'win32', override: 'C:\\dev-tools\\ffmpeg.exe', expected: 'C:\\dev-tools\\ffmpeg.exe', installed: false },
  { script: sourceCli, platform: 'linux', override: undefined, expected: 'ffmpeg', installed: false },
])('selects storyboard media executable exclusively from installed resources when packaged ($platform, $installed, $override)', ({ script, platform, override, expected, installed }) => {
  const existsSync = vi.fn(() => false);
  const imports = (id: string) => id === 'node:fs' ? { ...require(id), existsSync } : require(id);
  const result = runInNewContext(readFileSync('scripts/panda-live.cjs', 'utf8') + '\nresolveStoryboardMediaExecutable();', {
    require: imports, module: { exports: {} }, __filename: script, process: { platform, env: { PANDA_STAGE_FFMPEG_PATH: override } },
  });
  expect(result).toEqual({ executable: expected, installed });
  if (installed) expect(existsSync).not.toHaveBeenCalled();
});

it('reports missing installed storyboard media without starting an override executable', async () => {
  const access = vi.fn(async () => { throw new Error('Missing bundled resource'); });
  const execFile = vi.fn();
  const imports = (id: string) => {
    if (id === 'node:fs') return { ...require(id), existsSync: () => false };
    if (id === 'node:fs/promises') return { access, rm: vi.fn(async () => {}) };
    if (id === 'node:child_process') return { execFile };
    return require(id);
  };
  const result = await runInNewContext(readFileSync('scripts/panda-live.cjs', 'utf8') +
    '\ncomposeStoryboardOverview("output", [{shotId:"shot",frameIndex:12},{shotId:"other",frameIndex:12}]);', {
      require: imports, module: { exports: {} }, __filename: installedCli,
      process: { platform: 'win32', env: { PANDA_STAGE_FFMPEG_PATH: 'C:\\untrusted\\ffmpeg.exe' } },
    });
  expect(access).toHaveBeenCalledExactlyOnceWith('C:\\动画工具\\resources\\media\\ffmpeg.exe', expect.any(Number));
  expect(execFile).not.toHaveBeenCalled();
  expect(result).toMatchObject({ status: 'unavailable', message: expect.stringContaining('reinstall Panda Stage') });
});

it.each([
  [true, ['Panda Stage.exe'], undefined, 'bundle.js'],
  [true, ['Panda Stage.exe'], '0', 'bundle.js'],
  [false, ['electron', '--panda-stage-cli', '--', 'sessions'], undefined, 'index.js'],
  [false, ['electron'], '1', 'bundle.js'],
] as const)(
  'uses ordinary startup outside packaged CLI mode (%s, %j, bundle override=%s)',
  (isPackaged, argv, override, entry) => {
    const startMain = vi.fn();
    const requireBootstrap = vi.fn((id: string) => id === 'electron' ? { app: { isPackaged } } :
      id.endsWith('/bundle.js') ? startMain : path);
    runInNewContext(readFileSync(pkg.main, 'utf8'), {
      require: requireBootstrap,
      process: { argv, env: { PANDA_STAGE_MAIN_BUNDLE: override } },
    });
    expect(requireBootstrap.mock.calls.map(([id]) => id)).toEqual([
      'electron', 'node:path', `../dist-electron/main/${entry}`,
    ]);
    expect(startMain).toHaveBeenCalledTimes(entry === 'bundle.js' ? 1 : 0);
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
  expect(pending.has(path.join(root, 'director/update.md'))).toBe(true);
});

it('ships an independently callable study skill that opens the same offline lessons', () => {
  const entry = readInstalledSkill('panda-stage-director-study');
  const route = entry.text.match(/\]\(([^)]+\/learn\.md)\)/u)?.[1];
  expect(route).toBeTruthy();
  const lessons = readInstalledSkill('panda-stage-animation');
  expect(path.join(entry.to, route!)).toBe(path.join(lessons.to, 'director/learn.md'));
  expect(readFileSync(path.join(lessons.from, 'director/learn.md'), 'utf8').trim()).not.toBe('');
});

it('only submits the authorized native repair after the same paired comparison completed', async () => {
  const uuid = () => crypto.randomUUID();
  const session = { sessionId: uuid(), projectId: uuid(), instanceId: 1 };
  const shotId = uuid(), setId = uuid(), jobId = uuid(), candidateId = uuid();
  const expressionEventId = uuid(), originalSha256 = 'a'.repeat(64);
  const input = { session, expectedRevision: 9, shotId, frameIndex: 5, contextShotId: uuid(), expressionEventId,
    originalSha256, attemptId: uuid(), allowVerifiedRestore: true };
  const source = { shotId, expressionEventId, originalSha256, layerId: uuid(), facePartId: uuid(), originalAssetId: uuid(),
    range: { startFrame: 5, endFrame: 8 }, tier: 'continuous', durableLocalBudget: true, maxCostMinor: 0, maxAttempts: 2, maxElapsedMs: 60000 };
  const original = { id: uuid(), version: 1 }, candidate = { id: candidateId, version: 1 };
  const faceComparison = { kind: 'observe', setId, shotId, jobId, expectedRevision: 9, candidateIds: [original.id, candidate.id],
    candidateVersions: [original, candidate], continuous: { startFrame: 4, endFrame: 9 }, output: { width: 640, height: 360 } };
  const calls: string[] = [];
  let revision = 10, timeoutAt = '';
  const send = async (_descriptor: object, name: string, params: { action?: { kind: string } }) => {
    DesktopAutomationSocketCommandSchema.parse({ ...params, name });
    const op = params.action?.kind ?? name;
    calls.push(op);
    if (op === timeoutAt) {
      if (op === 'repair-derive') throw Object.assign(new Error('Lost derive'), { code: 'ETIMEDOUT' });
      return { ok: false, code: 'TIMEOUT', message: 'Lost confirmation', outcomeUnknown: true };
    }
    const results: Record<string, object> = {
      'observe.frames': { session, revision: 9, shots: [{ shotId, frameIndex: 5,
        qa: { faceCheck: { status: 'candidate', scope: source, round: 1 } } }] },
      'repair-start': { status: 'repair-ready', setId, source: { ...source, markerId: expressionEventId }, durableBudget: { consumed: 0 } },
      'repair-derive': { status: 'repair-candidate', candidate, faceComparison },
      observe: { jobId }, 'job.status': { setId, shotId, jobId, revision, status: 'completed' },
      confirm: { status: 'confirmed', changed: true },
    };
    return { ok: true, data: results[op] };
  };
  const run = (allowVerifiedRestore: boolean) => runInNewContext(readFileSync('scripts/panda-live.cjs', 'utf8') +
    '\ncommand = send; repairStoryboard({}, input);', { require, module: { exports: {} }, input: { ...input, allowVerifiedRestore }, send });
  expect(await run(false)).toMatchObject({ ok: false });
  expect(calls).toEqual([]);
  expect(await run(true)).toMatchObject({ data: { allSucceeded: false, jobId, setId, candidateId } });
  expect(calls).not.toContain('confirm');
  revision = 9;
  calls.length = 0;
  expect(await run(true)).toMatchObject({ data: { allSucceeded: true } });
  expect(calls).toEqual(['observe.frames', 'repair-start', 'repair-derive', 'observe', 'job.status', 'confirm']);
  timeoutAt = 'confirm';
  expect(await run(true)).toMatchObject({ ok: false, outcomeUnknown: true, code: 'TIMEOUT', message: 'Lost confirmation',
    data: { setId, jobId, candidateId, attemptId: input.attemptId, allSucceeded: false } });
  timeoutAt = 'repair-derive';
  expect(await run(true)).toMatchObject({ ok: false, outcomeUnknown: true, code: 'ETIMEDOUT', message: 'Lost derive',
    data: { setId, attemptId: input.attemptId, allSucceeded: false } });
});
