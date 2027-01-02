import { describe, expect, it, vi } from 'vitest';
import {
  EditorShellSession,
  getEditorShellState,
} from '../../src/renderer/shell/EditorShell';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { migrateProject } from '../../src/domain';
import type { RecoveryAcknowledgeResponse } from '../../src/shared/recovery-api';
import exampleProject from '../../demo-project/project-v1.example.json';

function createHarness() {
  const store = new EditorProjectStore();
  const controller = {
    getSnapshot: vi.fn(() => ({
      trackedProjectRoot: store.getSnapshot()?.projectRoot ?? null,
      recoveryCandidate: null,
    })),
    switchProject: vi.fn(async () => ({
      trackedProjectRoot: 'D:\\projects\\shell.pandastage',
      recoveryCandidate: null,
    })),
    switchRecentProject: vi.fn(async () => ({
      trackedProjectRoot: 'D:\\projects\\shell.pandastage',
      recoveryCandidate: null,
    })),
    closeProject: vi.fn(async () => {
      store.clear();
      return {
        trackedProjectRoot: null,
        recoveryCandidate: null,
      };
    }),
    clearRecoveryCandidate: vi.fn(() => ({
      trackedProjectRoot: 'D:\\projects\\shell.pandastage',
      recoveryCandidate: null,
    })),
    dispose: vi.fn(async () => undefined),
  };
  const createController = vi.fn(() => controller);
  const update = vi.fn(
    async (): Promise<RecoveryAcknowledgeResponse> => ({ ok: true }),
  );
  const unsubscribes: ReturnType<typeof vi.fn>[] = [];
  let activeSubscriptions = 0;
  let maximumActiveSubscriptions = 0;
  const onError = vi.fn(() => {
    activeSubscriptions += 1;
    maximumActiveSubscriptions = Math.max(
      maximumActiveSubscriptions,
      activeSubscriptions,
    );
    let active = true;
    const unsubscribe = vi.fn(() => {
      if (!active) return;
      active = false;
      activeSubscriptions -= 1;
    });
    unsubscribes.push(unsubscribe);
    return unsubscribe;
  });
  const session = new EditorShellSession({
    store,
    sessionApi: {
      open: vi.fn(),
      openRecent: vi.fn(),
      track: vi.fn(),
      stop: vi.fn(),
      detect: vi.fn(),
      confirmSwitch: vi.fn(),
    },
    autosaveApi: { update, onError },
    recoveryApi: {
      restore: vi.fn(),
      ignore: vi.fn(),
    },
    projectSaveApi: {
      save: vi.fn(),
    },
    createController,
  });
  return {
    store,
    session,
    controller,
    createController,
    update,
    onError,
    unsubscribes,
    getActiveSubscriptions: () => activeSubscriptions,
    getMaximumActiveSubscriptions: () => maximumActiveSubscriptions,
  };
}

describe('EditorShell ProjectSessionController ownership', () => {
  it('persists trial Undo even after the final shot was removed and the editor has no return address', async () => {
    const { session, controller, store, update } = createHarness();
    const project = migrateProject(exampleProject);
    store.open('trial.pandastage', project);
    controller.getSnapshot.mockReturnValue(Object.assign({
      trackedProjectRoot: 'trial.pandastage', recoveryCandidate: null,
    }, { upgradeSourceVersion: 'a'.repeat(64) }));
    store.editProject(current => ({ ...current, shots: [] }), 'Delete shots');
    await session.syncAutosave(store.getSnapshot());
    const context = (update.mock.calls[0] as unknown as [{ editingContext: { shotId: string | null; trialHistory: string } }])[0].editingContext;
    expect(context.shotId).toBeNull();
    const recovered = new EditorProjectStore();
    recovered.open('trial.pandastage', project);
    recovered.restore(store.getSnapshot()!.project, context.trialHistory);
    expect(recovered.undo()).toBe(true);
    expect(recovered.getSnapshot()?.project.shots).toEqual(project.shots);
  });

  it('protects the latest revision before conflict reopen and refuses edits during copy', async () => {
    const { session, store } = createHarness();
    const project = migrateProject(exampleProject);
    store.open('D:/projects/a.pandastage', project);
    store.editProject(current => ({ ...current, name: '新修改' }));
    const captured = store.getSnapshot()!;
    const instance = store.getProjectInstanceId()!;
    const projectRoot = 'D:/projects/copy.pandastage';
    const value = { projectRoot, project: { ...captured.project, id: crypto.randomUUID(), name: '副本' } };
    const copy = vi.fn().mockResolvedValue({ ok: true, value });
    const saved = await session.protectBeforeReopen(captured, instance, copy);
    expect(saved).toBe(value);
    // A failed reopen leaves the exact snapshot in memory, not a durable copy guarantee.
    const read = vi.fn().mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, document: { projectRoot, project: { ...value.project, name: '外改' } } })
      .mockResolvedValueOnce({ ok: true, document: structuredClone(value) });
    await expect(session.verifyProtectedCopy(saved, read)).resolves.toBe(false);
    expect(read).toHaveBeenCalledWith({ projectRoot, expectedProjectId: value.project.id, mode: 'verify-copy' });
    await expect(session.verifyProtectedCopy(saved, read)).resolves.toBe(false);
    expect(store.getSnapshot()).toBe(captured);
    await expect(session.verifyProtectedCopy(saved, read)).resolves.toBe(true);
    expect(copy).toHaveBeenCalledWith(expect.objectContaining({
      project: captured.project, revision: captured.revision, parentDirectory: 'D:/projects/', openInstanceId: instance,
    }));
    expect(store.getSnapshot()).toBe(captured);
    copy.mockImplementationOnce(() => {
      store.editProject(current => ({ ...current, name: '迟到修改' }));
      return Promise.resolve({ ok: true, value: { projectRoot } });
    });
    await expect(session.protectBeforeReopen(captured, instance, copy)).rejects.toThrow('未重开');
    expect(store.getSnapshot()).toMatchObject({ dirty: true, project: { name: '迟到修改' } });
  });

  it('synchronizes edits skipped while a cancelled switch unwinds', async () => {
    const { session, controller, store, update } = createHarness();
    const project = migrateProject(exampleProject);
    store.open('a.pandastage', project);
    controller.switchProject.mockImplementationOnce(async () => {
      store.updateProject({ ...project, name: 'During switch' });
      await session.syncAutosave(store.getSnapshot());
      expect(update).not.toHaveBeenCalled();
      throw new Error('Cancelled switch');
    });
    await expect(session.switchProject('b.pandastage')).rejects.toThrow('Cancelled switch');
    expect(update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      revision: 1, dirty: true, project: expect.objectContaining({ name: 'During switch' }),
    }));
  });

  it('constructs one controller across rerenders and store state changes', () => {
    const harness = createHarness();

    harness.session.getSnapshot();
    harness.session.getSnapshot();
    expect(getEditorShellState(harness.store.getSnapshot())).toBe(
      'no-project',
    );
    harness.store.open(
      'D:\\projects\\shell.pandastage',
      migrateProject(exampleProject),
    );
    expect(getEditorShellState(harness.store.getSnapshot())).toBe('editor');

    expect(harness.createController).toHaveBeenCalledTimes(1);
  });

  it('ignores late recovery write errors from the previously open project', () => {
    const { session, store, onError } = createHarness();
    const notify = vi.fn();
    store.open('D:/previous.pandastage', migrateProject(exampleProject));
    session.activateAutosaveErrors(notify);
    const [deliver] = onError.mock.calls[0] as unknown as [(error: import('../../src/shared/recovery-api').RecoveryError) => void];
    store.open('D:/current.pandastage', migrateProject(exampleProject));
    const failure = { code: 'RECOVERY_WRITE_FAILED' as const, message: 'disk full' };
    deliver({ ...failure, projectRoot: 'D:/previous.pandastage' });
    expect(notify).not.toHaveBeenCalled();
    deliver({ ...failure, projectRoot: 'D:/current.pandastage' });
    expect(notify).toHaveBeenCalledOnce();
    session.deactivateAutosaveErrors();
  });

  it('deduplicates autosave snapshots, waits for shared acknowledgement, and owns one onError source', async () => {
    const harness = createHarness();
    harness.store.open(
      'D:\\projects\\shell.pandastage',
      migrateProject(exampleProject),
    );
    const snapshot = harness.store.getSnapshot();

    harness.session.activateAutosaveErrors(vi.fn());
    harness.session.activateAutosaveErrors(vi.fn());
    let complete!: (response: { ok: true }) => void;
    harness.update.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const queued = harness.session.syncAutosave(snapshot);
    const observe = vi.fn();
    const duplicate = harness.session.syncAutosave(snapshot).then(observe);
    await Promise.resolve();
    await Promise.resolve();
    expect(observe).not.toHaveBeenCalled();
    complete({ ok: true });
    await expect(queued).resolves.toEqual({ ok: true });
    await duplicate;
    await expect(harness.session.syncAutosave(snapshot)).resolves.toBeNull();

    expect(harness.onError).toHaveBeenCalledTimes(1);
    expect(harness.update).toHaveBeenCalledTimes(1);
    expect(harness.update).toHaveBeenCalledWith(expect.objectContaining({
      openInstanceId: harness.store.getProjectInstanceId(),
    }));
  });

  it('flushes a pending autosave before switching projects', async () => {
    const harness = createHarness();
    harness.store.open(
      'D:\\projects\\shell.pandastage',
      migrateProject(exampleProject),
    );

    let release!: (response: { ok: true }) => void;
    const pendingUpdate = new Promise<{ ok: true }>((resolve) => {
      release = resolve;
    });
    harness.update.mockImplementationOnce(() => pendingUpdate);

    const snapshot = harness.store.getSnapshot();
    const updatePromise = harness.session.syncAutosave(snapshot);
    const switchPromise = harness.session.switchProject(
      'D:\\projects\\next.pandastage',
    );

    await Promise.resolve();
    expect(harness.controller.switchProject).not.toHaveBeenCalled();

    release({ ok: true });
    await expect(updatePromise).resolves.toEqual({ ok: true });
    await expect(switchPromise).resolves.toEqual({
      trackedProjectRoot: 'D:\\projects\\shell.pandastage',
      recoveryCandidate: null,
    });
    expect(harness.controller.switchProject).toHaveBeenCalledWith(
      'D:\\projects\\next.pandastage',
    );
  });

  it('does not switch after an autosave update failure', async () => {
    const harness = createHarness();
    harness.store.open(
      'D:\\projects\\shell.pandastage',
      migrateProject(exampleProject),
    );
    const failure = new Error('Injected autosave update failure.');
    harness.update.mockRejectedValueOnce(failure);

    const updatePromise = harness.session.syncAutosave(
      harness.store.getSnapshot(),
    );
    const switchPromise = harness.session.switchProject(
      'D:\\projects\\next.pandastage',
    );

    await expect(updatePromise).rejects.toThrow(failure);
    await expect(switchPromise).rejects.toThrow(failure);
    expect(harness.controller.switchProject).not.toHaveBeenCalled();
  });

  it('retries the same autosave snapshot until Main acknowledges it', async () => {
    const harness = createHarness();
    harness.store.open(
      'D:\\projects\\shell.pandastage',
      migrateProject(exampleProject),
    );
    const snapshot = harness.store.getSnapshot();
    harness.update
      .mockRejectedValueOnce(new Error('Injected update rejection.'))
      .mockResolvedValueOnce({ ok: true });

    await expect(harness.session.syncAutosave(snapshot)).rejects.toThrow(
      'Injected update rejection.',
    );
    await expect(harness.session.syncAutosave(snapshot)).resolves.toEqual({
      ok: true,
    });
    await expect(harness.session.syncAutosave(snapshot)).resolves.toBeNull();

    expect(harness.update).toHaveBeenCalledTimes(2);
  });

  it('does not treat an explicit Main rejection as an autosave acknowledgement', async () => {
    const harness = createHarness();
    const projectRoot = 'D:\\projects\\shell.pandastage';
    harness.store.open(projectRoot, migrateProject(exampleProject));
    const snapshot = harness.store.getSnapshot();
    harness.update
      .mockResolvedValueOnce({
        ok: false,
        error: {
          code: 'RECOVERY_WRITE_FAILED',
          message: 'Injected Main rejection.',
          projectRoot,
        },
      })
      .mockResolvedValueOnce({ ok: true });

    await expect(harness.session.syncAutosave(snapshot)).resolves.toMatchObject({
      ok: false,
    });
    await expect(
      harness.session.prepareForNativeClose(harness.store.getSnapshot),
    ).resolves.toBeUndefined();

    expect(harness.update).toHaveBeenCalledTimes(2);
  });

  it('can close a clean stale snapshot without writing it back to autosave', async () => {
    const harness = createHarness();
    harness.store.open(
      'D:\\projects\\shell.pandastage',
      migrateProject(exampleProject),
    );

    await expect(harness.session.prepareForNativeClose(
      harness.store.getSnapshot,
      { shouldSkipAutosave: (snapshot) => !snapshot.dirty && snapshot.revision < 1 },
    )).resolves.toBeUndefined();

    expect(harness.update).not.toHaveBeenCalled();
  });

  it('still synchronizes a dirty stale snapshot when skip is requested', async () => {
    const harness = createHarness();
    const project = migrateProject(exampleProject);
    harness.store.open('D:\\projects\\shell.pandastage', project);
    harness.store.updateProject({
      ...project,
      name: 'Unsaved edit on stale snapshot',
    });

    await expect(harness.session.prepareForNativeClose(
      harness.store.getSnapshot,
      { shouldSkipAutosave: (snapshot) => snapshot.revision < 2 },
    )).resolves.toBeUndefined();

    expect(harness.update).toHaveBeenCalledWith(expect.objectContaining({
      dirty: true,
      revision: 1,
    }));
  });

  it('probes a previously synchronized snapshot without writing again, but flushes a new renderer-only edit', async () => {
    const harness = createHarness();
    const project = migrateProject(exampleProject);
    harness.store.open('D:\\projects\\shell.pandastage', project);
    await harness.session.prepareForNativeClose(harness.store.getSnapshot);
    await harness.session.prepareForNativeClose(harness.store.getSnapshot);
    expect(harness.update).toHaveBeenCalledOnce();
    harness.store.updateProject({...project, name: '等待历史回调时新编辑'});
    expect(harness.update).toHaveBeenCalledOnce();
    await harness.session.prepareForNativeClose(harness.store.getSnapshot);
    expect(harness.update).toHaveBeenCalledTimes(2);
    expect(harness.update).toHaveBeenLastCalledWith(expect.objectContaining({dirty: true, revision: 1,
      project: expect.objectContaining({name: '等待历史回调时新编辑'})}));
  });

  it('acknowledges revisions created while native-close synchronization is in flight', async () => {
    const harness = createHarness();
    const project = migrateProject(exampleProject);
    harness.store.open('D:\\projects\\shell.pandastage', project);
    let markFirstUpdateStarted!: () => void;
    let releaseFirstUpdate!: () => void;
    const firstUpdateStarted = new Promise<void>((resolve) => {
      markFirstUpdateStarted = resolve;
    });
    const firstUpdateGate = new Promise<void>((resolve) => {
      releaseFirstUpdate = resolve;
    });
    harness.update.mockImplementationOnce(async () => {
      markFirstUpdateStarted();
      await firstUpdateGate;
      return { ok: true };
    });

    const prepare = harness.session.prepareForNativeClose(
      harness.store.getSnapshot,
    );
    await firstUpdateStarted;
    harness.store.updateProject({
      ...project,
      name: 'Edited during native-close synchronization',
    });
    releaseFirstUpdate();
    await prepare;

    expect(harness.update).toHaveBeenCalledTimes(2);
    expect(harness.update).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ revision: 0, dirty: false }),
    );
    expect(harness.update).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ revision: 1, dirty: true }),
    );
  });

  it('survives StrictMode setup -> cleanup -> setup -> final cleanup', async () => {
    const harness = createHarness();

    harness.session.activateAutosaveErrors(vi.fn());
    expect(harness.onError).toHaveBeenCalledTimes(1);
    expect(harness.getActiveSubscriptions()).toBe(1);

    harness.session.deactivateAutosaveErrors();
    const simulatedCleanup =
      harness.session.scheduleControllerDisposal();
    expect(harness.unsubscribes[0]).toHaveBeenCalledTimes(1);
    expect(harness.getActiveSubscriptions()).toBe(0);

    harness.session.activateAutosaveErrors(vi.fn());
    await simulatedCleanup;
    expect(harness.onError).toHaveBeenCalledTimes(2);
    expect(harness.getActiveSubscriptions()).toBe(1);
    expect(harness.getMaximumActiveSubscriptions()).toBe(1);
    expect(harness.controller.dispose).not.toHaveBeenCalled();

    harness.session.deactivateAutosaveErrors();
    await harness.session.scheduleControllerDisposal();

    expect(harness.unsubscribes[1]).toHaveBeenCalledTimes(1);
    expect(harness.getActiveSubscriptions()).toBe(0);
    expect(harness.controller.dispose).toHaveBeenCalledTimes(1);
    expect(harness.createController).toHaveBeenCalledTimes(1);
  });

  it('sends the last coalesced edit to autosave before closing without a React effect', async () => {
    const { session, store, controller, update } = createHarness();
    const project = migrateProject(exampleProject);
    store.open('D:/projects/shell.pandastage', project);
    const off = store.subscribePresentation(vi.fn());
    vi.stubGlobal('window', { document: { hidden: false }, setTimeout, clearTimeout });
    try {
      store.runCoalescedPresentation(() => store.updateProject({ ...project, name: 'Last edit' }));
      await session.closeProject();
      expect(update).toHaveBeenCalledWith(expect.objectContaining({
        revision: 1, dirty: true, project: expect.objectContaining({ name: 'Last edit' }),
      }));
      expect(update).toHaveBeenCalledBefore(controller.closeProject);
    } finally {
      off();
      store.flushPresentation();
      vi.unstubAllGlobals();
    }
  });

  it('routes the in-app close through the same single controller', async () => {
    const harness = createHarness();
    harness.store.open(
      'D:\\projects\\shell.pandastage',
      migrateProject(exampleProject),
    );
    expect(getEditorShellState(harness.store.getSnapshot())).toBe('editor');

    const snapshot = await harness.session.closeProject();

    expect(harness.controller.closeProject).toHaveBeenCalledTimes(1);
    expect(snapshot).toEqual({
      trackedProjectRoot: null,
      recoveryCandidate: null,
    });
    // Closing a project must not dispose or replace the owned controller.
    expect(harness.controller.dispose).not.toHaveBeenCalled();
    expect(harness.createController).toHaveBeenCalledTimes(1);
    expect(getEditorShellState(harness.store.getSnapshot())).toBe(
      'no-project',
    );
  });
});
