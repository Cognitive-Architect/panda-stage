import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { ProjectService } from '../../src/main/services/ProjectService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import * as commitPrimitives from '../../src/main/services/fla-commit-primitives';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { buildFaceRepairFixture } from '../helpers/faceRepairFixture';

it('does not dispatch a face candidate when the missing source reappears during durable reservation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'face-repair-admission-'));
  const projectPath = path.join(dir, 'original.pandastage');
  const projects = new ProjectService();
  const bytes = encodeRgbaPng({ width: 640, height: 640, data: new Uint8Array(640 * 640 * 4).fill(255) });
  let stop: (() => void) | undefined;
  try {
    const created = await projects.create(projectPath, { name: '脸部试修样片' });
    const { project, scope } = buildFaceRepairFixture(createHash('sha256').update(bytes).digest('hex'), created.project.id);
    await projects.save(projectPath, project);
    await writeFile(path.join(projectPath, 'assets/original.png'), bytes);
    const missing = path.join(projectPath, 'assets/missing.png');
    const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
    const senderFrame = { routingId: 2 };
    let nativeDerives = 0;
    editor.open(projectPath, (await projects.openReadOnly(projectPath)).project);
    const before = editor.getSnapshot()!;
    const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      if (request.command.name === 'rehearsal' && request.command.action.kind === 'repair-derive') nativeDerives++;
      const result = executeDesktopAutomation(request, () => true);
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
      };
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    } };
    stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'test', userData: dir, appVersion: 'test',
      // Real AutosaveService hands out a fresh clone for each read.
      readLiveProjectSnapshot: root => root === projectPath ? { ...editor.getSnapshot()!,
        project: structuredClone(editor.getSnapshot()!.project), openInstanceId: editor.getProjectInstanceId()! } : null,
      getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
    const socket = await desktopAutomationSocket(path.join(dir, (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!));
    const { data } = await socket('query', { target: { kind: 'project' } });
    const call = (action: object) => socket('rehearsal', { session: data.session, action: { expectedRevision: data.revision, ...action } })
      .then(result => result.data);
    const start = await call({ kind: 'repair-start', scope });
    expect(start.status).toBe('repair-ready');
    const writeReal = commitPrimitives.writeDurableJsonFile;
    const intercept = vi.spyOn(commitPrimitives, 'writeDurableJsonFile').mockImplementation(async (value, options) => {
      await writeReal(value, options);
      if (options.targetPath.endsWith('.claim')) await writeFile(missing, bytes);
    });
    const request = { kind: 'repair-derive', setId: start.setId, attemptId: randomUUID(), attempt: { cause: 'restore-original-face' } };
    try {
      expect(await call(request)).toMatchObject({ status: 'repair-no-candidate', admission: 'not-dispatched',
        durableBudget: { consumed: 1, known: 1, limit: 3 } });
    } finally { intercept.mockRestore(); }
    expect(nativeDerives).toBe(0);
    expect(editor.getSnapshot()).toBe(before);
    await rm(missing);
    expect(await call(request)).toMatchObject({ status: 'repair-attempt-recorded', outcome: 'no-candidate', admission: 'not-dispatched',
      durableBudget: { consumed: 1, known: 1, limit: 3 } });
    expect(nativeDerives).toBe(0);
  } finally { stop?.(); editor.clear(); await rm(dir, { recursive: true, force: true }); }
});
