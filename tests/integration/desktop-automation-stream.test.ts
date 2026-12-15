import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';

it('keeps a correlated CLI connection, refreshes bound revisions and refuses to follow a changed Project', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-stream-'));
  const projectId = randomUUID();
  const shotId = randomUUID();
  let instanceId = 12, revision = 4, accepted = 0;
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 3 };
  const sender = { id: 7, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const command = request.command;
    const session = { projectId, instanceId, sessionId: request.sessionId };
    if (command.name === 'query') {
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame },
        { requestId: request.requestId, result: { ok: true, data: { session, revision } } });
      return;
    }
    if (command.name !== 'shot.rename') throw new Error('Unexpected editor command');
    const matches = command.session.instanceId === instanceId && command.session.projectId === projectId;
    if (matches) {
      expect(command.expectedRevision).toBe(revision);
      revision++;
      if (++accepted === 2) instanceId++;
    }
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, {
      requestId: request.requestId, result: matches ? { ok: true, data: { revision } }
        : { ok: false, code: 'STALE_SESSION', message: 'The active Project instance changed.' },
    });
  } };
  const cli = path.resolve('scripts/panda-live.cjs');
  const close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: cli, userData: dir, appVersion: 'stream-test',
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const file = path.join(dir, (await readdir(dir))[0]!);
    const frames = [
      { id: 'query', timings: true, command: { name: 'query', target: { kind: 'project' } } },
      { id: 'bind', timings: true, command: { name: 'bind', projectId, instanceId: 12 } },
      ...[1, 2, 3, 4].map(n => ({ id: 'edit-' + n, useBoundProject: true, command: { name: 'shot.rename', shotId, title: '镜头 ' + n } })),
    ];
    const lines = await new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, [cli, '--session-file', file, 'stream'], (error, stdout) => error ? reject(error) : resolve(stdout));
      child.stdin!.end(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n');
    });
    const results = lines.trim().split('\n').map(line => JSON.parse(line));
    expect(results.map(row => row.id)).toEqual(frames.map(frame => frame.id));
    expect(results[0]).toMatchObject({ result: { ok: true }, timing: { reusedConnection: false, mainMs: expect.any(Number), discoveryMs: expect.any(Number) } });
    expect(results[1]).toMatchObject({ result: { ok: true }, timing: { reusedConnection: true } });
    expect(results[2]).toMatchObject({ result: { ok: true, data: { revision: 5 } } });
    expect(results[3]).toMatchObject({ result: { ok: true, data: { revision: 6 } } });
    expect(results[4]).toMatchObject({ result: { ok: false, code: 'STALE_SESSION' } });
    expect(results[5]).toMatchObject({ result: { ok: false, code: 'CLI_ERROR' } });
    expect(accepted).toBe(2);
  } finally {
    close();
    await rm(dir, { force: true, recursive: true });
  }
});
