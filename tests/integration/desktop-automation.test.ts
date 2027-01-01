import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron';
import { expect, it, vi } from 'vitest';
import { registerUnavailableDesktopAutomation, startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { DesktopAutomationRendererRequestSchema, DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { ProjectSchema } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from '../unit/domain/testProject';

const exec = promisify(execFile);

it('handles early status requests only for the editor frame still active when automation is ready', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-live-'));
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const sender = { id: 11, mainFrame: { routingId: 9 }, isLoadingMainFrame: () => false,
    send: vi.fn((_channel: string, raw: unknown) => {
      const { requestId } = DesktopAutomationRendererRequestSchema.parse(raw);
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame: sender.mainFrame }, {
        requestId, result: { ok: true, data: { name: 'Current editor' } },
      });
    }) };
  const starting = startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir,
    cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '1.2.3',
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const status = ipc.handle.mock.calls.find(([key]) => key === IPC_CHANNELS.DESKTOP_AUTOMATION_STATUS)?.[1];
    expect(status).toBeDefined();
    const rehearsal = ipc.handle.mock.calls.find(([key]) => key === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL)?.[1];
    const handoff = ipc.handle.mock.calls.find(([key]) => key === IPC_CHANNELS.DESKTOP_AUTOMATION_PROJECT_HANDOFF)?.[1];
    expect(rehearsal).toBeDefined();
    expect(handoff).toBeDefined();
    const query = { name: 'query', target: { kind: 'project' } };
    const oldFrame = { sender, senderFrame: sender.mainFrame };
    const staleQuery = rehearsal(oldFrame, query);
    const staleHandoff = handoff(oldFrame, { kind: 'handoff', action: { kind: 'inspect',
      packagePath: 'C:/tmp/demo', sha256: 'a'.repeat(64) } });
    const stale = status({ sender, senderFrame: sender.mainFrame });
    sender.mainFrame = { routingId: 10 };
    const current = status({ sender, senderFrame: sender.mainFrame });
    const currentQuery = rehearsal({ sender, senderFrame: sender.mainFrame }, query);
    expect(sender.send).not.toHaveBeenCalled();
    expect(await staleQuery).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(await staleHandoff).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(await currentQuery).toMatchObject({ ok: true, data: { name: 'Current editor' } });
    expect(sender.send).toHaveBeenCalledTimes(1);
    expect(await stale).toBeNull();
    expect(await current).toMatchObject({ appVersion: '1.2.3' });
  } finally {
    (await starting)();
    await rm(dir, { recursive: true, force: true });
  }
});

it('returns unavailable to early rehearsal requests when the session file cannot be written', async () => {
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const sender = { id: 11, mainFrame: { routingId: 9 }, send: vi.fn() };
  const starting = startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain,
    userData: path.join(tmpdir(), crypto.randomUUID(), 'missing'), cliFile: 'test', appVersion: 'test',
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  const rehearsal = ipc.handle.mock.calls.find(([key]) => key === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL)![1];
  const result = rehearsal({ sender, senderFrame: sender.mainFrame }, { name: 'query', target: { kind: 'project' } });
  await expect(starting).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await result).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
  expect(sender.send).not.toHaveBeenCalled();
  expect(ipc.removeHandler).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL);
});

it('keeps rehearsal and project handoff unavailable after startup failure until shutdown', async () => {
  const handlers = new Map<string, Parameters<IpcMain['handle']>[1]>();
  const ipc = Object.assign(new EventEmitter(), {
    handle: (channel: string, handler: Parameters<IpcMain['handle']>[1]) => {
      if (handlers.has(channel)) throw new Error('Duplicate handler');
      handlers.set(channel, handler);
    },
    removeHandler: (channel: string) => handlers.delete(channel),
  }) as unknown as IpcMain;
  const sender = { id: 11, mainFrame: { routingId: 9 }, send: vi.fn() };
  const getWindow = () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow;
  const event = { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent;
  await expect(startDesktopAutomation({ ipcMain: ipc, getWindow, userData: path.join(tmpdir(), crypto.randomUUID(), 'missing'),
    cliFile: 'test', appVersion: 'test' })).rejects.toMatchObject({ code: 'ENOENT' });
  const stop = registerUnavailableDesktopAutomation(ipc, getWindow);
  const rehearsal = handlers.get(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL)!;
  const handoff = handlers.get(IPC_CHANNELS.DESKTOP_AUTOMATION_PROJECT_HANDOFF)!;
  const query = { name: 'query', target: { kind: 'project' } };
  expect(await handlers.get(IPC_CHANNELS.DESKTOP_AUTOMATION_STATUS)!(event)).toBeNull();
  expect(await rehearsal(event, query)).toEqual({ ok: false, code: 'UNAVAILABLE', message: '排练暂不可用。' });
  expect(await handoff(event, { kind: 'handoff', action: { kind: 'inspect', packagePath: 'C:/tmp/demo',
    sha256: 'a'.repeat(64) } })).toEqual({ ok: false, code: 'UNAVAILABLE', message: '本机工程交接暂不可用。' });
  expect(await handoff(event, {})).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  sender.mainFrame = { routingId: 10 };
  expect(await rehearsal(event, query)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  expect(sender.send).not.toHaveBeenCalled();
  stop();
  expect(handlers.size).toBe(0);
});

it('accepts session queries while export.queue waits for restored jobs', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-live-'));
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  let finish!: () => void;
  const queueReady = new Promise<void>(resolve => { finish = resolve; });
  const jobId = crypto.randomUUID();
  const worker = { command: vi.fn().mockResolvedValue({ items: [] }), submit: vi.fn(), submitMany: vi.fn(), derive: vi.fn(),
    lookup: vi.fn().mockResolvedValue({ jobId, state: 'queued', queuePaused: true }) };
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir,
    cliFile: path.resolve('scripts/panda-live.cjs'), appVersion: '1.2.3', getWindow: () => null,
    queueReady, exportQueue: { worker, snapshot: () => null } });
  try {
    const run = await desktopAutomationSocket(path.join(dir, (await readdir(dir))[0]!));
    const { sessionId } = (await run('session.info')).data;
    const pending = run('export.queue', { sessionId, action: { kind: 'list' } });
    const restored = run('job.status', { jobId, receiptMode: 'standard' }).catch(error => error);
    expect((await run('session.info')).data.sessionId).toBe(sessionId);
    expect(worker.command).not.toHaveBeenCalled();
    expect(worker.lookup).not.toHaveBeenCalled();
    finish();
    await expect(pending).resolves.toMatchObject({ ok: true, data: { items: [] } });
    await expect(restored).resolves.toMatchObject({ ok: true, data: { jobType: 'queue', jobId,
      status: 'queued', state: 'queued', phase: 'paused', queueActions: ['resume'] } });
    await expect(run('job.status', { jobId, session: {} })).rejects.toThrow(/remove.*session/i);
    await expect(run('export.start', { jobId, session: { sessionId, projectId: crypto.randomUUID(), instanceId: 3 } }))
      .rejects.toThrow(/export\.queue/);
  } finally {
    finish();
    close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('serves the real CLI over the local session and accepts only the verified editor response', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-live-'));
  const senderFrame = { routingId: 9 };
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const sender = { id: 11, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: vi.fn((channel: string, raw: unknown) => {
      expect(channel).toBe(IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST);
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame: { routingId: 10 } }, {
        requestId: request.requestId, result: { ok: true, data: { incorrectFrame: true } },
      });
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, {
        requestId: request.requestId, result: { ok: true, data: { name: 'Current editor', sessionId: request.sessionId } },
      });
    }) };
  const cli = path.resolve('scripts/panda-live.cjs');
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir, cliFile: cli, appVersion: '0.1.0',
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const descriptorName = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const descriptorFile = path.join(dir, descriptorName);
    const result = await exec(process.execPath, [cli, '--session-file', descriptorFile, 'state']);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, data: { name: 'Current editor' } });
    expect(JSON.parse(result.stdout).data).not.toHaveProperty('incorrectFrame');

    const altered = path.join(dir, 'incorrect.json');
    const descriptor = JSON.parse(await readFile(descriptorFile, 'utf8'));
    await writeFile(altered, JSON.stringify({ ...descriptor, credential: '0'.repeat(64) }));
    await expect(exec(process.execPath, [cli, '--session-file', altered, 'state'])).rejects.toMatchObject({
      stdout: expect.stringContaining('UNAUTHORIZED'),
    });
    await expect(exec(process.execPath, [cli, '--session-file', descriptorFile, 'unknown'])).rejects.toMatchObject({
      stdout: expect.stringContaining('INVALID_REQUEST'),
    });
    expect(sender.send).toHaveBeenCalledTimes(1);
  } finally {
    close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('discovers a live session and describes real commands without a project or renderer', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-live-'));
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const cli = path.resolve('scripts/panda-live.cjs');
  const options = { ipcMain: ipc as unknown as IpcMain, userData: dir, cliFile: cli,
    appVersion: '1.2.3', getWindow: () => null };
  const close = await startDesktopAutomation(options);
  const other = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  try {
    const run = async (...args: string[]) =>
      JSON.parse((await exec(process.execPath, [cli, '--session-dir', dir, ...args])).stdout);
    const list = await run('sessions');
    expect(list).toMatchObject({ ok: true, data: { sessions: [
      { protocol: 1, appVersion: '1.2.3', sessionId: expect.any(String) },
    ] } });
    expect(JSON.stringify(list)).not.toContain('credential');
    const capabilities = await run('capabilities');
    expect(capabilities.data.commands).toContainEqual({
      name: 'dialogue.update', category: 'edit', requiresProject: true, requiresEditor: true,
      registered: true, availability: { status: 'blocked', reason: 'EDITOR_UNAVAILABLE' },
    });
    const direct = await run('capabilities', JSON.stringify({ workflow: 'direct-edit' }));
    expect(direct.data).toMatchObject({ workflow: 'direct-edit', commands: expect.arrayContaining([
      expect.objectContaining({ name: 'layer.edit', availability: { status: 'blocked', reason: 'EDITOR_UNAVAILABLE' }, workflowUse: expect.any(String) }),
      expect.objectContaining({ name: 'character.part.instance.edit' }),
    ]) });
    expect(direct.data.commands.map(({ name }: { name: string }) => name)).not.toContain('episode.produce');
    const whole = await run('capabilities', JSON.stringify({ workflow: 'whole-episode' }));
    expect(whole.data.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'episode.produce', requiresProject: false, requiresEditor: false,
        availability: { status: 'blocked', reason: 'EPISODE_PRODUCTION_UNAVAILABLE' } }),
      expect.objectContaining({ name: 'script.plan', workflowUse: expect.any(String) }),
    ]));
    for (const [workflow, entry] of [['local-repair', 'episode.retake'], ['observe', 'observe.frames'], ['export', 'export.prepare']]) {
      const scoped = await run('capabilities', JSON.stringify({ workflow }));
      expect(scoped.data.commands).toEqual(expect.arrayContaining([expect.objectContaining({ name: entry, workflowUse: expect.any(String) })]));
    }
    expect((await run('help', 'layer.edit')).data.productionWorkflows).toContainEqual({ workflow: 'direct-edit', use: expect.any(String) });
    const filtered = await run('capabilities', JSON.stringify({ prefix: 'script.', availability: 'blocked', limit: 1 }));
    expect(filtered).toMatchObject({ ok: true, data: {
      total: 14, nextOffset: 1, commands: [{ availability: { status: 'blocked', reason: 'EDITOR_UNAVAILABLE' } }],
    } });
    expect(filtered.data).not.toHaveProperty('cliFlaBatch');
    const remaining = await run('capabilities', JSON.stringify({ prefix: 'script.', availability: 'blocked', limit: 7, offset: filtered.data.nextOffset }));
    expect(remaining).toMatchObject({ ok: true, data: { total: 14, nextOffset: 8 } });
    expect(remaining.data.commands).toHaveLength(7);
    const last = await run('capabilities', JSON.stringify({ prefix: 'script.', availability: 'blocked', limit: 7, offset: remaining.data.nextOffset }));
    expect(last).toMatchObject({ ok: true, data: { total: 14, nextOffset: null } });
    expect(last.data.commands).toHaveLength(6);
    const scriptCommands = [...filtered.data.commands, ...remaining.data.commands, ...last.data.commands];
    expect(scriptCommands.map(({ name }) => name).sort()).toEqual([
      'script.apply', 'script.causal-binding', 'script.causal-cut', 'script.compare', 'script.plan', 'script.prop-revision', 'script.rework.list', 'script.rework.withdraw',
      'script.rework.withdraw.preview', 'script.rule-upgrade.apply', 'script.style.list', 'script.style.preferences.manage', 'script.style.preferences.save', 'script.style.save',
    ]);
    expect(scriptCommands.every(command => command.availability.status === 'blocked')).toBe(true);
    expect(scriptCommands).toContainEqual({
      name: 'script.rule-upgrade.apply', category: 'edit', requiresProject: true, requiresEditor: true,
      registered: true, availability: { status: 'blocked', reason: 'EDITOR_UNAVAILABLE' },
    });
    expect(scriptCommands).toContainEqual({
      name: 'script.causal-binding', category: 'edit', requiresProject: true, requiresEditor: true,
      registered: true, availability: { status: 'blocked', reason: 'EDITOR_UNAVAILABLE' },
    });
    const preferenceHelp = await run('help', 'script.style.preferences.manage');
    expect(preferenceHelp).toMatchObject({ ok: true, data: { command: 'script.style.preferences.manage', schema: {
      type: 'object', additionalProperties: false, required: expect.arrayContaining(['session', 'expectedRevision', 'action']),
    } } });
    expect(scriptCommands).toContainEqual({
      name: 'script.style.preferences.manage', category: 'edit', requiresProject: true, requiresEditor: true,
      registered: true, availability: { status: 'blocked', reason: 'EDITOR_UNAVAILABLE' },
    });
    const bindingHelp = await run('help', JSON.stringify({ command: 'script.causal-binding' }));
    expect(bindingHelp).toMatchObject({ ok: true, data: { command: 'script.causal-binding', schema: {
      type: 'object', additionalProperties: false, required: expect.arrayContaining(['session', 'expectedRevision', 'action']),
    } } });
    await expect(run('help', JSON.stringify({ command: 'script.causal-binding.verified' }))).rejects.toMatchObject({
      stdout: expect.stringContaining('INVALID_REQUEST'),
    });
    const planning = await run('capabilities', JSON.stringify({ prefix: 'script.', category: 'plan' }));
    expect(planning).toMatchObject({ ok: true, data: { total: 1, commands: [{ name: 'script.plan' }] } });
    for (const name of ['project.create', 'batch', 'script.apply']) {
      expect(await run('help', name)).toMatchObject({ ok: true, data: { command: name, schema: { type: 'object' } } });
    }
    const comparisonHelp = await run('help', 'script.compare');
    expect(comparisonHelp).toMatchObject({ ok: true, data: { command: 'script.compare', category: 'read', requiresEditor: true, requiresProject: true,
      schema: { type: 'object', required: expect.arrayContaining(['session','expectedRevision','tokenA','tokenB','blockIndex']) },
      examples: [{ parameters: { tokenA: expect.any(String), tokenB: expect.any(String), blockIndex: 1 } }],
    } });
    expect(scriptCommands).toContainEqual({ name: 'script.compare', category: 'read', requiresProject: true, requiresEditor: true,
      registered: true, availability: { status: 'blocked', reason: 'EDITOR_UNAVAILABLE' } });
    for (const example of comparisonHelp.data.examples)
      expect(DesktopAutomationSocketCommandSchema.safeParse({ name: 'script.compare', ...example.parameters }).success).toBe(true);
    const scriptHelp = await run('help', 'script.plan');
    expect(scriptHelp).toMatchObject({ ok: true, data: { command: 'script.plan', schema: { type: 'object' },
      examples: [{ parameters: { script: { version: 1, shots: [{ name: '开场' }] }, expectedRevision: 0 } }],
    } });
    for (const example of scriptHelp.data.examples) {
      expect(DesktopAutomationSocketCommandSchema.safeParse({ name: 'script.plan', ...example.parameters }).success).toBe(true);
    }
    const inputPath = path.join(dir, '帮助 参数.json');
    await writeFile(inputPath, JSON.stringify({ command: 'dialogue.update' }), 'utf8');
    for (const name of ['asset.replacement.plan', 'asset.replacement.apply']) {
      const replacementHelp = await run('help', name);
      expect(replacementHelp).toMatchObject({ ok: true, data: { command: name, schema: { type: 'object' } } });
      const schema = JSON.stringify(replacementHelp.data.schema);
      for (const slot of ['skin-whole', 'skin-mouth', 'skin-part', 'skin-expression', 'skin-pose']) {
        expect(schema).toContain(`"${slot}"`);
      }
    }
    const help = await run('help', '--params-file', inputPath);
    expect(help).toMatchObject({ ok: true, data: { command: 'dialogue.update', schema: {
      additionalProperties: false, required: expect.arrayContaining(['session', 'shotId', 'dialogueId', 'text']),
    } } });
    const closeOther = await startDesktopAutomation({ ...options, ipcMain: other as unknown as IpcMain });
    try {
      await expect(run('capabilities')).rejects.toMatchObject({ stdout: expect.stringContaining('SESSION_REQUIRED') });
      expect(await run('--session', list.data.sessions[0].sessionId, 'capabilities')).toMatchObject({ ok: true });
    } finally {
      closeOther();
    }
    expect((await run('sessions')).data.sessions).toHaveLength(1);
  } finally {
    close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('explains live command availability without replaying a command or exposing editor data', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-live-availability-'));
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 14 };
  let context = {
    hasProject: false, dirty: false, paused: false, busy: false,
    navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
  };
  let replyMode: 'trusted' | 'untrusted' = 'trusted';
  const sender = { id: 21, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: vi.fn((channel: string, raw: unknown) => {
      const { command, requestId } = DesktopAutomationRendererRequestSchema.parse(raw);
      expect(channel).toBe(IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST);
      expect(command).toEqual({ name: 'query', target: { kind: 'project' } });
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, {
        sender, senderFrame: replyMode === 'trusted' ? senderFrame : { routingId: 15 },
      }, {
        requestId, result: { ok: true, data: { desktopAvailability: context, otherProjectData: 'private-project-title' } },
      });
    }) };
  const cli = path.resolve('scripts/panda-live.cjs');
  const close = await startDesktopAutomation({
    ipcMain: ipc as unknown as IpcMain, userData: dir, cliFile: cli, appVersion: '0.1.0',
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
  });
  try {
    const descriptor = path.join(dir, (await readdir(dir))[0]!);
    const run = async (...args: string[]) =>
      JSON.parse((await exec(process.execPath, [cli, '--session-file', descriptor, ...args])).stdout);
    const noProject = await run('capabilities');
    expect(noProject).toMatchObject({ ok: true, data: { availabilityScope: 'command-entry',
      commands: expect.arrayContaining([
        expect.objectContaining({ name: 'state', availability: { status: 'blocked', reason: 'NO_PROJECT' } }),
        expect.objectContaining({ name: 'project.settings', category: 'edit', requiresProject: true, availability: { status: 'blocked', reason: 'NO_PROJECT' } }),
        expect.objectContaining({ name: 'query', availability: { status: 'conditional', reason: 'PROJECT_SUMMARY_ONLY' } }),
        expect.objectContaining({ name: 'project.create', availability: { status: 'conditional', reason: 'LIFECYCLE_PREFLIGHT_REQUIRED' } }),
      ]),
    } });
    expect(JSON.stringify(noProject)).not.toMatch(/credential|private-project-title/u);

    context = { ...context, hasProject: true, paused: true };
    const paused = await run('capabilities');
    expect(paused.data.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'dialogue.update', availability: { status: 'blocked', reason: 'PAUSED' } }),
      expect.objectContaining({ name: 'query', availability: { status: 'available' } }),
      expect.objectContaining({ name: 'state', availability: { status: 'available' } }),
      expect.objectContaining({ name: 'help', availability: { status: 'available' } }),
    ]));

    context = { ...context, paused: false, dirty: true, navigationBlocked: true };
    const resumed = await run('capabilities');
    expect(resumed.data.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'dialogue.update', availability: { status: 'available' } }),
      expect.objectContaining({ name: 'project.settings', availability: { status: 'conditional', reason: 'REVISION_REQUIRED' } }),
      expect.objectContaining({ name: 'asset.replacement.apply', availability: { status: 'conditional', reason: 'COMPATIBLE_ASSET_SCOPE_AND_REVISION_REQUIRED' } }),
      expect.objectContaining({ name: 'navigate', availability: { status: 'blocked', reason: 'NAVIGATION_UNAVAILABLE' } }),
      expect.objectContaining({ name: 'project.close', availability: { status: 'conditional', reason: 'UNSAVED_CHANGES' } }),
      expect.objectContaining({ name: 'recipe.preview', availability: { status: 'conditional', reason: 'PREVIEW_TARGET_REQUIRED' } }),
    ]));
    const beforeWorkflow = sender.send.mock.calls.length;
    const local = await run('capabilities', JSON.stringify({ workflow: 'direct-edit', availability: 'available' }));
    expect(sender.send).toHaveBeenCalledTimes(beforeWorkflow + 1);
    expect(local.data.commands).toEqual(expect.arrayContaining([expect.objectContaining({
      name: 'layer.edit', availability: { status: 'available' }, workflowUse: expect.any(String),
    })]));
    context = { ...context, busy: true };
    const help = await run('help', 'shot.create');
    expect(help).toMatchObject({ ok: true, data: {
      command: 'shot.create', schema: { type: 'object' }, examples: [expect.objectContaining({ parameters: expect.any(Object) })],
      availability: { status: 'conditional', reason: 'EDITOR_BUSY' },
    } });
    for (const example of help.data.examples) {
      expect(DesktopAutomationSocketCommandSchema.safeParse({ name: 'shot.create', ...example.parameters }).success).toBe(true);
    }

    replyMode = 'untrusted';
    const unknown = await run('help', 'query');
    expect(unknown).toMatchObject({ ok: true, data: { availability: { status: 'unknown', reason: 'EDITOR_STATUS_UNKNOWN' } } });
    // The extra workflow discovery also performs exactly one verified read-only query.
    expect(sender.send).toHaveBeenCalledTimes(6);
  } finally {
    close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('waits for a freshly opened editor to authorize export and drops a disconnected request', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-live-opening-'));
  const mainFrame = { routingId: 19 };
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const projectId = crypto.randomUUID();
  const cache = vi.fn(async () => ({ ok: true as const, data: { projectBytes: 200 } }));
  let instanceId = 3;
  let resolveQuery!: () => void;
  const sender = { id: 11, mainFrame, isLoadingMainFrame: () => false, send: vi.fn((_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    expect(request.command).toEqual({ name: 'query', target: { kind: 'project' } });
    resolveQuery = () => ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame: mainFrame }, {
      requestId: request.requestId,
      result: { ok: true, data: { session: { sessionId: request.sessionId, projectId, instanceId },
        project: { root: dir }, revision: 7, desktopAvailability: { hasProject: true, dirty: false, paused: false,
          busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true } } },
    });
  }) };
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir,
    cliFile: 'test', appVersion: '1.2.3', getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
    exportJobs: { request: vi.fn(), inspect: vi.fn(), cache, has: () => false, whenCopySettled: () => undefined,
      whenPrepared: () => undefined, whenExportSettled: async () => {} } });
  try {
    const descriptor = path.join(dir, (await readdir(dir))[0]!);
    const send = await desktopAutomationSocket(descriptor);
    const identity = (await send('session.info')).data;
    const params = { session: { sessionId: identity.sessionId, projectId, instanceId }, action: { kind: 'inspect' } };
    const impatient = await desktopAutomationSocket(descriptor, 300);
    await expect(impatient('export.cache', params)).rejects.toThrow('timed out');
    expect(sender.send).toHaveBeenCalledTimes(1);
    await send('session.info');
    resolveQuery();
    await send('session.info');
    expect(cache).not.toHaveBeenCalled();
    const switched = expect(send('export.cache', params)).rejects.toMatchObject({ stdout: expect.stringContaining('STALE_SESSION') });
    await vi.waitFor(() => expect(sender.send).toHaveBeenCalledTimes(2));
    instanceId++;
    resolveQuery();
    await switched;
    expect(cache).not.toHaveBeenCalled();
    // A cold workbench can still be mounting after the 750 ms discovery window.
    const delayed = send('export.cache', { ...params, session: { ...params.session, instanceId } }).catch(error => error);
    await vi.waitFor(() => expect(sender.send).toHaveBeenCalledTimes(3));
    await new Promise(resolve => setTimeout(resolve, 800));
    resolveQuery();
    expect(await delayed).toMatchObject({ ok: true });
    expect(cache).toHaveBeenCalledExactlyOnceWith(params.action, dir, projectId);
  } finally {
    close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('routes formal export jobs only after authenticating the live project, and polls without moving editor state', async () => {
  const { randomUUID } = await import('node:crypto');
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-live-export-'));
  const cli = path.resolve('scripts/panda-live.cjs');
  const projectId = randomUUID();
  const mainFrame = { routingId: 19 };
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  let paused = false;
  const sender = { id: 11, mainFrame, isLoadingMainFrame: () => false, send: vi.fn((channel: string, raw: unknown) => {
    expect(channel).toBe(IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST);
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    expect(request.command).toEqual({ name: 'query', target: { kind: 'project' } });
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame: mainFrame }, { requestId: request.requestId,
      result: { ok: true, data: { session: { sessionId: request.sessionId, projectId, instanceId: 3 },
        project: { root: dir }, revision: 7,
        desktopAvailability: { hasProject: true, dirty: false, paused, busy: false, navigationBlocked: false,
          lifecycleAvailable: true, visualAvailable: true } } } });
  }) };
  const formalRequest = vi.fn(() => ({ ok: true as const, data: { status: 'running' } }));
  const inspect = vi.fn(() => ({ ok: true as const, data: { status: 'pending' } }));
  const cache = vi.fn(async () => ({ ok: true as const, data: { projectBytes: 200 } }));
  const worker = { command: vi.fn(), submit: vi.fn(), submitMany: vi.fn(), derive: vi.fn(), lookup: vi.fn() };
  const snapshot = vi.fn().mockReturnValue({ openInstanceId: 3, project: { id: projectId }, revision: 7 });
  worker.submit.mockResolvedValue({ state: 'preparing' });
  worker.command.mockResolvedValue({ items: [] });
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir, cliFile: cli, appVersion: '1.2.3',
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
    exportQueue: { worker, snapshot },
    exportJobs: { request: formalRequest, inspect, cache, has: () => formalRequest.mock.calls.length > 0, whenCopySettled: () => undefined, whenPrepared: () => undefined, whenExportSettled: async () => {} } });
  try {
    const descriptor = path.join(dir, (await readdir(dir))[0]!);
    const run = async (command: string, params?: object) =>
      JSON.parse((await exec(process.execPath, [cli, '--session-file', descriptor, command, ...(params ? [JSON.stringify(params)] : [])])).stdout);
    const identity = (await run('session.info')).data;
    const session = { sessionId: identity.sessionId, projectId, instanceId: 3 };
    const jobId = randomUUID();
    const params = { session, expectedRevision: 7, jobId, outputPath: path.join(dir, 'out.mp4'),
      target: { format: 'mp4', scope: { kind: 'project' } } };
    await expect(run('export.prepare', { ...params, expectedRevision: 6 })).rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    paused = true;
    await expect(run('export.prepare', params)).rejects.toMatchObject({ stdout: expect.stringContaining('PAUSED') });
    paused = false;
    expect(formalRequest).not.toHaveBeenCalled();
    expect(await run('export.prepare', { ...params, checkProduction: true })).toMatchObject({ ok: true, data: { status: 'running' } });
    expect(formalRequest).toHaveBeenCalledWith({ name: 'export.prepare', ...params, checkProduction: true }, dir, false, expect.any(Function), undefined);
    const action = { kind: 'inspect' };
    await expect(run('export.cache', { session: { ...session, instanceId: 2 }, action }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('STALE_SESSION') });
    expect(cache).not.toHaveBeenCalled();
    expect(await run('export.cache', { session, action })).toMatchObject({ ok: true, data: { projectBytes: 200 } });
    expect(cache).toHaveBeenCalledWith(action, dir, projectId);
    await expect(run('export.enqueue', { ...params, expectedRevision: 6 }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    expect(worker.submit).not.toHaveBeenCalled();
    expect(await run('export.enqueue', params)).toMatchObject({ ok: true, data: { state: 'preparing' } });
    expect(worker.submit).toHaveBeenCalledWith(dir, expect.objectContaining({ revision: 7 }), expect.objectContaining({ jobId }));
    worker.submitMany.mockResolvedValue({ deliveries: [{ ok: true, jobId }] });
    const items = [{ jobId, outputPath: params.outputPath, target: params.target, edition: { hideSubtitles: true } },
      { jobId: randomUUID(), outputPath: path.join(dir, 'out.gif'), target: { format: 'gif', scope: { kind: 'project' } } },
      { jobId: randomUUID(), outputPath: path.join(dir, 'frames'), target: { format: 'png-sequence',
        scope: { kind: 'sequence', sequenceId: randomUUID() }, options: { shotId: randomUUID(), transparent: false } } }];
    expect(await run('export.deliver', { session, expectedRevision: 7, items }))
      .toMatchObject({ ok: true, data: { deliveries: [{ ok: true, jobId }] } });
    expect(worker.submitMany).toHaveBeenCalledWith(dir, expect.objectContaining({ revision: 7 }), items);
    const series = { batchId: randomUUID(), approval: { kind: 'master', approved: true } };
    await expect(run('export.deliver', { session, expectedRevision: 7, items: [{ ...items[0], series }] }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('INVALID_REQUEST') });
    await expect(run('export.enqueue', { ...params, series }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('INVALID_REQUEST') });
    expect(worker.submitMany).toHaveBeenCalledTimes(1);
    expect(worker.submit).toHaveBeenCalledTimes(1);
    const dispatches = sender.send.mock.calls.length;
    expect(await run('job.status', { jobId })).toMatchObject({ ok: true, data: { status: 'pending' } });
    expect(inspect).toHaveBeenCalledWith({ name: 'job.status', jobId });
    worker.lookup.mockResolvedValue({ jobId, state: 'running', phase: 'rendering', completedFrames: 2, totalFrames: 50 });
    await expect(run('job.cancel', { jobId })).rejects.toMatchObject({ stdout: expect.stringContaining('jobType') });
    expect(inspect).toHaveBeenCalledOnce();
    expect(await run('job.status', { jobId, jobType: 'queue' })).toMatchObject({ data: {
      status: 'running', phase: 'rendering', completedFrames: 2, totalFrames: 50 } });
    expect(await run('job.status', { jobId, jobType: 'export' })).toMatchObject({ data: {
      status: 'pending', jobType: 'export' } });
    await expect(run('job.cancel', { jobId, jobType: 'queue', sessionId: randomUUID() }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('STALE_SESSION') });
    await expect(run('export.queue', { sessionId: randomUUID(), action: { kind: 'list' } }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('STALE_SESSION') });
    expect(worker.command).not.toHaveBeenCalled();
    worker.command.mockResolvedValueOnce({ jobId, state: 'cancelled' });
    expect(await run('job.cancel', { jobId, jobType: 'queue', sessionId: session.sessionId }))
      .toMatchObject({ data: { jobType: 'queue', status: 'cancelled', accepted: true } });
    expect(worker.command).toHaveBeenCalledExactlyOnceWith({ kind: 'cancel', jobId });
    worker.lookup.mockResolvedValue({ jobId, state: 'completed', outputPath: params.outputPath });
    expect(await run('job.cancel', { jobId, jobType: 'queue', sessionId: session.sessionId }))
      .toMatchObject({ data: { status: 'completed', outputPath: params.outputPath, accepted: false } });
    expect(worker.command).toHaveBeenCalledOnce();
    const derived = { jobId: randomUUID(), sourceJobId: jobId, target: { kind: 'audit' } };
    worker.derive.mockResolvedValue({ state: 'queued' });
    expect(await run('export.derive', { sessionId: session.sessionId, ...derived })).toMatchObject({ ok: true, data: { state: 'queued' } });
    expect(worker.derive).toHaveBeenCalledWith(derived);
    expect(await run('export.queue', { sessionId: session.sessionId, action: { kind: 'list' } }))
      .toMatchObject({ ok: true, data: { items: [] } });
    expect(sender.send).toHaveBeenCalledTimes(dispatches);
  } finally {
    close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('settles a dependent formal export and cannot start delivery after the Project revision changes', async () => {
  const { randomUUID } = await import('node:crypto');
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-production-export-'));
  const cli = path.resolve('scripts/panda-live.cjs');
  const projectId = randomUUID(), mainFrame = { routingId: 19 };
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  let revision = 7, staleDuringPrep = false, loseExportAcknowledgement = false, currentFeedbackInstance = 3;
  let currentFeedbackRoot = dir;
  const sender = { id: 11, mainFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    expect(request.command).toEqual({ name: 'query', target: { kind: 'project' } });
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame: mainFrame }, { requestId: request.requestId,
      result: { ok: true, data: { session: { sessionId: request.sessionId, projectId, instanceId: currentFeedbackInstance },
        project: { root: currentFeedbackRoot }, revision,
        desktopAvailability: { hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false,
          lifecycleAvailable: true, visualAvailable: true } } } });
  } };
  type ExportCommand = import('../../src/shared/desktop-automation-api').DesktopExportCommand;
  const out = path.join(dir, 'episode.mp4');
  const jobData = new Map<string, Record<string, unknown>>();
  const nativeJobId = randomUUID();
  const formalRequest = vi.fn((command: Exclude<ExportCommand, { name: 'job.status' | 'job.cancel' }>) => {
    if (command.name === 'export.prepare') jobData.set(command.jobId, { jobId: command.jobId, revision: command.expectedRevision,
      projectId, instanceId: 3, status: 'pending', snapshotAvailable: true });
    if (command.name === 'export.start') jobData.set(command.jobId, { ...jobData.get(command.jobId),
      status: 'running', nativeJobId });
    return { ok: true as const, data: jobData.get(command.jobId)! };
  });
  const inspect = vi.fn((command: Extract<ExportCommand, { name: 'job.status' | 'job.cancel' }>) => {
    if (command.name === 'job.cancel') jobData.set(command.jobId, { ...jobData.get(command.jobId), status: 'cancelled' });
    return { ok: true as const, data: jobData.get(command.jobId)! };
  });
  const publications = new Map<string, { destination: string; issueNumber: number; mode: 'publish' | 'append' | 'writeback' }>();
  const deliveredTexts: import('../../src/shared/production-feedback-draft').FeedbackPublication[] = [];
  let losePublication = false, switchAfterSearch = false;
  let rootAfterSearch: string | undefined;
  const board: import('../../src/main/ipc/desktop-production-feedback-publication').ControlledFeedbackBoard = {
    async search(proposal) {
      if (switchAfterSearch) currentFeedbackInstance = 4;
      if (rootAfterSearch) currentFeedbackRoot = rootAfterSearch;
      return proposal.mode === 'publish' && proposal.title === '已有愿望' ? [{ issueNumber: 77, title: '已有愿望', sameText: false }] : [];
    },
    async deliver(proposal, key) {
      const prior = publications.get(key);
      if (prior) return prior;
      const result = { destination: proposal.destination, issueNumber: proposal.mode === 'publish' ? 88 : proposal.issueNumber, mode: proposal.mode };
      publications.set(key, result); deliveredTexts.push(proposal);
      if (losePublication) { losePublication = false; throw Error('lost controlled acknowledgement'); }
      return result;
    },
  };
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir, cliFile: cli, appVersion: '1.2.3', controlledFeedbackBoard: board,
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow, exportJobs: {
      request: formalRequest, inspect, cache: async () => { throw new Error('Unexpected cache request'); },
      has: id => jobData.has(id), whenCopySettled: () => undefined,
      whenPrepared: () => Promise.resolve().then(() => { if (staleDuringPrep) revision += 1; }),
      whenExportSettled: async id => {
        if (loseExportAcknowledgement) throw Error('Original completion acknowledgement lost.');
        jobData.set(id, { ...jobData.get(id), status: 'completed', outputPath: out,
          snapshotId: id, scope: { kind: 'project' }, plannedDurationMs: 2000, renderSettings: { audio: true },
          media: { durationSeconds: 2, width: 640, height: 360, frameCount: 48, hasAudio: true, audioCodecName: 'aac' },
        });
      },
    } });
  try {
    const descriptor = path.join(dir, (await readdir(dir))[0]!);
    const run = await desktopAutomationSocket(descriptor);
    const identity = (await run('session.info')).data;
    const session = { sessionId: identity.sessionId, projectId, instanceId: 3 };
    const item = { id: 'deliver', exportMedia: { outputPath: out, target: { format: 'mp4', scope: { kind: 'project' } } } };
    const args = { session, operationId: randomUUID(), expectedRevision: 7, script: { units: [item] } };
    await run('production.submit', args);
    expect(await run('production.status', { session, operationId: args.operationId })).toMatchObject({
      ok: true, data: { status: 'completed', steps: [{ id: 'deliver', status: 'succeeded', revision: 7, detailCount: 1 }] },
    });
    expect(await run('production.status', { session, operationId: args.operationId, unit: { id: 'deliver' } })).toMatchObject({
      ok: true, data: { items: [{ kind: 'media-export', outputPath: out, format: 'mp4', nativeJobId, verification: 'formal-media-probe',
        scopeKind: 'project', durationSeconds: 2, plannedDurationMs: 2000, audioRequested: true, audioPresent: true,
        audioCodec: 'aac', frameCount: 48 }] },
    });
    expect(formalRequest.mock.calls.map(([command]) => command.name)).toEqual(['export.prepare', 'export.start']);
    staleDuringPrep = true;
    const rejected = { ...args, operationId: randomUUID() };
    await run('production.submit', rejected);
    expect(await run('production.status', { session, operationId: rejected.operationId })).toMatchObject({
      ok: true, data: { status: 'failed', steps: [{ id: 'deliver', status: 'failed', code: 'REVISION_CONFLICT' }] },
    });
    expect(formalRequest.mock.calls.map(([command]) => command.name)).toEqual(['export.prepare', 'export.start', 'export.prepare']);
    expect(inspect).toHaveBeenCalledWith(expect.objectContaining({ name: 'job.cancel' }));
    staleDuringPrep = false;
    loseExportAcknowledgement = true;
    const uncertain = { session, operationId: randomUUID() };
    await run('production.submit', { ...args, ...uncertain, expectedRevision: revision });
    const lost = await run('production.reconcile', uncertain);
    expect(lost).toMatchObject({ ok: true, data: { status: 'unknown', recoveryTarget: { kind: 'export', destination: out } } });
    for (const receiptMode of ['brief', 'diagnostic']) {
      const compact = await run('production.status', { ...uncertain, receiptMode });
      expect(compact).toMatchObject({ data: { receiptMode, operationId: uncertain.operationId, status: 'unknown',
        recoveryTarget: { kind: 'export', jobId: lost.data.recoveryTarget.jobId, revision: lost.data.recoveryTarget.revision },
        result: { ok: false, outcomeUnknown: true }, steps: [{ id: 'deliver', status: 'unknown' }] } });
      expect(compact.data.recoveryTarget).not.toHaveProperty('destination');
      expect(JSON.stringify(compact)).not.toContain(dir);
    }
    const comparisonRequest = { ...uncertain, view: 'feedback', compare: {
      operationId: args.operationId,
      earlierNotes: { manualMs: 5000, waiting: [{ startMs: 100, endMs: 800 }, { startMs: 300, endMs: 1200 }] },
      currentNotes: { manualMs: 4000, waiting: [], directorNotes: '先别把候选当出片。' },
    } };
    expect(await run('production.status', comparisonRequest)).toMatchObject({ ok: true, data: {
      operationId: uncertain.operationId, earlierOperationId: args.operationId, draftOnly: true, comparison: {
        timeOrigins: { formal: 'application-submit', reported: 'operator-request' },
        earlier: { status: 'completed', formal: { audioExportReceiptObservedMs: expect.any(Number),
          copyReceiptObservedMs: null, verifiedMediaCount: 1 }, reported: { waitElapsedMs: 1100 } },
        current: { status: 'unknown', formal: { audioExportReceiptObservedMs: null, verifiedMediaCount: 0 },
          reported: { waitElapsedMs: 0, directorNotes: '先别把候选当出片。' } },
        currentMinusEarlier: { audioExportReceiptObservedMs: null, waitElapsedMs: -1100, manualMs: -1000, visibleTokens: null },
        steps: null,
      },
    } });
    await expect(run('production.status', { ...comparisonRequest, view: undefined })).rejects.toMatchObject({
      stdout: expect.stringContaining('INVALID_REQUEST'),
    });
    await expect(run('production.status', { ...comparisonRequest, compare: { operationId: uncertain.operationId } })).rejects.toMatchObject({
      stdout: expect.stringContaining('INVALID_REQUEST'),
    });
    await expect(run('production.status', { ...comparisonRequest, compare: { operationId: randomUUID() } })).rejects.toMatchObject({
      stdout: expect.stringContaining('NOT_FOUND'),
    });
    const draft = await run('production.status', { ...uncertain, view: 'feedback' });
    expect(draft).toMatchObject({ ok: true, data: { draftOnly: true, status: 'unknown', timingEvidence: 'not-recorded',
      issues: [{ unitId: 'deliver', status: 'unknown', next: 'reconcile-original-operation' }],
      candidateQuestion: 'Can the original result be verified without repeating the write?',
    } });
    const receiptMode = (mode: 'brief' | 'standard' | 'detailed' | 'diagnostic') =>
      run('production.status', { ...uncertain, view: 'feedback', receiptMode: mode });
    expect(await receiptMode('standard')).toEqual(draft);
    expect(await receiptMode('brief')).toMatchObject({ ok: true, data: { ...draft.data, receiptMode: 'brief',
      nextAction: { name: 'production.status', operationId: uncertain.operationId, view: 'feedback', receiptMode: 'detailed' } } });
    expect(await receiptMode('detailed')).toMatchObject({ ok: true, data: { ...draft.data, receiptMode: 'detailed',
      evidenceSummary: { units: [expect.objectContaining({ id: 'deliver', status: 'unknown' })] } } });
    const diagnosis = await receiptMode('diagnostic');
    expect(diagnosis).toMatchObject({ ok: true, data: { status: 'unknown', operationId: uncertain.operationId, receiptMode: 'diagnostic',
      issues: [expect.objectContaining({ unitId: 'deliver', status: 'unknown', next: 'reconcile-original-operation' })],
      evidenceChecks: { operationResult: 'unknown', ownerQuality: 'not-recorded' } } });
    expect(diagnosis.data.issues[0]).not.toHaveProperty('observed');
    const privateFields = { expected: '一次看到有声结果', observed: '回执丢失，素材在 C:\\private\\file.png',
      workaround: '核对原任务', remaining: '下次查同一回执', cause: 'environment', outcome: 'partially-resolved-in-use', issueNumber: 1894, issueRepository: 'controlled/fixture' };
    const privateRequest = { session, operationId: args.operationId };
    const savedDraft = await run('production.feedback-draft', { ...privateRequest, action: { kind: 'save', expectedVersion: 0, fields: privateFields } });
    expect(savedDraft).toMatchObject({ ok: true, data: { draftOnly: true,
      draft: { version: 1, fields: privateFields, source: { appVersion: '1.2.3', submittedRevision: 7, unitCount: 1, succeededUnitCount: 1 } } } });
    expect(savedDraft.data.preview).not.toContain('private');
    expect(await run('production.feedback-draft', { ...privateRequest, action: { kind: 'open' } })).toEqual(savedDraft);
    const expensive = { ...privateFields, cause: 'defect', repeatCount: 1, errorCostMinutes: 25, potentialSavedMinutes: 20,
      availableEntry: 'production.status' };
    expect(await run('production.feedback-draft', { session, operationId: rejected.operationId,
      action: { kind: 'save', expectedVersion: 0, fields: expensive } })).toMatchObject({ ok: true });
    const rankRequest = { ...privateRequest, action: { kind: 'rank', otherOperationId: rejected.operationId } };
    const rank = await run('production.feedback-draft', rankRequest);
    expect(rank).toMatchObject({ ok: true, data: { draftOnly: true, ranking: { mechanical: [
      { operationId: args.operationId, metrics: { activeMinutes: null } },
      { operationId: rejected.operationId, metrics: { errorCostMinutes: 25 }, entry: { name: 'production.status', registered: true } },
    ], rankings: { errorCostMinutes: { known: [rejected.operationId], unknown: [args.operationId] } } } } });
    await expect(run('production.feedback-draft', { ...rankRequest, action: { kind: 'rank', otherOperationId: randomUUID() } }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('NOT_FOUND') });

    const workbench = ipc.handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL)![1];
    expect(await workbench({ sender, senderFrame: mainFrame }, {
      name: 'production.feedback-draft', ...privateRequest, action: { kind: 'open' },
    })).toEqual(savedDraft);
    expect(await workbench({ sender, senderFrame: mainFrame }, { name: 'production.feedback-draft', ...rankRequest })).toEqual(rank);
    expect(deliveredTexts).toEqual([]);
    const send = (action: object) => run('production.feedback-draft', { ...privateRequest, action });
    const gui = (action: object) => workbench({ sender, senderFrame: mainFrame }, { name: 'production.feedback-draft', ...privateRequest, action });
    const proposal = { mode: 'publish', destination: 'controlled/fixture', title: '新增愿望', body: '纯净正文\n影响：多一步\n验法：复现一次' };
    const duplicate = await send({ kind: 'review-publication', expectedVersion: 1, proposal: { ...proposal, title: '已有愿望' } });
    expect(duplicate.data).toMatchObject({ blocked: true, duplicates: [{ issueNumber: 77 }] });
    expect(duplicate.data.reviewId).toBeUndefined();
    await expect(send({ kind: 'review-publication', expectedVersion: 1, proposal: { ...proposal, body: privateFields.observed } }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('COMMAND_FAILED') });
    const preview = await gui({ kind: 'review-publication', expectedVersion: 1, proposal });
    expect(preview).toMatchObject({ ok: true, data: { proposal, duplicates: [], available: true, blocked: false } });
    expect(deliveredTexts).toEqual([]);
    const cancelled = await send({ kind: 'cancel-publication', reviewId: preview.data.reviewId });
    expect(cancelled.data.status).toBe('cancelled');
    await expect(send({ kind: 'authorize-publication', reviewId: preview.data.reviewId, proposal, approved: true }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('COMMAND_FAILED') });
    const approved = await send({ kind: 'review-publication', expectedVersion: 1, proposal });
    const authorize = { kind: 'authorize-publication', reviewId: approved.data.reviewId, proposal, approved: true };
    expect((await gui({ ...authorize, proposal: { ...proposal, body: '未预览正文' } })).ok).toBe(false);
    losePublication = true;
    expect((await gui(authorize)).ok).toBe(false);
    expect((await send(authorize)).data.result.issueNumber).toBe(88);
    expect(deliveredTexts).toEqual([proposal]); // lost acknowledgment reuses one controlled delivery.
    expect((await gui({ kind: 'review-publication', expectedVersion: 1,
      proposal: { mode: 'writeback', destination: 'wrong/repo', issueNumber: 1894, body: '不应发往同编号的其他库' } })).ok).toBe(false);
    for (const mode of ['append', 'writeback']) {
      const text = { mode, destination: 'controlled/fixture', issueNumber: mode === 'append' ? 77 : 1894, body: '后续实测：部分解决' };
      const reviewed = await gui({ kind: 'review-publication', expectedVersion: 1, proposal: text });
      expect(reviewed.data.proposal).toEqual(text);
      await send({ kind: 'authorize-publication', reviewId: reviewed.data.reviewId, proposal: text, approved: true });
    }
    expect(deliveredTexts.map(row => row.mode)).toEqual(['publish', 'append', 'writeback']);
    const staleProposal = { ...proposal, title: '另一个愿望' };
    const staleReview = await send({ kind: 'review-publication', expectedVersion: 1, proposal: staleProposal });
    switchAfterSearch = true;
    await expect(send({ kind: 'authorize-publication', reviewId: staleReview.data.reviewId, proposal: staleProposal, approved: true }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('COMMAND_FAILED') });
    switchAfterSearch = false; currentFeedbackInstance = 3;
    expect(deliveredTexts).toHaveLength(3);
    const aliasRoot = path.join(dir, 'feedback-alias'), otherRoot = path.join(dir, 'feedback-other');
    await mkdir(otherRoot); await symlink(otherRoot, aliasRoot, 'junction');
    const aliasReview = await send({ kind: 'review-publication', expectedVersion: 1, proposal: staleProposal });
    rootAfterSearch = aliasRoot;
    await expect(send({ kind: 'authorize-publication', reviewId: aliasReview.data.reviewId, proposal: staleProposal, approved: true }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('COMMAND_FAILED') });
    rootAfterSearch = undefined; currentFeedbackRoot = dir;
    expect(deliveredTexts).toHaveLength(3);
    expect(await send({ kind: 'open' })).toEqual(savedDraft); // private original remains untouched.

    await expect(run('production.feedback-draft', { ...privateRequest, action: { kind: 'save', expectedVersion: 0, fields: privateFields } }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    await expect(run('production.feedback-draft', { ...privateRequest, session: { ...session, instanceId: 2 }, action: { kind: 'open' } }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('STALE_SESSION') });
    await expect(run('production.feedback-draft', { ...privateRequest, action: { kind: 'publish' } }))
      .rejects.toMatchObject({ stdout: expect.stringContaining('INVALID_REQUEST') });
    const id = lost.data.recoveryTarget.jobId;
    const original = jobData.get(id)!;
    jobData.set(id, { ...original, instanceId: session.instanceId + 1, status: 'completed', outputPath: out });
    expect(await run('production.reconcile', uncertain)).toMatchObject({ data: { status: 'unknown' } });
    jobData.set(id, { ...original, status: 'completed', outputPath: path.join(dir, 'unrelated.mp4') });
    expect(await run('production.reconcile', uncertain)).toMatchObject({ data: { status: 'unknown' } });
    jobData.set(id, { ...original, status: 'completed', outputPath: out });
    const recovered = await run('production.reconcile', uncertain);
    expect(recovered).toMatchObject({ ok: true, data: { status: 'completed', steps: [{ id: 'deliver', status: 'succeeded', exportJobId: id }] } });
    expect(await run('production.reconcile', uncertain)).toEqual(recovered);
    expect(formalRequest.mock.calls.filter(([command]) => command.name === 'export.start')).toHaveLength(2);
    const failure = { session, operationId: randomUUID() };
    await run('production.submit', { ...args, ...failure, expectedRevision: revision });
    const uncertainFailure = await run('production.reconcile', failure);
    const failedJob = uncertainFailure.data.recoveryTarget.jobId;
    jobData.set(failedJob, { ...jobData.get(failedJob), status: 'failed', error: 'Formal writer refused C:\\private\\output.mp4.',
      incomplete: true, recoveryPath: path.join(dir, 'partial.mp4') });
    expect(await run('production.reconcile', failure)).toMatchObject({ data: { status: 'unknown' } });
    jobData.set(failedJob, { ...jobData.get(failedJob), incomplete: false, recoveryPath: undefined });
    expect(await run('production.reconcile', failure)).toMatchObject({ data: { status: 'failed', steps: [
      { id: 'deliver', status: 'failed', message: 'Formal writer refused C:\\private\\output.mp4.' },
    ] } });
    const failedView = await run('production.status', { ...failure, view: 'feedback' });
    expect(failedView.data.issues[0].observed).toContain('private');
    const safeView = await run('production.status', { ...failure, view: 'feedback', receiptMode: 'diagnostic' });
    expect(safeView).toMatchObject({ data: { status: 'failed', evidenceChecks: { operationResult: 'failed' },
      issues: [{ unitId: 'deliver', status: 'failed', observedWithheld: true }] } });
    expect(JSON.stringify(safeView)).not.toContain('private');
    const failedStatus = await run('production.status', failure);
    expect(await run('production.status', { ...failure, receiptMode: 'standard' })).toEqual(failedStatus);
    expect(await run('production.status', { ...failure, receiptMode: 'detailed' })).toMatchObject({ data: {
      ...failedStatus.data, receiptMode: 'detailed', evidenceSummary: { unitCount: 1, succeededUnitCount: 0 },
    } });
    for (const receiptMode of ['brief', 'diagnostic']) {
      const compact = await run('production.status', { ...failure, receiptMode });
      expect(compact).toMatchObject({ data: { receiptMode, operationId: failure.operationId, session,
        status: 'failed', steps: [{ id: 'deliver', status: 'failed', messageWithheld: true }], nextAction: {
          name: 'production.status', ...failure, receiptMode: 'standard',
        } } });
      expect(JSON.stringify(compact)).not.toContain('private');
      expect(JSON.stringify(compact)).not.toContain(dir);
    }
    expect(formalRequest.mock.calls.filter(([command]) => command.name === 'export.start')).toHaveLength(3);
  } finally {
    close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('binds a project recording through the authenticated CLI, real renderer dispatch and History', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-live-voice-'));
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 18 };
  const sender = { id: 30, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (channel: string, raw: unknown) => {
      expect(channel).toBe(IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST);
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const result = executeDesktopAutomation(request, () => false);
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    },
  };
  const cli = path.resolve('scripts/panda-live.cjs');
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir, cliFile: cli, appVersion: '1.2.3',
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const base = buildProject();
    const assetId = '14100000-0000-4000-8000-000000000003';
    const project = ProjectSchema.parse({ ...base, assets: [...base.assets, {
      id: assetId, name: '内录', kind: 'audio', relativePath: 'assets/voice.wav',
      mimeType: 'audio/wav', durationMs: 2000, metadata: { status: 'ready', warnings: [] },
    }] });
    editorProjectStore.open(path.join(dir, 'dialogue.pandastage'), project);
    shotStore.select(IDS.shot);
    const run = async (...args: string[]) => JSON.parse((await exec(
      process.execPath, [cli, '--session-dir', dir, ...args],
    )).stdout);
    const state = await run('state');
    const { session } = state.data;
    const on = { session, shotId: IDS.shot };
    const create = await run('dialogue.create', JSON.stringify({
      ...on, expectedRevision: state.data.project.revision, pointTimeMs: 250, text: '这是角色录音',
      speaker: { kind: 'character', characterId: IDS.character },
    }));
    const line = { ...on, dialogueId: create.data.dialogueId };
    const prepared = await run('dialogue.edit', JSON.stringify({
      ...line, expectedRevision: create.data.revision, edit: { kind: 'voice.prepare', source: { assetId, sourceStartMs: 100, sourceEndMs: 900 } },
    }));
    expect(prepared).toMatchObject({ ok: true, data: { audioClipId: null, preparedAudio: { assetId, sourceStartMs: 100, sourceEndMs: 900 } } });
    const arranged = await run('dialogue.edit', JSON.stringify({
      ...line, expectedRevision: prepared.data.revision, edit: { kind: 'arrange', startMs: 500 },
    }));
    expect(arranged).toMatchObject({ ok: true, data: { startMs: 500, endMs: 1300, voice: { role: 'dialogue', assetId, offsetMs: 100 } } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);
    expect(await run('undo', JSON.stringify({ session, expectedRevision: arranged.data.revision }))).toMatchObject({ ok: true });
    const afterUndo = await run('query', JSON.stringify({ target: { kind: 'dialogues', shotId: IDS.shot } }));
    expect(afterUndo.data.items).toEqual([expect.objectContaining({ id: line.dialogueId, audioState: 'prepared' })]);
    expect(await run('help', 'dialogue.edit')).toMatchObject({ ok: true, data: { command: 'dialogue.edit',
      schema: { required: expect.arrayContaining(['session', 'expectedRevision', 'shotId', 'dialogueId', 'edit']) },
    } });
  } finally {
    editorProjectStore.clear();
    close();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['scope', 'pages', 'overview'])('packages a multi-shot storyboard only from formal receipts at the requested revision: %s', async part => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-live-storyboard-'));
  const cli = path.resolve('scripts/panda-live.cjs');
  const projectId = IDS.project;
  const shotIds = [IDS.shot, 'e778b11d-8746-4075-84dc-a77d2a8af64a'];
  let availableFrame = 12;
  const pngPath = path.join(dir, 'verified.png');
  await writeFile(pngPath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAFUlEQVR4nGNgYPhHIhrVMKph2GoAAAvM/gFuVngMAAAAAElFTkSuQmCC', 'base64'));
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 14 };
  const sender = { id: 21, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const query = request.command;
      if (query.name === 'query' && query.target.kind === 'shots') {
        const { offset = 0, limit = 4 } = query.target;
        const items = shotIds.map((id, index) => ({ id, name: '镜头 <' + (index + 1) + '>', index })).slice(offset, offset + limit);
        ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, {
          requestId: request.requestId, result: { ok: true, data: { session: { sessionId: request.sessionId, projectId, instanceId: 3 },
            revision: 10, offset, items, total: shotIds.length, nextOffset: offset + limit < shotIds.length ? offset + limit : null } },
        });
        return;
      }
      expect(request.command).toMatchObject({ name: 'query', target: { kind: 'project' } });
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, {
        requestId: request.requestId, result: { ok: true, data: {
          session: { sessionId: request.sessionId, projectId, instanceId: 3 }, project: { root: dir }, revision: 10,
          desktopAvailability: { hasProject: true, dirty: false, paused: false, busy: false,
            navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true },
        } },
      });
    },
  };
  const frameObservation = {
    reviewComparison: () => undefined,
    readReviewStill: async () => undefined,
    readSavedStill: async () => undefined,
    requestSaved: vi.fn(),
    has: () => false, inspect: vi.fn(), whenSettled: () => undefined,
    request: vi.fn((request: import('../../src/shared/desktop-automation-api').DesktopFrameObservationCommand) => ({
      ok: true as const, data: { status: 'completed', jobId: request.jobId, shotId: request.shotId, snapshotId: 'frozen',
        projectId, instanceId: 3, revision: 10, outputPath: dir,
        ...(request.qa && { qa: { pendingCount: 1, repeatFetchCount: 1 } }),
        ...(request.qa?.reviewedKeys?.includes('a'.repeat(64)) && {
          delivery: 'review-reuse', qa: { pendingCount: 0, repeatFetchCount: 0 },
        }),
        frames: [{ path: pngPath, frameIndex: availableFrame, shotTimeMs: Math.round(availableFrame * 1000 / 24), state: { camera: null } }],
        milestones: [{ timeMs: 500, reasons: ['dialogue-start'] }],
      },
    })),
  };
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir, cliFile: cli,
    appVersion: 'test', frameObservation, getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const run = async (...args: string[]) => JSON.parse((await exec(process.execPath,
      [cli, '--session-dir', dir, ...args])).stdout);
    expect(await run('help', 'observe.storyboard')).toMatchObject({ ok: true, data: { requiresImageDir: true } });
    const info = await run('session.info');
    const session = { sessionId: info.data.sessionId, projectId, instanceId: 3 };
    if (part === 'scope') {
      const storyboard = await run('--image-dir', dir, 'observe.storyboard', JSON.stringify({ session, expectedRevision: 10, shotIds }));
      expect(storyboard).toMatchObject({ ok: true, data: { frameCount: 2, allSucceeded: true } });
      expect(frameObservation.request.mock.calls.map(([request]) => [request.shotId, request.expectedRevision, request.samples]))
        .toEqual(shotIds.map(id => [id, 10, { kind: 'milestones', limit: 4 }]));

      expect(await readFile(storyboard.data.indexPath, 'utf8')).toContain('dialogue-start');
      const manifest = JSON.parse(await readFile(storyboard.data.manifestPath, 'utf8'));
      expect(manifest.shots).toMatchObject(shotIds.map(shotId => ({
        shotId, snapshotId: 'frozen', frames: [{ shotTimeMs: 500, state: { camera: null } }],
      })));
      expect(await readFile(path.join(path.dirname(storyboard.data.indexPath), 'frame-1.png')))
        .toEqual(await readFile(pngPath));
      const scopedInput = { session, expectedRevision: 10, shotIds: [shotIds[1]], frameIndexesByShot: { [shotIds[1]!]: [12] } };
      // A previously supported one-Shot exact frame must succeed even when the
      // optional cross-Shot composition executable cannot be launched.
      const scoped = JSON.parse((await exec(process.execPath,
        [cli, '--session-dir', dir, '--image-dir', dir, 'observe.storyboard', JSON.stringify(scopedInput)],
        { env: { ...process.env, PANDA_STAGE_FFMPEG_PATH: path.join(dir, 'no-ffmpeg-executable') } })).stdout);
      expect(scoped).toMatchObject({ ok: true, data: { frameCount: 1, allSucceeded: true } });
      expect(scoped.data).not.toHaveProperty('overviewStatus');
      expect(await readFile(path.join(path.dirname(scoped.data.indexPath), 'frame-1.png'))).toEqual(await readFile(pngPath));
      expect(frameObservation.request).toHaveBeenLastCalledWith(expect.objectContaining({
        shotId: shotIds[1], expectedRevision: 10, samples: { kind: 'frames', frameIndexes: [12] },
      }), expect.any(String));
      expect(JSON.parse(await readFile(scoped.data.manifestPath, 'utf8')).shots).toMatchObject([{
        shotId: shotIds[1], samples: { kind: 'frames', frameIndexes: [12] }, frames: [{ frameIndex: 12 }],
      }]);
      const invalid = await run('--image-dir', dir, 'observe.storyboard', JSON.stringify({
        ...scopedInput, frameIndexesByShot: { [shotIds[0]!]: [12] },
      })).catch(error => JSON.parse(error.stdout));
      expect(invalid).toMatchObject({ ok: false, code: 'CLI_ERROR' });
      const mismatched = await run('--image-dir', dir, 'observe.storyboard', JSON.stringify({
        ...scopedInput, frameIndexesByShot: { [shotIds[1]!]: [11] },
      })).catch(error => JSON.parse(error.stdout));
      expect(mismatched).toMatchObject({ ok: true, data: { frameCount: 0, allSucceeded: false } });
      const stale = await run('--image-dir', dir, 'observe.storyboard', JSON.stringify({ session, expectedRevision: 9, shotIds }))
        .catch(error => JSON.parse(error.stdout));
      expect(stale).toMatchObject({ ok: true, data: { frameCount: 0, allSucceeded: false } });
      expect(frameObservation.request).toHaveBeenCalledTimes(4);
      expect(JSON.parse(await readFile(stale.data.manifestPath, 'utf8')).shots)
        .toMatchObject([{ status: 'failed', code: 'REVISION_CONFLICT' }, { status: 'not-started' }]);

      return;
    }
    if (part === 'pages') {
      const pageRun = (offset: number, expectedRevision = 10) => run('--image-dir', dir, 'observe.storyboard', JSON.stringify({
        session, expectedRevision, projectPage: { offset, limit: 1 },
      })).catch(error => JSON.parse(error.stdout));
      const firstPage = await pageRun(0);
      expect(firstPage).toMatchObject({ ok: true, data: { frameCount: 1, allSucceeded: true,
        page: { offset: 0, total: 2, nextOffset: 1 } } });
      const secondPage = await pageRun(firstPage.data.page.nextOffset);
      expect(secondPage).toMatchObject({ ok: true, data: { frameCount: 1,
        page: { offset: 1, total: 2, nextOffset: null } } });
      expect(frameObservation.request.mock.calls.slice(-2).map(([request]) => [request.shotId, request.samples]))
        .toEqual(shotIds.map(shotId => [shotId, { kind: 'milestones', limit: 2 }]));
      expect(JSON.parse(await readFile(secondPage.data.manifestPath, 'utf8')).shots)
        .toMatchObject([{ shotId: shotIds[1], name: '镜头 <2>', index: 1, status: 'completed' }]);
      expect(await readFile(secondPage.data.indexPath, 'utf8')).toContain('Shot 2 · 镜头 &lt;2&gt;');
      expect(await readFile(path.join(path.dirname(secondPage.data.indexPath), 'frame-1.png'))).toEqual(await readFile(pngPath));
      const oldPage = await pageRun(1, 9);
      expect(oldPage).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
      expect(frameObservation.request).toHaveBeenCalledTimes(2);

      return;
    }
    const sixShotIds = [...shotIds, ...Array.from({ length: 4 }, () => randomUUID())];
    const pendingQa = { reviewedKeys: ['c'.repeat(64)], exceptions: [{ id: randomUUID(), shotId: shotIds[1]!,
      issueCode: 'overlap', directorApproved: true, reason: '保留遮挡', inputFingerprint: 'b'.repeat(64) }] };
    const exactInputs = { session, expectedRevision: 10, shotIds: sixShotIds,
      qaByShot: { [shotIds[0]!]: {}, [shotIds[1]!]: pendingQa },
      frameIndexesByShot: Object.fromEntries(sixShotIds.map(id => [id, [id === shotIds[1] ? 11 : 12]])) };
    const partial = await run('--image-dir', dir, 'observe.storyboard', JSON.stringify(exactInputs))
      .catch(error => JSON.parse(error.stdout));
    expect(partial).toMatchObject({ ok: true, data: { allSucceeded: false, frameCount: 5, overviewStatus: 'completed',
      retry: { session, expectedRevision: 10, shotIds: [shotIds[1]], frameIndexesByShot: { [shotIds[1]!]: [11] } } } });
    const partialManifest = JSON.parse(await readFile(partial.data.manifestPath, 'utf8'));
    expect(partial.data.retry.qaByShot).toEqual({ [shotIds[1]!]: pendingQa });
    expect(partialManifest.retry).toEqual(partial.data.retry);
    expect(partial.data.repeatFetchCount).toBe(1);
    availableFrame = 11;
    const repaired = await run('--image-dir', dir, 'observe.storyboard', JSON.stringify(partial.data.retry));
    expect(repaired.data).toMatchObject({ allSucceeded: true, frameCount: 1 });
    expect(repaired.data.retry).toBeUndefined();
    expect(frameObservation.request).toHaveBeenLastCalledWith(expect.objectContaining({
      shotId: shotIds[1], qa: pendingQa, samples: { kind: 'frames', frameIndexes: [11] },
    }), expect.any(String));
    expect(partialManifest.overview).toMatchObject({ columns: 3, rows: 2, file: 'overview.png', cells: [
      { shotId: shotIds[0], frameIndex: 12, status: 'completed', file: 'frame-1.png', snapshotId: 'frozen' },
      { shotId: shotIds[1], frameIndex: 11, status: 'missing' },
      ...sixShotIds.slice(2).map((shotId, index) => ({ shotId, frameIndex: 12, status: 'completed', file: 'frame-' + (index + 2) + '.png' })),
    ] });
    const sheet = await readFile(partial.data.overviewPath);
    expect(sheet.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect([sheet.readUInt32BE(16), sheet.readUInt32BE(20)]).toEqual([1152, 504]);
    expect(await readFile(path.join(path.dirname(partial.data.indexPath), 'frame-1.png'))).toEqual(await readFile(pngPath));
    expect(await readFile(partial.data.indexPath, 'utf8')).toContain('href="frame-1.png"');

    const delta = await run('--image-dir', dir, 'observe.storyboard', JSON.stringify({
      session, expectedRevision: 10, shotIds, qaByShot: { [shotIds[0]!]: { reviewedKeys: ['a'.repeat(64)] } },
    }));
    expect(delta.data).toMatchObject({ frameCount: 1, reusedShots: 1, fullReviewMs: null, pendingShots: [shotIds[1]] });
    const png = (await readFile(pngPath)).toString('base64');
    let shortened = false;
    let canCompose = true;
    const requestStoryboard = vi.fn(async (cmd: import('../../src/shared/desktop-automation-api').DesktopFrameObservationCommand,
      _root: string, _connected: () => boolean, reauthorize: () => Promise<unknown>) => {
      expect(await reauthorize()).toBeUndefined();
      expect(cmd.storyboard?.map(row => row.shotId)).toEqual(sixShotIds.slice(1));
      return { ok: true, data: { kind: 'storyboard', session, revision: 10, pendingCount: shortened ? 1 : 0, capturedCount: 1,
        overviewReadyMs: 24, fullReviewMs: 60, overviewPngBase64: canCompose ? png : undefined, repeatFetchCount: 0, shots: sixShotIds.map((shotId, index) => ({
          shotId, jobId: randomUUID(), index, frameIndex: index === 1 ? 11 : 12, outputPath: dir,
          capturedRevision: index === 2 ? 10 : 9,
          ...(shortened && index === 1 ? { status: 'pending', message: 'outside shot', frames: [] } :
            { status: index === 2 ? 'captured' : 'reused', frames: [{ path: pngPath, frameIndex: index === 1 ? 11 : 12, shotTimeMs: 500 }] }),
          qa: { pendingCount: index === 2 ? 1 : 0 },
        })) } };
    });
    Object.assign(frameObservation, { requestStoryboard });
    const inline = await run('observe.storyboard', JSON.stringify(exactInputs));
    expect(inline.data.overviewPngBase64).toBe(png);
    expect(JSON.stringify(inline)).not.toContain(dir);
    const full = await run('--image-dir', dir, 'observe.storyboard', JSON.stringify(exactInputs));
    expect(full.data).toMatchObject({ allSucceeded: true, frameCount: 6, capturedCount: 1, reusedShots: 5,
      overviewReadyMs: 24, fullReviewMs: 60,
      pendingShots: [sixShotIds[2]], overviewStatus: 'completed' });
    expect(JSON.parse(await readFile(full.data.manifestPath, 'utf8')).overview.cells).toHaveLength(6);
    expect(requestStoryboard).toHaveBeenCalledTimes(2);

    shortened = true;
    const { runDesktopAutomationCli } = createRequire(import.meta.url)(cli);
    const invoke = async (args: string[], stdin = '') => {
      const output = new PassThrough();
      const input = new PassThrough();
      let result = '';
      output.on('data', chunk => { result += chunk.toString(); });
      input.end(stdin);
      const code = await runDesktopAutomationCli(['--session-dir', dir, ...args], output, input);
      return { code, reply: JSON.parse(result.trim().split('\n').at(-1)!) };
    };
    const { code, reply: hole } = await invoke(['observe.storyboard', JSON.stringify(exactInputs)]);
    expect(code).toBe(1);
    expect(hole.data).toMatchObject({ allSucceeded: false, overviewPngBase64: png, retry: exactInputs });
    expect(hole.data.shots[0]).toMatchObject({ capturedRevision: 9 });
    expect(hole.data.shots[1]).toMatchObject({ message: 'outside shot', status: 'pending' });
    expect(JSON.stringify(hole)).not.toContain(dir);
    const rpc = await invoke(['mcp'], [
      { id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
      { method: 'notifications/initialized' },
      { id: 1, method: 'tools/call', params: { name: 'observe.storyboard', arguments: exactInputs } },
    ].map(msg => JSON.stringify({ jsonrpc: '2.0', ...msg })).join('\n') + '\n');
    const reply = rpc.reply.result;
    expect(reply.isError).toBe(true);
    expect(reply.content[1].data).toBe(png);
    expect(JSON.parse(reply.content[0].text).data.retry).toEqual(hole.data.retry);
    canCompose = false;
    const unavailable = await invoke(['observe.storyboard', JSON.stringify(exactInputs)]);
    expect(unavailable).toMatchObject({ code: 1, reply: { ok: false, code: 'UNAVAILABLE',
      data: { allSucceeded: false, retry: exactInputs, missing: [{ shotId: sixShotIds[1], frameIndex: 11, message: 'outside shot' }] } } });
    expect(unavailable.reply.data.shots[0]).toMatchObject({ jobId: expect.any(String), capturedRevision: 9 });
    expect(JSON.stringify(unavailable)).not.toContain(dir);
    shortened = false;
    expect(await invoke(['observe.storyboard', JSON.stringify(exactInputs)])).toMatchObject({
      code: 1, reply: { data: { allSucceeded: false, missing: [], retry: exactInputs } },
    });
    canCompose = true;
    expect(await invoke(['observe.storyboard', JSON.stringify(hole.data.retry)])).toMatchObject({ code: 0, reply: { data: { allSucceeded: true } } });
  } finally { close(); await rm(dir, { recursive: true, force: true }); }
});
