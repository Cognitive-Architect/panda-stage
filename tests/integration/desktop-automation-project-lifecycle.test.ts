import { createEpisodeEditorCommands } from '../../src/main/ipc/desktop-automation-worker';
import { AutosaveService } from '../../src/main/services/AutosaveService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import type { EpisodeProductionService } from '../../src/main/services/EpisodeProductionService';
import { migrateProject } from '../../src/domain';
import example from '../../demo-project/project-v1.example.json';
import { execFile, spawn } from 'node:child_process';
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
import { saveCurrentProject } from '../../src/renderer/features/recovery/saveCurrentProject';
import { ProjectSessionController } from '../../src/renderer/features/recovery/ProjectSessionController';
import { executeDesktopProjectLifecycle, type DesktopProjectLifecycle } from '../../src/renderer/shell/desktopAutomationLifecycle';
import { EditorProjectStore, editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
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
    save: () => saveCurrentProject({ save: async request => ({ ok: true,
      value: await service.save(request.projectRoot, request.project, request.revision) }) }, store),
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
  if (command.name !== 'project.create' && command.name !== 'project.open' && command.name !== 'project.close' && command.name !== 'project.save') throw new Error();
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
  let openBudgetMs = 0;
  let active = true;
  const ensureEpisodeSession = vi.fn(async () => { active = true; });
  const open = vi.fn(actions.open);
  const sender = { id: 11, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (channel: string, raw: unknown) => {
      expect(channel).toBe(IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST);
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      if (request.command.name === 'project.open') openBudgetMs = request.deadlineMs - Date.now();
      void handleLifecycle(request, { ...actions, create, open }, () => stillAllowed).then(result => {
        ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
      });
    },
  };
  let stop: (() => void) | undefined;
  try {
    stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: directory, cliFile: cli,
      appVersion: '0.1.0', ensureEpisodeSession,
      getWindow: () => active ? ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow : null });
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
    active = false; // Worker has a saved copy, but no active editor.
    expect(await failureResponse('project.open', { sessionId: randomUUID(), projectRoot: created.projectRoot }))
      .toMatchObject({ ok: false, code: 'STALE_SESSION' });
    expect(ensureEpisodeSession).not.toHaveBeenCalled();
    const result = await invoke('project.open', { projectRoot: created.projectRoot });
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, data: { project: { root: created.projectRoot } } });
    expect(store.getSnapshot()?.projectRoot).toBe(created.projectRoot);
    expect(ensureEpisodeSession).toHaveBeenCalledOnce();
    store.editProjectWithResult(project => ({ project: { ...project, name: '导演手调' }, value: null }), '改名');
    expect(await failureResponse('project.open', { projectRoot: created.projectRoot }))
      .toMatchObject({ ok: false, code: 'STALE_SESSION' });
    expect(ensureEpisodeSession).toHaveBeenCalledOnce();
    expect(store.getSnapshot()?.project.name).toBe('导演手调');
    // Large editable Graphic shots with reusable templates can spend more than
    // the standard 20s just opening. Check the envelope without sleeping.
    expect(openBudgetMs).toBeGreaterThan(20_000);
  } finally {
    stop?.();
    await controller.dispose();
    store.clear();
    await rm(directory, { recursive: true, force: true });
  }
});

it('saves a guarded checkpoint without closing and treats a repeat on a clean Project as no-op', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-cli-checkpoint-'));
  const { service, store, controller, actions } = projectLifecycleFixture();
  const sessionId = randomUUID();
  try {
    const document = await service.createAt(directory, '检查点', { name: '检查点' });
    await controller.switchProject(document.projectRoot);
    store.editProjectWithResult(project => ({ project: { ...project, name: '已修改' }, value: null }), '改名');
    const instanceId = store.getProjectInstanceId();
    const revision = store.getSnapshot()!.revision;
    const history = store.history.getSnapshot();
    const run = (expectedRevision: number) => handleLifecycle(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 4000,
      command: { name: 'project.save', sessionId, expected: { projectId: document.project.id, instanceId, revision: expectedRevision } },
    }), actions);
    await expect(run(revision - 1)).resolves.toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    await expect(run(revision)).resolves.toMatchObject({ ok: true, data: { status: 'saved', editorSynced: true, savedRevision: revision, dirty: false } });
    expect(store.getProjectInstanceId()).toBe(instanceId);
    expect(store.history.getSnapshot()).toBe(history);
    expect((await service.open(document.projectRoot)).project.name).toBe('已修改');
    await expect(run(revision)).resolves.toMatchObject({ ok: true, data: { status: 'clean', changed: false, revision } });
  } finally {
    await controller.dispose();
    store.clear();
    await rm(directory, { recursive: true, force: true });
  }
});

it('edits, replays, saves and reopens a dialogue without an editor, then hands off one dirty Main session', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-worker-dialogue-'));
  const recovery = new RecoveryService();
  const autosave = new AutosaveService({ recoveryService: recovery });
  const projects = new ProjectService({
    borrowTrackedProjectForSave: request => autosave.borrowTrackedProjectForSave(request),
    borrowSaveOwner: root => autosave.borrowSaveOwner(root),
    getTrackedUpdateToken: proof => autosave.getSavedUpdateToken(proof),
    getCurrentProjectSnapshot: root => autosave.borrowValidatedSnapshot(root),
    onProjectSaved: (root, project, revision, context) => {
      if (revision !== undefined) autosave.markFormalSaved(root, project, revision, context?.owner);
    },
  });
  const created = await projects.createAt(directory, '后台', { name: '后台' });
  const root = created.projectRoot;
  const project = { ...migrateProject(example), id: created.project.id, createdAt: created.project.createdAt };
  await projects.save(root, project);
  const cli = path.resolve('scripts/panda-live.cjs');
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const ensureEpisodeSession = vi.fn();
  const takeover = new EditorProjectStore();
  const openEpisodeEditor = vi.fn(async () => {
    const draft = autosave.reconnectEditor()!;
    takeover.reconnect(draft);
    autosave.reconnectEditor(draft.updateToken);
  });
  const stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: directory, cliFile: cli,
    appVersion: 'test', getWindow: () => null, ensureEpisodeSession, openEpisodeEditor,
    episodeEditor: createEpisodeEditorCommands({ projects, autosave, recovery, available: () => true }),
    episodeProduction: {} as EpisodeProductionService });
  try {
    const descriptor = (await readdir(directory)).find(name => name.startsWith('desktop-automation-'))!;
    const sessionId = descriptor.slice('desktop-automation-'.length, -'.json'.length);
    const run = async (name: string, params: object) => JSON.parse((await exec(process.execPath,
      [cli, '--session-file', path.join(directory, descriptor), name, JSON.stringify(params)])).stdout);
    const open = () => run('project.open', { sessionId, expected: null, projectRoot: root, background: true });
    const first = (await open()).data.project;
    const session = { projectId: first.id, instanceId: first.instanceId, sessionId };
    const shot = project.shots[0]!;
    const edit = { shotId: shot.id, dialogueId: shot.dialogues[0]!.id, text: '后台初稿', session, expectedRevision: 0 };
    expect(await run('dialogue.update', edit)).toMatchObject({ data: { changed: true, revision: 1, dirty: true } });
    expect(await run('undo', { session, expectedRevision: 1 })).toMatchObject({ data: { revision: 2, dirty: false } });
    expect(await run('redo', { session, expectedRevision: 2 })).toMatchObject({ data: { revision: 3, dirty: true } });
    const expected = { projectId: first.id, instanceId: first.instanceId, revision: 3 };
    expect(await run('project.save', { sessionId, expected })).toMatchObject({ data: { savedRevision: 3, editorSynced: true } });
    await run('project.close', { sessionId, expected });
    const second = (await open()).data.project;
    expect(second.instanceId).not.toBe(first.instanceId);
    await expect(run('dialogue.update', edit)).rejects.toMatchObject({ stdout: expect.stringContaining('STALE_SESSION') });
    expect(autosave.borrowValidatedSnapshot(root)?.project.shots[0]!.dialogues[0]!.text).toBe('后台初稿');
    const child = spawn(process.execPath, [cli, '--session-file', path.join(directory, descriptor), 'mcp']);
    let output = '';
    child.stdout.on('data', data => { output += data; });
    const done = new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve() : reject(Error('MCP worker failed')));
    });
    child.stdin.end([
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/call', params: { name: 'dialogue.update', arguments: {
        ...edit, session: { ...session, instanceId: second.instanceId }, text: '接手稿',
      } } },
    ].map(row => JSON.stringify({ jsonrpc: '2.0', ...row })).join('\n') + '\n');
    await done;
    expect(JSON.parse(output.trim().split('\n').at(-1)!)).toMatchObject({ id: 2, result: { isError: false } });
    expect(await run('query', { target: { kind: 'project' } })).toMatchObject({ data: { revision: 1, dirty: true } });
    expect(ensureEpisodeSession).not.toHaveBeenCalled();
    expect(openEpisodeEditor).not.toHaveBeenCalled();
    await run('episode.produce', { sessionId, operationId: randomUUID(), action: { kind: 'openEditor' } });
    expect(openEpisodeEditor).toHaveBeenCalledOnce();
    expect(takeover.getSnapshot()?.project.shots[0]!.dialogues[0]!.text).toBe('接手稿');
    expect(takeover.undo()).toBe(true);
    expect(takeover.getSnapshot()?.project.shots[0]!.dialogues[0]!.text).toBe('后台初稿');
  } finally {
    stop();
    takeover.clear();
    await autosave.stop(root);
    await rm(directory, { recursive: true, force: true });
  }
});
