import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { DesktopAutomationRendererRequestSchema, DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';

const exec = promisify(execFile);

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
    for (const name of ['project.create', 'batch', 'script.apply']) {
      expect(await run('help', name)).toMatchObject({ ok: true, data: { command: name, schema: { type: 'object' } } });
    }
    const inputPath = path.join(dir, '帮助 参数.json');
    await writeFile(inputPath, JSON.stringify({ command: 'dialogue.update' }), 'utf8');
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
      expect.objectContaining({ name: 'navigate', availability: { status: 'blocked', reason: 'NAVIGATION_UNAVAILABLE' } }),
      expect.objectContaining({ name: 'project.close', availability: { status: 'conditional', reason: 'UNSAVED_CHANGES' } }),
      expect.objectContaining({ name: 'recipe.preview', availability: { status: 'conditional', reason: 'PREVIEW_TARGET_REQUIRED' } }),
    ]));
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
    expect(sender.send).toHaveBeenCalledTimes(5);
  } finally {
    close();
    await rm(dir, { recursive: true, force: true });
  }
});
