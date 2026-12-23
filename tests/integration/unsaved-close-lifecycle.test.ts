import {
  mkdtemp,
  readFile,
  readdir,
  rm,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AutosaveService,
  type AutosaveClock,
} from '../../src/main/services/AutosaveService';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { ProjectOperationCoordinator } from '../../src/main/services/ProjectOperationCoordinator';
import { ProjectService } from '../../src/main/services/ProjectService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import { RecoveryFileSystemService } from '../../src/main/services/RecoveryFileSystemService';
import type { NativeCloseSyncRequest } from '../../src/shared/native-close-sync';
import { UnsavedCloseController } from '../../src/main/services/UnsavedCloseController';
import type { AutosaveTrackRequest } from '../../src/shared/recovery-api';
import { UnsavedCloseGuard } from '../../src/main/windows/unsaved-close-guard';
import { RendererCloseSynchronizer } from '../../src/main/windows/renderer-close-synchronizer';
import { EditorShellSession } from '../../src/renderer/shell/EditorShell';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';

const temporaryDirectories: string[] = [];
const IDS = [
  'a1000000-0000-4000-8000-000000000001',
  'a1000000-0000-4000-8000-000000000002',
];
const inertClock: AutosaveClock = {
  setInterval: () =>
    1 as unknown as ReturnType<typeof setInterval>,
  clearInterval: () => undefined,
};
const synchronizeRenderer = async () => ({ ok: true as const });

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

async function projectRoot(): Promise<string> {
  const base = process.env.RUNNER_TEMP ?? os.tmpdir();
  const parent = await mkdtemp(path.join(base, 'panda-close-'));
  temporaryDirectories.push(parent);
  return path.join(parent, '关闭测试 中文 🐼.pandastage');
}

describe('unsaved close integration lifecycle', () => {
  it('opens dirty state, cancels once, then saves and closes', async () => {
    const root = await projectRoot();
    let idIndex = 0;
    const coordinator = new ProjectOperationCoordinator();
    const autosave = new AutosaveService({
      recoveryService: new RecoveryService(),
      coordinator,
      clock: inertClock,
    });
    const projects = new ProjectService({
      coordinator,
      createId: () => IDS[idIndex++]!,
      onProjectSaved: (_root, project, revision) => {
        autosave.markFormalSaved(root, project, revision!);
      },
    });
    console.time('unsaved-close: create');
    const created = await projects.create(root, { name: '关闭前' });
    console.timeEnd('unsaved-close: create');
    const dirtyProject = {
      ...created.project,
      name: '保存后退出',
    };
    autosave.track({
      projectRoot: root,
      project: created.project,
      dirty: false,
      revision: 0,
    });
    autosave.update({
      projectRoot: root,
      project: dirtyProject,
      dirty: true,
      revision: 1,
    });
    await autosave.tick(root);
    const recoveryDirectory = path.join(root, 'recovery');
    const beforeCancel = await readdir(recoveryDirectory);
    expect(beforeCancel.some(name => name.endsWith('.recovery.json'))).toBe(true);
    const choices = ['cancel', 'save'] as const;
    let choiceIndex = 0;
    const closeWindow = vi.fn();
    const controller = new UnsavedCloseController({
      getDirtyProject: () => autosave.getDirtyProjectSnapshot(),
      prompt: async () => choices[choiceIndex++]!,
      save: async (snapshot) => {
        await projects.save(
          snapshot.projectRoot,
          snapshot.project,
          snapshot.revision,
        );
      },
      discard: (snapshot) =>
        autosave.discard(snapshot.projectRoot, snapshot.project.id),
      reportSaveFailure: vi.fn(),
      reportDiscardFailure: vi.fn(),
    });
    const guard = new UnsavedCloseGuard({
      controller,
      synchronizeRenderer,
      closeWindow,
      quitApplication: vi.fn(),
    });

    console.time('unsaved-close: cancel+save close');
    guard.handleWindowClose({ preventDefault: vi.fn() });
    await guard.waitForIdle();
    expect(closeWindow).not.toHaveBeenCalled();
    expect(autosave.getDirtyProjectSnapshot()).not.toBeNull();
    expect(await readdir(recoveryDirectory)).toEqual(beforeCancel);

    guard.handleWindowClose({ preventDefault: vi.fn() });
    await guard.waitForIdle();
    console.timeEnd('unsaved-close: cancel+save close');
    expect(closeWindow).toHaveBeenCalledOnce();
    expect(autosave.getDirtyProjectSnapshot()).toBeNull();
    expect(
      JSON.parse(
        await readFile(path.join(root, 'project.json'), 'utf8'),
      ),
    ).toMatchObject({ name: '保存后退出' });
    expect((await readdir(root)).some(name => name.endsWith('.tmp'))).toBe(false);
    expect((await readdir(recoveryDirectory)).some(name => name.endsWith('.tmp'))).toBe(false);
    await autosave.stopAll();
  });

  it.each(['mirrored', 'renderer-only'] as const)('retains %s edits during a clean history wait, then saves the latest revision', async editLocation => {
    const root = await projectRoot();
    const coordinator = new ProjectOperationCoordinator();
    const autosave = new AutosaveService({recoveryService: new RecoveryService(), coordinator, clock: inertClock});
    const projects = new ProjectService({coordinator, createId: () => IDS[0]!,
      onProjectSaved: (_root, project, revision) => autosave.markFormalSaved(root, project, revision!)});
    const created = await projects.create(root, {name: '干净的项目'});
    const clean = {projectRoot: root, project: created.project, revision: 0, dirty: false, openInstanceId: 1};
    autosave.track(clean);
    const before = await readFile(path.join(root, 'project.json'));
    let releaseHistory!: () => void;
    const history = new Promise<void>(resolve => { releaseHistory = resolve; });
    const confirmHistoryBeforeExit = vi.fn(async () => history);
    const save = vi.fn(async (snapshot: AutosaveTrackRequest) => { await projects.save(snapshot.projectRoot, snapshot.project, snapshot.revision); });
    const prompt = vi.fn(async (): Promise<'save' | 'cancel'> => 'save').mockResolvedValueOnce('cancel');
    const controller = new UnsavedCloseController({getDirtyProject: () => autosave.getDirtyProjectSnapshot(),
      getCurrentProject: () => autosave.getSingleTrackedProjectSnapshot(), confirmHistoryBeforeExit, prompt, save,
      discard: vi.fn(), reportSaveFailure: vi.fn(), reportDiscardFailure: vi.fn()});
    const updated = {...clean, dirty: true, revision: 1, project: {...created.project, name: '等待期间编辑'}};
    const latest = {...updated, revision: 2, project: {...updated.project, name: '重新同步的最新编辑'}};
    const synchronize = vi.fn(async () => ({ok: true as const}));
    // The second native sync flushes a newer queued renderer revision.
    synchronize.mockImplementationOnce(synchronizeRenderer).mockImplementationOnce(async () => {
      autosave.update(latest);
      return {ok: true as const};
    });
    const closeWindow = vi.fn();
    const guard = new UnsavedCloseGuard({controller, synchronizeRenderer: synchronize, closeWindow, quitApplication: vi.fn()});
    guard.handleWindowClose({preventDefault: vi.fn()});
    await vi.waitFor(() => expect(confirmHistoryBeforeExit).toHaveBeenCalledOnce());
    if (editLocation === 'mirrored') autosave.update(updated);
    else expect(autosave.getDirtyProjectSnapshot()).toBeNull();
    // The renderer-only case has no tracked dirty signal until the final
    // native sync flushes the pending renderer snapshot into Main.
    releaseHistory();
    await guard.waitForIdle();
    expect(closeWindow).not.toHaveBeenCalled();
    expect(prompt).toHaveBeenCalledExactlyOnceWith(latest, 'close');
    expect(autosave.getDirtyProjectSnapshot()).toEqual(latest);
    expect(await readFile(path.join(root, 'project.json'))).toEqual(before);
    expect(save).not.toHaveBeenCalled();
    expect(synchronize).toHaveBeenCalledTimes(2);
    guard.handleWindowClose({preventDefault: vi.fn()});
    await guard.waitForIdle();
    expect(save).toHaveBeenCalledExactlyOnceWith(latest);
    expect(closeWindow).toHaveBeenCalledOnce();
    expect((await projects.openReadOnly(root)).project.name).toBe(latest.project.name);
    expect(autosave.getDirtyProjectSnapshot()).toBeNull();
    expect(confirmHistoryBeforeExit).toHaveBeenCalledOnce();
    await autosave.stopAll();
  });

  it.each([
    ['save', 'mirrored'], ['save', 'renderer-only'], ['discard', 'mirrored'], ['discard', 'renderer-only'],
    ['save', 'unchanged'], ['discard', 'unchanged'], ['save', 'cancel-undo'], ['save', 'undo-during-save'],
  ] as const)('rechecks %s close before approving a %s revision', async (choice, location) => {
    const root = await projectRoot();
    const coordinator = new ProjectOperationCoordinator();
    const autosave = new AutosaveService({ recoveryService: new RecoveryService(), coordinator, clock: inertClock });
    const projects = new ProjectService({ coordinator, createId: () => IDS[0]!,
      onProjectSaved: (_root, project, revision) => autosave.markFormalSaved(root, project, revision!) });
    const created = await projects.create(root, { name: '原正式项目' });
    const editor = new EditorProjectStore();
    editor.open(root, created.project);
    autosave.track({ ...editor.getSnapshot()!, openInstanceId: editor.getProjectInstanceId()! });
    const session = new EditorShellSession({
      store: editor,
      sessionApi: { open: vi.fn(), openRecent: vi.fn(), track: vi.fn(), stop: vi.fn(), detect: vi.fn(), confirmSwitch: vi.fn() },
      autosaveApi: { update: async request => { autosave.update(request); return { ok: true }; }, onError: vi.fn() },
      recoveryApi: { restore: vi.fn(), ignore: vi.fn() }, projectSaveApi: { save: vi.fn() },
      createController: () => ({
        getSnapshot: () => ({ trackedProjectRoot: root, recoveryCandidate: null }),
        switchProject: vi.fn(), switchRecentProject: vi.fn(), closeProject: vi.fn(),
        clearRecoveryCandidate: vi.fn(), dispose: vi.fn(),
      }),
    });
    editor.updateProject({ ...created.project, name: '第一版编辑' });
    const approved = editor.getSnapshot()!;
    await session.syncAutosave(approved);
    await autosave.tick(root);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const afterAction = vi.fn(async () => wait);
    const save = vi.fn(async (snapshot: AutosaveTrackRequest) => {
      await projects.save(snapshot.projectRoot, snapshot.project, snapshot.revision);
      await afterAction();
      return { proceed: location !== 'cancel-undo' || snapshot.revision !== approved.revision };
    });
    const discard = vi.fn(async (snapshot: AutosaveTrackRequest) => {
      const finish = await autosave.discard(snapshot.projectRoot, snapshot.project.id, { retainTracking: true });
      await afterAction();
      return finish;
    });
    const prompt = vi.fn<(snapshot: AutosaveTrackRequest) => Promise<'save' | 'discard' | 'cancel'>>().mockResolvedValue('save')
      .mockResolvedValueOnce(choice).mockResolvedValueOnce('cancel');
    const controller = new UnsavedCloseController({
      getDirtyProject: () => autosave.getDirtyProjectSnapshot(), getCurrentProject: () => autosave.getSingleTrackedProjectSnapshot(),
      prompt, save, discard, confirmHistoryBeforeExit: async () => true, reportSaveFailure: vi.fn(), reportDiscardFailure: vi.fn(),
    });
    // Exercise the production Main request/response chain and production Renderer
    // autosave flush, with only the Electron transport replaced by an in-process sender.
    const window = { isDestroyed: () => false, webContents: { id: 1, send: vi.fn() } };
    const send = vi.fn((_window, request: NativeCloseSyncRequest) => {
      if (request.saved) session.acknowledgeNativeSave(request.saved);
      void session.prepareForNativeClose(editor.getSnapshot).then(
        () => synchronizer.handleResponse(1, { requestId: request.requestId, ok: true }),
        error => synchronizer.handleResponse(1, { requestId: request.requestId, ok: false, error: String(error) }),
      );
    });
    const synchronizer = new RendererCloseSynchronizer({ getWindow: () => window, send });
    const closeWindow = vi.fn(), reportRendererSyncFailure = vi.fn();
    const guard = new UnsavedCloseGuard({ controller, synchronizeRenderer: (prior, saved) => synchronizer.synchronize(prior, saved),
      closeWindow, quitApplication: vi.fn(), reportRendererSyncFailure });
    guard.handleWindowClose({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(afterAction).toHaveBeenCalledOnce());
    if (location === 'cancel-undo' || location === 'undo-during-save') {
      if (location === 'cancel-undo') {
        release();
        await guard.waitForIdle();
        expect(closeWindow).not.toHaveBeenCalled();
        expect(editor.getSnapshot()?.dirty).toBe(false);
      }
      expect(editor.undo()).toBe(true);
      await session.syncAutosave(editor.getSnapshot());
      if (location === 'cancel-undo') guard.handleWindowClose({ preventDefault: vi.fn() });
      else release();
      await guard.waitForIdle();
      expect(reportRendererSyncFailure).not.toHaveBeenCalled();
      expect(closeWindow).not.toHaveBeenCalled();
      expect(editor.getSnapshot()).toMatchObject({ dirty: true, project: created.project });
      expect(prompt).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 2, dirty: true }), 'close');
      expect((await projects.openReadOnly(root)).project.name).toBe(approved.project.name);
      guard.handleWindowClose({ preventDefault: vi.fn() });
      await guard.waitForIdle();
      expect(closeWindow).toHaveBeenCalledOnce();
      expect((await projects.openReadOnly(root)).project.name).toBe(created.project.name);
      await autosave.stopAll();
      synchronizer.dispose();
      return;
    }
    if (location === 'unchanged') {
      release();
      await guard.waitForIdle();
      expect(reportRendererSyncFailure).not.toHaveBeenCalled();
      expect(closeWindow).toHaveBeenCalledOnce();
      expect(prompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision: approved.revision }), 'close');
      expect(autosave.getDirtyProjectSnapshot()).toBeNull();
      if (choice === 'discard') expect(autosave.trackedProjectCount()).toBe(0);
      expect((await projects.openReadOnly(root)).project.name).toBe(choice === 'save' ? approved.project.name : created.project.name);
      await autosave.stopAll();
      synchronizer.dispose();
      return;
    }
    editor.updateProject({ ...approved.project, name: '新的未保存版本' });
    const latest = editor.getSnapshot()!;
    if (location === 'mirrored') await session.syncAutosave(latest);
    else expect(autosave.getDirtyProjectSnapshot()?.revision).not.toBe(latest.revision);
    release();
    await guard.waitForIdle();
    expect(reportRendererSyncFailure).not.toHaveBeenCalled();
    expect(closeWindow).not.toHaveBeenCalled();
    expect(prompt.mock.calls.map(([snapshot]) => snapshot.revision)).toEqual([approved.revision, latest.revision]);
    expect(autosave.getDirtyProjectSnapshot()).toMatchObject({ revision: latest.revision, project: latest.project });
    expect((await projects.openReadOnly(root)).project.name).toBe(choice === 'save' ? approved.project.name : created.project.name);
    const syncRequests = send.mock.calls.map(([, request]) => request);
    expect(syncRequests.length).toBeGreaterThanOrEqual(2);
    expect(syncRequests[1]?.recheckOf).toBe(syncRequests[0]?.requestId);
    // After cancellation the editor can recover the new revision, and a later
    // explicit close saves exactly it instead of treating the prior choice as permission.
    await autosave.tick(root);
    expect((await readdir(path.join(root, 'recovery'))).some(name => name.endsWith('.recovery.json'))).toBe(true);
    guard.handleWindowClose({ preventDefault: vi.fn() });
    await guard.waitForIdle();
    expect(closeWindow).toHaveBeenCalledOnce();
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ revision: latest.revision, project: latest.project }));
    expect((await projects.openReadOnly(root)).project.name).toBe(latest.project.name);
    await autosave.stopAll();
    synchronizer.dispose();
  });

  it('keeps the window and formal file unchanged when save before close fails', async () => {
    const root = await projectRoot();
    let idIndex = 0;
    const creator = new ProjectService({
      createId: () => IDS[idIndex++]!,
    });
    const created = await creator.create(root, { name: '原正式项目' });
    const before = await readFile(path.join(root, 'project.json'), 'utf8');
    const injected = Object.assign(new Error('Injected close save fault.'), {
      code: 'EIO',
    });
    const failingProjects = new ProjectService({
      fileSystem: new ProjectFileSystemService({
        beforeTemporaryWrite: () => {
          throw injected;
        },
      }),
    });
    const dirtySnapshot = {
      projectRoot: root,
      project: { ...created.project, name: '不得错误关闭' },
      dirty: true,
      revision: 1,
    };
    const reportSaveFailure = vi.fn();
    const closeWindow = vi.fn();
    const controller = new UnsavedCloseController({
      getDirtyProject: () => dirtySnapshot,
      prompt: async () => 'save',
      save: async (snapshot) => {
        await failingProjects.save(
          snapshot.projectRoot,
          snapshot.project,
          snapshot.revision,
        );
      },
      discard: vi.fn(),
      reportSaveFailure,
      reportDiscardFailure: vi.fn(),
    });
    const guard = new UnsavedCloseGuard({
      controller,
      synchronizeRenderer,
      closeWindow,
      quitApplication: vi.fn(),
    });

    guard.handleWindowClose({ preventDefault: vi.fn() });
    await guard.waitForIdle();

    expect(closeWindow).not.toHaveBeenCalled();
    expect(reportSaveFailure).toHaveBeenCalledWith(
      dirtySnapshot,
      expect.objectContaining({ code: 'SAVE_FAILED' }),
      'close',
    );
    expect(await readFile(path.join(root, 'project.json'), 'utf8')).toBe(
      before,
    );
  });

  it('clears existing recovery before allowing discard close without changing formal bytes', async () => {
    const root = await projectRoot();
    const projects = new ProjectService({ createId: () => IDS[0]! });
    const created = await projects.create(root, { name: 'Formal' });
    const before = await readFile(path.join(root, 'project.json'), 'utf8');
    const recovery = new RecoveryService({
      nowMs: () => 4_102_444_800_000,
    });
    const autosave = new AutosaveService({
      recoveryService: recovery,
      clock: inertClock,
    });
    autosave.track({
      projectRoot: root,
      project: { ...created.project, name: 'Dirty' },
      dirty: true,
      revision: 1,
    });
    await autosave.tick(root);
    const controller = new UnsavedCloseController({
      getDirtyProject: () => autosave.getDirtyProjectSnapshot(),
      prompt: async () => 'discard',
      save: vi.fn(),
      discard: (snapshot) =>
        autosave.discard(snapshot.projectRoot, snapshot.project.id),
      reportSaveFailure: vi.fn(),
      reportDiscardFailure: vi.fn(),
    });

    await expect(controller.requestClose()).resolves.toBe('allow-close');
    expect(await readFile(path.join(root, 'project.json'), 'utf8')).toBe(
      before,
    );
    expect(await readdir(path.join(root, 'recovery'))).toEqual([]);
    await expect(
      recovery.detectLatest(root, created.project),
    ).resolves.toBeNull();
    expect(autosave.trackedProjectCount()).toBe(0);
    await autosave.tick(root);
    expect(await readdir(path.join(root, 'recovery'))).toEqual([]);
  });

  it('waits for an in-flight autosave, then removes its recovery before discard close', async () => {
    const root = await projectRoot();
    const projects = new ProjectService({ createId: () => IDS[0]! });
    const created = await projects.create(root, { name: 'Formal' });
    let releaseWrite!: () => void;
    let markWriteEntered!: () => void;
    const writeEntered = new Promise<void>((resolve) => {
      markWriteEntered = resolve;
    });
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const recovery = new RecoveryService({
      nowMs: () => 4_102_444_800_000,
      fileSystem: new RecoveryFileSystemService({
        afterTemporarySync: async () => {
          markWriteEntered();
          await writeGate;
        },
      }),
    });
    const autosave = new AutosaveService({
      recoveryService: recovery,
      clock: inertClock,
    });
    autosave.track({
      projectRoot: root,
      project: { ...created.project, name: 'Dirty' },
      dirty: true,
      revision: 1,
    });
    const tick = autosave.tick(root);
    await writeEntered;
    const controller = new UnsavedCloseController({
      getDirtyProject: () => autosave.getDirtyProjectSnapshot(),
      prompt: async () => 'discard',
      save: vi.fn(),
      discard: (snapshot) =>
        autosave.discard(snapshot.projectRoot, snapshot.project.id),
      reportSaveFailure: vi.fn(),
      reportDiscardFailure: vi.fn(),
    });
    let settled = false;
    const close = controller.requestClose().finally(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    releaseWrite();

    await tick;
    await expect(close).resolves.toBe('allow-close');
    expect(await readdir(path.join(root, 'recovery'))).toEqual([]);
  });

  it('keeps the window open when discard cleanup deletion fails', async () => {
    const root = await projectRoot();
    const projects = new ProjectService({ createId: () => IDS[0]! });
    const created = await projects.create(root, { name: 'Formal' });
    const before = await readFile(path.join(root, 'project.json'), 'utf8');
    const recovery = new RecoveryService({
      nowMs: () => 4_102_444_800_000,
      fileSystem: new RecoveryFileSystemService({
        beforeRemoveFile: () => {
          throw Object.assign(new Error('Injected deletion failure.'), {
            code: 'EACCES',
          });
        },
      }),
    });
    const autosave = new AutosaveService({
      recoveryService: recovery,
      clock: inertClock,
    });
    autosave.track({
      projectRoot: root,
      project: { ...created.project, name: 'Dirty' },
      dirty: true,
      revision: 1,
    });
    await autosave.tick(root);
    const reportDiscardFailure = vi.fn();
    const closeWindow = vi.fn();
    const controller = new UnsavedCloseController({
      getDirtyProject: () => autosave.getDirtyProjectSnapshot(),
      prompt: async () => 'discard',
      save: vi.fn(),
      discard: (snapshot) =>
        autosave.discard(snapshot.projectRoot, snapshot.project.id),
      reportSaveFailure: vi.fn(),
      reportDiscardFailure,
    });
    const guard = new UnsavedCloseGuard({
      controller,
      synchronizeRenderer,
      closeWindow,
      quitApplication: vi.fn(),
    });

    guard.handleWindowClose({ preventDefault: vi.fn() });
    await guard.waitForIdle();

    expect(closeWindow).not.toHaveBeenCalled();
    expect(reportDiscardFailure).toHaveBeenCalledOnce();
    expect(autosave.getDirtyProjectSnapshot()).not.toBeNull();
    expect(await readFile(path.join(root, 'project.json'), 'utf8')).toBe(
      before,
    );
  });
});
