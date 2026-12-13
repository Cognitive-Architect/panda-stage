import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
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
