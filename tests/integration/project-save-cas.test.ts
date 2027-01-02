import {
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectSchema, ShotService, migrateProject, type Project } from '../../src/domain';
import exampleProject from '../../demo-project/project-v1.example.json';
import {
  ProjectFileSystemService,
} from '../../src/main/services/ProjectFileSystemService';
import {
  ProjectService,
  ProjectServiceError,
} from '../../src/main/services/ProjectService';
import { ProjectOperationCoordinator } from '../../src/main/services/ProjectOperationCoordinator';
import { AutosaveService } from '../../src/main/services/AutosaveService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import { saveCurrentProject } from '../../src/renderer/features/recovery/saveCurrentProject';
import { ProjectSessionController } from '../../src/renderer/features/recovery/ProjectSessionController';
import { EditorShellSession } from '../../src/renderer/shell/EditorShell';
import type { AutosaveShotUpdateRequest } from '../../src/shared/recovery-api';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type {
  ProjectOperationResponse,
  ProjectSaveRequest,
  ProjectTrackedSaveRequest,
} from '../../src/shared/project-api';

const temporaryParents: string[] = [];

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

async function createRoot(): Promise<string> {
  const parent = await mkdtemp(
    path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-stage-project-save-cas-'),
  );
  temporaryParents.push(parent);
  return path.join(parent, '角色 保存 CAS 🐼.pandastage');
}

function revision(project: Project, value: number): Project {
  return ProjectSchema.parse({
    ...project,
    name: `Revision ${value}`,
    updatedAt: `2026-07-25T08:${String(value).padStart(2, '0')}:00.000Z`,
  });
}

function quietClock() {
  return {
    setInterval: () => 1 as unknown as ReturnType<typeof setInterval>,
    clearInterval: () => undefined,
  };
}

function responseApi(projectService: ProjectService) {
  return {
    save: async (
      request: ProjectSaveRequest,
    ): Promise<ProjectOperationResponse> => {
      try {
        return {
          ok: true,
          value: await projectService.save(
            request.projectRoot,
            request.project,
            request.revision,
          ),
        };
      } catch (error) {
        const normalized = error as ProjectServiceError;
        return {
          ok: false,
          error: {
            code: normalized.code,
            message: normalized.message,
            projectRoot: normalized.projectRoot,
            ...(normalized.currentProject
              ? { currentProject: normalized.currentProject }
              : {}),
            ...(normalized.currentRevision !== undefined
              ? { currentRevision: normalized.currentRevision }
              : {}),
          },
        };
      }
    },
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryParents.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe('generic project save Main-side CAS', () => {
  it('excludes a second writer using the same physical project until the replacement finishes', async () => {
    const root = await createRoot();
    const other = new ProjectService();
    const { project } = await other.create(root, { name: 'Writers' });
    const alias = path.join(path.dirname(root), 'alias.pandastage');
    await symlink(root, alias, 'junction');
    const saving = new ProjectService({
      fileSystem: new ProjectFileSystemService({
        beforeAtomicReplace: async () => {
          await expect(other.save(alias, revision(project, 2))).rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
        },
      }),
    });
    await saving.save(root, revision(project, 1));
    expect((await other.open(alias)).project.name).toBe('Revision 1');
    await other.save(alias, revision(project, 3));
    expect((await saving.open(root)).project.name).toBe('Revision 3');
  });

  it('preserves a same-id external change made after the transaction read and before replacement', async () => {
    const root = await createRoot();
    const { project } = await new ProjectService().create(root, { name: 'Late change' });
    const external = JSON.stringify(revision(project, 2));
    const saved = vi.fn();
    const service = new ProjectService({
      fileSystem: new ProjectFileSystemService({
        beforeAtomicReplace: async ({ targetPath }) => writeFile(targetPath, external),
      }),
      onProjectSaved: saved,
    });
    await expect(service.transact(root, tx => tx.save(revision(project, 1))))
      .rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
    expect(await readFile(path.join(root, 'project.json'), 'utf8')).toBe(external);
    expect((await readdir(root)).filter(name => name.endsWith('.tmp'))).toEqual([]);
    expect(saved).not.toHaveBeenCalled();
  });

  it('does not acknowledge a pinned transaction after its live editor alias moves to a different copy', async () => {
    const root = await createRoot();
    const other = await createRoot();
    const { project } = await new ProjectService().create(root, { name: 'Shared' });
    await new ProjectService({ createId: () => project.id }).create(other, { name: 'Different copy' });
    const alias = path.join(path.dirname(root), 'editor.pandastage');
    await symlink(root, alias, 'junction');
    const service = new ProjectService({
      fileSystem: new ProjectFileSystemService({
        beforeAtomicReplace: async () => {
          await rm(alias, { force: true });
          await symlink(other, alias, 'junction');
        },
      }),
    });
    await expect(service.transact(root, tx => tx.save(revision(project, 1)), alias))
      .rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
    expect((await service.open(root)).project.name).toBe('Shared');
    expect((await service.open(alias)).project.name).toBe('Different copy');
  });

  it('rejects revision 5 at the atomic replace boundary after Main and Renderer advance to revision 6', async () => {
    const root = await createRoot();
    const bootstrap = new ProjectService({
      createId: () => '19500000-0000-4000-8000-000000000001',
      now: () => new Date('2026-07-25T08:00:00.000Z'),
    });
    const created = await bootstrap.create(root, { name: 'CAS project' });
    const revisionFive = revision(created.project, 5);
    const revisionSix = revision(created.project, 6);
    await bootstrap.save(root, revisionFive, 5);

    let recoveryTime = 4_102_444_800_000;
    const recovery = new RecoveryService({
      nowMs: () => recoveryTime++,
    });
    const coordinator = new ProjectOperationCoordinator();
    const autosave = new AutosaveService({
      recoveryService: recovery,
      coordinator,
      clock: quietClock(),
    });
    autosave.track({
      projectRoot: root,
      project: revisionFive,
      dirty: true,
      revision: 5,
    });
    await autosave.tick(root);

    const enteredCommitBoundary = deferred();
    const releaseCommitBoundary = deferred();
    const onProjectSaved = vi.fn();
    const service = new ProjectService({
      coordinator,
      getCurrentProjectSnapshot: (projectRoot) =>
        autosave.getProjectSnapshot(projectRoot),
      fileSystem: new ProjectFileSystemService({
        beforeAtomicReplace: async () => {
          enteredCommitBoundary.resolve();
          await releaseCommitBoundary.promise;
        },
      }),
      onProjectSaved,
    });
    const renderer = new EditorProjectStore();
    renderer.open(root, created.project);
    for (let value = 1; value <= 5; value += 1) {
      renderer.updateProject(
        value === 5 ? revisionFive : revision(created.project, value),
      );
    }

    const saving = saveCurrentProject(responseApi(service), renderer);
    await enteredCommitBoundary.promise;
    renderer.updateProject(revisionSix);
    autosave.update({
      projectRoot: root,
      project: revisionSix,
      dirty: true,
      revision: 6,
    });
    await writeFile(
      path.join(root, 'project.json'),
      `${JSON.stringify(revisionSix, null, 2)}\n`,
      'utf8',
    );
    const latestRecovery = await recovery.writeRecovery(root, revisionSix);
    releaseCommitBoundary.resolve();
    const result = await saving;

    expect(result).toMatchObject({
      ok: false,
      savedRevision: 5,
      error: {
        code: 'PROJECT_SAVE_STALE_REVISION',
        currentRevision: 6,
        currentProject: { name: 'Revision 6' },
      },
    });
    expect(
      JSON.parse(await readFile(path.join(root, 'project.json'), 'utf8')),
    ).toMatchObject({ name: 'Revision 6' });
    expect(
      JSON.parse(await readFile(latestRecovery.recoveryFilePath, 'utf8')),
    ).toMatchObject({ project: { name: 'Revision 6' } });
    expect(autosave.getProjectSnapshot(root)).toMatchObject({
      project: { name: 'Revision 6' },
      dirty: true,
      revision: 6,
    });
    expect(renderer.getSnapshot()).toMatchObject({
      project: { name: 'Revision 6' },
      dirty: true,
      revision: 6,
    });
    expect(onProjectSaved).not.toHaveBeenCalled();
    expect(
      (await readdir(root)).filter((name) => name.endsWith('.tmp')),
    ).toEqual([]);
  });

  it('commits a matching authoritative revision and only then cleans recovery and marks the session saved', async () => {
    const root = await createRoot();
    const bootstrap = new ProjectService({
      createId: () => '19500000-0000-4000-8000-000000000002',
    });
    const created = await bootstrap.create(root, { name: 'normal save' });
    const revisionSix = revision(created.project, 6);
    const recovery = new RecoveryService({
      nowMs: () => 4_102_444_800_100,
    });
    const coordinator = new ProjectOperationCoordinator();
    const autosave = new AutosaveService({
      recoveryService: recovery,
      coordinator,
      clock: quietClock(),
    });
    autosave.track({
      projectRoot: root,
      project: revisionSix,
      dirty: true,
      revision: 6,
    });
    await autosave.tick(root);
    const service = new ProjectService({
      coordinator,
      getCurrentProjectSnapshot: (projectRoot) =>
        autosave.getProjectSnapshot(projectRoot),
      onProjectSaved: async (projectRoot, project, savedRevision) => {
        await recovery.cleanupAfterFormalSave(projectRoot, project.id);
        autosave.markFormalSaved(
          projectRoot,
          project,
          savedRevision!,
        );
      },
    });

    await expect(service.save(root, revisionSix, 6)).resolves.toMatchObject({
      project: { name: 'Revision 6' },
    });
    expect(autosave.getProjectSnapshot(root)).toMatchObject({
      project: { name: 'Revision 6' },
      dirty: false,
      revision: 6,
    });
    expect(await readdir(path.join(root, 'recovery'))).toEqual([]);
    expect(
      (await readdir(root)).filter((name) => name.endsWith('.tmp')),
    ).toEqual([]);
  });
});


describe('formal tracked Project save', () => {
  it('keeps each open editor visible to a separate background owner until its own release', async () => {
    const root = await createRoot(), alias = path.join(path.dirname(root), 'alias.pandastage');
    const { project } = await new ProjectService().create(root, { name: 'Shared' });
    await symlink(root, alias, 'junction');
    const editor = () => new AutosaveService({ recoveryService: new RecoveryService(), clock: quietClock() });
    const first = editor(), second = editor(), background = editor();
    const opening = { projectRoot: alias, project, revision: 0, dirty: false, openInstanceId: 1 };
    first.track(opening);
    try {
      expect(background.editorOwns(root)).toBe(true);
      expect(background.editorOwns(root, true)).toBe(false);
      second.track({ ...opening, projectRoot: root });
      second.update({ ...opening, projectRoot: root, project: revision(project, 1), revision: 1, dirty: true });
      expect(first.editorOwns(root, true)).toBe(true);
      expect(background.editorOwns(alias, true)).toBe(true);
      second.update({ ...opening, projectRoot: root, revision: 2, dirty: false });
      expect(background.editorOwns(root, true)).toBe(false);
      second.update({ ...opening, projectRoot: root, project: revision(project, 3), revision: 3, dirty: true });
      await first.stopAll();
      expect(background.editorOwns(alias)).toBe(true);
      const finish = await second.discard(root, project.id, { retainTracking: true });
      expect(background.editorOwns(root)).toBe(true);
      finish?.();
      expect(background.editorOwns(root)).toBe(false);
      expect(background.editorOwns(root, true)).toBe(false);
    } finally {
      await first.stopAll();
      await second.stopAll();
    }
  });

  it('keeps the editor usable but defers background writes if local lease storage is unavailable', async () => {
    const root = await createRoot();
    const { project } = await new ProjectService().create(root, { name: 'Writable project' });
    const editor = new AutosaveService({ recoveryService: new RecoveryService(), clock: quietClock() });
    const worker = new AutosaveService({ recoveryService: new RecoveryService(), clock: quietClock() });
    // Deliberately point the local storage directory at an existing file.
    vi.stubEnv('LOCALAPPDATA', path.join(root, 'project.json'));
    try {
      editor.track({ projectRoot: root, project, revision: 0, dirty: false });
      editor.update({ projectRoot: root, project: revision(project, 1), revision: 1, dirty: true });
      expect(editor.getProjectSnapshot(root)?.project.name).toBe('Revision 1');
      expect(worker.editorOwns(root)).toBe(true);
      expect(worker.editorOwns(root, true)).toBe(true);
      vi.unstubAllEnvs(); // Storage returns while the same editor is still dirty.
      expect(worker.editorOwns(root)).toBe(true);
      expect(worker.editorOwns(root, true)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await editor.stopAll();
    }
  });

  it('never sends a recovery to a path that was unavailable at tracking and now points at a copy', async () => {
    const root = await createRoot(), alias = path.join(path.dirname(root), 'missing.pandastage');
    const { project } = await new ProjectService().create(root, { name: 'Identical copy' });
    const editor = new AutosaveService({ recoveryService: new RecoveryService(), clock: quietClock() });
    const opening = { projectRoot: alias, project, revision: 0, dirty: false, openInstanceId: 1 };
    editor.track(opening);
    editor.update({ ...opening, project: revision(project, 1), revision: 1, dirty: true });
    await symlink(root, alias, 'junction');
    await expect(editor.tick(alias)).rejects.toMatchObject({ code: 'RECOVERY_CONTEXT_CHANGED' });
    expect(await readdir(path.join(root, 'recovery'))).toEqual([]);
    expect(editor.getProjectSnapshot(alias)?.dirty).toBe(true);
    await editor.stopAll();
  });

  it('recognizes a late backup from an older editor even when the formal timestamp and ID match', async () => {
    const root = await createRoot(), other = new ProjectService();
    const { project } = await other.create(root, { name: 'Original' });
    const recoveryService = new RecoveryService({ nowMs: () => Date.now() + 5_000 });
    const editor = new AutosaveService({ recoveryService, clock: quietClock() });
    const opening = { projectRoot: root, project, revision: 0, dirty: false, openInstanceId: 1 };
    editor.track(opening);
    editor.update({ ...opening, project: revision(project, 1), revision: 1, dirty: true });
    await other.save(root, { ...project, name: 'Other window' });
    await editor.tick(root);
    await editor.stopAll();
    const reopened = new RecoveryService();
    const formal = (await other.open(root)).project;
    const candidate = await reopened.detectLatest(root, formal);
    expect(candidate).toMatchObject({ staleAgainstFormal: true, project: { name: 'Revision 1' } });
    await expect(reopened.restore(root, candidate!.recoveryFilePath, project.id))
      .rejects.toMatchObject({ code: 'RECOVERY_STALE' });
    expect((await other.open(root)).project.name).toBe('Other window');
  });

  it('keeps the original physical directory reserved for the editor while a background writer checks it', async () => {
    const root = await createRoot(), other = await createRoot();
    const { project } = await new ProjectService().create(root, { name: 'Open editor' });
    await new ProjectService().create(other, { name: 'Separate target' });
    const alias = path.join(path.dirname(root), 'editor.pandastage');
    await symlink(root, alias, 'junction');
    const autosave = new AutosaveService({ recoveryService: new RecoveryService(), clock: quietClock() });
    const editorOwns = (file: string) => autosave.editorOwns(file);
    const initial = { projectRoot: alias, project, revision: 0, openInstanceId: 1, dirty: false };
    autosave.track(initial);
    expect(editorOwns(root)).toBe(true);
    expect(autosave.editorOwns(root, true)).toBe(false);
    autosave.update({ ...initial, project: revision(project, 1), revision: 1, dirty: true });
    await rm(alias, { force: true });
    await symlink(other, alias, 'junction');
    expect(editorOwns(root)).toBe(true);
    expect(autosave.editorOwns(root, true)).toBe(true);
    expect(editorOwns(other)).toBe(false);
    await autosave.stop(alias);
    expect(editorOwns(root)).toBe(false);
  });

  it.each(['directory', 'alias'])('pins the tracked %s before an identical copy replaces the editor path', async kind => {
    const root = await createRoot(), other = await createRoot();
    const base = new ProjectService();
    const { project } = await base.create(root, { name: 'Source' });
    await base.create(other, { name: 'Copy' });
    const content = await readFile(path.join(root, 'project.json'));
    await writeFile(path.join(other, 'project.json'), content);
    const parked = path.join(path.dirname(root), 'parked.pandastage');
    const live = kind === 'alias' ? path.join(path.dirname(root), 'editor.pandastage') : root;
    if (kind === 'alias') await symlink(root, live, 'junction');
    const autosave = new AutosaveService({ recoveryService: new RecoveryService(), clock: quietClock() });
    const initial = { projectRoot: live, project, revision: 0, openInstanceId: 1, dirty: false };
    autosave.track(initial);
    const draft = revision(project, 1);
    autosave.update({ ...initial, project: draft, revision: 1, dirty: true });
    const service = new ProjectService({
      getCurrentProjectSnapshot: file => autosave.borrowValidatedSnapshot(file),
      borrowSaveOwner: file => autosave.borrowSaveOwner(file),
    });
    if (kind === 'alias') {
      await rm(live, { force: true });
      await symlink(other, live, 'junction');
    } else {
      await rename(root, parked);
      await rename(other, root);
    }
    await expect(service.save(live, draft, 1)).rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
    for (const file of [live, kind === 'alias' ? root : parked]) expect(await readFile(path.join(file, 'project.json'))).toEqual(content);
    if (kind === 'alias') {
      await autosave.tick(live);
      expect(await readdir(path.join(root, 'recovery'))).toHaveLength(1);
    } else await expect(autosave.tick(live)).rejects.toMatchObject({ code: 'RECOVERY_CONTEXT_CHANGED' });
    expect(await readdir(path.join(live, 'recovery'))).toEqual([]);
    expect(autosave.getProjectSnapshot(live)?.dirty).toBe(true);
    await autosave.stopAll();
  });

  it('does not settle a late tracked save into a reopened editor of the same project', async () => {
    const root = await createRoot();
    const autosave = new AutosaveService({ recoveryService: new RecoveryService(), clock: quietClock() });
    const cleanup = deferred(), resume = deferred();
    const service = new ProjectService({
      getCurrentProjectSnapshot: file => autosave.borrowValidatedSnapshot(file),
      borrowTrackedProjectForSave: proof => autosave.borrowTrackedProjectForSave(proof),
      borrowSaveOwner: file => autosave.borrowSaveOwner(file),
      onProjectSaved: async (file, saved, number, context) => {
        cleanup.resolve();
        await resume.promise;
        autosave.markFormalSaved(file, saved, number!, context?.owner);
      },
    });
    const { project } = await service.create(root, { name: 'Late reply' });
    const original = { projectRoot: root, project, openInstanceId: 3, revision: 0, dirty: false };
    autosave.track(original);
    const updateToken = autosave.update({ ...original, project: revision(project, 8), revision: 8, dirty: true });
    const saving = service.saveTracked({ projectRoot: root, projectId: project.id, openInstanceId: 3, revision: 8, updateToken });
    await cleanup.promise;
    await autosave.stop(root);
    const reopened = { ...original, project: (await service.open(root)).project, openInstanceId: 8 };
    autosave.track(reopened);
    const draft = { ...reopened, project: revision(project, 1), revision: 1, dirty: true };
    autosave.update(draft);
    resume.resolve();
    await saving;
    expect(autosave.getProjectSnapshot(root)).toMatchObject(draft);
    expect(autosave.getSavedProjectForRoot(root)).toEqual(reopened.project);
    await autosave.stopAll();
  });

  it.each(['close', 'switch'])('keeps the last formal baseline through a cancelled %s without accepting an external edit', async action => {
    const root = await createRoot(), next = await createRoot();
    const other = new ProjectService();
    const { project } = await other.create(root, { name: 'Original' });
    await other.create(next, { name: 'Temporary target' });
    const autosave = new AutosaveService({ recoveryService: new RecoveryService(), clock: quietClock() });
    const service = new ProjectService({
      getCurrentProjectSnapshot: file => autosave.borrowValidatedSnapshot(file),
      borrowSaveOwner: file => autosave.borrowSaveOwner(file),
      onProjectSaved: (file, saved, number) => autosave.markFormalSaved(file, saved, number!),
    });
    const store = new EditorProjectStore();
    const controller = new ProjectSessionController({
      open: async file => ({ ok: true, value: await service.open(file) }),
      openRecent: vi.fn(), detect: async () => ({ ok: true, candidate: null }),
      track: async request => { autosave.track(request); return { ok: true }; },
      stop: async file => { await autosave.stop(file); return { ok: true }; },
      confirmSwitch: async request => {
        await autosave.discard(request.projectRoot, request.project.id);
        return { outcome: 'discarded' };
      },
    }, store);
    await controller.switchProject(root);
    const check = () => { if (!autosave.borrowValidatedSnapshot(root)) throw new Error('cancel after teardown'); };
    const rollback = async (number: number) => {
      store.updateProject(revision(project, number));
      autosave.update({ ...store.getSnapshot()!, openInstanceId: store.getProjectInstanceId()! });
      await expect(action === 'close' ? controller.closeProject(check) :
        controller.switchProject(next, { check, choice: 'discard' })).rejects.toThrow('cancel after teardown');
      expect(autosave.getProjectSnapshot(root)).toMatchObject({ dirty: true, revision: number });
    };
    await rollback(1);
    expect(await saveCurrentProject(responseApi(service), store)).toMatchObject({ ok: true, acknowledgement: 'current' });
    expect((await other.open(root)).project.name).toBe('Revision 1');
    await other.save(root, revision(project, 3));
    await rollback(2);
    expect(await saveCurrentProject(responseApi(service), store)).toMatchObject({
      ok: false, error: { code: 'PROJECT_SAVE_STALE_REVISION' },
    });
    expect(autosave.getSavedProjectForRoot(root)?.name).toBe('Revision 1');
    expect((await other.open(root)).project.name).toBe('Revision 3');
    expect(store.getSnapshot()?.dirty).toBe(true);
    await autosave.stopAll();
  });

  it('keeps a second editor’s saved version and the first dirty draft across a directory alias', async () => {
    const root = await createRoot();
    const alias = path.join(path.dirname(root), 'alias.pandastage');
    const other = new ProjectService();
    const { project } = await other.create(root, { name: 'Shared project' });
    await symlink(root, alias, 'junction');
    const autosave = new AutosaveService({ recoveryService: new RecoveryService(), clock: quietClock() });
    const initial = { projectRoot: alias, openInstanceId: 1, revision: 0, project, dirty: false };
    autosave.track(initial);
    const draft = new ShotService().create(project, { name: 'Local shot', durationMs: 1000 });
    const token = autosave.update({ ...initial, project: draft, revision: 1, dirty: true });
    await autosave.tick(alias);
    const recovered = await readdir(path.join(root, 'recovery'));
    expect(recovered).toHaveLength(1);
    const saved = vi.fn();
    const service = new ProjectService({
      borrowTrackedProjectForSave: request => autosave.borrowTrackedProjectForSave(request),
      getCurrentProjectSnapshot: file => autosave.borrowValidatedSnapshot(file),
      borrowSaveOwner: file => autosave.borrowSaveOwner(file),
      onProjectSaved: saved,
    });
    // Same identity and timestamp. The other process has committed different content.
    const external = { ...project, name: 'Externally saved' };
    await other.save(root, external);
    const before = await readFile(path.join(root, 'project.json'));
    await expect(service.saveTracked({ projectRoot: alias, projectId: project.id, openInstanceId: 1,
      revision: 1, updateToken: token })).rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
    await expect(service.save(alias, draft, 1)).rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
    await expect(service.transact(root, tx => tx.save(draft, 1), alias))
      .rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
    const copy = await service.saveAsCopy({ projectRoot: alias, project: draft, revision: 1, openInstanceId: 1,
      parentDirectory: path.dirname(root), projectName: 'Local version' }, () => undefined);
    expect((await other.open(copy.projectRoot)).project.shots).toEqual(draft.shots);
    expect(await readFile(path.join(root, 'project.json'))).toEqual(before);
    expect(await readdir(path.join(root, 'recovery'))).toEqual(recovered);
    expect(autosave.getProjectSnapshot(alias)).toMatchObject({ dirty: true, project: draft });
    expect(saved).not.toHaveBeenCalled();
    await autosave.stopAll();
  });

  it.each([false, true])('keeps the formal baseline through a late reply and allows the next save (stopped: %s)', async stopped => {
    const root = await createRoot();
    const autosave = new AutosaveService({ recoveryService: new RecoveryService(), clock: quietClock() });
    const service = new ProjectService({
      getCurrentProjectSnapshot: file => autosave.borrowValidatedSnapshot(file),
      borrowSaveOwner: file => autosave.borrowSaveOwner(file),
      onProjectSaved: async (file, saved, number, context) => {
        const draft = { projectRoot: file, project: revision(saved, 2), revision: 2, openInstanceId: 3, dirty: true };
        if (number === 1) {
          autosave.update(draft);
          if (stopped) await autosave.stop(file);
        }
        autosave.markFormalSaved(file, saved, number!, context?.owner);
        if (number === 1 && stopped) autosave.track(draft);
      },
    });
    const { project } = await service.create(root, { name: 'Late acknowledgement' });
    autosave.track({ projectRoot: root, project, revision: 0, dirty: false });
    const first = revision(project, 1);
    autosave.update({ projectRoot: root, project: first, revision: 1, dirty: true });
    await service.save(root, first, 1);
    expect(autosave.getProjectSnapshot(root)).toMatchObject({ dirty: true, revision: 2 });
    expect(autosave.getSavedProjectForRoot(root)).toEqual(first);
    await service.save(root, revision(project, 2), 2);
    expect(autosave.getProjectSnapshot(root)).toMatchObject({ dirty: false, revision: 2 });
    await service.transact(root, async tx => {
      await tx.save(revision(project, 3), 3);
      await tx.save(tx.existingDocument.project, 2);
    });
    expect((await service.open(root)).project).toEqual(revision(project, 2));
    await autosave.stopAll();
  });

  it('borrows the exact Main snapshot, reuses untouched serialization, and rejects a new same-revision authority before replace', async () => {
    const root = await createRoot();
    const bootstrap = new ProjectService();
    const { project: created } = await bootstrap.create(root, { name: 'Tracked save' });
    const seed = migrateProject(exampleProject);
    const { project: initial } = await bootstrap.save(root, {
      ...seed, id: created.id,
      shots: [seed.shots[0]!, { ...seed.shots[0]!, id: '50000000-0000-4000-8000-000000000099', name: 'Untouched 图层' }],
    }, 0);
    const store = new EditorProjectStore();
    store.open(root, initial);
    const openInstanceId = store.getProjectInstanceId()!;
    const recovery = new RecoveryService();
    const coordinator = new ProjectOperationCoordinator();
    const autosave = new AutosaveService({ recoveryService: recovery, coordinator, clock: quietClock() });
    autosave.track({ ...store.getSnapshot()!, openInstanceId });
    const enteredCommit = deferred();
    const releaseCommit = deferred();
    let pauseCommit = false;
    let echoIdenticalSaveSnapshot = false;
    let immutableUntouchedShot: Project['shots'][number] | undefined;
    const savedCallback = vi.fn((projectRoot: string, project: Project, savedRevision?: number) => {
      autosave.markFormalSaved(projectRoot, project, savedRevision!);
    });
    const fileSystem = new ProjectFileSystemService({
      async beforeAtomicReplace() {
        if (echoIdenticalSaveSnapshot) autosave.update(autosave.getProjectSnapshot(root)!);
        if (!pauseCommit) return;
        enteredCommit.resolve();
        await releaseCommit.promise;
      },
    });
    const reads = vi.spyOn(fileSystem, 'readProjectFile');
    const service = new ProjectService({
      coordinator,
      getCurrentProjectSnapshot: projectRoot => autosave.getProjectSnapshot(projectRoot),
      borrowSaveOwner: file => autosave.borrowSaveOwner(file),
      borrowTrackedProjectForSave: request => {
        const borrowed = autosave.borrowTrackedProjectForSave(request);
        if (borrowed && !immutableUntouchedShot) immutableUntouchedShot = borrowed.shots[1];
        return borrowed;
      },
      onProjectSaved: savedCallback,
      fileSystem,
    });
    const update = vi.fn(async (request: Parameters<typeof autosave.update>[0]) =>
      ({ ok: true as const, updateToken: autosave.update(request) }));
    const updateShots = vi.fn(async (request: AutosaveShotUpdateRequest) =>
      ({ ok: true as const, updateToken: autosave.updateShots(request) }));
    const legacySave = vi.fn(responseApi(service).save);
    const saveTracked = vi.fn(async (request: ProjectTrackedSaveRequest): Promise<ProjectOperationResponse> => {
      try {
        return { ok: true, value: await service.saveTracked(request) };
      } catch (error) {
        if (!(error instanceof ProjectServiceError)) throw error;
        return { ok: false, error: {
          code: error.code, message: error.message, projectRoot: error.projectRoot,
          currentProject: error.currentProject, currentRevision: error.currentRevision,
        }};
      }
    });
    const shell = new EditorShellSession({
      store,
      sessionApi: { open: vi.fn(), openRecent: vi.fn(), track: vi.fn(), stop: vi.fn(), detect: vi.fn(), confirmSwitch: vi.fn() },
      autosaveApi: { update, updateShots, onError: vi.fn(() => vi.fn()) },
      recoveryApi: { restore: vi.fn(), ignore: vi.fn() },
      projectSaveApi: { save: legacySave, saveTracked },
      createController: () => ({
        getSnapshot: () => ({ trackedProjectRoot: root, recoveryCandidate: null }),
        switchProject: vi.fn(), switchRecentProject: vi.fn(), closeProject: vi.fn(),
        clearRecoveryCandidate: vi.fn(), dispose: vi.fn(),
      }),
    });
    const editFirst = (name: string) => store.editProject(project => ({
      ...project, shots: [{ ...project.shots[0]!, name }, project.shots[1]!],
    }));
    await shell.syncAutosave(store.getSnapshot());
    editFirst('First edited 镜头');
    echoIdenticalSaveSnapshot = true;
    expect(await shell.saveCurrentProject()).toMatchObject({ ok: true, savedRevision: 1 });
    echoIdenticalSaveSnapshot = false;
    expect(saveTracked.mock.calls[0]![0]).not.toHaveProperty('project');
    expect(immutableUntouchedShot).toBeDefined();
    expect(legacySave).not.toHaveBeenCalled();
    await shell.syncAutosave(store.getSnapshot());

    editFirst('Second edited 🎬');
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      expect(await shell.saveCurrentProject()).toMatchObject({ ok: true, savedRevision: 2 });
      expect(stringify.mock.calls.some(call => call[0] === immutableUntouchedShot)).toBe(false);
    } finally {
      stringify.mockRestore();
    }
    expect(reads).toHaveBeenCalledTimes(1);
    expect(updateShots).toHaveBeenCalledTimes(2);
    expect(await readFile(path.join(root, 'project.json'), 'utf8')).toBe(`${JSON.stringify(store.getSnapshot()!.project, null, 2)}
`);
    expect(savedCallback).toHaveBeenCalledTimes(2);
    const beforeFailedCommit = await readFile(path.join(root, 'project.json'), 'utf8');

    await shell.syncAutosave(store.getSnapshot());
    const third = editFirst('Must not publish');
    await writeFile(path.join(root, 'project.json'), 'invalid external replacement');
    await expect(shell.saveCurrentProject()).resolves.toMatchObject({ ok: false });
    expect(reads).toHaveBeenCalledTimes(2);
    expect(await readFile(path.join(root, 'project.json'), 'utf8')).toBe('invalid external replacement');
    await writeFile(path.join(root, 'project.json'), beforeFailedCommit);
    pauseCommit = true;
    const writing = shell.saveCurrentProject();
    await enteredCommit.promise;
    autosave.update({
      projectRoot: root, openInstanceId, revision: 3, dirty: true,
      project: { ...third, name: 'Changed authority at the same revision' },
    });
    releaseCommit.resolve();
    expect(await writing).toMatchObject({
      ok: false, savedRevision: 3,
      error: { code: 'PROJECT_SAVE_STALE_REVISION', currentRevision: 3 },
    });
    expect(await readFile(path.join(root, 'project.json'), 'utf8')).toBe(beforeFailedCommit);
    expect((await readdir(root)).filter(name => name.endsWith('.tmp'))).toEqual([]);
    expect(savedCallback).toHaveBeenCalledTimes(2);
    expect(legacySave).not.toHaveBeenCalled();
    await autosave.stopAll();
  });

  it('reuses the opened formal baseline on first save, skips receiptOnly structuredClone, and avoids post-save full echo via rotated token', async () => {
    const root = await createRoot();
    const bootstrap = new ProjectService();
    const { project: created } = await bootstrap.create(root, { name: 'Open reuse' });
    const seed = migrateProject(exampleProject);
    await bootstrap.save(root, {
      ...seed,
      id: created.id,
      shots: [
        seed.shots[0]!,
        { ...seed.shots[0]!, id: '50000000-0000-4000-8000-000000000101', name: 'Untouched Shot' },
      ],
    }, 0);

    const recovery = new RecoveryService();
    const coordinator = new ProjectOperationCoordinator();
    const autosave = new AutosaveService({ recoveryService: recovery, coordinator, clock: quietClock() });
    const fileSystem = new ProjectFileSystemService();
    const reads = vi.spyOn(fileSystem, 'readProjectFile');
    const service = new ProjectService({
      coordinator,
      fileSystem,
      getCurrentProjectSnapshot: projectRoot => autosave.borrowValidatedSnapshot(projectRoot),
      borrowSaveOwner: file => autosave.borrowSaveOwner(file),
      borrowTrackedProjectForSave: request => autosave.borrowTrackedProjectForSave(request),
      getTrackedUpdateToken: request => autosave.getSavedUpdateToken(request),
      onProjectSaved: (projectRoot, project, savedRevision, context) => {
        autosave.markFormalSaved(projectRoot, project, savedRevision!, context?.owner);
      },
    });

    const opened = await service.open(root);
    expect(reads).toHaveBeenCalledTimes(1);

    const store = new EditorProjectStore();
    store.open(root, opened.project);
    const openInstanceId = store.getProjectInstanceId()!;
    autosave.track({ ...store.getSnapshot()!, openInstanceId });

    const update = vi.fn(async (request: Parameters<typeof autosave.update>[0]) =>
      ({ ok: true as const, updateToken: autosave.update(request) }));
    const updateShots = vi.fn(async (request: AutosaveShotUpdateRequest) =>
      ({ ok: true as const, updateToken: autosave.updateShots(request) }));
    const legacySave = vi.fn(responseApi(service).save);
    const saveTracked = vi.fn(async (request: ProjectTrackedSaveRequest) => {
      try {
        const result = await service.saveTracked(request);
        if (request.receiptOnly) {
          const { project, nextUpdateToken, ...receipt } = result;
          return {
            ok: true as const,
            receipt,
            proof: {
              ...request,
              projectId: project.id,
              ...(nextUpdateToken ? { nextUpdateToken } : {}),
            },
          };
        }
        return { ok: true as const, value: result };
      } catch (error) {
        if (!(error instanceof ProjectServiceError)) throw error;
        return {
          ok: false as const,
          error: {
            code: error.code,
            message: error.message,
            projectRoot: error.projectRoot,
            currentProject: error.currentProject,
            currentRevision: error.currentRevision,
          },
        };
      }
    });

    const shell = new EditorShellSession({
      store,
      sessionApi: { open: vi.fn(), openRecent: vi.fn(), track: vi.fn(), stop: vi.fn(), detect: vi.fn(), confirmSwitch: vi.fn() },
      autosaveApi: { update, updateShots, onError: vi.fn(() => vi.fn()) },
      recoveryApi: { restore: vi.fn(), ignore: vi.fn() },
      projectSaveApi: { save: legacySave, saveTracked },
      createController: () => ({
        getSnapshot: () => ({ trackedProjectRoot: root, recoveryCandidate: null }),
        switchProject: vi.fn(), switchRecentProject: vi.fn(), closeProject: vi.fn(),
        clearRecoveryCandidate: vi.fn(), dispose: vi.fn(),
      }),
    });

    // Initial open-instance sync registers baseline token.
    await shell.syncAutosave(store.getSnapshot());
    expect(update).toHaveBeenCalledTimes(1);

    const editShot0 = (name: string) => store.editProject(project => ({
      ...project,
      shots: [{ ...project.shots[0]!, name }, project.shots[1]!],
    }));

    // Save #1 after open(): zero extra disk read, zero structuredClone, zero post-save echo.
    editShot0('Line 1 edited');
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
    try {
      const first = await shell.saveCurrentProject();
      expect(first).toMatchObject({ ok: true, savedRevision: 1, acknowledgement: 'current' });
      if (!first.ok) throw new Error('Expected save #1 success');
      expect(first.fileVersion).toBeTruthy();
      expect(first.nextUpdateToken).toBeTruthy();
      expect(first.nextUpdateToken).not.toBe(saveTracked.mock.calls[0]![0].updateToken);
      expect(cloneSpy).not.toHaveBeenCalled();
    } finally {
      cloneSpy.mockRestore();
    }
    expect(reads).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()?.dirty).toBe(false);
    // React post-save effect calling syncAutosave(cleanSnapshot) must NOT echo full project back to Main.
    await shell.syncAutosave(store.getSnapshot());
    expect(update).toHaveBeenCalledTimes(1);
    expect(updateShots).toHaveBeenCalledTimes(1);

    // Save #2: next edit uses rotated token via updateShots, zero disk read, zero structuredClone, zero echo.
    editShot0('Line 2 edited');
    const cloneSpy2 = vi.spyOn(globalThis, 'structuredClone');
    try {
      const second = await shell.saveCurrentProject();
      expect(second).toMatchObject({ ok: true, savedRevision: 2, acknowledgement: 'current' });
      if (!second.ok) throw new Error('Expected save #2 success');
      expect(second.fileVersion).toBeTruthy();
      expect(second.nextUpdateToken).toBeTruthy();
      expect(cloneSpy2).not.toHaveBeenCalled();
    } finally {
      cloneSpy2.mockRestore();
    }
    await shell.syncAutosave(store.getSnapshot());
    expect(reads).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(updateShots).toHaveBeenCalledTimes(2);
    expect(legacySave).not.toHaveBeenCalled();
    expect((await bootstrap.open(root)).project.shots[0]?.name).toBe('Line 2 edited');
    await autosave.stopAll();
  });

  it('keeps formal disk baseline when saving a restored draft and matches legacy full save on reopen', async () => {
    const rootReceipt = await createRoot();
    const rootLegacy = await createRoot();
    const bootstrap = new ProjectService();
    const { project: formal } = await bootstrap.create(rootReceipt, { name: 'Formal' });
    await new ProjectService({ createId: () => formal.id }).create(rootLegacy, { name: 'Formal' });
    const recoveredDraft = revision(formal, 1);

    // Receipt path: open formal -> restore dirty draft -> save via receiptOnly.
    const coordinator = new ProjectOperationCoordinator();
    const autosave = new AutosaveService({ recoveryService: new RecoveryService(), coordinator, clock: quietClock() });
    const fileSystem = new ProjectFileSystemService();
    const reads = vi.spyOn(fileSystem, 'readProjectFile');
    const service = new ProjectService({
      coordinator,
      fileSystem,
      getCurrentProjectSnapshot: projectRoot => autosave.borrowValidatedSnapshot(projectRoot),
      borrowSaveOwner: file => autosave.borrowSaveOwner(file),
      borrowTrackedProjectForSave: request => autosave.borrowTrackedProjectForSave(request),
      getTrackedUpdateToken: request => autosave.getSavedUpdateToken(request),
      onProjectSaved: (projectRoot, project, savedRevision, context) => {
        autosave.markFormalSaved(projectRoot, project, savedRevision!, context?.owner);
      },
    });
    const opened = await service.open(rootReceipt);
    const store = new EditorProjectStore();
    store.open(rootReceipt, opened.project);
    const openInstanceId = store.getProjectInstanceId()!;
    autosave.track({ ...store.getSnapshot()!, openInstanceId });
    store.restore(recoveredDraft);
    const token = autosave.update({ ...store.getSnapshot()!, openInstanceId });
    expect(autosave.getSavedProjectForRoot(rootReceipt)).toEqual(opened.project);

    const savedReceipt = await service.saveTracked({
      projectRoot: rootReceipt,
      projectId: formal.id,
      openInstanceId,
      revision: 1,
      updateToken: token,
      receiptOnly: true,
    });
    expect(reads).toHaveBeenCalledTimes(1);
    expect(savedReceipt.nextUpdateToken).toBeTruthy();

    // Legacy full save on second copy with identical draft.
    const legacyOpened = await bootstrap.open(rootLegacy);
    expect(legacyOpened.project.id).toBe(formal.id);
    await bootstrap.save(rootLegacy, recoveredDraft, 1);

    const reopenedReceipt = (await bootstrap.open(rootReceipt)).project;
    const reopenedLegacy = (await bootstrap.open(rootLegacy)).project;
    expect(reopenedReceipt).toEqual(reopenedLegacy);
    await autosave.stopAll();
  });

  it('settles only the saved revision when edits continue in flight and uses rotated token for the next save', async () => {
    const root = await createRoot();
    const bootstrap = new ProjectService();
    const { project: created } = await bootstrap.create(root, { name: 'Concurrent edits' });
    const seed = migrateProject(exampleProject);
    await bootstrap.save(root, { ...seed, id: created.id }, 0);

    const coordinator = new ProjectOperationCoordinator();
    const autosave = new AutosaveService({ recoveryService: new RecoveryService(), coordinator, clock: quietClock() });
    const enteredPostSave = deferred();
    const releasePostSave = deferred();
    let pauseFirst = true;
    const service = new ProjectService({
      coordinator,
      getCurrentProjectSnapshot: projectRoot => autosave.borrowValidatedSnapshot(projectRoot),
      borrowSaveOwner: file => autosave.borrowSaveOwner(file),
      borrowTrackedProjectForSave: request => autosave.borrowTrackedProjectForSave(request),
      getTrackedUpdateToken: request => autosave.getSavedUpdateToken(request),
      onProjectSaved: async (projectRoot, project, savedRevision, context) => {
        autosave.markFormalSaved(projectRoot, project, savedRevision!, context?.owner);
        if (pauseFirst) {
          pauseFirst = false;
          enteredPostSave.resolve();
          await releasePostSave.promise;
        }
      },
    });
    const opened = await service.open(root);
    const store = new EditorProjectStore();
    store.open(root, opened.project);
    const openInstanceId = store.getProjectInstanceId()!;
    autosave.track({ ...store.getSnapshot()!, openInstanceId });

    const update = vi.fn(async (request: Parameters<typeof autosave.update>[0]) =>
      ({ ok: true as const, updateToken: autosave.update(request) }));
    const updateShots = vi.fn(async (request: AutosaveShotUpdateRequest) =>
      ({ ok: true as const, updateToken: autosave.updateShots(request) }));
    const saveTracked = vi.fn(async (request: ProjectTrackedSaveRequest) => {
      const result = await service.saveTracked(request);
      const { project, nextUpdateToken, ...receipt } = result;
      return {
        ok: true as const,
        receipt,
        proof: { ...request, projectId: project.id, ...(nextUpdateToken ? { nextUpdateToken } : {}) },
      };
    });

    const shell = new EditorShellSession({
      store,
      sessionApi: { open: vi.fn(), openRecent: vi.fn(), track: vi.fn(), stop: vi.fn(), detect: vi.fn(), confirmSwitch: vi.fn() },
      autosaveApi: { update, updateShots, onError: vi.fn(() => vi.fn()) },
      recoveryApi: { restore: vi.fn(), ignore: vi.fn() },
      projectSaveApi: { save: vi.fn(), saveTracked },
      createController: () => ({
        getSnapshot: () => ({ trackedProjectRoot: root, recoveryCandidate: null }),
        switchProject: vi.fn(), switchRecentProject: vi.fn(), closeProject: vi.fn(),
        clearRecoveryCandidate: vi.fn(), dispose: vi.fn(),
      }),
    });

    await shell.syncAutosave(store.getSnapshot());
    const editShot0 = (name: string) => store.editProject(project => ({
      ...project,
      shots: [{ ...project.shots[0]!, name }, ...project.shots.slice(1)],
    }));

    editShot0('Saved Rev 1');
    const firstSaving = shell.saveCurrentProject();
    await enteredPostSave.promise;
    // User continues editing in renderer while rev 1 save receipt is in flight.
    editShot0('Dirty Rev 2');
    releasePostSave.resolve();
    const firstResult = await firstSaving;

    expect(firstResult).toMatchObject({ ok: true, savedRevision: 1, acknowledgement: 'stale' });
    expect(store.getSnapshot()).toMatchObject({ dirty: true, revision: 2 });
    expect(store.getSavedProjectSnapshot()?.project.shots[0]?.name).toBe('Saved Rev 1');

    // Next save must use rotated token via updateShots (zero full autosave.update fallback).
    const secondResult = await shell.saveCurrentProject();
    expect(secondResult).toMatchObject({ ok: true, savedRevision: 2, acknowledgement: 'current' });
    expect(store.getSnapshot()).toMatchObject({ dirty: false, revision: 2 });
    expect(update).toHaveBeenCalledTimes(1);
    expect(updateShots).toHaveBeenCalledTimes(2);
    expect((await bootstrap.open(root)).project.shots[0]?.name).toBe('Dirty Rev 2');
    await autosave.stopAll();
  });

  it('rejects external file replacement after open and ignores a late receipt after same-path reopen', async () => {
    const root = await createRoot();
    const other = new ProjectService();
    const { project } = await other.create(root, { name: 'Initial' });

    const coordinator = new ProjectOperationCoordinator();
    const autosave = new AutosaveService({ recoveryService: new RecoveryService(), coordinator, clock: quietClock() });
    const fileSystem = new ProjectFileSystemService();
    const service = new ProjectService({
      coordinator,
      fileSystem,
      getCurrentProjectSnapshot: projectRoot => autosave.borrowValidatedSnapshot(projectRoot),
      borrowSaveOwner: file => autosave.borrowSaveOwner(file),
      borrowTrackedProjectForSave: request => autosave.borrowTrackedProjectForSave(request),
      getTrackedUpdateToken: request => autosave.getSavedUpdateToken(request),
      onProjectSaved: (projectRoot, saved, savedRevision, context) => {
        autosave.markFormalSaved(projectRoot, saved, savedRevision!, context?.owner);
      },
    });

    const opened = await service.open(root);
    const store = new EditorProjectStore();
    store.open(root, opened.project);
    const firstInstanceId = store.getProjectInstanceId()!;
    autosave.track({ ...store.getSnapshot()!, openInstanceId: firstInstanceId });
    store.updateProject(revision(opened.project, 1));
    const token = autosave.update({ ...store.getSnapshot()!, openInstanceId: firstInstanceId });

    // External replacement after open(): version changed, must re-read and reject without overwriting.
    await other.save(root, revision(project, 19));
    await expect(service.saveTracked({
      projectRoot: root,
      projectId: project.id,
      openInstanceId: firstInstanceId,
      revision: 1,
      updateToken: token,
      receiptOnly: true,
    })).rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
    expect((await other.open(root)).project.name).toBe('Revision 19');

    // Late receipt arriving after same-path close/reopen must not mark new instance clean.
    const lateReply = deferred();
    let capturedProof: ProjectTrackedSaveRequest | undefined;
    const shell = new EditorShellSession({
      store,
      sessionApi: { open: vi.fn(), openRecent: vi.fn(), track: vi.fn(), stop: vi.fn(), detect: vi.fn(), confirmSwitch: vi.fn() },
      autosaveApi: {
        update: vi.fn(async request => ({ ok: true as const, updateToken: autosave.update(request) })),
        onError: vi.fn(() => vi.fn()),
      },
      recoveryApi: { restore: vi.fn(), ignore: vi.fn() },
      projectSaveApi: {
        save: vi.fn(),
        saveTracked: vi.fn(async request => {
          capturedProof = request;
          await lateReply.promise;
          return {
            ok: true as const,
            receipt: {
              projectRoot: root,
              projectFilePath: path.join(root, 'project.json'),
              migrated: false,
              sourceVersion: opened.sourceVersion,
              fileVersion: '1/1/1/1/1',
            },
            proof: { ...request, nextUpdateToken: crypto.randomUUID() },
          };
        }),
      },
      createController: () => ({
        getSnapshot: () => ({ trackedProjectRoot: root, recoveryCandidate: null }),
        switchProject: vi.fn(), switchRecentProject: vi.fn(), closeProject: vi.fn(),
        clearRecoveryCandidate: vi.fn(), dispose: vi.fn(),
      }),
    });

    await shell.syncAutosave(store.getSnapshot());
    const inFlight = shell.saveCurrentProject();
    // Reopen same path -> new openInstanceId & fresh dirty edit.
    const reopenedDoc = await service.open(root);
    await autosave.stop(root);
    store.open(root, reopenedDoc.project);
    const secondInstanceId = store.getProjectInstanceId()!;
    expect(secondInstanceId).not.toBe(firstInstanceId);
    autosave.track({ ...store.getSnapshot()!, openInstanceId: secondInstanceId });
    store.updateProject(revision(reopenedDoc.project, 2));
    await shell.syncAutosave(store.getSnapshot());

    lateReply.resolve();
    const lateResult = await inFlight;
    expect(capturedProof?.openInstanceId).toBe(firstInstanceId);
    expect(lateResult).toMatchObject({ ok: true, acknowledgement: 'stale' });
    expect(store.getProjectInstanceId()).toBe(secondInstanceId);
    expect(store.getSnapshot()).toMatchObject({ dirty: true, project: { name: 'Revision 2' } });
    await autosave.stopAll();
  });
});

it('preserves an equal-length external edit during full-snapshot save on close', async () => {
  const root = await createRoot();
  const bootstrap = new ProjectService({ structureFiles: true });
  const { project } = await bootstrap.create(root, { name: 'Initial' });
  const fileSystem = new ProjectFileSystemService({
    async beforeAtomicReplace({ targetPath }) {
      const text = await readFile(targetPath, 'utf8');
      await writeFile(targetPath, text.replace('Initial', 'Outside'));
      vi.spyOn(fileSystem, 'matchesProjectVersion').mockReturnValue(true);
    },
  });
  vi.spyOn(fileSystem, 'projectJournal').mockResolvedValue(undefined);
  const service = new ProjectService({ fileSystem, structureFiles: true });
  await expect(service.save(root, { ...project, name: 'Closing' }, 1))
    .rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
  expect((await bootstrap.openReadOnly(root)).project.name).toBe('Outside');
});

it.each(['latest', 'external A', 'external B', 'same stamp', 'first stamp', 'next stamp', 'after install', 'unknown', 'reopen'])(
  'freezes explicitly queued saves while continuing to edit (%s)', async mode => {
    const root = await createRoot();
    const bootstrap = new ProjectService();
    const { project } = await bootstrap.create(root, { name: 'Initial' });
    const coordinator = new ProjectOperationCoordinator();
    const autosave = new AutosaveService({ recoveryService: new RecoveryService(), coordinator, clock: quietClock() });
    const entered = deferred(), resume = deferred();
    const installed: number[] = [];
    let writing = 0;
    let syncedMtime: bigint | undefined;
    const fileSystem = new ProjectFileSystemService({
      async beforeAtomicReplace({ targetPath, temporaryPath }) {
        if (++writing === 1) {
          entered.resolve();
          await resume.promise;
        }
        if (mode === 'after install' && writing === 2) syncedMtime = (await stat(temporaryPath, { bigint: true })).mtimeNs;
        if ((writing === 2 && mode === 'same stamp') || (writing === 1 && mode === 'first stamp') ||
            (writing === 3 && mode === 'next stamp')) {
          const bytes = await readFile(targetPath, 'utf8');
          const external = bytes.replace(/"name":\s*"(Initial|A|B)"/, (value, name: string) =>
            value.replace(name, name === 'Initial' ? 'Outside' : 'X'));
          expect(external).not.toBe(bytes);
          await writeFile(targetPath, external);
          vi.spyOn(fileSystem, 'matchesProjectVersion').mockReturnValue(true);
        }
        if ((writing === 1 && mode === 'external A') || (writing === 2 && mode === 'external B')) {
          await writeFile(targetPath, JSON.stringify({ ...project, name: 'External' }));
        }
      },
    });
    if (mode === 'after install') {
      let journal = 'original';
      vi.spyOn(fileSystem, 'projectJournal').mockImplementation(async (folder, target) => {
        const file = target ?? fileSystem.projectFilePath(folder);
        const text = await readFile(file, 'utf8');
        if (!target && writing === 2 && /"name":\s*"B"/.test(text)) {
          const before = await stat(file);
          await writeFile(file, text.replace(/"name":\s*"B"/, value => value.replace('B', 'X')));
          await utimes(file, before.atime, before.mtime);
          // Simulate the original metadata tuple despite the in-place write.
          const version = fileSystem.projectFileVersion.bind(fileSystem);
          const pinned = await version(folder);
          vi.spyOn(fileSystem, 'projectFileVersion').mockImplementation(async (root, inode) => {
            const live = await version(root, inode);
            if (!live || live !== pinned) return live;
            return live.split('/').map((field, i) => i === 3 ?
              String(syncedMtime) : field).join('/');
          });
          vi.spyOn(fileSystem, 'matchesProjectVersion').mockReturnValue(true);
          journal = 'outside';
        }
        return journal;
      });
    }
    if (mode.endsWith('stamp')) vi.spyOn(fileSystem, 'projectJournal').mockResolvedValue(undefined);
    if (mode === 'unknown') {
      const version = fileSystem.projectFileVersion.bind(fileSystem);
      vi.spyOn(fileSystem, 'projectFileVersion').mockImplementation((folder, inode) =>
        inode === undefined ? version(folder) : Promise.resolve(undefined));
    }
    const service = new ProjectService({
      coordinator, fileSystem,
      getCurrentProjectSnapshot: folder => autosave.borrowValidatedSnapshot(folder),
      borrowSaveOwner: folder => autosave.borrowSaveOwner(folder),
      borrowTrackedProjectForSave: proof => autosave.borrowTrackedProjectForSave(proof),
      onProjectSaved(folder, value, rev, context) {
        installed.push(rev!);
        autosave.markFormalSaved(folder, value, rev!, context?.owner);
      },
    });
    const store = new EditorProjectStore();
    store.open(root, (await service.open(root)).project);
    const openInstanceId = store.getProjectInstanceId()!;
    autosave.track({ ...store.getSnapshot()!, openInstanceId });
    const sent = [deferred(), deferred(), deferred(), deferred()];
    const shell = new EditorShellSession({
      store,
      sessionApi: { open: vi.fn(), openRecent: vi.fn(), track: vi.fn(), stop: vi.fn(), detect: vi.fn(), confirmSwitch: vi.fn() },
      autosaveApi: { update: async request => ({ ok: true, updateToken: autosave.update(request) }), onError: vi.fn() },
      recoveryApi: { restore: vi.fn(), ignore: vi.fn() },
      projectSaveApi: { save: vi.fn(), saveTracked: async proof => {
        const pending = service.saveTracked(proof);
        sent[proof.revision - 1]!.resolve();
        const { project: saved, nextUpdateToken, ...receipt } = await pending;
        return { ok: true, receipt, proof: { ...proof, projectId: saved.id, nextUpdateToken } };
      } },
      createController: () => ({
        getSnapshot: () => ({ trackedProjectRoot: root, recoveryCandidate: null }),
        switchProject: vi.fn(), switchRecentProject: vi.fn(), closeProject: vi.fn(), clearRecoveryCandidate: vi.fn(), dispose: vi.fn(),
      }),
    });
    try {
      const edit = (name: string) => store.editProject(value => ({ ...value, name }));
      edit('A');
      const first = shell.saveCurrentProject().catch(error => error);
      await entered.promise;
      edit('Superseded');
      const skipped = shell.saveCurrentProject().catch(error => error);
      await sent[1]!.promise;
      edit('B');
      const last = shell.saveCurrentProject().catch(error => error);
      edit('C');
      await shell.syncAutosave(store.getSnapshot());
      await sent[2]!.promise;
      await expect(service.saveTracked({ projectId: project.id, projectRoot: root, revision: 3, openInstanceId,
        updateToken: crypto.randomUUID(), receiptOnly: true })).rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
      if (mode === 'reopen') {
        await autosave.stop(root);
        autosave.track({ projectRoot: root, project, revision: 0, openInstanceId: openInstanceId + 1, dirty: false });
      }
      resume.resolve();
      const [a, replaced, b] = await Promise.all([first, skipped, last]);
      expect(replaced).toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
      expect(a).toMatchObject(mode === 'first stamp' || mode === 'external A' || mode === 'reopen'
        ? { code: 'PROJECT_SAVE_STALE_REVISION' } : { savedRevision: 1, acknowledgement: 'stale' });
      const retry = mode === 'next stamp' || mode === 'after install';
      const both = mode === 'latest' || retry;
      expect(b).toMatchObject(both ? { savedRevision: 3, acknowledgement: 'stale' }
        : { code: 'PROJECT_SAVE_STALE_REVISION' });
      if (retry)
        await expect(shell.saveCurrentProject()).rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
      expect(installed).toEqual(both ? [1, 3] : mode === 'external B' || mode === 'same stamp' || mode === 'unknown' ? [1] : []);
      expect((await bootstrap.openReadOnly(root)).project.name).toBe(mode === 'latest' ? 'B'
        : mode === 'first stamp' ? 'Outside' : retry ? 'X' : mode === 'reopen' ? 'Initial' : mode === 'unknown' ? 'A' : mode === 'same stamp' ? 'X' : 'External');
      expect(store.getSnapshot()).toMatchObject({ dirty: true, project: { name: 'C' } });
      edit('Still editable');
    } finally {
      resume.resolve();
      await autosave.stopAll();
    }
  },
);
