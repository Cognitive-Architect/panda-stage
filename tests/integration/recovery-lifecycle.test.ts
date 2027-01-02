import { createHash, randomUUID } from 'node:crypto';
import {
  access,
  link,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain';
import {
  AutosaveService,
  type AutosaveClock,
} from '../../src/main/services/AutosaveService';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { ProjectOperationCoordinator } from '../../src/main/services/ProjectOperationCoordinator';
import {
  ProjectService,
  type ProjectServiceError,
} from '../../src/main/services/ProjectService';
import {
  RecoveryFileSystemService,
} from '../../src/main/services/RecoveryFileSystemService';
import {
  RecoveryService,
} from '../../src/main/services/RecoveryService';
import {
  ProjectSessionController,
  type ProjectSessionApi,
} from '../../src/renderer/features/recovery/ProjectSessionController';
import { buildProject } from '../unit/domain/testProject';
import { editArsenalNote, restoreArsenalNotes } from '../../src/domain/services/ArsenalNotes';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';

const temporaryParents: string[] = [];
const FIXED_NOW = '2026-07-24T00:00:00.000Z';
const PROJECT_IDS = [
  'a0000000-0000-4000-8000-000000000001',
  'a0000000-0000-4000-8000-000000000002',
];
const RECOVERY_TIME = 4_102_444_800_000;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function newProjectRoot(): Promise<string> {
  const parent = await mkdtemp(
    path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-stage-day13-'),
  );
  temporaryParents.push(parent);
  return path.join(parent, '崩溃 恢复 project 🐼.pandastage');
}

async function createProject(projectRoot: string): Promise<{
  service: ProjectService;
  project: Project;
}> {
  let idIndex = 0;
  const service = new ProjectService({
    now: () => new Date(FIXED_NOW),
    createId: () => PROJECT_IDS[idIndex++]!,
  });
  const created = await service.create(projectRoot, {
    name: 'Formal project',
  });
  return { service, project: created.project };
}

const inertClock: AutosaveClock = {
  setInterval: () =>
    1 as unknown as ReturnType<typeof setInterval>,
  clearInterval: () => undefined,
};

afterEach(async () => {
  await Promise.all(
    temporaryParents.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe('crash recovery lifecycle', () => {
  it('recovers selected historical notes from the pinned recovery snapshot without overwriting present notes', async () => {
    const root = await newProjectRoot();
    const { project: formal } = await createProject(root);
    const project = { ...buildProject(), id: formal.id };
    const shotId = project.shots[0]!.id;
    const add = (base: Project, text: string) => editArsenalNote(base, shotId, { kind: 'add', category: 'repair', timeMs: 0, text }, 'director').project;
    const historical = add(add(add(project, '昨天的修正'), '昨天另一个修正'), '已有场记旧词');
    const [old, later, conflict] = historical.arsenalNotes!;
    const current = add({ ...project, arsenalNotes: [{ ...conflict!, text: '今天改过的词' }] }, '全新场记');
    const service = new RecoveryService({ nowMs: () => RECOVERY_TIME });
    const written = await service.writeRecovery(root, historical);
    const detected = await service.detectLatest(root, formal);
    expect(detected?.snapshotSha256).toBeTruthy();
    const target = { projectRoot: root, recoveryFilePath: written.recoveryFilePath, projectId: project.id,
      savedAtMs: written.savedAtMs, snapshotSha256: detected!.snapshotSha256! };
    const notes = await new RecoveryService().readHistoricalNotes(target, project);
    expect(notes).toEqual(historical.arsenalNotes);
    const store = new EditorProjectStore();
    store.open(root, current);
    const first = store.editProjectWithResult(candidate => restoreArsenalNotes(candidate, notes, [old!.id, conflict!.id]));
    expect(first.value).toEqual([{ id: old!.id, status: 'eligible' }, { id: conflict!.id, status: 'conflict' }]);
    expect(first.project.arsenalNotes).toEqual([...current.arsenalNotes!, old!]);
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()!.project.arsenalNotes).toEqual(current.arsenalNotes);
    const restarted = new EditorProjectStore();
    restarted.open(root, first.project);
    const retry = restarted.editProjectWithResult(candidate => restoreArsenalNotes(candidate, notes, [old!.id, later!.id]));
    expect(retry.value).toEqual([{ id: old!.id, status: 'already-present' }, { id: later!.id, status: 'eligible' }]);
    expect(retry.project.arsenalNotes).toEqual([...first.project.arsenalNotes!, later!]);
    const unavailable = restoreArsenalNotes({ ...project, shots: [] }, notes, [old!.id, randomUUID()]);
    expect(unavailable.value.map(row => row.status)).toEqual(['missing-location', 'missing-source']);
    expect(unavailable.project.arsenalNotes).toBeUndefined();
    await expect(service.readHistoricalNotes({ ...target, recoveryFilePath: path.join(root, 'project.json') }, project))
      .rejects.toMatchObject({ code: 'RECOVERY_INVALID' });
    const before = await readFile(written.recoveryFilePath, 'utf8');
    await expect(service.readHistoricalNotes({ ...target, snapshotSha256: '0'.repeat(64) }, project)).rejects.toMatchObject({ code: 'RECOVERY_CONTEXT_CHANGED' });
    expect(await readFile(written.recoveryFilePath, 'utf8')).toBe(before);
    await writeFile(written.recoveryFilePath, '{corrupt');
    await expect(service.readHistoricalNotes(target, project)).rejects.toMatchObject({ code: 'RECOVERY_INVALID' });
    expect((await new ProjectService().openReadOnly(root)).project).toEqual(formal);
  });

  it('distinguishes shared data from unknown disk release for individual discards', async () => {
    const root = await newProjectRoot();
    const { project } = await createProject(root);
    const recovery = new RecoveryService();
    for (const shared of [true, false]) {
      const entry = await recovery.writeRecovery(root, project);
      const other = path.join(root, 'kept.json');
      if (shared) await link(entry.recoveryFilePath, other);
      const receipt = await recovery.discardCandidateWithReceipt(root, entry.recoveryFilePath, project.id);
      expect(receipt).toEqual({
        removedArtifactBytes: entry.artifactBytes,
        storageStatus: shared ? 'shared-at-removal' : 'unknown',
      });
      if (shared) expect((await readFile(other)).length).toBe(entry.artifactBytes);
    }
  });

  it('retains a selected historical recovery if its contents become unreadable or invalid before explicit cleanup', async () => {
    const root = await newProjectRoot();
    const { project } = await createProject(root);
    const recoveryService = new RecoveryService({ nowMs: () => RECOVERY_TIME });
    const candidate = await recoveryService.writeRecovery(root, { ...project, name: '历史版本' });
    // A selected, valid recovery may become corrupted after the confirmation screen.
    const invalid = '{not a readable historical snapshot';
    await writeFile(candidate.recoveryFilePath, invalid);
    await expect(recoveryService.discardCandidate(root, candidate.recoveryFilePath, project.id))
      .rejects.toMatchObject({ code: 'RECOVERY_INVALID' });
    expect(await readFile(candidate.recoveryFilePath, 'utf8')).toBe(invalid);
    expect((await new ProjectService().openReadOnly(root)).project).toEqual(project);
  });

  it('serializes an in-flight autosave before formal save and leaves the live session clean', async () => {
    const projectRoot = await newProjectRoot();
    const { project: formalProject } = await createProject(projectRoot);
    const formalFilePath = path.join(projectRoot, 'project.json');
    const coordinator = new ProjectOperationCoordinator();
    const recoveryWriteEntered = deferred();
    const releaseRecoveryWrite = deferred();
    let recoveryTime = RECOVERY_TIME;
    const recoveryService = new RecoveryService({
      nowMs: () => recoveryTime,
      fileSystem: new RecoveryFileSystemService({
        afterTemporarySync: async () => {
          recoveryWriteEntered.resolve();
          await releaseRecoveryWrite.promise;
        },
      }),
    });
    const autosave = new AutosaveService({
      recoveryService,
      clock: inertClock,
      coordinator,
    });
    const saveService = new ProjectService({
      coordinator,
      onProjectSaved: async (root, project, revision) => {
        await recoveryService.cleanupAfterFormalSave(root, project.id);
        autosave.markFormalSaved(root, project, revision!);
      },
    });
    const revisionOne = {
      ...formalProject,
      name: 'Autosave revision one',
    };
    const revisionTwo = {
      ...formalProject,
      name: 'Formal revision two',
    };

    autosave.track({
      projectRoot,
      project: formalProject,
      dirty: false,
      revision: 0,
    });
    autosave.update({
      projectRoot,
      project: revisionOne,
      dirty: true,
      revision: 1,
    });
    const autosaveWrite = autosave.tick(projectRoot);
    await recoveryWriteEntered.promise;
    const formalSave = saveService.save(projectRoot, revisionTwo, 2);
    let formalSaveSettled = false;
    void formalSave.finally(() => {
      formalSaveSettled = true;
    });
    await Promise.resolve();
    expect(formalSaveSettled).toBe(false);

    releaseRecoveryWrite.resolve();
    await Promise.all([autosaveWrite, formalSave]);

    expect(
      JSON.parse(await readFile(formalFilePath, 'utf8')),
    ).toMatchObject({ name: 'Formal revision two' });
    expect(await readdir(path.join(projectRoot, 'recovery'))).toEqual([]);
    expect(
      await recoveryService.detectLatest(projectRoot, revisionTwo),
    ).toBeNull();
    expect(autosave.trackedProjectCount()).toBe(1);
    await autosave.tick(projectRoot);
    expect(await readdir(path.join(projectRoot, 'recovery'))).toEqual([]);

    recoveryTime += 30_000;
    const revisionThree = {
      ...revisionTwo,
      name: 'Autosave revision three',
    };
    autosave.update({
      projectRoot,
      project: revisionThree,
      dirty: true,
      revision: 3,
    });
    await autosave.tick(projectRoot);
    const entries = await readdir(path.join(projectRoot, 'recovery'));
    expect(entries).toHaveLength(1);
    expect(entries.some((entry) => entry.endsWith('.tmp'))).toBe(false);
    expect(
      (
        await recoveryService.detectLatest(projectRoot, revisionTwo)
      )?.project.name,
    ).toBe('Autosave revision three');
    console.info(
      `DAY13_SAVE_RACE_EVIDENCE scenario=A formal=revision-2 recoveryAfterSave=0 liveSessions=${autosave.trackedProjectCount()} laterRecovery=revision-3`,
    );
  });

  it('clears an on-disk recovery after undo to baseline before A to B to A', async () => {
    const projectARoot = await newProjectRoot();
    const projectBRoot = await newProjectRoot();
    const projectService = new ProjectService({
      now: () => new Date(FIXED_NOW),
      createId: randomUUID,
    });
    const projectA = (
      await projectService.create(projectARoot, { name: 'History A' })
    ).project;
    await projectService.create(projectBRoot, { name: 'History B' });
    const documents = new Map([
      [projectARoot, await projectService.open(projectARoot)],
      [projectBRoot, await projectService.open(projectBRoot)],
    ]);
    let recoveryTime = RECOVERY_TIME;
    const recoveryService = new RecoveryService({
      nowMs: () => recoveryTime,
    });
    const autosave = new AutosaveService({
      recoveryService,
      clock: inertClock,
    });
    const store = new EditorProjectStore();
    const sessionApi: ProjectSessionApi = {
      open: async (projectRoot) => ({
        ok: true as const,
        value: documents.get(projectRoot)!,
      }),
      openRecent: async (projectRoot, expectedProjectId) => {
        const document = documents.get(projectRoot)!;
        if (document.project.id !== expectedProjectId) {
          throw new Error('Recent project identity mismatch.');
        }
        return { ok: true as const, document };
      },
      track: async (request) => {
        autosave.track(request);
        return { ok: true as const };
      },
      stop: async (projectRoot) => {
        await autosave.stop(projectRoot);
        return { ok: true as const };
      },
      detect: async (projectRoot) => ({
        ok: true as const,
        candidate: await recoveryService.detectLatest(
          projectRoot,
          documents.get(projectRoot)!.project,
        ),
      }),
      confirmSwitch: async () => ({ outcome: 'cancelled' as const }),
    };
    const controller = new ProjectSessionController(sessionApi, store);

    await controller.switchProject(projectARoot);
    const baseline = store.getSnapshot()!;
    const historyEdit = ProjectSchema.parse({
      ...baseline.project,
      name: 'H4_HISTORY_A',
    });
    store.updateProject(historyEdit, 'Create history recovery edit');
    autosave.update(store.getSnapshot()!);
    await autosave.tick(projectARoot);

    const recoveryDirectory = path.join(projectARoot, 'recovery');
    expect(await readdir(recoveryDirectory)).toHaveLength(1);
    expect(
      (
        await recoveryService.detectLatest(
          projectARoot,
          baseline.project,
        )
      )?.project.name,
    ).toBe('H4_HISTORY_A');
    expect(await projectService.open(projectARoot)).toMatchObject({
      project: { name: 'History A' },
    });

    expect(store.undo()).toBe(true);
    const cleanBaseline = store.getSnapshot()!;
    expect(cleanBaseline).toMatchObject({
      dirty: false,
      project: { name: 'History A' },
    });
    autosave.update(cleanBaseline);

    await controller.switchProject(projectBRoot);
    expect(await readdir(recoveryDirectory)).toEqual([]);
    await controller.switchRecentProject(projectARoot, projectA.id);
    expect(controller.getSnapshot().recoveryCandidate).toBeNull();
    expect(await readdir(recoveryDirectory)).toEqual([]);
    expect(store.getSnapshot()).toMatchObject({
      projectRoot: projectARoot,
      dirty: false,
      project: { name: 'History A' },
    });

    recoveryTime += 30_000;
    const realDirtyProject = ProjectSchema.parse({
      ...store.getSnapshot()!.project,
      name: 'Real unsaved recovery edit',
    });
    store.updateProject(realDirtyProject, 'Create real recovery edit');
    autosave.update(store.getSnapshot()!);
    await autosave.tick(projectARoot);
    const realDirtyCandidate = await recoveryService.detectLatest(
      projectARoot,
      projectA,
    );
    expect(realDirtyCandidate?.project.name).toBe(
      'Real unsaved recovery edit',
    );
    expect(store.getSnapshot()).toMatchObject({ dirty: true });

    await controller.closeProject();
  });

  it('preserves formal data, recovery evidence, and the live session when formal save fails', async () => {
    const projectRoot = await newProjectRoot();
    const { project: formalProject } = await createProject(projectRoot);
    const formalFilePath = path.join(projectRoot, 'project.json');
    const formalHash = sha256(await readFile(formalFilePath, 'utf8'));
    const coordinator = new ProjectOperationCoordinator();
    let recoveryTime = RECOVERY_TIME;
    const recoveryService = new RecoveryService({
      nowMs: () => recoveryTime,
    });
    const autosave = new AutosaveService({
      recoveryService,
      clock: inertClock,
      coordinator,
    });
    const revisionOne = {
      ...formalProject,
      name: 'Preserved recovery revision one',
    };
    autosave.track({
      projectRoot,
      project: formalProject,
      dirty: false,
      revision: 0,
    });
    autosave.update({
      projectRoot,
      project: revisionOne,
      dirty: true,
      revision: 1,
    });
    await autosave.tick(projectRoot);
    const [oldRecoveryName] = await readdir(
      path.join(projectRoot, 'recovery'),
    );
    const oldRecoveryPath = path.join(
      projectRoot,
      'recovery',
      oldRecoveryName!,
    );
    const oldRecoveryHash = sha256(
      await readFile(oldRecoveryPath, 'utf8'),
    );
    const injectedFailure = Object.assign(
      new Error('Injected formal save failure.'),
      { code: 'EIO' },
    );
    const saveService = new ProjectService({
      coordinator,
      fileSystem: new ProjectFileSystemService({
        beforeTemporaryWrite: () => {
          throw injectedFailure;
        },
      }),
      onProjectSaved: async (root, project, revision) => {
        await recoveryService.cleanupAfterFormalSave(root, project.id);
        autosave.markFormalSaved(root, project, revision!);
      },
    });
    const revisionTwo = {
      ...revisionOne,
      name: 'Failed formal revision two',
    };
    autosave.update({
      projectRoot,
      project: revisionTwo,
      dirty: true,
      revision: 2,
    });

    let saveError: ProjectServiceError | undefined;
    try {
      await saveService.save(projectRoot, revisionTwo, 2);
    } catch (error) {
      saveError = error as ProjectServiceError;
    }

    expect(saveError).toMatchObject({
      code: 'SAVE_FAILED',
      projectRoot: path.resolve(projectRoot),
    });
    expect(saveError?.cause).toBe(injectedFailure);
    expect(sha256(await readFile(formalFilePath, 'utf8'))).toBe(
      formalHash,
    );
    expect(sha256(await readFile(oldRecoveryPath, 'utf8'))).toBe(
      oldRecoveryHash,
    );
    expect(autosave.trackedProjectCount()).toBe(1);

    recoveryTime += 30_000;
    const revisionThree = {
      ...revisionTwo,
      name: 'Recovery continues at revision three',
    };
    autosave.update({
      projectRoot,
      project: revisionThree,
      dirty: true,
      revision: 3,
    });
    await autosave.tick(projectRoot);
    const entries = await readdir(path.join(projectRoot, 'recovery'));
    expect(entries).toHaveLength(1);
    expect(entries.some((entry) => entry.endsWith('.tmp'))).toBe(false);
    expect(
      (
        await recoveryService.detectLatest(
          projectRoot,
          formalProject,
        )
      )?.project.name,
    ).toBe('Recovery continues at revision three');
    console.info(
      `DAY13_SAVE_RACE_EVIDENCE scenario=B error=${saveError?.code} formalUnchanged=true oldRecoveryUnchanged=true liveSessions=${autosave.trackedProjectCount()} laterRecovery=revision-3`,
    );
  });

  it('restores the latest autosave after a simulated crash without overwriting the formal project', async () => {
    const projectRoot = await newProjectRoot();
    const { project: formalProject } = await createProject(projectRoot);
    const formalFilePath = path.join(projectRoot, 'project.json');
    const formalHashBeforeRecovery = sha256(
      await readFile(formalFilePath, 'utf8'),
    );
    const recoveryTime = RECOVERY_TIME;
    const recoveryService = new RecoveryService({
      nowMs: () => recoveryTime,
    });
    const latestProject = {
      ...formalProject,
      name: 'Latest unsaved edit',
      updatedAt: '2026-07-24T00:00:00.000Z',
    };
    const processBeforeCrash = new AutosaveService({
      recoveryService,
      clock: inertClock,
    });
    processBeforeCrash.track({
      projectRoot,
      project: formalProject,
      dirty: false,
      revision: 0,
    });
    processBeforeCrash.update({
      projectRoot,
      project: latestProject,
      dirty: true,
      revision: 1,
    });
    await processBeforeCrash.tick(projectRoot);

    // Simulate abrupt termination by abandoning the in-memory service without
    // deleting or acknowledging its recovery file, then construct fresh
    // services as a restarted process would.
    const restartedRecoveryService = new RecoveryService();
    const restartedProjectService = new ProjectService();
    const reopened = await restartedProjectService.open(projectRoot);
    const candidate = await restartedRecoveryService.detectLatest(
      projectRoot,
      reopened.project,
    );

    expect(candidate).not.toBeNull();
    expect(candidate?.project).toEqual(latestProject);
    expect(candidate?.project.name).toBe('Latest unsaved edit');
    expect(candidate?.savedAtMs).toBe(recoveryTime);
    expect(path.basename(candidate!.recoveryFilePath)).toBe(
      `${formalProject.id}.${recoveryTime}.recovery.json`,
    );
    expect(sha256(await readFile(formalFilePath, 'utf8'))).toBe(
      formalHashBeforeRecovery,
    );

    const restored = await restartedRecoveryService.restore(
      projectRoot,
      candidate!.recoveryFilePath,
      formalProject.id,
    );
    expect(restored.project).toEqual(latestProject);
    const store = new EditorProjectStore();
    store.open(projectRoot, reopened.project);
    store.restore(restored.project);
    expect(store.getSnapshot()).toMatchObject({
      dirty: true,
      project: { name: 'Latest unsaved edit' },
    });
    expect(sha256(await readFile(formalFilePath, 'utf8'))).toBe(
      formalHashBeforeRecovery,
    );
    console.info(
      `DAY13_CRASH_RECOVERY_EVIDENCE candidate=${path.basename(candidate!.recoveryFilePath)} formalBefore=${formalHashBeforeRecovery} formalAfterRestore=${sha256(await readFile(formalFilePath, 'utf8'))} dirty=${String(store.getSnapshot()!.dirty)}`,
    );

    await restartedRecoveryService.ignore(
      projectRoot,
      candidate!.recoveryFilePath,
      formalProject.id,
    );
    await expect(access(candidate!.recoveryFilePath)).resolves.toBeUndefined();

    const saveService = new ProjectService({
      onProjectSaved: async (root, project) => {
        await restartedRecoveryService.cleanupAfterFormalSave(root, project.id);
      },
    });
    await saveService.save(projectRoot, store.getSnapshot()!.project);

    expect(
      await restartedRecoveryService.detectLatest(
        projectRoot,
        store.getSnapshot()!.project,
      ),
    ).toBeNull();
    expect(await readdir(path.join(projectRoot, 'recovery'))).toEqual([]);
    expect(sha256(await readFile(formalFilePath, 'utf8'))).not.toBe(
      formalHashBeforeRecovery,
    );
  });

  it('keeps only the latest recovery snapshot for a project', async () => {
    const projectRoot = await newProjectRoot();
    const { project } = await createProject(projectRoot);
    let recoveryTime = RECOVERY_TIME;
    const recoveryService = new RecoveryService({
      nowMs: () => recoveryTime,
    });

    await recoveryService.writeRecovery(projectRoot, {
      ...project,
      name: 'First unsaved edit',
    });
    recoveryTime += 30_000;
    const latest = await recoveryService.writeRecovery(projectRoot, {
      ...project,
      name: 'Second unsaved edit',
    });

    expect(await readdir(path.join(projectRoot, 'recovery'))).toEqual([
      path.basename(latest.recoveryFilePath),
    ]);
    expect(
      (
        await recoveryService.detectLatest(projectRoot, project)
      )?.project.name,
    ).toBe('Second unsaved edit');
  });

  it('skips a corrupt recovery without changing the formal project', async () => {
    const projectRoot = await newProjectRoot();
    const { project } = await createProject(projectRoot);
    const formalFilePath = path.join(projectRoot, 'project.json');
    const formalHash = sha256(await readFile(formalFilePath, 'utf8'));
    const corruptPath = path.join(
      projectRoot,
      'recovery',
      `${project.id}.${RECOVERY_TIME}.recovery.json`,
    );
    await writeFile(corruptPath, '{"schemaVersion":1,', 'utf8');

    const candidate = await new RecoveryService().detectLatest(
      projectRoot,
      project,
    );

    expect(candidate).toBeNull();
    expect(sha256(await readFile(formalFilePath, 'utf8'))).toBe(formalHash);
    await expect(access(corruptPath)).resolves.toBeUndefined();
    await expect(
      new RecoveryService().restore(
        projectRoot,
        corruptPath,
        project.id,
      ),
    ).rejects.toMatchObject({
      code: 'RECOVERY_INVALID',
      projectRoot,
    });
    expect(sha256(await readFile(formalFilePath, 'utf8'))).toBe(formalHash);
  });

  it('does not offer a valid recovery that is older than project.json', async () => {
    const projectRoot = await newProjectRoot();
    const { project } = await createProject(projectRoot);
    const recoveryService = new RecoveryService({
      nowMs: () => 0,
    });
    const recovery = await recoveryService.writeRecovery(projectRoot, {
      ...project,
      name: 'Old snapshot',
    });

    expect(
      await recoveryService.detectLatest(projectRoot, project),
    ).toBeNull();
    await expect(access(recovery.recoveryFilePath)).resolves.toBeUndefined();
  });

  it('keeps a validated pending snapshot selectable when a newer recovery has invalid Project identities', async () => {
    const projectRoot = await newProjectRoot();
    const { project } = await createProject(projectRoot);
    const savedAtMs = 1000;
    const service = new RecoveryService({ nowMs: () => savedAtMs });
    const pendingProject = { ...project, name: 'Pending prior session' };
    const pending = await service.writeRecovery(projectRoot, pendingProject);
    const pendingBytes = await readFile(pending.recoveryFilePath, 'utf8');
    const saved = JSON.parse(pendingBytes);
    const brokenPath = path.join(projectRoot, 'recovery', `${project.id}.${RECOVERY_TIME}.recovery.json`);
    await writeFile(brokenPath, JSON.stringify({
      ...saved,
      savedAtMs: RECOVERY_TIME,
      project: {
        ...project,
        subtitleStyles: [...project.subtitleStyles, project.subtitleStyles[0]!],
      },
    }), 'utf8');
    const options = { knownPendingFileNames: new Set([path.basename(pending.recoveryFilePath)]) };
    const detected = await service.detectLatest(projectRoot, project, options);
    expect(detected).toEqual({ ...pending, skippedUnreadable: 1, project: ProjectSchema.parse(pendingProject), staleAgainstFormal: true });
    await expect(service.restore(projectRoot, brokenPath, project.id)).rejects.toMatchObject({
      code: 'RECOVERY_SCHEMA_INVALID',
    });
    expect(await readFile(pending.recoveryFilePath, 'utf8')).toBe(pendingBytes);
  });

  it('does not offer or restore a recovery for another project identity', async () => {
    const projectRoot = await newProjectRoot();
    const { project } = await createProject(projectRoot);
    const formalFilePath = path.join(projectRoot, 'project.json');
    const formalHash = sha256(await readFile(formalFilePath, 'utf8'));
    const recoveryService = new RecoveryService({
      nowMs: () => RECOVERY_TIME,
    });
    const otherProject = {
      ...project,
      id: 'b0000000-0000-4000-8000-000000000001',
      name: 'Another project',
    };
    const otherRecovery = await recoveryService.writeRecovery(
      projectRoot,
      otherProject,
    );

    expect(
      await recoveryService.detectLatest(projectRoot, project),
    ).toBeNull();
    await expect(
      recoveryService.restore(
        projectRoot,
        otherRecovery.recoveryFilePath,
        project.id,
      ),
    ).rejects.toMatchObject({
      code: 'RECOVERY_PROJECT_MISMATCH',
      projectRoot,
    });
    expect(sha256(await readFile(formalFilePath, 'utf8'))).toBe(formalHash);
  });

  it('preserves the previous recovery and removes temporary files when a write fails', async () => {
    const projectRoot = await newProjectRoot();
    const { project } = await createProject(projectRoot);
    let recoveryTime = RECOVERY_TIME;
    const recoveryService = new RecoveryService({
      nowMs: () => recoveryTime,
    });
    const previous = await recoveryService.writeRecovery(projectRoot, {
      ...project,
      name: 'Previous recovery',
    });
    const previousHash = sha256(
      await readFile(previous.recoveryFilePath, 'utf8'),
    );
    recoveryTime += 30_000;
    const injectedFailure = Object.assign(
      new Error('Injected recovery disk failure.'),
      { code: 'EIO' },
    );
    const failingService = new RecoveryService({
      nowMs: () => recoveryTime,
      fileSystem: new RecoveryFileSystemService({
        afterTemporarySync: () => {
          throw injectedFailure;
        },
      }),
    });

    await expect(
      failingService.writeRecovery(projectRoot, {
        ...project,
        name: 'Must not replace previous recovery',
      }),
    ).rejects.toMatchObject({
      code: 'RECOVERY_WRITE_FAILED',
      projectRoot,
    });

    expect(sha256(await readFile(previous.recoveryFilePath, 'utf8'))).toBe(
      previousHash,
    );
    const entries = await readdir(path.join(projectRoot, 'recovery'));
    expect(entries).toEqual([path.basename(previous.recoveryFilePath)]);
    expect(entries.some((entry) => entry.endsWith('.tmp'))).toBe(false);
  });

  it('does not create a missing project root while writing recovery', async () => {
    const sourceRoot = await newProjectRoot();
    const { project } = await createProject(sourceRoot);
    const missingRoot = await newProjectRoot();

    await expect(
      new RecoveryService().writeRecovery(missingRoot, project),
    ).rejects.toMatchObject({
      code: 'RECOVERY_WRITE_FAILED',
      projectRoot: path.resolve(missingRoot),
    });
    await expect(access(missingRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('classifies missing, unreadable, invalid JSON, unsupported version, schema invalid, and stale candidates distinctly (#1610)', async () => {
    const projectRoot = await newProjectRoot();
    const { project } = await createProject(projectRoot);
    const formalFilePath = path.join(projectRoot, 'project.json');
    const formalHash = sha256(await readFile(formalFilePath, 'utf8'));
    const recoveryDir = path.join(projectRoot, 'recovery');
    const service = new RecoveryService({ nowMs: () => RECOVERY_TIME });

    // Seed one valid candidate so we also confirm bad candidates never disable detection of valid ones.
    const valid = await service.writeRecovery(projectRoot, {
      ...project,
      name: 'Valid Recovery Snapshot',
    });

    const missingPath = path.join(
      recoveryDir,
      `${project.id}.${RECOVERY_TIME + 1000}.recovery.json`,
    );
    await expect(
      service.restore(projectRoot, missingPath, project.id),
    ).rejects.toMatchObject({ code: 'RECOVERY_NOT_FOUND' });

    const brokenJsonPath = path.join(
      recoveryDir,
      `${project.id}.${RECOVERY_TIME + 2000}.recovery.json`,
    );
    await writeFile(brokenJsonPath, '{"schemaVersion":1,', 'utf8');
    await expect(
      service.restore(projectRoot, brokenJsonPath, project.id),
    ).rejects.toMatchObject({ code: 'RECOVERY_INVALID' });

    const unsupportedVersionPath = path.join(
      recoveryDir,
      `${project.id}.${RECOVERY_TIME + 3000}.recovery.json`,
    );
    await writeFile(
      unsupportedVersionPath,
      JSON.stringify({
        schemaVersion: 99,
        projectId: project.id,
        savedAtMs: RECOVERY_TIME + 3000,
        project,
      }),
      'utf8',
    );
    await expect(
      service.restore(projectRoot, unsupportedVersionPath, project.id),
    ).rejects.toMatchObject({ code: 'RECOVERY_UNSUPPORTED_VERSION' });

    const schemaInvalidPath = path.join(
      recoveryDir,
      `${project.id}.${RECOVERY_TIME + 4000}.recovery.json`,
    );
    await writeFile(
      schemaInvalidPath,
      JSON.stringify({
        schemaVersion: 1,
        projectId: project.id,
        savedAtMs: RECOVERY_TIME + 4000,
        project: { id: project.id, name: 'Missing required fields' },
      }),
      'utf8',
    );
    await expect(
      service.restore(projectRoot, schemaInvalidPath, project.id),
    ).rejects.toMatchObject({ code: 'RECOVERY_SCHEMA_INVALID' });

    const stalePath = path.join(
      recoveryDir,
      `${project.id}.1000.recovery.json`,
    );
    await writeFile(
      stalePath,
      JSON.stringify({
        schemaVersion: 1,
        projectId: project.id,
        savedAtMs: 1000,
        project,
      }),
      'utf8',
    );
    await expect(
      service.restore(projectRoot, stalePath, project.id),
    ).rejects.toMatchObject({ code: 'RECOVERY_STALE' });

    const readFailFs = new RecoveryFileSystemService();
    readFailFs.readText = async () => {
      throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    };
    const readFailService = new RecoveryService({ fileSystem: readFailFs });
    await expect(
      readFailService.restore(projectRoot, valid.recoveryFilePath, project.id),
    ).rejects.toMatchObject({ code: 'RECOVERY_READ_FAILED' });

    // Valid candidate is still detected even when bad candidates exist alongside it.
    const detected = await service.detectLatest(projectRoot, project);
    expect(detected?.recoveryFilePath).toBe(valid.recoveryFilePath);
    expect(detected?.project.name).toBe('Valid Recovery Snapshot');

    // Ignoring missing or corrupt recovery succeeds non-destructively while rejecting bad paths/IDs.
    await expect(
      service.ignore(projectRoot, missingPath, project.id),
    ).resolves.toBeUndefined();
    await expect(
      service.ignore(projectRoot, brokenJsonPath, project.id),
    ).resolves.toBeUndefined();
    await expect(access(brokenJsonPath)).resolves.toBeUndefined();
    await expect(
      service.ignore(projectRoot, path.join(projectRoot, 'project.json'), project.id),
    ).rejects.toMatchObject({ code: 'RECOVERY_INVALID' });
    await expect(
      service.ignore(
        projectRoot,
        valid.recoveryFilePath,
        'b0000000-0000-4000-8000-000000000099',
      ),
    ).rejects.toMatchObject({ code: 'RECOVERY_PROJECT_MISMATCH' });

    expect(sha256(await readFile(formalFilePath, 'utf8'))).toBe(formalHash);
  });

  it('protects pending pre-existing recovery across autosave rotation and undo until formal save (#1610)', async () => {
    const projectRoot = await newProjectRoot();
    const { project: formalProject } = await createProject(projectRoot);
    const coordinator = new ProjectOperationCoordinator();
    let recoveryTime = RECOVERY_TIME;
    const recoveryService = new RecoveryService({
      nowMs: () => recoveryTime,
    });

    // Prior crashed session leaves Candidate A on disk.
    const candidateA = await recoveryService.writeRecovery(projectRoot, {
      ...formalProject,
      name: 'Prior Unsaved Candidate A',
    });
    const candidateAName = path.basename(candidateA.recoveryFilePath);

    // New reopened session tracks formalProject, detects Candidate A, and edits without restoring A.
    const autosave = new AutosaveService({
      recoveryService,
      clock: inertClock,
      coordinator,
    });
    autosave.track({
      projectRoot,
      project: formalProject,
      dirty: false,
      revision: 0,
    });
    autosave.recordKnownPendingHistoricalFile(
      projectRoot,
      candidateA.recoveryFilePath,
    );

    // Real autosave rotation in the reopened session writes B1, then B2:
    // A must remain protected on disk while B1 rotates out.
    recoveryTime += 30_000;
    autosave.update({
      projectRoot,
      project: { ...formalProject, name: 'Session Edit B1' },
      dirty: true,
      revision: 1,
    });
    await autosave.tick(projectRoot);
    const filesAfterB1 = await readdir(path.join(projectRoot, 'recovery'));
    expect(filesAfterB1).toContain(candidateAName);
    expect(filesAfterB1).toHaveLength(2);

    recoveryTime += 30_000;
    autosave.update({
      projectRoot,
      project: { ...formalProject, name: 'Session Edit B2' },
      dirty: true,
      revision: 2,
    });
    await autosave.tick(projectRoot);
    const filesAfterB2 = await readdir(path.join(projectRoot, 'recovery'));
    expect(filesAfterB2).toContain(candidateAName);
    expect(filesAfterB2).toHaveLength(2);

    // Re-detecting within the active session excludes B2 and still finds protected A.
    const redetected = await recoveryService.detectLatest(
      projectRoot,
      formalProject,
      { excludeFileNames: autosave.getSessionWrittenRecoveryFileNames(projectRoot) },
    );
    expect(redetected?.recoveryFilePath).toBe(candidateA.recoveryFilePath);

    // Candidate A is still restorable!
    const restoredA = await recoveryService.restore(
      projectRoot,
      candidateA.recoveryFilePath,
      formalProject.id,
    );
    expect(restoredA.project.name).toBe('Prior Unsaved Candidate A');

    // Undo back to formal baseline cleans B2 but preserves A.
    autosave.update({
      projectRoot,
      project: formalProject,
      dirty: false,
      revision: 3,
    });
    await autosave.stop(projectRoot);
    const filesAfterUndo = await readdir(path.join(projectRoot, 'recovery'));
    expect(filesAfterUndo).toEqual([candidateAName]);

    // Explicit formal save settles the project and cleans up A.
    const saveService = new ProjectService({
      coordinator,
      onProjectSaved: async (root, savedProject) => {
        await recoveryService.cleanupAfterFormalSave(root, savedProject.id);
      },
    });
    await saveService.save(projectRoot, {
      ...formalProject,
      name: 'Formally Saved Project',
    });
    expect(await readdir(path.join(projectRoot, 'recovery'))).toEqual([]);
  });

  it('never deletes unreadable or unscanned historical recovery files during rotation or undo (#1610 R01)', async () => {
    const projectRoot = await newProjectRoot();
    const { project: formalProject } = await createProject(projectRoot);
    const coordinator = new ProjectOperationCoordinator();
    let recoveryTime = RECOVERY_TIME;
    let blockReadA = false;
    let failDirectoryScan = false;

    const fsService = new RecoveryFileSystemService();
    const originalReadText = fsService.readText.bind(fsService);
    const originalListFiles = fsService.listRecoveryFiles.bind(fsService);
    let candidateAPath = '';
    fsService.readText = async (filePath) => {
      if (blockReadA && path.resolve(filePath) === path.resolve(candidateAPath)) {
        throw Object.assign(new Error('Temporary EACCES on historical A'), {
          code: 'EACCES',
        });
      }
      return originalReadText(filePath);
    };
    fsService.listRecoveryFiles = async (root) => {
      if (failDirectoryScan) {
        throw Object.assign(new Error('Temporary EIO on recovery dir'), {
          code: 'EIO',
        });
      }
      return originalListFiles(root);
    };

    const recoveryService = new RecoveryService({
      fileSystem: fsService,
      nowMs: () => recoveryTime,
    });
    const candidateA = await recoveryService.writeRecovery(projectRoot, {
      ...formalProject,
      name: 'Historical A Under Transient Fault',
    });
    candidateAPath = candidateA.recoveryFilePath;
    const candidateAName = path.basename(candidateAPath);
    const candidateAHash = sha256(await readFile(candidateAPath, 'utf8'));

    // 1. Temporary read failure on A -> autosave B1/B2 rotation + undo must leave A untouched.
    blockReadA = true;
    const autosave = new AutosaveService({
      recoveryService,
      clock: inertClock,
      coordinator,
    });
    autosave.track({
      projectRoot,
      project: formalProject,
      dirty: false,
      revision: 0,
    });
    recoveryTime += 30_000;
    autosave.update({
      projectRoot,
      project: { ...formalProject, name: 'Session B1' },
      dirty: true,
      revision: 1,
    });
    await autosave.tick(projectRoot);
    recoveryTime += 30_000;
    autosave.update({
      projectRoot,
      project: { ...formalProject, name: 'Session B2' },
      dirty: true,
      revision: 2,
    });
    await autosave.tick(projectRoot);
    expect(await originalListFiles(projectRoot)).toContain(candidateAName);
    expect(await originalListFiles(projectRoot)).toHaveLength(2);
    expect(sha256(await readFile(candidateAPath, 'utf8'))).toBe(candidateAHash);

    autosave.update({
      projectRoot,
      project: formalProject,
      dirty: false,
      revision: 3,
    });
    await autosave.stop(projectRoot);
    expect(await originalListFiles(projectRoot)).toEqual([candidateAName]);

    // When read recovers, A is discoverable again!
    blockReadA = false;
    const recoveredAfterReadFix = await recoveryService.detectLatest(
      projectRoot,
      formalProject,
    );
    expect(recoveredAfterReadFix?.recoveryFilePath).toBe(candidateAPath);

    // 2. Directory scan failure is diagnosable and never causes autosave to delete unknown historical A.
    failDirectoryScan = true;
    await expect(
      recoveryService.detectLatest(projectRoot, formalProject),
    ).rejects.toMatchObject({ code: 'RECOVERY_READ_FAILED' });

    const autosave2 = new AutosaveService({
      recoveryService,
      clock: inertClock,
      coordinator,
    });
    autosave2.track({
      projectRoot,
      project: formalProject,
      dirty: false,
      revision: 0,
    });
    recoveryTime += 30_000;
    autosave2.update({
      projectRoot,
      project: { ...formalProject, name: 'Session C During Scan Fault' },
      dirty: true,
      revision: 1,
    });
    await autosave2.tick(projectRoot);
    expect(await originalListFiles(projectRoot)).toContain(candidateAName);
    expect(sha256(await readFile(candidateAPath, 'utf8'))).toBe(candidateAHash);

    // Once directory scan recovers, re-detect finds A while excluding session C.
    failDirectoryScan = false;
    const afterScanRecovery = await recoveryService.detectLatest(
      projectRoot,
      formalProject,
      {
        excludeFileNames:
          autosave2.getSessionWrittenRecoveryFileNames(projectRoot),
      },
    );
    expect(afterScanRecovery?.recoveryFilePath).toBe(candidateAPath);
    await autosave2.stop(projectRoot);
  });

  it('preserves unsettled historical A across real AssetImportService persistence and surfaces stale conflict without auto-overwrite (#1610 R03)', async () => {
    const projectRoot = await newProjectRoot();
    const { project: formalProject } = await createProject(projectRoot);
    const coordinator = new ProjectOperationCoordinator();
    // Use real wall-clock timestamp so AssetImportService's formal write genuinely advances project.json mtime past A.
    const realNow = Date.now();
    const candidateATime = realNow + 100;
    const recoveryService = new RecoveryService({
      nowMs: () => candidateATime,
    });
    const candidateA = await recoveryService.writeRecovery(projectRoot, {
      ...formalProject,
      name: 'Historical A Before Import',
    });
    const candidateAHash = sha256(
      await readFile(candidateA.recoveryFilePath, 'utf8'),
    );

    const autosave = new AutosaveService({
      recoveryService,
      clock: inertClock,
      coordinator,
    });
    const projectService = new ProjectService({
      coordinator,
      getCurrentProjectSnapshot: (root) => autosave.getProjectSnapshot(root),
      onProjectSaved: async (root, savedProject, revision, context) => {
        const source = context?.source ?? 'explicit-save';
        const settled = autosave.getSettledRecoveryFileNames(root, source);
        if (settled && settled.size > 0) {
          await recoveryService.cleanupAfterFormalSave(root, savedProject.id, {
            onlyFileNames: settled,
          });
          autosave.markRecoverySettled(root, settled);
        }
        if (revision !== undefined) {
          autosave.markFormalSaved(root, savedProject, revision);
        }
      },
    });
    autosave.track({
      projectRoot,
      project: formalProject,
      dirty: false,
      revision: 0,
    });
    const initialDetected = await recoveryService.detectLatest(
      projectRoot,
      formalProject,
    );
    expect(initialDetected?.recoveryFilePath).toBe(candidateA.recoveryFilePath);
    expect(initialDetected?.staleAgainstFormal).toBeUndefined();
    autosave.recordKnownPendingHistoricalFile(
      projectRoot,
      candidateA.recoveryFilePath,
    );

    // Wait briefly so project.json mtime after AssetImport is strictly newer than candidateATime.
    await new Promise((resolve) => setTimeout(resolve, 150));

    const importService = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot: (root) => autosave.getProjectSnapshot(root),
    });
    const fixturePng = path.resolve(
      process.cwd(),
      'demo-project/assets/bamboo-background.png',
    );
    const imported = await importService.importCandidates({
      projectRoot,
      baseRevision: 0,
      project: formalProject,
      candidates: [
        { sourcePath: fixturePng, declaredMimeType: 'image/png' },
      ],
    });
    expect(imported.projectChanged).toBe(true);
    expect(imported.project.assets).toHaveLength(1);

    // Historical A must remain byte-exact on disk!
    expect(sha256(await readFile(candidateA.recoveryFilePath, 'utf8'))).toBe(
      candidateAHash,
    );
    // Formal project.json has the newly imported asset!
    const formalAfterImport = await projectService.open(projectRoot);
    expect(formalAfterImport.project.assets).toHaveLength(1);

    // Detect still discovers A, explicitly marked staleAgainstFormal: true (never silently vanishes!).
    const detectedAfterImport = await recoveryService.detectLatest(
      projectRoot,
      formalAfterImport.project,
      {
        excludeFileNames:
          autosave.getSessionWrittenRecoveryFileNames(projectRoot),
        knownPendingFileNames:
          autosave.getKnownPendingHistoricalFileNames(projectRoot),
      },
    );
    expect(detectedAfterImport?.recoveryFilePath).toBe(
      candidateA.recoveryFilePath,
    );
    expect(detectedAfterImport?.staleAgainstFormal).toBe(true);

    // Direct restore is blocked by RECOVERY_STALE so it cannot overwrite the newly imported asset.
    await expect(
      recoveryService.restore(
        projectRoot,
        candidateA.recoveryFilePath,
        formalProject.id,
      ),
    ).rejects.toMatchObject({ code: 'RECOVERY_STALE' });

    // Explicit user-authorized discard removes ONLY A while keeping formal project and assets intact.
    await recoveryService.discardCandidate(
      projectRoot,
      candidateA.recoveryFilePath,
      formalProject.id,
    );
    expect(await readdir(path.join(projectRoot, 'recovery'))).toEqual([]);
    expect((await projectService.open(projectRoot)).project.assets).toHaveLength(
      1,
    );
    await autosave.stop(projectRoot);
  });

  it('scopes session discard to B while preserving historical A, and settles adopted A only on explicit formal save (#1610 R03)', async () => {
    const projectRoot = await newProjectRoot();
    const { project: formalProject } = await createProject(projectRoot);
    const coordinator = new ProjectOperationCoordinator();
    let recoveryTime = RECOVERY_TIME;
    const recoveryService = new RecoveryService({
      nowMs: () => recoveryTime,
    });

    // Two historical recovery snapshots: A (pending) and X (older unrelated historical snapshot).
    const snapshotX = await recoveryService.writeRecovery(projectRoot, {
      ...formalProject,
      name: 'Older Historical X',
    });
    const snapshotXName = path.basename(snapshotX.recoveryFilePath);
    recoveryTime += 10_000;
    const snapshotA = await recoveryService.writeRecovery(
      projectRoot,
      {
        ...formalProject,
        name: 'Pending Historical A',
      },
      { onlyFileNames: new Set() },
    );
    const snapshotAName = path.basename(snapshotA.recoveryFilePath);

    // Session 2 edits B, writes session autosave B, then chooses discard (不保存并切换/退出).
    const autosave2 = new AutosaveService({
      recoveryService,
      clock: inertClock,
      coordinator,
    });
    autosave2.track({
      projectRoot,
      project: formalProject,
      dirty: false,
      revision: 0,
    });
    recoveryTime += 30_000;
    autosave2.update({
      projectRoot,
      project: { ...formalProject, name: 'Discarded Session Edit B' },
      dirty: true,
      revision: 1,
    });
    await autosave2.tick(projectRoot);
    expect(await readdir(path.join(projectRoot, 'recovery'))).toHaveLength(3);

    await autosave2.discard(projectRoot, formalProject.id);
    // Only B was discarded; historical A and X remain intact on disk!
    const afterDiscard = (await readdir(path.join(projectRoot, 'recovery'))).sort();
    expect(afterDiscard).toEqual([snapshotAName, snapshotXName].sort());

    // Session 3 reopens, detects A, explicitly restores A (adopts A), and formally saves -> settles A ONLY, not unrelated X!
    const autosave3 = new AutosaveService({
      recoveryService,
      clock: inertClock,
      coordinator,
    });
    const saveService = new ProjectService({
      coordinator,
      getCurrentProjectSnapshot: (root) => autosave3.getProjectSnapshot(root),
      onProjectSaved: async (root, savedProject, revision, context) => {
        const source = context?.source ?? 'explicit-save';
        const settled = autosave3.getSettledRecoveryFileNames(root, source);
        if (settled && settled.size > 0) {
          await recoveryService.cleanupAfterFormalSave(root, savedProject.id, {
            onlyFileNames: settled,
          });
          autosave3.markRecoverySettled(root, settled);
        }
        if (revision !== undefined) {
          autosave3.markFormalSaved(root, savedProject, revision);
        }
      },
    });
    autosave3.track({
      projectRoot,
      project: formalProject,
      dirty: false,
      revision: 0,
    });
    const restoredA = await recoveryService.restore(
      projectRoot,
      snapshotA.recoveryFilePath,
      formalProject.id,
    );
    const adoptionToken = autosave3.issueRestoreAdoptionToken(
      projectRoot,
      restoredA,
    );
    expect(adoptionToken).toBeTruthy();
    autosave3.update({
      projectRoot,
      project: restoredA.project,
      dirty: true,
      revision: 1,
      adoptedRecoveryFilePath: snapshotA.recoveryFilePath,
      adoptedRecoveryToken: adoptionToken!,
    });
    await saveService.save(projectRoot, restoredA.project, 1);

    // Adopted A is settled and removed; unrelated unsettled X was NOT silently deleted!
    expect(await readdir(path.join(projectRoot, 'recovery'))).toEqual([
      snapshotXName,
    ]);
    // Explicit discard of X cleans X cleanly.
    await recoveryService.discardCandidate(
      projectRoot,
      snapshotX.recoveryFilePath,
      formalProject.id,
    );
    expect(await readdir(path.join(projectRoot, 'recovery'))).toEqual([]);
    await autosave3.stop(projectRoot);
  });

  it('tracks B2 and retains B1 for retry when superseded rotation cleanup fails without resurrecting B (#1611 R07)', async () => {
    const projectRoot = await newProjectRoot();
    const { project: formalProject } = await createProject(projectRoot);
    const coordinator = new ProjectOperationCoordinator();
    let recoveryTime = RECOVERY_TIME;
    let lockedFileName: string | null = null;
    const fileSystem = new RecoveryFileSystemService({
      beforeRemoveFile: (filePath) => {
        if (lockedFileName && path.basename(filePath) === lockedFileName) {
          throw Object.assign(
            new Error(`EACCES: locked ${lockedFileName}`),
            { code: 'EACCES' },
          );
        }
      },
    });
    const recoveryService = new RecoveryService({
      fileSystem,
      nowMs: () => recoveryTime,
    });

    // Historical A already exists before this session starts.
    const snapshotA = await recoveryService.writeRecovery(projectRoot, {
      ...formalProject,
      name: 'Historical A',
    });
    const snapshotAName = path.basename(snapshotA.recoveryFilePath);
    const snapshotAHash = sha256(
      await readFile(snapshotA.recoveryFilePath, 'utf8'),
    );

    const autosave = new AutosaveService({
      recoveryService,
      clock: inertClock,
      coordinator,
    });
    autosave.track({
      projectRoot,
      project: formalProject,
      dirty: false,
      revision: 0,
    });

    // Tick 1 writes B1.
    recoveryTime += 30_000;
    autosave.update({
      projectRoot,
      project: { ...formalProject, name: 'Session Edit B1' },
      dirty: true,
      revision: 1,
    });
    await autosave.tick(projectRoot);
    const ownedAfterB1 = autosave.getSessionWrittenRecoveryFileNames(projectRoot);
    expect(ownedAfterB1.size).toBe(1);
    const [b1Name] = [...ownedAfterB1];

    // Lock B1 so Tick 2 writes B2 atomically, but deleting B1 fails with EACCES.
    lockedFileName = b1Name!;
    recoveryTime += 30_000;
    autosave.update({
      projectRoot,
      project: { ...formalProject, name: 'Session Edit B2' },
      dirty: true,
      revision: 2,
    });
    await expect(autosave.tick(projectRoot)).rejects.toMatchObject({
      code: 'RECOVERY_CLEANUP_FAILED',
      projectRoot: path.resolve(projectRoot),
    });

    // B2 MUST be on disk AND registered in sessionWrittenFileNames; B1 MUST remain tracked; A untouched!
    const ownedAfterB2 = autosave.getSessionWrittenRecoveryFileNames(projectRoot);
    expect(ownedAfterB2.size).toBe(2);
    expect(ownedAfterB2.has(b1Name!)).toBe(true);
    const b2Name = [...ownedAfterB2].find((name) => name !== b1Name)!;
    const filesOnDisk = (await readdir(path.join(projectRoot, 'recovery'))).sort();
    expect(filesOnDisk).toEqual([snapshotAName, b1Name!, b2Name].sort());
    expect(sha256(await readFile(snapshotA.recoveryFilePath, 'utf8'))).toBe(
      snapshotAHash,
    );

    // Excluding session-owned files excludes BOTH B1 and B2, so detectLatest still finds historical A (never resurrects B2!).
    const detected = await recoveryService.detectLatest(
      projectRoot,
      formalProject,
      { excludeFileNames: ownedAfterB2 },
    );
    expect(detected?.recoveryFilePath).toBe(snapshotA.recoveryFilePath);

    // Release the lock on B1, then discard session -> BOTH B1 and B2 are cleaned while historical A stays intact!
    lockedFileName = null;
    await autosave.discard(projectRoot, formalProject.id);
    expect(await readdir(path.join(projectRoot, 'recovery'))).toEqual([
      snapshotAName,
    ]);
    expect(sha256(await readFile(snapshotA.recoveryFilePath, 'utf8'))).toBe(
      snapshotAHash,
    );
    expect(
      (await recoveryService.detectLatest(projectRoot, formalProject))
        ?.recoveryFilePath,
    ).toBe(snapshotA.recoveryFilePath);
  });

  it('keeps genuine legacy pre-upgrade recovery envelopes discoverable as stale after AssetImport and full restart without mutating bytes (#1611 R08)', async () => {
    const projectRoot = await newProjectRoot();
    const { project: formalProject } = await createProject(projectRoot);
    const coordinator = new ProjectOperationCoordinator();

    // Write a genuine legacy pre-upgrade recovery envelope (strictly WITHOUT baseFormalModifiedAtMs!).
    const legacySavedAtMs = Date.now() + 100;
    const legacyFileName = `${formalProject.id}.${legacySavedAtMs}.recovery.json`;
    const legacyFilePath = path.join(projectRoot, 'recovery', legacyFileName);
    const legacyProject: Project = {
      ...formalProject,
      name: 'Legacy Pre-Upgrade Recovery A',
    };
    const legacyEnvelope = {
      schemaVersion: 1,
      projectId: formalProject.id,
      savedAtMs: legacySavedAtMs,
      project: legacyProject,
    };
    await writeFile(
      legacyFilePath,
      `${JSON.stringify(legacyEnvelope, null, 2)}\n`,
      'utf8',
    );
    const legacyHashBefore = sha256(await readFile(legacyFilePath, 'utf8'));
    expect(await readFile(legacyFilePath, 'utf8')).not.toContain(
      'baseFormalModifiedAtMs',
    );

    // Initial detect before AssetImport discovers legacy A as normal (not stale).
    const initialDetected = await new RecoveryService().detectLatest(
      projectRoot,
      formalProject,
    );
    expect(initialDetected?.recoveryFilePath).toBe(legacyFilePath);
    expect(initialDetected?.staleAgainstFormal).toBeUndefined();

    // Advance wall clock so AssetImport formal write strictly advances project.json mtime past legacySavedAtMs.
    await new Promise((resolve) => setTimeout(resolve, 150));

    const recoveryServiceBeforeRestart = new RecoveryService();
    const autosaveBeforeRestart = new AutosaveService({
      recoveryService: recoveryServiceBeforeRestart,
      clock: inertClock,
      coordinator,
    });
    const projectServiceBeforeRestart = new ProjectService({
      coordinator,
      getCurrentProjectSnapshot: (root) =>
        autosaveBeforeRestart.getProjectSnapshot(root),
      onProjectSaved: async (root, savedProject, revision, context) => {
        const source = context?.source ?? 'explicit-save';
        const settled = autosaveBeforeRestart.getSettledRecoveryFileNames(
          root,
          source,
        );
        if (settled && settled.size > 0) {
          await recoveryServiceBeforeRestart.cleanupAfterFormalSave(
            root,
            savedProject.id,
            { onlyFileNames: settled },
          );
          autosaveBeforeRestart.markRecoverySettled(root, settled);
        }
        if (revision !== undefined) {
          autosaveBeforeRestart.markFormalSaved(root, savedProject, revision);
        }
      },
    });
    autosaveBeforeRestart.track({
      projectRoot,
      project: formalProject,
      dirty: false,
      revision: 0,
    });
    const importService = new AssetImportService({
      projectService: projectServiceBeforeRestart,
      getCurrentProjectSnapshot: (root) =>
        autosaveBeforeRestart.getProjectSnapshot(root),
    });
    const fixturePng = path.resolve(
      process.cwd(),
      'demo-project/assets/bamboo-background.png',
    );
    const imported = await importService.importCandidates({
      projectRoot,
      baseRevision: 0,
      project: formalProject,
      candidates: [{ sourcePath: fixturePng, declaredMimeType: 'image/png' }],
    });
    expect(imported.projectChanged).toBe(true);
    await autosaveBeforeRestart.stop(projectRoot);

    // Simulate full app restart: brand-new services with zero in-memory knownPendingFileNames!
    const restartedProjectService = new ProjectService();
    const restartedRecoveryService = new RecoveryService();
    const reopened = await restartedProjectService.open(projectRoot);
    expect(reopened.project.assets).toHaveLength(1);

    // Legacy file bytes MUST be completely untouched (no silent file mutation).
    expect(sha256(await readFile(legacyFilePath, 'utf8'))).toBe(
      legacyHashBefore,
    );

    // Restarted detectLatest MUST still discover legacy A with staleAgainstFormal: true!
    const detectedAfterRestart = await restartedRecoveryService.detectLatest(
      projectRoot,
      reopened.project,
    );
    expect(detectedAfterRestart?.recoveryFilePath).toBe(legacyFilePath);
    expect(detectedAfterRestart?.staleAgainstFormal).toBe(true);
    expect(detectedAfterRestart?.project.name).toBe(
      'Legacy Pre-Upgrade Recovery A',
    );

    // Direct restore MUST still reject with RECOVERY_STALE so imported assets cannot be silently overwritten.
    await expect(
      restartedRecoveryService.restore(
        projectRoot,
        legacyFilePath,
        reopened.project.id,
      ),
    ).rejects.toMatchObject({ code: 'RECOVERY_STALE' });

    // Explicit user-authorized discard cleans legacy A and subsequent detect returns null.
    await restartedRecoveryService.discardCandidate(
      projectRoot,
      legacyFilePath,
      reopened.project.id,
    );
    expect(
      await restartedRecoveryService.detectLatest(projectRoot, reopened.project),
    ).toBeNull();
    expect(
      (await restartedProjectService.open(projectRoot)).project.assets,
    ).toHaveLength(1);
  });

  it('rejects forged or stale adoption claims on Main without deleting historical files or blocking legitimate autosave (#1611 R10)', async () => {
    const projectRoot = await newProjectRoot();
    const { project: formalProject } = await createProject(projectRoot);
    const coordinator = new ProjectOperationCoordinator();
    let recoveryTime = RECOVERY_TIME;
    const recoveryService = new RecoveryService({
      nowMs: () => recoveryTime,
    });

    const snapshotX = await recoveryService.writeRecovery(projectRoot, {
      ...formalProject,
      name: 'Unrestored Historical X',
    });
    const snapshotXName = path.basename(snapshotX.recoveryFilePath);
    const snapshotXHash = sha256(
      await readFile(snapshotX.recoveryFilePath, 'utf8'),
    );
    recoveryTime += 10_000;
    const snapshotA = await recoveryService.writeRecovery(
      projectRoot,
      { ...formalProject, name: 'Historical A' },
      { onlyFileNames: new Set() },
    );
    const snapshotAName = path.basename(snapshotA.recoveryFilePath);
    const snapshotAHash = sha256(
      await readFile(snapshotA.recoveryFilePath, 'utf8'),
    );

    const autosave = new AutosaveService({
      recoveryService,
      clock: inertClock,
      coordinator,
    });
    const projectService = new ProjectService({
      coordinator,
      getCurrentProjectSnapshot: (root) => autosave.getProjectSnapshot(root),
      onProjectSaved: async (root, savedProject, revision, context) => {
        const source = context?.source ?? 'explicit-save';
        const settled = autosave.getSettledRecoveryFileNames(root, source);
        if (settled && settled.size > 0) {
          await recoveryService.cleanupAfterFormalSave(root, savedProject.id, {
            onlyFileNames: settled,
          });
          autosave.markRecoverySettled(root, settled);
        }
        if (revision !== undefined) {
          autosave.markFormalSaved(root, savedProject, revision);
        }
      },
    });
    autosave.track({
      projectRoot,
      project: formalProject,
      dirty: false,
      revision: 0,
      openInstanceId: 3,
    });

    // 1. Forged claim targeting un-restored X (without a Main-issued token) -> locally rejected; edit + formal save still succeed!
    const forgedProject = { ...formalProject, name: 'Normal Edit With Forged Claim' };
    autosave.update({
      projectRoot,
      project: forgedProject,
      dirty: true,
      revision: 1,
      openInstanceId: 3,
      adoptedRecoveryFilePath: snapshotX.recoveryFilePath,
      adoptedRecoveryToken: '00000000-0000-4000-8000-000000000042',
    });
    await projectService.save(projectRoot, forgedProject, 1);

    // Neither X nor A may be deleted by the forged claim!
    expect((await readdir(path.join(projectRoot, 'recovery'))).sort()).toEqual(
      [snapshotAName, snapshotXName].sort(),
    );
    expect(sha256(await readFile(snapshotX.recoveryFilePath, 'utf8'))).toBe(
      snapshotXHash,
    );

    // 2. Restore A to get a real token, but perform an intervening edit before trying to adopt -> stale token rejected!
    const restoredA = await recoveryService.restore(
      projectRoot,
      snapshotA.recoveryFilePath,
      formalProject.id,
    );
    const staleToken = autosave.issueRestoreAdoptionToken(projectRoot, restoredA);
    expect(staleToken).toBeTruthy();
    autosave.update({
      projectRoot,
      project: { ...forgedProject, name: 'Intervening Edit' },
      dirty: true,
      revision: 2,
      openInstanceId: 3,
    });
    const afterStaleAdopt = { ...forgedProject, name: 'Late Stale Adoption' };
    autosave.update({
      projectRoot,
      project: afterStaleAdopt,
      dirty: true,
      revision: 3,
      openInstanceId: 3,
      adoptedRecoveryFilePath: snapshotA.recoveryFilePath,
      adoptedRecoveryToken: staleToken!,
    });
    await projectService.save(projectRoot, afterStaleAdopt, 3);
    expect((await readdir(path.join(projectRoot, 'recovery'))).sort()).toEqual(
      [snapshotAName, snapshotXName].sort(),
    );

    // 2b. Valid token minted for A, but renderer submits independent divergent content B -> A MUST NOT be adopted or deleted when saving B!
    const contentMismatchToken = autosave.issueRestoreAdoptionToken(
      projectRoot,
      restoredA,
    );
    expect(contentMismatchToken).toBeTruthy();
    const independentB = { ...forgedProject, name: 'Independent Content B' };
    autosave.update({
      projectRoot,
      project: independentB,
      dirty: true,
      revision: 4,
      openInstanceId: 3,
      adoptedRecoveryFilePath: snapshotA.recoveryFilePath,
      adoptedRecoveryToken: contentMismatchToken!,
    });
    await projectService.save(projectRoot, independentB, 4);
    expect((await projectService.open(projectRoot)).project.name).toBe(
      'Independent Content B',
    );
    expect((await readdir(path.join(projectRoot, 'recovery'))).sort()).toEqual(
      [snapshotAName, snapshotXName].sort(),
    );
    expect(sha256(await readFile(snapshotA.recoveryFilePath, 'utf8'))).toBe(
      snapshotAHash,
    );
    expect(sha256(await readFile(snapshotX.recoveryFilePath, 'utf8'))).toBe(
      snapshotXHash,
    );

    // 3. Legitimate restore A through EditorProjectStore normalization + valid Main-issued token + follow-up edit -> explicit formal save saves the follow-up edit and settles ONLY A, preserving X!
    const store = new EditorProjectStore();
    store.open(projectRoot, independentB);
    const validToken = autosave.issueRestoreAdoptionToken(projectRoot, restoredA);
    expect(validToken).toBeTruthy();
    store.restore(restoredA.project);
    const normalizedRestoredA = store.getSnapshot()!.project;
    autosave.update({
      projectRoot,
      project: normalizedRestoredA,
      dirty: true,
      revision: 5,
      openInstanceId: 3,
      adoptedRecoveryFilePath: snapshotA.recoveryFilePath,
      adoptedRecoveryToken: validToken!,
    });
    const editedAfterRestore = {
      ...normalizedRestoredA,
      name: 'Restored A Plus Follow-Up Edit',
    };
    autosave.update({
      projectRoot,
      project: editedAfterRestore,
      dirty: true,
      revision: 6,
      openInstanceId: 3,
    });
    await projectService.save(projectRoot, editedAfterRestore, 6);
    expect((await projectService.open(projectRoot)).project.name).toBe(
      'Restored A Plus Follow-Up Edit',
    );
    expect(await readdir(path.join(projectRoot, 'recovery'))).toEqual([
      snapshotXName,
    ]);
    expect(sha256(await readFile(snapshotX.recoveryFilePath, 'utf8'))).toBe(
      snapshotXHash,
    );
    await autosave.stop(projectRoot);
  });
});
