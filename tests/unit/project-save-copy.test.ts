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
