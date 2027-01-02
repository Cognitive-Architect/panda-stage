import { mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROJECT_SCHEMA_VERSION, type Project, migrateProject } from '../../src/domain';
import {
  AutosaveService,
  type AutosaveClock,
} from '../../src/main/services/AutosaveService';
import type { RecoveryService } from '../../src/main/services/RecoveryService';
import {
  ProjectSessionController,
  type ProjectSessionApi,
} from '../../src/renderer/features/recovery/ProjectSessionController';
import { formatRecoveryError } from '../../src/renderer/features/recovery/recoveryErrorMessages';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { RecoveryCandidate } from '../../src/shared/recovery-api';
import type { ProjectSwitchGuardOutcome } from '../../src/shared/project-api';
import exampleProject from '../../demo-project/project-v1.example.json';

const PROJECT_A_ROOT = realpathSync.native(mkdtempSync(path.join(process.env.RUNNER_TEMP ?? tmpdir(), 'session-controller-')));
afterAll(() => rmdirSync(PROJECT_A_ROOT));
const PROJECT_A_ALIAS = `${PROJECT_A_ROOT}${path.sep}temp${path.sep}..`;
const PROJECT_B_ROOT = 'D:\\projects\\b.pandastage';
const PROJECT_A = migrateProject(exampleProject);
const PROJECT_B = migrateProject({
  ...structuredClone(exampleProject),
  id: 'c0000000-0000-4000-8000-000000000001',
  name: 'Project B',
});
const inertClock: AutosaveClock = {
  setInterval: () =>
    1 as unknown as ReturnType<typeof setInterval>,
  clearInterval: () => undefined,
};

function operationError(projectRoot: string, message: string) {
  return {
    ok: false as const,
    error: {
      code: 'OPEN_FAILED' as const,
      message,
      projectRoot,
    },
  };
}

function recoveryError(projectRoot: string, message: string) {
  return {
    ok: false as const,
    error: {
      code: 'RECOVERY_READ_FAILED' as const,
      message,
      projectRoot,
    },
  };
}

function candidate(
  projectRoot: string,
  project: Project,
): RecoveryCandidate {
  return {
    projectRoot,
    recoveryFilePath: `${projectRoot}\\recovery\\${project.id}.4102444800000.recovery.json`,
    projectId: project.id,
    savedAtMs: 4_102_444_800_000,
    project,
  };
}

interface Harness {
  autosave: AutosaveService;
  controller: ProjectSessionController;
  store: EditorProjectStore;
  writeRecovery: ReturnType<typeof vi.fn>;
  open: ReturnType<typeof vi.fn<(root: string) => Promise<unknown>>>;
  openRecent: ReturnType<typeof vi.fn>;
  track: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  detect: ReturnType<typeof vi.fn>;
  confirmSwitch: ReturnType<typeof vi.fn>;
  guardOutcomes: ProjectSwitchGuardOutcome[];
  trackFailures: Set<string>;
  stopFailures: Set<string>;
  detectFailures: Set<string>;
  candidates: Map<string, RecoveryCandidate | null>;
}

function createHarness(): Harness {
  const writeRecovery = vi.fn().mockResolvedValue({});
  const autosave = new AutosaveService({
    recoveryService: {
      writeRecovery,
      cleanupAfterFormalSave: vi.fn().mockResolvedValue(undefined),
      assertDiscarded: vi.fn().mockResolvedValue(undefined),
    } as unknown as RecoveryService,
    clock: inertClock,
  });
  const documents = new Map([
    [PROJECT_A_ROOT, PROJECT_A],
    [PROJECT_B_ROOT, PROJECT_B],
  ]);
  const trackFailures = new Set<string>();
  const stopFailures = new Set<string>();
  const detectFailures = new Set<string>();
  const candidates = new Map<string, RecoveryCandidate | null>();
  const guardOutcomes: ProjectSwitchGuardOutcome[] = [];
  const open = vi.fn(async (projectRoot: string) => {
    const normalizedRoot =
      projectRoot === PROJECT_A_ALIAS ? PROJECT_A_ROOT : projectRoot;
    const project = documents.get(normalizedRoot);
    if (!project) return operationError(projectRoot, 'Project not found.');
    return {
      ok: true as const,
      value: {
        projectRoot: normalizedRoot,
        projectFilePath: `${normalizedRoot}\\project.json`,
        project,
        migrated: false,
        sourceVersion: PROJECT_SCHEMA_VERSION,
      },
    };
  });
  const stop = vi.fn(async (projectRoot: string) => {
    await autosave.stop(projectRoot);
    if (stopFailures.has(projectRoot)) {
      return recoveryError(projectRoot, 'Injected stop failure.');
    }
    return { ok: true as const };
  });
  const track = vi.fn(async (request) => {
    if (trackFailures.has(request.projectRoot)) {
      return recoveryError(
        request.projectRoot,
        'Injected track failure.',
      );
    }
    autosave.track(request);
    return { ok: true as const };
  });
  const detect = vi.fn(async (projectRoot: string) => {
    if (detectFailures.has(projectRoot)) {
      return recoveryError(
        projectRoot,
        'Injected detect failure.',
      );
    }
    return {
      ok: true as const,
      candidate: candidates.get(projectRoot) ?? null,
    };
  });
  const openRecent = vi.fn(async (projectRoot, expectedProjectId) => {
      const response = await open(projectRoot);
      if (!response.ok) {
        return {
          ok: false as const,
          error: {
            code: 'RECENT_PROJECT_RELOCATE_FAILED' as const,
            message: response.error.message,
            projectRoot,
          },
        };
      }
      if (response.value.project.id !== expectedProjectId) {
        return {
          ok: false as const,
          error: {
            code: 'RECENT_PROJECT_MISMATCH' as const,
            message: 'Project identity mismatch.',
            projectRoot,
          },
        };
      }
      return { ok: true as const, document: response.value };
    });
  const confirmSwitch = vi.fn(async (request) => {
    const outcome = guardOutcomes.shift() ?? 'saved';
    if (outcome === 'saved' || outcome === 'saved-cancelled') {
      autosave.markFormalSaved(
        request.projectRoot,
        request.project,
        request.revision,
      );
    } else if (outcome === 'discarded') {
      await autosave.discard(request.projectRoot, request.project.id);
    }
    return { outcome };
  });
  const api: ProjectSessionApi = {
    open,
    openRecent,
    track,
    stop,
    detect,
    confirmSwitch,
  };
  const store = new EditorProjectStore();
  const controller = new ProjectSessionController(api, store);
  return {
    autosave,
    controller,
    store,
    writeRecovery,
    open,
    openRecent,
    track,
    stop,
    detect,
    confirmSwitch,
    guardOutcomes,
    trackFailures,
    stopFailures,
    detectFailures,
    candidates,
  };
}

async function openDirtyProjectA(harness: Harness): Promise<void> {
  await harness.controller.switchProject(PROJECT_A_ROOT);
  harness.store.updateProject({
    ...PROJECT_A,
    name: 'Unsaved A',
  });
  harness.autosave.update(harness.store.getSnapshot()!);
}

describe('ProjectSessionController transactional switching', () => {
  let harness: Harness;

  beforeEach(() => {
    harness = createHarness();
  });

  it('defers a dirty trial switch to one upgrade dialog and preserves the trial on cancel', async () => {
    harness.open.mockResolvedValueOnce({ ok: true, value: { projectRoot: PROJECT_A_ROOT, project: PROJECT_A,
      upgradeSourceVersion: 'a'.repeat(64), upgradeDestination: 'D:/existing.pandastage' } });
    await openDirtyProjectA(harness);
    const trial = harness.store.getSnapshot();
    const pending = await harness.controller.switchProject(PROJECT_B_ROOT).catch(error => error);
    expect(pending).toMatchObject({ name: 'ProjectSessionSwitchError', root: PROJECT_B_ROOT, projectId: PROJECT_B.id });
    expect(harness.confirmSwitch).not.toHaveBeenCalled();
    expect(harness.controller.getSnapshot().upgradeDestination).toBe('D:/existing.pandastage');
    expect(harness.autosave.trackedProjectCount()).toBe(1);
    expect(harness.store.getSnapshot()).toBe(trial);
    pending.check();
    harness.store.updateProject({ ...PROJECT_A, name: '更新' });
    expect(() => pending.check()).toThrow();
  });

  it('keeps the old dirty project and autosave when opening the new path fails', async () => {
    await openDirtyProjectA(harness);
    const oldSnapshot = harness.store.getSnapshot();

    await expect(
      harness.controller.switchProject('D:\\missing.pandastage'),
    ).rejects.toMatchObject({ code: 'OPEN_FAILED' });

    expect(harness.store.getSnapshot()).toBe(oldSnapshot);
    expect(harness.controller.getSnapshot().trackedProjectRoot).toBe(
      PROJECT_A_ROOT,
    );
    expect(harness.autosave.trackedProjectCount()).toBe(1);
    await harness.autosave.tick(PROJECT_A_ROOT);
    expect(harness.writeRecovery).toHaveBeenCalledWith(
      PROJECT_A_ROOT,
      expect.objectContaining({ name: 'Unsaved A' }),
    );
  });

  it('does not track or change the store when recent identity recheck fails', async () => {
    await expect(
      harness.controller.switchRecentProject(
        PROJECT_B_ROOT,
        PROJECT_A.id,
      ),
    ).rejects.toMatchObject({ code: 'OPEN_FAILED' });

    expect(harness.openRecent).toHaveBeenCalledWith(
      PROJECT_B_ROOT,
      PROJECT_A.id,
    );
    expect(harness.track).not.toHaveBeenCalled();
    expect(harness.detect).not.toHaveBeenCalled();
    expect(harness.store.getSnapshot()).toBeNull();
    expect(harness.autosave.trackedProjectCount()).toBe(0);
  });

  it('rolls back a failed new-project track without stopping the old session', async () => {
    await openDirtyProjectA(harness);
    const oldSnapshot = harness.store.getSnapshot();
    harness.guardOutcomes.push('discarded');
    harness.trackFailures.add(PROJECT_B_ROOT);

    await expect(
      harness.controller.switchProject(PROJECT_B_ROOT),
    ).rejects.toMatchObject({ code: 'TRACK_FAILED' });

    expect(harness.store.getSnapshot()).toBe(oldSnapshot);
    expect(harness.autosave.trackedProjectCount()).toBe(1);
    expect(harness.stop).toHaveBeenCalledWith(PROJECT_B_ROOT);
    expect(harness.stop).not.toHaveBeenCalledWith(PROJECT_A_ROOT);
  });

  it('keeps Dirty A untouched when target recovery detection fails before prompting', async () => {
    await openDirtyProjectA(harness);
    harness.detectFailures.add(PROJECT_B_ROOT);

    await expect(
      harness.controller.switchProject(PROJECT_B_ROOT),
    ).rejects.toMatchObject({ code: 'DETECT_FAILED' });

    expect(harness.store.getSnapshot()).toMatchObject({
      projectRoot: PROJECT_A_ROOT,
      project: { name: 'Unsaved A' },
      dirty: true,
    });
    expect(harness.confirmSwitch).not.toHaveBeenCalled();
    expect(harness.autosave.trackedProjectCount()).toBe(1);
    expect(harness.stop).toHaveBeenCalledWith(PROJECT_B_ROOT);
    expect(harness.stop).not.toHaveBeenCalledWith(PROJECT_A_ROOT);
  });

  it('commits store, timer, tracked root, and candidate together on success', async () => {
    await harness.controller.switchProject(PROJECT_A_ROOT);
    const projectBCandidate = candidate(PROJECT_B_ROOT, PROJECT_B);
    harness.candidates.set(PROJECT_B_ROOT, projectBCandidate);

    const switched = await harness.controller.switchProject(
      PROJECT_B_ROOT,
    );

    expect(harness.autosave.trackedProjectCount()).toBe(1);
    expect(harness.stop).toHaveBeenCalledWith(PROJECT_A_ROOT);
    expect(harness.store.getSnapshot()).toMatchObject({
      projectRoot: PROJECT_B_ROOT,
      project: { id: PROJECT_B.id },
      dirty: false,
    });
    expect(switched).toEqual({
      trackedProjectRoot: PROJECT_B_ROOT,
      recoveryCandidate: projectBCandidate,
    });
  });

  it('restores the old autosave session when stopping it reports failure', async () => {
    await openDirtyProjectA(harness);
    const oldSnapshot = harness.store.getSnapshot();
    harness.guardOutcomes.push('discarded');
    harness.stopFailures.add(PROJECT_A_ROOT);

    await expect(
      harness.controller.switchProject(PROJECT_B_ROOT),
    ).rejects.toMatchObject({ code: 'STOP_FAILED' });

    expect(harness.store.getSnapshot()).toBe(oldSnapshot);
    expect(harness.autosave.trackedProjectCount()).toBe(1);
    expect(harness.controller.getSnapshot().trackedProjectRoot).toBe(
      PROJECT_A_ROOT,
    );
    await harness.autosave.tick(PROJECT_A_ROOT);
    expect(harness.writeRecovery).toHaveBeenCalledWith(
      PROJECT_A_ROOT,
      expect.objectContaining({ name: 'Unsaved A' }),
    );
  });

  it('reports the current dirty path as already open without prompting or stopping', async () => {
    await openDirtyProjectA(harness);
    const oldSnapshot = harness.store.getSnapshot();

    await expect(
      harness.controller.switchProject(`${PROJECT_A_ROOT.toLowerCase().replaceAll('\\', '/')}/`),
    ).resolves.toMatchObject({ trackedProjectRoot: PROJECT_A_ROOT });

    expect(harness.store.getSnapshot()).toBe(oldSnapshot);
    expect(harness.autosave.trackedProjectCount()).toBe(1);
    expect(harness.open).toHaveBeenCalledTimes(1);
    expect(harness.confirmSwitch).not.toHaveBeenCalled();
    expect(harness.stop).not.toHaveBeenCalled();
  });

  it('re-detects a dirty same-project alias without prompting or replacing its session', async () => {
    harness.candidates.set(
      PROJECT_A_ROOT,
      candidate(PROJECT_A_ROOT, PROJECT_A),
    );
    await openDirtyProjectA(harness);
    const oldSnapshot = harness.store.getSnapshot();
    const oldSessionSnapshot = harness.controller.getSnapshot();

    await expect(
      harness.controller.switchProject(PROJECT_A_ALIAS),
    ).resolves.toMatchObject({
      trackedProjectRoot: PROJECT_A_ROOT,
      recoveryCandidate: expect.objectContaining({
        projectRoot: PROJECT_A_ROOT,
      }),
    });

    expect(harness.open).toHaveBeenCalledWith(PROJECT_A_ALIAS);
    expect(harness.store.getSnapshot()).toBe(oldSnapshot);
    expect(harness.controller.getSnapshot().trackedProjectRoot).toBe(
      PROJECT_A_ROOT,
    );
    expect(harness.controller.getSnapshot()).not.toBe(oldSessionSnapshot);
    expect(harness.autosave.trackedProjectCount()).toBe(1);
    expect(harness.track).toHaveBeenCalledTimes(1);
    expect(harness.confirmSwitch).not.toHaveBeenCalled();
    expect(harness.stop).not.toHaveBeenCalled();
  });

  it('keeps the saved baseline when the following history warning cancels a switch', async () => {
    await openDirtyProjectA(harness);
    harness.guardOutcomes.push('saved-cancelled');
    await expect(harness.controller.switchProject(PROJECT_B_ROOT)).rejects.toMatchObject({ code: 'SWITCH_CANCELLED' });
    expect(harness.store.getSnapshot()).toMatchObject({ projectRoot: PROJECT_A_ROOT, dirty: false });
    expect(harness.store.undo()).toBe(true);
    expect(harness.store.getSnapshot()).toMatchObject({ project: PROJECT_A, dirty: true });
  });

  it('keeps Dirty A unchanged when a recent-project switch is cancelled', async () => {
    await openDirtyProjectA(harness);
    const oldSnapshot = harness.store.getSnapshot();
    harness.guardOutcomes.push('cancelled');

    await expect(
      harness.controller.switchRecentProject(
        PROJECT_B_ROOT,
        PROJECT_B.id,
      ),
    ).rejects.toMatchObject({ code: 'SWITCH_CANCELLED' });

    expect(harness.confirmSwitch).toHaveBeenCalledWith(oldSnapshot);
    expect(harness.store.getSnapshot()).toBe(oldSnapshot);
    expect(harness.autosave.trackedProjectCount()).toBe(1);
    expect(harness.track).toHaveBeenCalledTimes(2);
    expect(harness.stop).toHaveBeenCalledWith(PROJECT_B_ROOT);
  });

  it('discards Dirty A only after approval and switches through the recent-project entry', async () => {
    await openDirtyProjectA(harness);
    harness.guardOutcomes.push('discarded');

    await harness.controller.switchRecentProject(
      PROJECT_B_ROOT,
      PROJECT_B.id,
    );

    expect(harness.store.getSnapshot()).toMatchObject({
      projectRoot: PROJECT_B_ROOT,
      dirty: false,
    });
    expect(harness.autosave.trackedProjectCount()).toBe(1);
  });

  it('saves Dirty A before switching through the recent-project entry', async () => {
    await openDirtyProjectA(harness);
    harness.guardOutcomes.push('saved');

    await harness.controller.switchRecentProject(
      PROJECT_B_ROOT,
      PROJECT_B.id,
    );

    expect(harness.confirmSwitch).toHaveBeenCalledWith(
      expect.objectContaining({
        projectRoot: PROJECT_A_ROOT,
        dirty: true,
      }),
    );
    expect(harness.store.getSnapshot()).toMatchObject({
      projectRoot: PROJECT_B_ROOT,
      dirty: false,
    });
  });

  it('saves Dirty A before switching through the path entry', async () => {
    await openDirtyProjectA(harness);
    harness.guardOutcomes.push('saved');

    await harness.controller.switchProject(PROJECT_B_ROOT);

    expect(harness.confirmSwitch).toHaveBeenCalledWith(
      expect.objectContaining({
        projectRoot: PROJECT_A_ROOT,
        dirty: true,
        revision: 1,
      }),
    );
    expect(harness.store.getSnapshot()).toMatchObject({
      projectRoot: PROJECT_B_ROOT,
      dirty: false,
    });
  });

  it('keeps Dirty A when the path-entry switch is cancelled', async () => {
    await openDirtyProjectA(harness);
    const oldSnapshot = harness.store.getSnapshot();
    harness.guardOutcomes.push('cancelled');

    await expect(
      harness.controller.switchProject(PROJECT_B_ROOT),
    ).rejects.toMatchObject({ code: 'SWITCH_CANCELLED' });

    expect(harness.store.getSnapshot()).toBe(oldSnapshot);
  });

  it('discards Dirty A before switching through the path entry', async () => {
    await openDirtyProjectA(harness);
    harness.guardOutcomes.push('discarded');

    await harness.controller.switchProject(PROJECT_B_ROOT);

    expect(harness.store.getSnapshot()).toMatchObject({
      projectRoot: PROJECT_B_ROOT,
      dirty: false,
    });
  });

  it.each([
    ['save-failed', 'SWITCH_SAVE_FAILED'],
    ['discard-failed', 'SWITCH_DISCARD_FAILED'],
  ] as const)(
    'does not switch when the shared guard returns %s',
    async (outcome, code) => {
      await openDirtyProjectA(harness);
      const oldSnapshot = harness.store.getSnapshot();
      harness.guardOutcomes.push(outcome);

      await expect(
        harness.controller.switchProject(PROJECT_B_ROOT),
      ).rejects.toMatchObject({ code });

      expect(harness.store.getSnapshot()).toBe(oldSnapshot);
      expect(harness.track).toHaveBeenCalledTimes(2);
      expect(harness.stop).toHaveBeenCalledWith(PROJECT_B_ROOT);
    },
  );

  it('re-detects a clean same-project dot-segment alias without replacing its session', async () => {
    await harness.controller.switchProject(PROJECT_A_ROOT);
    const projectACandidate = candidate(PROJECT_A_ROOT, PROJECT_A);
    harness.candidates.set(PROJECT_A_ROOT, projectACandidate);

    const reopened = await harness.controller.switchProject(
      PROJECT_A_ALIAS,
    );

    expect(harness.open).toHaveBeenCalledWith(PROJECT_A_ALIAS);
    expect(harness.track).toHaveBeenCalledTimes(1);
    expect(harness.stop).not.toHaveBeenCalled();
    expect(harness.detect).toHaveBeenCalledTimes(2);
    expect(harness.autosave.trackedProjectCount()).toBe(1);
    expect(harness.store.getSnapshot()).toMatchObject({
      projectRoot: PROJECT_A_ROOT,
      dirty: false,
    });
    expect(reopened).toEqual({
      trackedProjectRoot: PROJECT_A_ROOT,
      recoveryCandidate: projectACandidate,
    });
  });

  it('does not re-offer an ignored recovery file during a later project switch', async () => {
    const projectACandidate = candidate(PROJECT_A_ROOT, PROJECT_A);
    harness.candidates.set(PROJECT_A_ROOT, projectACandidate);

    await harness.controller.switchProject(PROJECT_A_ROOT);
    expect(harness.controller.getSnapshot().recoveryCandidate).toEqual(
      projectACandidate,
    );
    harness.controller.clearRecoveryCandidate(true);

    await harness.controller.switchProject(PROJECT_B_ROOT);
    await harness.controller.switchProject(PROJECT_A_ROOT);

    expect(harness.controller.getSnapshot().recoveryCandidate).toBeNull();
  });

  it('closes the tracked project by stopping autosave only', async () => {
    await harness.controller.switchProject(PROJECT_A_ROOT);
    harness.store.updateProject({
      ...PROJECT_A,
      name: 'Dirty before the in-app close',
    });
    expect(harness.store.getSnapshot()?.dirty).toBe(true);
    harness.stop.mockClear();

    const closed = await harness.controller.closeProject();

    expect(harness.stop).toHaveBeenCalledTimes(1);
    expect(harness.stop).toHaveBeenCalledWith(PROJECT_A_ROOT);
    // Exactly one Main Process call: no open/track/detect/guard round trips.
    expect(harness.track).toHaveBeenCalledTimes(1);
    expect(harness.detect).toHaveBeenCalledTimes(1);
    expect(harness.confirmSwitch).not.toHaveBeenCalled();
    expect(harness.autosave.trackedProjectCount()).toBe(0);
    expect(harness.store.getSnapshot()).toBeNull();
    expect(closed).toEqual({
      trackedProjectRoot: null,
      recoveryCandidate: null,
    });
    expect(harness.controller.getSnapshot()).toEqual(closed);
  });

  it('clears a pending recovery candidate when the project closes', async () => {
    harness.candidates.set(
      PROJECT_A_ROOT,
      candidate(PROJECT_A_ROOT, PROJECT_A),
    );
    const opened = await harness.controller.switchProject(PROJECT_A_ROOT);
    expect(opened.recoveryCandidate).not.toBeNull();

    const closed = await harness.controller.closeProject();

    expect(closed.recoveryCandidate).toBeNull();
    expect(closed.trackedProjectRoot).toBeNull();
  });

  it('keeps the session intact when the close cannot stop autosave', async () => {
    await harness.controller.switchProject(PROJECT_A_ROOT);
    harness.stopFailures.add(PROJECT_A_ROOT);

    await expect(harness.controller.closeProject()).rejects.toMatchObject({
      name: 'ProjectSessionSwitchError',
      code: 'CLOSE_STOP_FAILED',
    });

    expect(harness.store.getSnapshot()).toMatchObject({
      projectRoot: PROJECT_A_ROOT,
    });
    expect(harness.controller.getSnapshot().trackedProjectRoot).toBe(
      PROJECT_A_ROOT,
    );
  });

  it('closing with nothing open issues no Main Process call', async () => {
    const closed = await harness.controller.closeProject();

    expect(harness.stop).not.toHaveBeenCalled();
    expect(harness.open).not.toHaveBeenCalled();
    expect(closed).toEqual({
      trackedProjectRoot: null,
      recoveryCandidate: null,
    });
  });

  it('reopens a project cleanly after an in-app close', async () => {
    await harness.controller.switchProject(PROJECT_A_ROOT);
    await harness.controller.closeProject();

    const reopened = await harness.controller.switchProject(PROJECT_B_ROOT);

    expect(reopened.trackedProjectRoot).toBe(PROJECT_B_ROOT);
    expect(harness.autosave.trackedProjectCount()).toBe(1);
    expect(harness.store.getSnapshot()).toMatchObject({
      projectRoot: PROJECT_B_ROOT,
      dirty: false,
    });
  });

  it('re-detects recovery candidates from disk without auto-restoring or mutating project state (#1610)', async () => {
    const initialCandidate = candidate(PROJECT_A_ROOT, {
      ...PROJECT_A,
      name: 'Old Candidate A',
    });
    harness.candidates.set(PROJECT_A_ROOT, initialCandidate);
    await harness.controller.switchProject(PROJECT_A_ROOT);
    const snapshotBefore = harness.store.getSnapshot();

    // Candidate disappears on disk -> re-detect clears stale banner.
    harness.candidates.set(PROJECT_A_ROOT, null);
    const missingResult = await harness.controller.redetectRecovery();
    expect(missingResult).toEqual({ ok: true, candidate: null });
    expect(harness.controller.getSnapshot().recoveryCandidate).toBeNull();
    expect(harness.store.getSnapshot()).toBe(snapshotBefore);

    // New valid snapshot appears on disk -> re-detect surfaces it without modifying store.
    const newerCandidate: RecoveryCandidate = {
      projectRoot: PROJECT_A_ROOT,
      recoveryFilePath: `${PROJECT_A_ROOT}\\recovery\\${PROJECT_A.id}.4102444860000.recovery.json`,
      projectId: PROJECT_A.id,
      savedAtMs: 4_102_444_860_000,
      project: { ...PROJECT_A, name: 'New Candidate B' },
    };
    harness.candidates.set(PROJECT_A_ROOT, newerCandidate);
    const newerResult = await harness.controller.redetectRecovery();
    expect(newerResult).toEqual({ ok: true, candidate: newerCandidate });
    expect(harness.controller.getSnapshot().recoveryCandidate).toEqual(
      newerCandidate,
    );
    expect(harness.store.getSnapshot()).toBe(snapshotBefore);
  });

  it('maps recovery error codes to distinct human-readable messages with separated details (#1610)', () => {
    const codes = [
      'RECOVERY_NOT_FOUND',
      'RECOVERY_READ_FAILED',
      'RECOVERY_INVALID',
      'RECOVERY_SCHEMA_INVALID',
      'RECOVERY_UNSUPPORTED_VERSION',
      'RECOVERY_STALE',
      'RECOVERY_PROJECT_MISMATCH',
      'RECOVERY_FORMAL_PROJECT_FAILED',
    ] as const;

    const formatted = codes.map((code) =>
      formatRecoveryError({
        code,
        projectRoot: PROJECT_A_ROOT,
        message: `Raw ${code}`,
        details: `Detail ${code}`,
      }),
    );
    const uniqueMessages = new Set(formatted.map((entry) => entry.message));
    expect(uniqueMessages.size).toBe(codes.length);
    for (let index = 0; index < codes.length; index += 1) {
      expect(formatted[index]!.details).toBe(`Detail ${codes[index]}`);
      expect(formatted[index]!.message).not.toContain('Detail ');
    }
  });
});

it('refuses a guarded recent-project jump when an unsaved change arrives during target lookup', async () => {
  const harness = createHarness();
  await harness.controller.switchProject(PROJECT_A_ROOT);
  const original = harness.store.getSnapshot()!;
  const activeInstance = harness.store.getProjectInstanceId();
  let completeLookup!: () => void;
  const waiting = new Promise<void>(resolve => { completeLookup = resolve; });
  harness.openRecent.mockImplementationOnce(async () => {
    await waiting;
    return { ok: true, document: { projectRoot: PROJECT_B_ROOT, project: PROJECT_B } };
  });
  const check = () => {
    if (harness.store.getSnapshot() !== original || harness.store.getProjectInstanceId() !== activeInstance) {
      throw new Error('Source editor changed during jump.');
    }
  };
  const requested = harness.controller.switchRecentProject(PROJECT_B_ROOT, PROJECT_B.id, { check });
  const outcome = expect(requested).rejects.toThrow('Source editor changed during jump.');
  harness.store.editProject(project => ({ ...project, name: 'Protected live edit' }), 'manual');
  completeLookup();
  await outcome;
  expect(harness.store.getSnapshot()).toMatchObject({ projectRoot: PROJECT_A_ROOT, dirty: true, project: { name: 'Protected live edit' } });
  expect(harness.confirmSwitch).not.toHaveBeenCalled();
  expect(harness.writeRecovery).not.toHaveBeenCalled();
});

it.each([true, false])('validates the reopened saved document before switching, even on the current path (%s)', async samePath => {
  const harness = createHarness();
  await harness.controller.switchProject(PROJECT_A_ROOT);
  const original = harness.store.getSnapshot()!;
  const root = samePath ? PROJECT_A_ROOT : PROJECT_B_ROOT, id = samePath ? PROJECT_A.id : PROJECT_B.id;
  const changed = { ...(samePath ? PROJECT_A : PROJECT_B), name: 'Disk changed after review' };
  harness.openRecent.mockResolvedValueOnce({ ok: true, document: { projectRoot: root, project: changed } });
  const verifyOpened = vi.fn((_root: string, project: Project) => {
    if (project.name === changed.name) throw new Error('Saved cut has changed.');
  });
  await expect(harness.controller.switchRecentProject(root, id, { check: () => undefined, verifyOpened }))
    .rejects.toThrow('Saved cut has changed.');
  expect(harness.openRecent).toHaveBeenCalledExactlyOnceWith(root, id, 'read-only');
  expect(verifyOpened).toHaveBeenCalledExactlyOnceWith(root, changed);
  expect(harness.store.getSnapshot()).toBe(original);
  expect(harness.track).toHaveBeenCalledTimes(1);
  expect(harness.confirmSwitch).not.toHaveBeenCalled();
  expect(harness.stop).not.toHaveBeenCalled();
});

it('ignores a late open and preserves edits made during an unrelated read', async () => {
  const h = createHarness();
  const document = await h.open(PROJECT_A_ROOT);
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  h.open.mockImplementationOnce(async () => { await pause; return document; });
  const stale = h.controller.switchProject(PROJECT_A_ROOT);
  await h.controller.switchProject(PROJECT_B_ROOT);
  release();
  await expect(stale).rejects.toMatchObject({ code: 'SWITCH_CANCELLED' });
  expect(h.store.getSnapshot()?.project.id).toBe(PROJECT_B.id);
  expect(h.track).toHaveBeenCalledTimes(1);
  const next = h.controller.switchProject(PROJECT_A_ROOT);
  h.store.editProject(project => ({ ...project, name: 'Edited during read' }), 'manual');
  await expect(next).rejects.toMatchObject({ code: 'SWITCH_CANCELLED' });
  expect(h.store.getSnapshot()).toMatchObject({ dirty: true, project: { name: 'Edited during read' } });
  expect(h.stop).not.toHaveBeenCalled();
});

it('hands a parsed private browser response to the store once without trusting direct or read-only input', async () => {
  const { openForEditor, openRecentForEditor } = await import('../../src/renderer/window-contracts');
  const opened = { projectRoot: PROJECT_A_ROOT, project: PROJECT_A, openToken: crypto.randomUUID() };
  vi.stubGlobal('window', { pandaStage: {
    project: { open: async () => ({ ok: true, value: opened }) },
    recentProjects: { open: async () => ({ ok: true, document: opened }) },
  } });
  try {
    const store = new EditorProjectStore();
    await openForEditor(PROJECT_A_ROOT);
    store.open(PROJECT_A_ROOT, PROJECT_A);
    expect(store.getSnapshot()?.project).toBe(PROJECT_A);
    store.open(PROJECT_A_ROOT, PROJECT_A);
    expect(store.getSnapshot()?.project).not.toBe(PROJECT_A);
    await openRecentForEditor(PROJECT_A_ROOT, PROJECT_A.id, 'read-only');
    store.open(PROJECT_A_ROOT, PROJECT_A);
    expect(store.getSnapshot()?.project).not.toBe(PROJECT_A);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('abandons a slow recent read before tracking and keeps the replacement owner', async () => {
  const harness = createHarness();
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  harness.openRecent.mockImplementationOnce(async () => {
    await waiting;
    return { ok: true, document: { projectRoot: PROJECT_B_ROOT, project: PROJECT_B } };
  });
  const request = new AbortController();
  const read = harness.controller.switchRecentProject(PROJECT_B_ROOT, PROJECT_B.id, undefined,
    { signal: request.signal, finish: vi.fn() });
  request.abort();
  await expect(read).rejects.toMatchObject({ code: 'SWITCH_CANCELLED' });
  await harness.controller.switchProject(PROJECT_A_ROOT);
  finish();
  await waiting;
  expect(harness.controller.getSnapshot().trackedProjectRoot).toBe(PROJECT_A_ROOT);
  expect(harness.store.getSnapshot()?.project.id).toBe(PROJECT_A.id);
});
