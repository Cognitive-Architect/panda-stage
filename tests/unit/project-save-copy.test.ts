import { randomUUID } from 'node:crypto';
import { ShotService } from '../../src/domain';
import { saveEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { commitEditorialTransitionChoice, planEditorialTransitionChoice, discardEditorialTransitionReceipt } from '../../src/domain/services/EditorialTransitionChoiceService';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { ProjectService, type ProjectRevisionSnapshot } from '../../src/main/services/ProjectService';

const roots: string[] = [];

function workspace(): string {
  const parent = mkdtempSync(join(tmpdir(), 'panda-save-copy-'));
  roots.push(parent);
  return parent;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('ProjectService.saveAsCopy instance protection', () => {
  it('does not publish a copy when its optional actual asset verification fails', async () => {
    const parent = workspace(), root = join(parent, 'Episode.pandastage');
    const service = new ProjectService(), source = await service.create(root, { name: 'Episode' });
    await expect(service.saveAsCopy({ projectRoot: root, parentDirectory: parent, projectName: 'Checked Copy',
      project: source.project, revision: 0, openInstanceId: 1 }, () => undefined,
      async () => { throw Error('candidate media mismatch'); })).rejects.toThrow();
    expect(existsSync(join(parent, 'Checked Copy.pandastage'))).toBe(false);
    expect((await service.openReadOnly(root)).project).toEqual(source.project);
  });
  it('creates an independent copy for the matching open instance without changing the source', async () => {
    const parent = workspace();
    const source = join(parent, 'Episode.pandastage');
    let snapshot: ProjectRevisionSnapshot | null = null;
    const service = new ProjectService({ getCurrentProjectSnapshot: () => snapshot });
    const created = await service.create(source, { name: 'Episode' });
    snapshot = { project: created.project, revision: 1, openInstanceId: 5 };

    const copy = await service.saveAsCopy(
      {
        projectRoot: source,
        parentDirectory: parent,
        projectName: 'Episode Copy',
        project: created.project,
        revision: 1,
        openInstanceId: 5,
      },
      () => service.assertOpenInstance(source, {
        projectId: created.project.id,
        project: created.project,
        openInstanceId: 5,
        revision: 1,
      }),
    );

    expect(copy.project.id).not.toBe(created.project.id);
    expect(copy.project.name).toBe('Episode Copy');
    expect(copy.projectRoot).toBe(await realpath(join(parent, 'Episode Copy.pandastage')));
    expect(snapshot.revision).toBe(1);
    expect(snapshot.project.id).toBe(created.project.id);
  });

  it('copies ordinary transition edits without source-owned choice receipts', async () => {
    const parent = workspace(), sourceRoot = join(parent, 'Episode.pandastage');
    const service = new ProjectService(), created = await service.create(sourceRoot, { name: 'Episode' });
    const source = new ShotService().create(created.project, { name: '镜头', durationMs: 1000 });
    const id = randomUUID(), occurrences = [randomUUID(), randomUUID()].map(id => ({ id, shotId: source.shots[0]!.id,
      sourceInMs: 0, sourceOutMs: 1000 }));
    const sequence = saveEditorialSequence(source, { id, name: '正片', occurrences });
    const planned = planEditorialTransitionChoice(sequence, { sequenceId: id, outgoingId: occurrences[0]!.id, incomingId: occurrences[1]!.id,
      transition: { kind: 'dissolve', durationMs: 100 }, trigger: { kind: 'shape', note: '原选择' } });
    const adopted = commitEditorialTransitionChoice(sequence, planned.choice, false).project;
    await service.save(sourceRoot, adopted);
    const copy = await service.saveAsCopy({ projectRoot: sourceRoot, parentDirectory: parent, projectName: 'Episode Copy',
      project: adopted, revision: 1, openInstanceId: 5 }, () => undefined);
    expect(copy.project.editorialSequences![0]!.transitionChoices).toBeUndefined();
    expect(copy.project.editorialSequences![0]!.occurrences).toEqual(adopted.editorialSequences![0]!.occurrences);
    expect(() => discardEditorialTransitionReceipt(copy.project, { choice: planned.choice, applied: true })).toThrow(/不属于当前工程/u);
    const local = planEditorialTransitionChoice(copy.project, { sequenceId: id, outgoingId: occurrences[0]!.id, incomingId: occurrences[1]!.id,
      transition: { kind: 'fade', durationMs: 100 }, trigger: { kind: 'shape', note: '副本独立选择' } });
    const change = commitEditorialTransitionChoice(copy.project, local.choice, false).project;
    const cleared = discardEditorialTransitionReceipt(change, { choice: local.choice, applied: true });
    await service.save(copy.projectRoot, cleared);
    expect((await service.open(sourceRoot)).project.editorialSequences).toEqual(adopted.editorialSequences);
    expect((await service.open(copy.projectRoot)).project.editorialSequences![0]!.transitionChoices).toEqual([]);
  });

  it('rejects the same project reopened as a new instance before any copy is written', async () => {
    const parent = workspace();
    const source = join(parent, 'Episode.pandastage');
    let snapshot: ProjectRevisionSnapshot | null = null;
    const service = new ProjectService({ getCurrentProjectSnapshot: () => snapshot });
    const created = await service.create(source, { name: 'Episode' });
    snapshot = { project: created.project, revision: 1, openInstanceId: 9 };

    await expect(service.saveAsCopy(
      {
        projectRoot: source,
        parentDirectory: parent,
        projectName: 'Episode Copy',
        project: created.project,
        revision: 1,
        openInstanceId: 5,
      },
      () => service.assertOpenInstance(source, {
        projectId: created.project.id,
        project: created.project,
        openInstanceId: 5,
        revision: 1,
      }),
    )).rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
    expect(existsSync(join(parent, 'Episode Copy.pandastage'))).toBe(false);
  });

  it('rejects a request with matching id, instance, and revision but different project content', async () => {
    const parent = workspace();
    const source = join(parent, 'Episode.pandastage');
    let snapshot: ProjectRevisionSnapshot | null = null;
    const service = new ProjectService({ getCurrentProjectSnapshot: () => snapshot });
    const created = await service.create(source, { name: 'Episode' });
    snapshot = { project: created.project, revision: 1, openInstanceId: 5 };
    const tampered = { ...created.project, name: 'Tampered Content' };

    await expect(service.saveAsCopy(
      {
        projectRoot: source,
        parentDirectory: parent,
        projectName: 'Episode Copy',
        project: tampered,
        revision: 1,
        openInstanceId: 5,
      },
      () => service.assertOpenInstance(source, {
        projectId: tampered.id,
        project: tampered,
        openInstanceId: 5,
        revision: 1,
      }),
    )).rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
    expect(existsSync(join(parent, 'Episode Copy.pandastage'))).toBe(false);
    expect(snapshot.project.name).toBe('Episode');
  });

  it('rejects stale intent when the open instance changes before atomic commit and cleans up', async () => {
    const parent = workspace();
    const source = join(parent, 'Episode.pandastage');
    const created = await new ProjectService().create(source, { name: 'Episode' });
    let snapshot: ProjectRevisionSnapshot = { project: created.project, revision: 1, openInstanceId: 5 };
    let createdDestinationDuringWrite = false;
    let enteredCommitGuard = false;
    class MutatingFileSystem extends ProjectFileSystemService {
      override async copyProjectAssets(
        sourceRoot: string,
        targetRoot: string,
        relativeAssetPaths: readonly string[],
        requireAll?: boolean,
      ): Promise<void> {
        createdDestinationDuringWrite = existsSync(targetRoot);
        await super.copyProjectAssets(sourceRoot, targetRoot, relativeAssetPaths, requireAll);
        snapshot = { ...snapshot, openInstanceId: 6 };
      }

      override async writeProjectFileAtomically(
        projectRoot: string,
        contents: string,
        commitGuard?: () => void,
      ): Promise<void> {
        return super.writeProjectFileAtomically(projectRoot, contents, () => {
          enteredCommitGuard = true;
          commitGuard?.();
        });
      }
    }
    const service = new ProjectService({
      fileSystem: new MutatingFileSystem(),
      getCurrentProjectSnapshot: () => snapshot,
    });

    await expect(service.saveAsCopy(
      {
        projectRoot: source,
        parentDirectory: parent,
        projectName: 'Episode Copy',
        project: created.project,
        revision: 1,
        openInstanceId: 5,
      },
      () => service.assertOpenInstance(source, {
        projectId: created.project.id,
        project: created.project,
        openInstanceId: 5,
        revision: 1,
      }),
    )).rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
    expect(createdDestinationDuringWrite).toBe(true);
    expect(enteredCommitGuard).toBe(true);
    expect(existsSync(join(parent, 'Episode Copy.pandastage'))).toBe(false);
  });

  it('rejects when authoritative project content changes before atomic commit and cleans up', async () => {
    const parent = workspace();
    const source = join(parent, 'Episode.pandastage');
    const created = await new ProjectService().create(source, { name: 'Episode' });
    let snapshot: ProjectRevisionSnapshot = { project: created.project, revision: 1, openInstanceId: 5 };
    let enteredCommitGuard = false;
    class ContentChangingFileSystem extends ProjectFileSystemService {
      override async copyProjectAssets(
        sourceRoot: string,
        targetRoot: string,
        relativeAssetPaths: readonly string[],
        requireAll?: boolean,
      ): Promise<void> {
        await super.copyProjectAssets(sourceRoot, targetRoot, relativeAssetPaths, requireAll);
        snapshot = { ...snapshot, project: { ...created.project, name: 'Authoritative Newer Name' } };
      }

      override async writeProjectFileAtomically(
        projectRoot: string,
        contents: string,
        commitGuard?: () => void,
      ): Promise<void> {
        return super.writeProjectFileAtomically(projectRoot, contents, () => {
          enteredCommitGuard = true;
          commitGuard?.();
        });
      }
    }
    const service = new ProjectService({
      fileSystem: new ContentChangingFileSystem(),
      getCurrentProjectSnapshot: () => snapshot,
    });

    await expect(service.saveAsCopy(
      {
        projectRoot: source,
        parentDirectory: parent,
        projectName: 'Episode Copy',
        project: created.project,
        revision: 1,
        openInstanceId: 5,
      },
      () => service.assertOpenInstance(source, {
        projectId: created.project.id,
        project: created.project,
        openInstanceId: 5,
        revision: 1,
      }),
    )).rejects.toMatchObject({ code: 'PROJECT_SAVE_STALE_REVISION' });
    expect(enteredCommitGuard).toBe(true);
    expect(existsSync(join(parent, 'Episode Copy.pandastage'))).toBe(false);
  });

  it('keeps existing overwrite and nested-target protection', async () => {
    const parent = workspace();
    const source = join(parent, 'Episode.pandastage');
    let snapshot: ProjectRevisionSnapshot | null = null;
    const service = new ProjectService({ getCurrentProjectSnapshot: () => snapshot });
    const created = await service.create(source, { name: 'Episode' });
    snapshot = { project: created.project, revision: 1, openInstanceId: 5 };
    const guard = () => service.assertOpenInstance(source, {
      projectId: created.project.id,
      project: created.project,
      openInstanceId: 5,
      revision: 1,
    });

    await expect(service.saveAsCopy(
      {
        projectRoot: source,
        parentDirectory: source,
        projectName: 'Nested',
        project: created.project,
        revision: 1,
        openInstanceId: 5,
      },
      guard,
    )).rejects.toMatchObject({ code: 'INVALID_PROJECT_ROOT' });

    await service.saveAsCopy(
      {
        projectRoot: source,
        parentDirectory: parent,
        projectName: 'Episode Copy',
        project: created.project,
        revision: 1,
        openInstanceId: 5,
      },
      guard,
    );
    await expect(service.saveAsCopy(
      {
        projectRoot: source,
        parentDirectory: parent,
        projectName: 'Episode Copy',
        project: created.project,
        revision: 1,
        openInstanceId: 5,
      },
      guard,
    )).rejects.toMatchObject({ code: 'PROJECT_ALREADY_EXISTS' });
  });
});
