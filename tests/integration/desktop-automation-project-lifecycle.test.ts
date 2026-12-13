import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { ProjectService } from '../../src/main/services/ProjectService';
import { ProjectSessionController } from '../../src/renderer/features/recovery/ProjectSessionController';
import { executeDesktopProjectLifecycle, type DesktopProjectLifecycle } from '../../src/renderer/shell/desktopAutomationLifecycle';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema, type DesktopAutomationRendererRequest } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';

const exec = promisify(execFile);

function projectLifecycleFixture() {
  const service = new ProjectService();
  const store = editorProjectStore;
  const save = vi.fn(service.save.bind(service));
  const controller = new ProjectSessionController({
    open: async (root) => ({ ok: true, value: await service.open(root) }),
    openRecent: async () => { throw new Error('Unexpected recent action'); },
    track: async () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    detect: async () => ({ ok: true, candidate: null }),
    confirmSwitch: async ({ choice, projectRoot, project, revision }) => {
      if (choice !== 'save') throw new Error('Expected explicit save');
      await save(projectRoot, project, revision);
      return { outcome: 'saved' };
    },
  }, store);
  const actions: DesktopProjectLifecycle = {
    create: async (parentDirectory, projectName) => {
      const doc = await service.createAt(parentDirectory, projectName, { name: projectName });
      return { ok: true, projectRoot: doc.projectRoot };
    },
    open: async (root, choice, check) => {
      await controller.switchProject(root, { check, ...(choice === 'cancel' ? {} : { choice }) });
      return true;
    },
    close: async (_choice, check) => {
      await controller.closeProject(check);
      return true;
    },
  };
  return { service, store, save, controller, actions };
}

function handleLifecycle(
  request: DesktopAutomationRendererRequest,
  actions: DesktopProjectLifecycle,
  stillAllowed = () => true,
) {
  const { command } = request;
  if (command.name !== 'project.create' && command.name !== 'project.open' && command.name !== 'project.close') throw new Error();
  return executeDesktopProjectLifecycle(request, command, actions, () => true, stillAllowed);
}

it('creates and switches real project directories through the shared session guard', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'Panda Animator 项目 '));
  const sessionId = randomUUID();
  const { service, store, save, controller, actions } = projectLifecycleFixture();
  const send = (wire: Record<string, unknown>) => handleLifecycle(
    DesktopAutomationRendererRequestSchema.parse({ requestId: randomUUID(), sessionId,
      appVersion: '0.1.0', deadlineMs: Date.now() + 3000, command: { sessionId, ...wire } }),
    actions,
  );
  const expected = () => {
    const current = store.getSnapshot()!;
    return { projectId: current.project.id, instanceId: store.getProjectInstanceId(), revision: current.revision };
  };
  try {
    const created = await send({ name: 'project.create', expected: null, parentDirectory: directory, projectName: '开场 第一幕' });
    if (!created.ok) throw new Error(created.message);
    const first = store.getSnapshot()!.projectRoot;
    expect(created.data).toMatchObject({ changed: true, createdRoot: first, project: { root: first } });
    store.editProjectWithResult(project => ({ project: { ...project, name: '画完的第一幕' }, value: null }), '改名');
    const dirtyIdentity = expected();
    const next = await service.createAt(directory, '第二幕', { name: '第二幕' });
    await expect(send({ name: 'project.open', expected: dirtyIdentity, projectRoot: next.projectRoot }))
      .resolves.toMatchObject({ ok: false, code: 'UNSAVED_CHANGES' });
    expect(store.getSnapshot()?.projectRoot).toBe(first);
    await expect(send({ name: 'project.open', expected: dirtyIdentity, projectRoot: next.projectRoot, onDirty: 'save' }))
      .resolves.toMatchObject({ ok: true, data: { changed: true } });
    expect(save).toHaveBeenCalledTimes(1);
    expect((await service.open(first)).project.name).toBe('画完的第一幕');
    expect(store.getSnapshot()?.project.id).toBe(next.project.id);
    await expect(send({ name: 'project.close', expected: dirtyIdentity })).resolves.toMatchObject({ ok: false, code: 'STALE_SESSION' });
    await expect(send({ name: 'project.close', expected: expected() })).resolves.toMatchObject({ ok: true, data: { project: null } });
    expect(store.getSnapshot()).toBeNull();
  } finally {
    await controller.dispose();
    store.clear();
    await rm(directory, { recursive: true, force: true });
  }
});

it('returns the actual persisted path with a failing CLI exit when a post-create guard prevents opening', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'Panda Animator 项目 '));
  const { service, store, controller, actions } = projectLifecycleFixture();
  const cli = path.resolve('scripts/panda-live.cjs');
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 9 };
  let stillAllowed = true;
  const create = vi.fn<DesktopProjectLifecycle['create']>(async (...args) => {
    const created = await actions.create(...args);
    stillAllowed = false; // Pause is observed after the real file transaction finishes.
    return created;
  });
  const open = vi.fn(actions.open);
  const sender = { id: 11, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (channel: string, raw: unknown) => {
      expect(channel).toBe(IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST);
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      void handleLifecycle(request, { ...actions, create, open }, () => stillAllowed).then(result => {
        ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
      });
    },
  };
  let stop: (() => void) | undefined;
  try {
    stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: directory, cliFile: cli,
      appVersion: '0.1.0', getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
    const descriptor = (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!;
    const sessionId = descriptor.slice('desktop-automation-'.length, -'.json'.length);
    const invoke = (command: string, params: Record<string, unknown>) => exec(process.execPath,
      [cli, '--session-file', path.join(directory, descriptor), command, JSON.stringify({ sessionId, expected: null, ...params })]);
    const failureResponse = (command: string, params: Record<string, unknown>) => invoke(command, params).then(
      () => { throw new Error('Expected CLI failure'); },
      (error: { code: number; stdout: string }) => {
        expect(error.code).toBe(1);
        return JSON.parse(error.stdout) as unknown;
      },
    );
    const projectName = 'Created but not opened';
    const params = { parentDirectory: directory, projectName };
    const response = await failureResponse('project.create', params);
    const created = await create.mock.results[0]!.value;
    if (!created.ok) throw new Error(created.message);
    expect(response).toMatchObject({ ok: false, code: 'COMMAND_FAILED',
      partial: { kind: 'project.create', created: true, opened: false, createdRoot: created.projectRoot } });
    expect((await service.open(created.projectRoot)).project.name).toBe(projectName);
    expect(open).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toBeNull();
    const duplicate = await failureResponse('project.create', params);
    expect(duplicate).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(duplicate).not.toHaveProperty('partial');

    stillAllowed = true;
    const result = await invoke('project.open', { projectRoot: created.projectRoot });
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, data: { project: { root: created.projectRoot } } });
    expect(store.getSnapshot()?.projectRoot).toBe(created.projectRoot);
  } finally {
    stop?.();
    await controller.dispose();
    store.clear();
    await rm(directory, { recursive: true, force: true });
  }
});
