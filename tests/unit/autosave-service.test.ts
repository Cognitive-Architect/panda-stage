import { mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../src/domain';
import { AutosaveService } from '../../src/main/services/AutosaveService';
import {
  RecoveryService,
  RecoveryServiceError,
} from '../../src/main/services/RecoveryService';
import { AUTOSAVE_INTERVAL_MS, AutosaveShotUpdateRequestSchema } from '../../src/shared/recovery-api';
import { buildAutosaveShotUpdate } from '../../src/renderer/features/recovery/buildAutosaveShotUpdate';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject } from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { ShotService } from '../../src/domain/services/ShotService';

const PROJECT_ROOT = realpathSync.native(mkdtempSync(path.join(process.env.RUNNER_TEMP ?? tmpdir(), 'autosave-owner-')));
afterAll(() => rmdirSync(PROJECT_ROOT));

function project(name: string): Project {
  return migrateProject({ ...structuredClone(exampleProject), name });
}

function recoveryService(
  writeRecovery: ReturnType<typeof vi.fn>,
): RecoveryService {
  return { writeRecovery } as unknown as RecoveryService;
}

describe('AutosaveService', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('transfers just the appended shot against the acknowledged prefix, rejecting stale or invalid tails', () => {
    const service = new AutosaveService({ recoveryService: recoveryService(vi.fn()) });
    const store = new EditorProjectStore();
    store.open(PROJECT_ROOT, project('Append test'));
    const base = store.getSnapshot()!;
    const openInstanceId = store.getProjectInstanceId()!;
    service.track({ ...base, openInstanceId });
    const baseline = { snapshot: base, instanceId: openInstanceId, token: service.update({ ...base, openInstanceId }) };
    store.editProject(p => new ShotService().create(p, { name: 'Tail', durationMs: 1000 }));
    const next = store.getSnapshot()!;
    const index = base.project.shots.length;
    const shot = next.project.shots[index]!;
    const patch = AutosaveShotUpdateRequestSchema.parse(buildAutosaveShotUpdate(baseline, next, openInstanceId));
    expect(patch.replacements).toEqual([{ index, shot }]);
    for (const invalid of [{ ...shot, id: base.project.shots[0]!.id }, { ...shot, defaultSubtitleStyleId: crypto.randomUUID() }]) {
      expect(() => service.updateShots({ ...patch, replacements: [{ index, shot: invalid }] })).toThrow();
    }
    expect(() => service.updateShots({ ...patch, replacements: [{ index: index + 1, shot }] })).toThrow();
    const prefixChange = { ...next.project, shots: next.project.shots.map((s, i) => i ? s : { ...s, name: 'Also changed' }) };
    expect(buildAutosaveShotUpdate(baseline, { ...next, project: prefixChange }, openInstanceId)).toBeNull();
    expect(buildAutosaveShotUpdate(baseline, next, openInstanceId + 1)).toBeNull();
    service.updateShots(patch);
    expect(service.getProjectSnapshot(PROJECT_ROOT)?.project).toEqual(next.project);
    expect(() => service.updateShots(patch)).toThrow();
    service.stopAll();
  });

  it('applies only offset values to the acknowledged shot and rejects stale or incomplete edits', () => {
    const service = new AutosaveService({ recoveryService: recoveryService(vi.fn()) });
    const original = project('Offset test');
    const withOffset = (value: number): Project => ({ ...original, shots: original.shots.map((shot, i) =>
      i ? shot : { ...shot, layers: shot.layers.map((layer, j) => j ? layer : {
        ...layer, shotMotion: { tracks: [{ property: 'transform.offsetX', target: { kind: 'layer', layerId: layer.id },
          keys: [{ timeMs: 0, value, interpolationToNext: 'linear' }] }] },
      }) }) });
    const base = { projectRoot: PROJECT_ROOT, project: withOffset(7), openInstanceId: 11, dirty: false, revision: 0 };
    service.track(base);
    const token = service.update(base);
    const next = { ...base, project: withOffset(11), dirty: true, revision: 1 };
    const patch = AutosaveShotUpdateRequestSchema.parse(buildAutosaveShotUpdate({ snapshot: base, token, instanceId: 11 }, next, 11));
    const delta = { index: 0, shotId: original.shots[0]!.id, offsets: [11] };
    expect(patch.replacements).toEqual([delta]);
    for (const change of [{ shotId: original.id }, { offsets: [9, 1] }, { index: 100 }]) {
      expect(() => service.updateShots({ ...patch, replacements: [{ ...delta, ...change }] })).toThrow();
    }
    expect(() => service.updateShots({ ...patch, openInstanceId: 12 })).toThrow();
    const first = service.borrowProjectForCanvas(PROJECT_ROOT)!;
    service.updateShots(patch);
    const second = service.borrowProjectForCanvas(PROJECT_ROOT)!;
    expect(second.shots[0]!.layers[1]).toBe(first.shots[0]!.layers[1]);
    expect(first.shots[0]!.layers[0]!.shotMotion!.tracks[0]!.keys[0]!.value).toBe(7);
    expect(service.getProjectSnapshot(PROJECT_ROOT)?.project).toEqual(next.project);
    expect(() => service.updateShots(patch)).toThrow();
    service.stopAll();
  });

  it('checks the live revision without copying drawings on every frame check', () => {
    const service = new AutosaveService({ recoveryService: recoveryService(vi.fn()) });
    const base = { projectRoot: PROJECT_ROOT, project: project('First'), openInstanceId: 11, dirty: false, revision: 0 };
    service.track(base);
    const clone = vi.spyOn(globalThis, 'structuredClone');
    try {
      expect(service.getProjectSnapshotIdentity(PROJECT_ROOT)).toEqual({
        project: { id: base.project.id }, openInstanceId: 11, dirty: false, revision: 0,
      });
      const borrowed = service.borrowValidatedSnapshot(PROJECT_ROOT);
      expect(borrowed?.project).toBe(service.borrowProjectForCanvas(PROJECT_ROOT));
      expect(borrowed).toMatchObject({ revision: 0, dirty: false, openInstanceId: 11 });
      expect(clone).not.toHaveBeenCalled();
      const copy = service.getProjectSnapshot(PROJECT_ROOT)!;
      copy.project.name = 'Detached';
      expect(borrowed?.project.name).toBe('First');
    } finally { clone.mockRestore(); }
    service.update({ ...base, project: { ...base.project, name: 'Edited' }, revision: 1, dirty: true });
    expect(service.getProjectSnapshotIdentity(PROJECT_ROOT)).toMatchObject({ revision: 1, dirty: true });
    expect(service.borrowValidatedSnapshot(PROJECT_ROOT)).toMatchObject({ project: { name: 'Edited' }, revision: 1 });
    expect(service.borrowValidatedSnapshot(PROJECT_ROOT + '-other')).toBeNull();
    expect(service.getProjectSnapshotIdentity(PROJECT_ROOT + '-other')).toBeNull();
    service.stopAll();
  });

  it('borrows the same validated canvas snapshot until the next edit', () => {
    const service = new AutosaveService({ recoveryService: recoveryService(vi.fn()) });
    const disk = project('First');
    const base = { projectRoot: PROJECT_ROOT, project: disk, dirty: false, revision: 0 };
    service.track(base);
    const first = service.borrowProjectForCanvas(PROJECT_ROOT);
    expect(first).not.toBe(disk);
    expect(service.borrowProjectForCanvas(PROJECT_ROOT)).toBe(first);
    service.update({ ...base, project: project('Edited'), dirty: true, revision: 1 });
    expect(first?.name).toBe('First');
    expect(service.borrowProjectForCanvas(PROJECT_ROOT)?.name).toBe('Edited');
    expect(service.borrowProjectForCanvas(PROJECT_ROOT + '-other')).toBeNull();
  });

  it('identifies a unique tracked clean project for close, never selecting an ambiguous copy', async () => {
    const service = new AutosaveService({ recoveryService: recoveryService(vi.fn()) });
    const base = { projectRoot: path.resolve(PROJECT_ROOT), project: project('Saved'), dirty: false, revision: 0 };
    expect(service.getSingleTrackedProjectSnapshot()).toBeNull();
    service.track(base);
    expect(service.getSingleTrackedProjectSnapshot()).toEqual(base);
    service.track({ ...base, projectRoot: PROJECT_ROOT + '-copy' });
    expect(service.getSingleTrackedProjectSnapshot()).toBeNull();
    await service.stopAll();
  });

  it('restores dirty work after a coordinated failed save and keeps recovery active (#1105)', async () => {
    const writeRecovery = vi.fn().mockResolvedValue({});
    const service = new AutosaveService({ recoveryService: recoveryService(writeRecovery) });
    const disk = project('Saved');
    const dirty = project('Unsaved edits');
    const failed = project('Unsaved edits plus failed Graphic');
    const base = { projectRoot: PROJECT_ROOT, project: dirty, dirty: true, revision: 1, openInstanceId: 42 };
    service.track({ ...base, project: disk, dirty: false, revision: 0 });
    service.update(base);
    service.markFormalSaved(PROJECT_ROOT, failed, 2);
    service.markFormalSaved(PROJECT_ROOT, disk, 1);
    service.restoreAfterFailedSave(base, failed);
    expect(service.getProjectSnapshot(PROJECT_ROOT)).toEqual(base);
    await service.tick(PROJECT_ROOT);
    expect(writeRecovery).toHaveBeenCalledOnce();
    service.update({ ...base, project: project('Newer edit'), revision: 2 });
    expect(() => service.restoreAfterFailedSave(base, failed)).toThrow('cannot be restored');
    expect(service.getProjectSnapshot(PROJECT_ROOT)?.project.name).toBe('Newer edit');
    await service.stop(PROJECT_ROOT);
  });

  it('writes once after 30 seconds only when a newer dirty revision exists', async () => {
    const writeRecovery = vi.fn().mockResolvedValue({});
    const service = new AutosaveService({
      recoveryService: recoveryService(writeRecovery),
    });
    service.track({
      projectRoot: PROJECT_ROOT,
      project: project('Clean'),
      dirty: false,
      revision: 0,
    });
    service.track({
      projectRoot: PROJECT_ROOT,
      project: project('Clean'),
      dirty: false,
      revision: 0,
    });
    expect(vi.getTimerCount()).toBe(1);
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Dirty revision'),
      dirty: true,
      revision: 1,
    });

    await vi.advanceTimersByTimeAsync(AUTOSAVE_INTERVAL_MS - 1);
    expect(writeRecovery).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await service.waitForIdle(PROJECT_ROOT);
    expect(writeRecovery).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(AUTOSAVE_INTERVAL_MS * 3);
    expect(writeRecovery).toHaveBeenCalledTimes(1);

    await service.stop(PROJECT_ROOT);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tracks one open Project instance until the autosave session is stopped', async () => {
    const service = new AutosaveService({
      recoveryService: recoveryService(vi.fn().mockResolvedValue({})),
    });
    service.track({
      projectRoot: PROJECT_ROOT,
      project: project('Session identity'),
      dirty: false,
      revision: 0,
    });
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Session identity'),
      dirty: false,
      revision: 0,
      openInstanceId: 11,
    });

    expect(service.getProjectSnapshot(PROJECT_ROOT)?.openInstanceId).toBe(11);
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Same-instance edit'),
      dirty: true,
      revision: 1,
      openInstanceId: 11,
    });
    expect(service.getProjectSnapshot(PROJECT_ROOT)).toMatchObject({
      project: { name: 'Same-instance edit' },
      dirty: true,
      revision: 1,
      openInstanceId: 11,
    });
    expect(() =>
      service.update({
        projectRoot: PROJECT_ROOT,
        project: project('Same-instance edit'),
        dirty: true,
        revision: 2,
        openInstanceId: 12,
      }),
    ).toThrow(/open Project instance mismatch/u);

    await service.stop(PROJECT_ROOT);
    service.track({
      projectRoot: PROJECT_ROOT,
      project: project('Session identity'),
      dirty: false,
      revision: 0,
      openInstanceId: 12,
    });
    expect(service.getProjectSnapshot(PROJECT_ROOT)?.openInstanceId).toBe(12);
    await service.stop(PROJECT_ROOT);
  });

  it('never overlaps writes and saves a newer revision on a later tick', async () => {
    let finishFirst: (() => void) | null = null;
    let activeWrites = 0;
    let maximumActiveWrites = 0;
    const writeRecovery = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            activeWrites += 1;
            maximumActiveWrites = Math.max(
              maximumActiveWrites,
              activeWrites,
            );
            finishFirst = () => {
              activeWrites -= 1;
              resolve();
            };
          }),
      )
      .mockImplementationOnce(async () => {
        activeWrites += 1;
        maximumActiveWrites = Math.max(maximumActiveWrites, activeWrites);
        activeWrites -= 1;
      });
    const service = new AutosaveService({
      recoveryService: recoveryService(writeRecovery),
    });
    service.track({
      projectRoot: PROJECT_ROOT,
      project: project('Clean'),
      dirty: false,
      revision: 0,
    });
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Revision 1'),
      dirty: true,
      revision: 1,
    });

    const firstTick = service.tick(PROJECT_ROOT);
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Revision 2'),
      dirty: true,
      revision: 2,
    });
    const overlappingTick = service.tick(PROJECT_ROOT);

    expect(writeRecovery).toHaveBeenCalledTimes(1);
    finishFirst!();
    await Promise.all([firstTick, overlappingTick]);
    await service.tick(PROJECT_ROOT);

    expect(writeRecovery).toHaveBeenCalledTimes(2);
    expect(maximumActiveWrites).toBe(1);
    await service.stop(PROJECT_ROOT);
  });

  it('skips clean sessions and reports periodic write failures clearly', async () => {
    const onError = vi.fn();
    const writeRecovery = vi.fn().mockRejectedValue(
      new RecoveryServiceError(
        'RECOVERY_WRITE_FAILED',
        PROJECT_ROOT,
        'Injected recovery failure.',
      ),
    );
    const service = new AutosaveService({
      recoveryService: recoveryService(writeRecovery),
      onError,
    });
    service.track({
      projectRoot: PROJECT_ROOT,
      project: project('Clean'),
      dirty: false,
      revision: 0,
    });

    await vi.advanceTimersByTimeAsync(AUTOSAVE_INTERVAL_MS);
    expect(writeRecovery).not.toHaveBeenCalled();

    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Dirty'),
      dirty: true,
      revision: 1,
    });
    await vi.advanceTimersByTimeAsync(AUTOSAVE_INTERVAL_MS);
    await Promise.resolve();

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'RECOVERY_WRITE_FAILED',
        projectRoot: PROJECT_ROOT,
      }),
    );
    await service.stop(PROJECT_ROOT);
  });

  it('releases every project timer on application shutdown', async () => {
    const writeRecovery = vi.fn().mockResolvedValue({});
    const service = new AutosaveService({
      recoveryService: recoveryService(writeRecovery),
    });
    service.track({
      projectRoot: PROJECT_ROOT,
      project: project('First'),
      dirty: false,
      revision: 0,
    });
    service.track({
      projectRoot: path.resolve('projects', 'second.pandastage'),
      project: project('Second'),
      dirty: false,
      revision: 0,
    });
    expect(vi.getTimerCount()).toBe(2);

    await service.stopAll();

    expect(service.trackedProjectCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('provides the latest dirty snapshot to the close guard', async () => {
    const service = new AutosaveService({
      recoveryService: recoveryService(vi.fn().mockResolvedValue({})),
    });
    service.track({
      projectRoot: PROJECT_ROOT,
      project: project('Clean'),
      dirty: false,
      revision: 0,
    });
    expect(service.getDirtyProjectSnapshot()).toBeNull();
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Unsaved close revision'),
      dirty: true,
      revision: 5,
    });

    const snapshot = service.getDirtyProjectSnapshot();
    expect(snapshot).toMatchObject({
      projectRoot: PROJECT_ROOT,
      project: { name: 'Unsaved close revision' },
      dirty: true,
      revision: 5,
    });
    expect(snapshot?.project).not.toBe(
      service.getDirtyProjectSnapshot()?.project,
    );
    await service.stopAll();
  });

  it('keeps a divergent same-revision edit dirty after a formal save acknowledgement', async () => {
    const service = new AutosaveService({
      recoveryService: recoveryService(vi.fn().mockResolvedValue({})),
    });
    service.track({
      projectRoot: PROJECT_ROOT,
      project: project('Base'),
      dirty: false,
      revision: 0,
    });
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Concurrent editor change'),
      dirty: true,
      revision: 1,
    });

    service.markFormalSaved(
      PROJECT_ROOT,
      project('Different formal branch'),
      1,
    );

    expect(service.getProjectSnapshot(PROJECT_ROOT)).toMatchObject({
      project: { name: 'Concurrent editor change' },
      dirty: true,
      revision: 1,
    });
    await service.stopAll();
  });

  it('cleans only session-owned recovery when history returns to the formal saved baseline', async () => {
    const cleanupAfterFormalSave = vi.fn().mockResolvedValue(undefined);
    const base = project('Base');
    const sessionFileName = `${base.id}.4102444830000.recovery.json`;
    const writeSessionRecovery = vi.fn().mockResolvedValue({
      candidate: {
        projectRoot: PROJECT_ROOT,
        recoveryFilePath: path.join(PROJECT_ROOT, 'recovery', sessionFileName),
        projectId: base.id,
        savedAtMs: 4_102_444_830_000,
        project: base,
      },
      removedFileNames: [],
      cleanupFailures: [],
    });
    const service = new AutosaveService({
      recoveryService: {
        writeRecovery: vi.fn().mockResolvedValue({}),
        writeSessionRecovery,
        cleanupAfterFormalSave,
      } as unknown as RecoveryService,
    });
    service.track({
      projectRoot: PROJECT_ROOT,
      project: base,
      dirty: false,
      revision: 0,
    });
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Unsaved history edit'),
      dirty: true,
      revision: 1,
    });
    await service.tick(PROJECT_ROOT);
    service.update({
      projectRoot: PROJECT_ROOT,
      project: base,
      dirty: false,
      revision: 2,
    });

    await service.stop(PROJECT_ROOT);

    expect(cleanupAfterFormalSave).toHaveBeenCalledOnce();
    expect(cleanupAfterFormalSave).toHaveBeenCalledWith(
      PROJECT_ROOT,
      base.id,
      { onlyFileNames: new Set([sessionFileName]) },
    );
  });

  it('scopes rotation, undo cleanup, and save settlement strictly to session-owned or adopted files (#1610 R01/R03)', async () => {
    const base = project('Base');
    const historicalName = `${base.id}.4102444800000.recovery.json`;
    const historicalPath = path.join(PROJECT_ROOT, 'recovery', historicalName);
    const b1Name = `${base.id}.4102444830000.recovery.json`;
    const b2Name = `${base.id}.4102444860000.recovery.json`;
    const restoredName = `${base.id}.4102444890000.recovery.json`;
    const writeSessionRecovery = vi
      .fn()
      .mockResolvedValueOnce({
        candidate: {
          projectRoot: PROJECT_ROOT,
          recoveryFilePath: path.join(PROJECT_ROOT, 'recovery', b1Name),
          projectId: base.id,
          savedAtMs: 4_102_444_830_000,
          project: base,
        },
        removedFileNames: [],
        cleanupFailures: [],
      })
      .mockResolvedValueOnce({
        candidate: {
          projectRoot: PROJECT_ROOT,
          recoveryFilePath: path.join(PROJECT_ROOT, 'recovery', b2Name),
          projectId: base.id,
          savedAtMs: 4_102_444_860_000,
          project: base,
        },
        removedFileNames: [b1Name],
        cleanupFailures: [],
      })
      .mockResolvedValueOnce({
        candidate: {
          projectRoot: PROJECT_ROOT,
          recoveryFilePath: path.join(PROJECT_ROOT, 'recovery', restoredName),
          projectId: base.id,
          savedAtMs: 4_102_444_890_000,
          project: project('Restored A'),
        },
        removedFileNames: [b2Name],
        cleanupFailures: [],
      });
    const cleanupAfterFormalSave = vi.fn().mockResolvedValue(undefined);
    const service = new AutosaveService({
      recoveryService: {
        recoveryDirectory: (root: string) => new RecoveryService().recoveryDirectory(root),
        writeRecovery: vi.fn().mockResolvedValue({}),
        writeSessionRecovery,
        cleanupAfterFormalSave,
      } as unknown as RecoveryService,
    });
    service.track({
      projectRoot: PROJECT_ROOT,
      project: base,
      dirty: false,
      revision: 0,
    });
    // Undo without any session autosave tick must never delete unknown/historical files.
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Quick edit'),
      dirty: true,
      revision: 1,
    });
    service.update({
      projectRoot: PROJECT_ROOT,
      project: base,
      dirty: false,
      revision: 2,
    });
    await Promise.resolve();
    expect(cleanupAfterFormalSave).not.toHaveBeenCalled();

    // First session tick passes empty owned set -> never deletes historical A.
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Edit B1'),
      dirty: true,
      revision: 3,
    });
    await service.tick(PROJECT_ROOT);
    expect(writeSessionRecovery).toHaveBeenNthCalledWith(
      1,
      PROJECT_ROOT,
      expect.objectContaining({ name: 'Edit B1' }),
      new Set(),
      undefined, // no checkpoint returned by this historical mock
      undefined, // no editor context supplied
      base,
    );

    // Second session tick passes ONLY B1 -> rotates B1 without touching historical A.
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Edit B2'),
      dirty: true,
      revision: 4,
    });
    await service.tick(PROJECT_ROOT);
    expect(writeSessionRecovery).toHaveBeenNthCalledWith(
      2,
      PROJECT_ROOT,
      expect.objectContaining({ name: 'Edit B2' }),
      new Set([b1Name]),
      undefined, // no checkpoint returned by this historical mock
      undefined, // no editor context supplied
      base,
    );
    expect(service.getSessionWrittenRecoveryFileNames(PROJECT_ROOT)).toEqual(
      new Set([b2Name]),
    );

    // Transaction persistence settles ONLY session-owned B2, never historical A.
    expect(
      service.getSettledRecoveryFileNames(PROJECT_ROOT, 'transaction'),
    ).toEqual(new Set([b2Name]));
    // Explicit save before adopting A also settles ONLY B2.
    expect(
      service.getSettledRecoveryFileNames(PROJECT_ROOT, 'explicit-save'),
    ).toEqual(new Set([b2Name]));

    // Once A is explicitly adopted via Main-issued restore receipt, explicit save settles BOTH B2 and A (while transaction still settles only B2).
    const adoptionToken = service.issueRestoreAdoptionToken(PROJECT_ROOT, {
      projectRoot: PROJECT_ROOT,
      recoveryFilePath: historicalPath,
      projectId: base.id,
      savedAtMs: 4_102_444_800_000,
      project: project('Restored A'),
    });
    expect(adoptionToken).toBeTruthy();
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Restored A'),
      dirty: true,
      revision: 5,
      adoptedRecoveryFilePath: historicalPath,
      adoptedRecoveryToken: adoptionToken!,
    });
    expect(
      service.getSettledRecoveryFileNames(PROJECT_ROOT, 'transaction'),
    ).toEqual(new Set([b2Name]));
    expect(
      service.getSettledRecoveryFileNames(PROJECT_ROOT, 'explicit-save'),
    ).toEqual(new Set([b2Name, historicalName]));

    // Adopting a recovery is now an important checkpoint; stopping settles
    // that exact revision without treating the adopted historical file as owned.
    await service.stop(PROJECT_ROOT);
    expect(writeSessionRecovery).toHaveBeenNthCalledWith(
      3, PROJECT_ROOT, expect.objectContaining({ name: 'Restored A' }),
      new Set([b2Name]), undefined, undefined, base,
    );
  });

  it('registers B2 and retains failed B1 for retry when superseded rotation cleanup fails (#1611 R07)', async () => {
    const base = project('Base');
    const b1Name = `${base.id}.4102444830000.recovery.json`;
    const b2Name = `${base.id}.4102444860000.recovery.json`;
    const b3Name = `${base.id}.4102444890000.recovery.json`;
    const writeSessionRecovery = vi
      .fn()
      .mockResolvedValueOnce({
        candidate: {
          projectRoot: PROJECT_ROOT,
          recoveryFilePath: path.join(PROJECT_ROOT, 'recovery', b1Name),
          projectId: base.id,
          savedAtMs: 4_102_444_830_000,
          project: base,
        },
        removedFileNames: [],
        cleanupFailures: [],
      })
      .mockResolvedValueOnce({
        candidate: {
          projectRoot: PROJECT_ROOT,
          recoveryFilePath: path.join(PROJECT_ROOT, 'recovery', b2Name),
          projectId: base.id,
          savedAtMs: 4_102_444_860_000,
          project: base,
        },
        removedFileNames: [],
        cleanupFailures: [
          {
            fileName: b1Name,
            message: 'EACCES: resource busy or locked',
          },
        ],
      })
      .mockResolvedValueOnce({
        candidate: {
          projectRoot: PROJECT_ROOT,
          recoveryFilePath: path.join(PROJECT_ROOT, 'recovery', b3Name),
          projectId: base.id,
          savedAtMs: 4_102_444_890_000,
          project: base,
        },
        removedFileNames: [b1Name, b2Name],
        cleanupFailures: [],
      });
    const cleanupAfterFormalSave = vi.fn().mockResolvedValue(undefined);
    const service = new AutosaveService({
      recoveryService: {
        writeRecovery: vi.fn().mockResolvedValue({}),
        writeSessionRecovery,
        cleanupAfterFormalSave,
      } as unknown as RecoveryService,
    });
    service.track({
      projectRoot: PROJECT_ROOT,
      project: base,
      dirty: false,
      revision: 0,
    });

    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Edit B1'),
      dirty: true,
      revision: 1,
    });
    await service.tick(PROJECT_ROOT);
    expect(service.getSessionWrittenRecoveryFileNames(PROJECT_ROOT)).toEqual(
      new Set([b1Name]),
    );

    // Second tick writes B2 successfully, but deleting B1 fails -> must surface RECOVERY_CLEANUP_FAILED while tracking BOTH B1 and B2!
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Edit B2'),
      dirty: true,
      revision: 2,
    });
    await expect(service.tick(PROJECT_ROOT)).rejects.toMatchObject({
      code: 'RECOVERY_CLEANUP_FAILED',
      projectRoot: PROJECT_ROOT,
    });
    expect(service.getSessionWrittenRecoveryFileNames(PROJECT_ROOT)).toEqual(
      new Set([b1Name, b2Name]),
    );

    // Third tick retries deleting both B1 and B2 and leaves only B3 owned.
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Edit B3'),
      dirty: true,
      revision: 3,
    });
    await service.tick(PROJECT_ROOT);
    expect(writeSessionRecovery).toHaveBeenNthCalledWith(
      3,
      PROJECT_ROOT,
      expect.objectContaining({ name: 'Edit B3' }),
      new Set([b1Name, b2Name]),
      undefined, // no checkpoint returned by this historical mock
      undefined, // no editor context supplied
      base,
    );
    expect(service.getSessionWrittenRecoveryFileNames(PROJECT_ROOT)).toEqual(
      new Set([b3Name]),
    );

    await service.stop(PROJECT_ROOT);
  });

  it('verifies adoption claims via Main-issued single-use receipts and locally rejects invalid claims without blocking autosave (#1611 R10)', async () => {
    const base = project('Base');
    const histAName = `${base.id}.4102444800000.recovery.json`;
    const histAPath = path.join(PROJECT_ROOT, 'recovery', histAName);
    const histXName = `${base.id}.4102444700000.recovery.json`;
    const histXPath = path.join(PROJECT_ROOT, 'recovery', histXName);
    const service = new AutosaveService({
      recoveryService: {
        recoveryDirectory: (root: string) => new RecoveryService().recoveryDirectory(root),
        writeRecovery: vi.fn().mockResolvedValue({}),
      } as unknown as RecoveryService,
    });
    service.track({
      projectRoot: PROJECT_ROOT,
      project: base,
      dirty: false,
      revision: 0,
      openInstanceId: 7,
    });

    // 1. Missing token or unknown forged token -> locally ignored; autosave update STILL succeeds!
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Forged Claim 1'),
      dirty: true,
      revision: 1,
      openInstanceId: 7,
      adoptedRecoveryFilePath: histXPath,
    });
    expect(service.getProjectSnapshot(PROJECT_ROOT)?.project.name).toBe(
      'Forged Claim 1',
    );
    expect(
      service.getSettledRecoveryFileNames(PROJECT_ROOT, 'explicit-save'),
    ).toEqual(new Set());

    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Forged Claim 2'),
      dirty: true,
      revision: 2,
      openInstanceId: 7,
      adoptedRecoveryFilePath: histXPath,
      adoptedRecoveryToken: '00000000-0000-4000-8000-000000000099',
    });
    expect(
      service.getSettledRecoveryFileNames(PROJECT_ROOT, 'explicit-save'),
    ).toEqual(new Set());

    // 2. Issue a real receipt at revision 2, then advance revision without consuming it -> receipt pruned/invalidated!
    const staleToken = service.issueRestoreAdoptionToken(PROJECT_ROOT, {
      projectRoot: PROJECT_ROOT,
      recoveryFilePath: histAPath,
      projectId: base.id,
      savedAtMs: 4_102_444_800_000,
      project: project('Restored A'),
    });
    expect(staleToken).toBeTruthy();
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Intervening Edit'),
      dirty: true,
      revision: 3,
      openInstanceId: 7,
    });
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Late Adoption Attempt'),
      dirty: true,
      revision: 4,
      openInstanceId: 7,
      adoptedRecoveryFilePath: histAPath,
      adoptedRecoveryToken: staleToken!,
    });
    expect(
      service.getSettledRecoveryFileNames(PROJECT_ROOT, 'explicit-save'),
    ).toEqual(new Set());

    // 3. Issue a real receipt for restoredA at revision 4:
    //    - wrong path (histXPath) -> rejected
    //    - valid token/path/identity/revision/dirty BUT divergent independent content B -> rejected (A NOT adopted, update B still succeeds!)
    const restoredA = project('Restored A');
    const mismatchedContentToken = service.issueRestoreAdoptionToken(PROJECT_ROOT, {
      projectRoot: PROJECT_ROOT,
      recoveryFilePath: histAPath,
      projectId: base.id,
      savedAtMs: 4_102_444_800_000,
      project: restoredA,
    });
    expect(mismatchedContentToken).toBeTruthy();
    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Wrong Path Attempt'),
      dirty: true,
      revision: 4,
      openInstanceId: 7,
      adoptedRecoveryFilePath: histXPath,
      adoptedRecoveryToken: mismatchedContentToken!,
    });
    expect(
      service.getSettledRecoveryFileNames(PROJECT_ROOT, 'explicit-save'),
    ).toEqual(new Set());

    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Independent Divergent Content B'),
      dirty: true,
      revision: 5,
      openInstanceId: 7,
      adoptedRecoveryFilePath: histAPath,
      adoptedRecoveryToken: mismatchedContentToken!,
    });
    expect(service.getProjectSnapshot(PROJECT_ROOT)?.project.name).toBe(
      'Independent Divergent Content B',
    );
    expect(
      service.getSettledRecoveryFileNames(PROJECT_ROOT, 'explicit-save'),
    ).toEqual(new Set());

    // 4. Issue a fresh receipt at revision 5 and submit matching restoredA content (with different key order) -> accepted ONCE!
    //    Subsequent legitimate edit C keeps A in explicit-save settlement set.
    const validToken = service.issueRestoreAdoptionToken(PROJECT_ROOT, {
      projectRoot: PROJECT_ROOT,
      recoveryFilePath: histAPath,
      projectId: base.id,
      savedAtMs: 4_102_444_800_000,
      project: restoredA,
    });
    expect(validToken).toBeTruthy();
    const reorderedRestoredA: Project = {
      ...restoredA,
      name: restoredA.name,
      id: restoredA.id,
    };
    service.update({
      projectRoot: PROJECT_ROOT,
      project: reorderedRestoredA,
      dirty: true,
      revision: 6,
      openInstanceId: 7,
      adoptedRecoveryFilePath: histAPath,
      adoptedRecoveryToken: validToken!,
    });
    expect(
      service.getSettledRecoveryFileNames(PROJECT_ROOT, 'explicit-save'),
    ).toEqual(new Set([histAName]));

    service.update({
      projectRoot: PROJECT_ROOT,
      project: project('Post-Restore Legitimate Edit'),
      dirty: true,
      revision: 7,
      openInstanceId: 7,
    });
    expect(
      service.getSettledRecoveryFileNames(PROJECT_ROOT, 'explicit-save'),
    ).toEqual(new Set([histAName]));

    // 5. Mark settled, then try replaying the already-consumed token -> rejected!
    service.markRecoverySettled(PROJECT_ROOT, new Set([histAName]));
    service.update({
      projectRoot: PROJECT_ROOT,
      project: restoredA,
      dirty: true,
      revision: 8,
      openInstanceId: 7,
      adoptedRecoveryFilePath: histAPath,
      adoptedRecoveryToken: validToken!,
    });
    expect(
      service.getSettledRecoveryFileNames(PROJECT_ROOT, 'explicit-save'),
    ).toEqual(new Set());

    // 6. Foreign path traversal or different projectId cannot even mint a receipt.
    expect(
      service.issueRestoreAdoptionToken(PROJECT_ROOT, {
        projectRoot: PROJECT_ROOT,
        recoveryFilePath: path.join(PROJECT_ROOT, '..', 'other.recovery.json'),
        projectId: base.id,
        savedAtMs: 4_102_444_800_000,
        project: project('Traversal'),
      }),
    ).toBeNull();
    expect(
      service.issueRestoreAdoptionToken(PROJECT_ROOT, {
        projectRoot: PROJECT_ROOT,
        recoveryFilePath: histAPath,
        projectId: '99000000-0000-4000-8000-000000000001',
        savedAtMs: 4_102_444_800_000,
        project: project('Wrong ID'),
      }),
    ).toBeNull();

    await service.stop(PROJECT_ROOT);
  });

  it('accepts EditorProjectStore restore normalization (reconcileFlaGraphicLayerOverrides) while still rejecting divergent content (#1611 R10)', async () => {
    const base = project('Normalized Restore Base');
    const shot = base.shots[0]!;
    const layer = shot.layers[0]!;
    const histAName = `${base.id}.4102444800000.recovery.json`;
    const histAPath = path.join(PROJECT_ROOT, 'recovery', histAName);
    // Build a recovery snapshot whose layer source changed relative to `base` while carrying stale FLA transform overrides that EditorProjectStore.restore() strips.
    const alternateImageAsset = base.assets.find(
      (asset) =>
        asset.kind === 'image' &&
        (layer.source.kind !== 'asset' || asset.id !== layer.source.assetId),
    )!;
    expect(alternateImageAsset).toBeDefined();
    const rawRestoredA: Project = {
      ...base,
      name: 'Restored A With Stale Overrides',
      shots: [
        {
          ...shot,
          layers: [
            {
              ...layer,
              source: { kind: 'asset', assetId: alternateImageAsset.id },
              flaGraphicInstanceTransformOverrides: {
                '0': {
                  '["node-1"]': { a: 1, b: 0, c: 0, d: 1, tx: 10, ty: 20 },
                },
              },
            },
            ...shot.layers.slice(1),
          ],
        },
        ...base.shots.slice(1),
      ],
    };

    const store = new EditorProjectStore();
    store.open(PROJECT_ROOT, base);
    const service = new AutosaveService({
      recoveryService: {
        recoveryDirectory: (root: string) => new RecoveryService().recoveryDirectory(root),
        writeRecovery: vi.fn().mockResolvedValue({}),
      } as unknown as RecoveryService,
    });
    service.track({
      projectRoot: PROJECT_ROOT,
      project: base,
      dirty: false,
      revision: 0,
      openInstanceId: store.getProjectInstanceId() ?? undefined,
    });

    const token = service.issueRestoreAdoptionToken(PROJECT_ROOT, {
      projectRoot: PROJECT_ROOT,
      recoveryFilePath: histAPath,
      projectId: base.id,
      savedAtMs: 4_102_444_800_000,
      project: rawRestoredA,
    });
    expect(token).toBeTruthy();

    // EditorProjectStore.restore normalizes rawRestoredA by stripping stale FLA overrides.
    store.restore(rawRestoredA);
    const normalizedSnapshot = store.getSnapshot()!;
    expect(
      normalizedSnapshot.project.shots[0]!.layers[0]!
        .flaGraphicInstanceTransformOverrides,
    ).toBeUndefined();
    expect(JSON.stringify(normalizedSnapshot.project)).not.toBe(
      JSON.stringify(rawRestoredA),
    );

    // Main MUST accept the store-normalized restored snapshot!
    service.update({
      ...normalizedSnapshot,
      openInstanceId: store.getProjectInstanceId() ?? undefined,
      adoptedRecoveryFilePath: histAPath,
      adoptedRecoveryToken: token!,
    });
    expect(
      service.getSettledRecoveryFileNames(PROJECT_ROOT, 'explicit-save'),
    ).toEqual(new Set([histAName]));

    await service.stop(PROJECT_ROOT);
  });
});
