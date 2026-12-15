import { describe, expect, it, vi } from 'vitest';
import { ProjectSchema, migrateProject } from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import exampleProject from '../../demo-project/project-v1.example.json';

describe('EditorProjectStore', () => {
  it('exposes the last saved Project snapshot while newer edits remain dirty', () => {
    const store = new EditorProjectStore();
    const formalProject = migrateProject(exampleProject);
    store.open('D:\\project.pandastage', formalProject);

    store.updateProject({ ...formalProject, name: 'Unsaved edit' });
    expect(store.getSnapshot()).toMatchObject({ dirty: true });
    expect(store.getSavedProjectSnapshot()).toMatchObject({
      projectRoot: 'D:\\project.pandastage',
      project: { name: formalProject.name },
    });

    const savedEdit = { ...formalProject, name: 'Saved edit' };
    store.markSaved(savedEdit, 1);
    expect(store.getSavedProjectSnapshot()).toMatchObject({
      projectRoot: 'D:\\project.pandastage',
      project: { name: 'Saved edit' },
    });
  });

  it('is the single dirty source for open, restore, edit, and manual save', () => {
    const store = new EditorProjectStore();
    const listener = vi.fn();
    store.subscribe(listener);
    const formalProject = migrateProject(exampleProject);

    store.open('D:\\project.pandastage', formalProject);
    expect(store.getSnapshot()).toMatchObject({
      dirty: false,
      revision: 0,
    });

    const recoveredProject = {
      ...formalProject,
      name: 'Recovered latest edit',
    };
    store.restore(recoveredProject);
    expect(store.getSnapshot()).toMatchObject({
      project: { name: 'Recovered latest edit' },
      dirty: true,
      revision: 1,
    });

    store.updateProject({
      ...recoveredProject,
      name: 'Edited again',
    });
    expect(store.getSnapshot()).toMatchObject({
      dirty: true,
      revision: 2,
    });

    store.markSaved(store.getSnapshot()!.project, 2);
    expect(store.getSnapshot()).toMatchObject({
      dirty: false,
      revision: 2,
    });
    expect(listener).toHaveBeenCalledTimes(4);
  });

  it('increments a runtime project-instance identity only across open lifecycles', () => {
    const store = new EditorProjectStore();
    const project = migrateProject(exampleProject);

    expect(store.getProjectInstanceId()).toBeNull();
    store.open('D:\\same-path.pandastage', project);
    const firstInstance = store.getProjectInstanceId();
    store.updateProject({ ...project, name: 'ordinary edit' });
    expect(store.getProjectInstanceId()).toBe(firstInstance);

    store.clear();
    expect(store.getProjectInstanceId()).toBeNull();
    store.open('D:\\same-path.pandastage', project);
    expect(store.getProjectInstanceId()).not.toBe(firstInstance);
  });

  it('marks the matching revision clean without moving revision backwards', () => {
    const store = new EditorProjectStore();
    const project = migrateProject(exampleProject);
    store.open('D:\\project.pandastage', project);
    store.updateProject({ ...project, name: 'Revision 1' });
    store.updateProject({ ...project, name: 'Revision 2' });
    const savedProject = { ...project, name: 'Saved revision 2' };

    expect(store.markSaved(savedProject, 2)).toBe('current');
    expect(store.getSnapshot()).toMatchObject({
      project: { name: 'Saved revision 2' },
      dirty: false,
      revision: 2,
    });
  });

  it('keeps newer dirty edits when an older save acknowledgement arrives', () => {
    const store = new EditorProjectStore();
    const project = migrateProject(exampleProject);
    store.open('D:\\project.pandastage', project);
    store.updateProject({ ...project, name: 'Revision 1' });
    const savedRevisionTwo = { ...project, name: 'Saved revision 2' };
    store.updateProject(savedRevisionTwo);
    store.updateProject({ ...project, name: 'Unsaved revision 3' });

    expect(store.markSaved(savedRevisionTwo, 2)).toBe('stale');
    expect(store.getSnapshot()).toMatchObject({
      project: { name: 'Unsaved revision 3' },
      dirty: true,
      revision: 3,
    });
  });

  it('rejects a save acknowledgement from a future revision', () => {
    const store = new EditorProjectStore();
    const project = migrateProject(exampleProject);
    store.open('D:\\project.pandastage', project);
    store.updateProject({ ...project, name: 'Revision 1' });
    store.updateProject({ ...project, name: 'Revision 2' });
    const before = store.getSnapshot();

    expect(() => store.markSaved(project, 3)).toThrow(
      'Saved revision 3 is ahead of current editor revision 2.',
    );
    expect(store.getSnapshot()).toBe(before);
  });

  it('rejects replacing the open project with a different identity', () => {
    const store = new EditorProjectStore();
    const project = migrateProject(exampleProject);
    store.open('D:\\project.pandastage', project);

    expect(() =>
      store.restore({
        ...project,
        id: '99000000-0000-4000-8000-000000000001',
      }),
    ).toThrow('identity mismatch');
  });

  it('commits an asset import at the matching base revision', () => {
    const store = new EditorProjectStore();
    const project = migrateProject(exampleProject);
    store.open('D:\\project.pandastage', project);
    const imported = {
      id: '16000000-0000-4000-8000-000000000001',
      name: 'Imported',
      relativePath: 'assets/imported.png',
      mimeType: 'image/png',
      kind: 'image' as const,
      width: 16,
      height: 12,
      usage: 'uncategorized' as const,
      keywords: [],
    };
    const savedProject = ProjectSchema.parse({
      ...project,
      assets: [...project.assets, imported],
    });

    expect(store.applyAssetImport(savedProject, [imported], 0, 1)).toBe(
      'current',
    );
    expect(store.getSnapshot()).toMatchObject({
      dirty: false,
      revision: 1,
      project: {
        assets: expect.arrayContaining([
          expect.objectContaining({ id: imported.id }),
        ]),
      },
    });
  });

  it('merges imported assets without losing newer editor changes', () => {
    const store = new EditorProjectStore();
    const project = migrateProject(exampleProject);
    store.open('D:\\project.pandastage', project);
    const imported = {
      id: '16000000-0000-4000-8000-000000000001',
      name: 'Imported',
      relativePath: 'assets/imported.png',
      mimeType: 'image/png',
      kind: 'image' as const,
      width: 16,
      height: 12,
      usage: 'uncategorized' as const,
      keywords: [],
    };
    const savedProject = ProjectSchema.parse({
      ...project,
      assets: [...project.assets, imported],
    });
    store.updateProject({ ...project, name: 'Concurrent edit' });

    expect(store.applyAssetImport(savedProject, [imported], 0, 1)).toBe(
      'stale',
    );
    expect(store.getSnapshot()).toMatchObject({
      dirty: true,
      revision: 2,
      project: {
        name: 'Concurrent edit',
        assets: expect.arrayContaining([
          expect.objectContaining({ id: imported.id }),
        ]),
      },
    });
  });

  it('records one already-saved Character command without clearing earlier undo history', () => {
    const store = new EditorProjectStore();
    const project = migrateProject(exampleProject);
    const projectRoot = 'D:\\project.pandastage';
    store.open(projectRoot, project);
    store.updateProject({ ...project, name: 'Existing edit' }, 'Existing edit');
    const openInstanceId = store.getProjectInstanceId()!;
    const lease = store.acquireProjectOperationLease({
      projectRoot,
      projectId: project.id,
      revision: 1,
      openInstanceId,
    });
    const committed = ProjectSchema.parse({
      ...store.getSnapshot()!.project,
      name: 'Saved Character result',
    });

    expect(() => store.updateProject({ ...committed, name: 'blocked edit' })).toThrow('Project is busy');
    store.acceptSavedProjectCommand(lease, committed, 2, '导入角色');
    expect(store.getSnapshot()).toMatchObject({
      project: { name: 'Saved Character result' },
      dirty: false,
      revision: 2,
    });
    expect(store.getSavedProjectSnapshot()?.project.name).toBe('Saved Character result');
    expect(store.history.getSnapshot()).toMatchObject({
      undoCount: 2,
      redoCount: 0,
      nextUndoLabel: '导入角色',
    });
    expect(() => store.undo()).toThrow('Project is busy');
    store.releaseProjectOperationLease(lease);

    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()).toMatchObject({
      project: { name: 'Existing edit' },
      dirty: true,
      revision: 3,
    });
    expect(store.history.getSnapshot()).toMatchObject({
      undoCount: 1,
      redoCount: 1,
      nextUndoLabel: 'Existing edit',
    });
    expect(store.redo()).toBe(true);
    expect(store.getSnapshot()).toMatchObject({
      project: { name: 'Saved Character result' },
      dirty: false,
      revision: 4,
    });
  });

  it('commits formal edits through editProject / editProjectWithResult and preserves redo on net-zero edits', () => {
    const store = new EditorProjectStore();
    const project = { ...migrateProject(exampleProject), name: 'Edit Transaction' };
    store.open('C:/projects/edit-tx', project);

    const edited = store.editProject(
      (current) => ({ ...current, name: 'Renamed' }),
      'Rename project',
    );
    expect(edited.name).toBe('Renamed');
    expect(store.getSnapshot()?.revision).toBe(1);
    expect(store.getSnapshot()?.dirty).toBe(true);

    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()?.project.name).toBe('Edit Transaction');
    expect(store.history.getSnapshot().redoCount).toBe(1);

    // Reference-equal and value-equal net-zero edits must not bump revision or wipe redo.
    const revisionBefore = store.getSnapshot()!.revision;
    const sameRef = store.editProjectWithResult(
      (current) => ({ project: current, value: 'ref-noop' }),
      'No-op ref',
    );
    expect(sameRef.changed).toBe(false);
    expect(sameRef.value).toBe('ref-noop');
    expect(store.getSnapshot()?.revision).toBe(revisionBefore);
    expect(store.history.getSnapshot().redoCount).toBe(1);

    const sameValue = store.editProjectWithResult(
      (current) => ({ project: { ...current }, value: 'val-noop' }),
      'No-op val',
    );
    expect(sameValue.changed).toBe(false);
    expect(store.getSnapshot()?.revision).toBe(revisionBefore);
    expect(store.history.getSnapshot().redoCount).toBe(1);
  });

  it('enforces EditorProjectStaleGuard across revision/reopen changes without blocking valid edits', () => {
    const store = new EditorProjectStore();
    const project = { ...migrateProject(exampleProject), name: 'Guarded' };
    store.open('C:/projects/guarded', project);
    const captured = store.getSnapshot()!;
    const instanceId = store.getProjectInstanceId();
    const capturedJson = JSON.stringify(captured.project);

    // Valid guarded edit succeeds.
    const next = store.editProject(
      (current) => ({ ...current, name: 'Guarded v2' }),
      {
        label: 'Guarded rename',
        guard: {
          snapshot: captured,
          projectInstanceId: instanceId,
          projectJson: capturedJson,
          onStale: () => new Error('STALE_EDIT'),
        },
      },
    );
    expect(next.name).toBe('Guarded v2');

    // Reusing the old captured snapshot must throw STALE_EDIT without modifying state.
    expect(() =>
      store.editProject((current) => ({ ...current, name: 'Late write' }), {
        label: 'Late rename',
        guard: {
          snapshot: captured,
          projectInstanceId: instanceId,
          projectJson: capturedJson,
          onStale: () => new Error('STALE_EDIT'),
        },
      }),
    ).toThrow('STALE_EDIT');
    expect(store.getSnapshot()?.project.name).toBe('Guarded v2');

    // Closing the project must also route guarded edits through onStale rather than generic no-project error.
    const latest = store.getSnapshot()!;
    store.clear();
    expect(() =>
      store.editProject((current) => ({ ...current, name: 'After close' }), {
        label: 'After close',
        guard: {
          snapshot: latest,
          projectInstanceId: instanceId,
          onStale: () => new Error('STALE_AFTER_CLOSE'),
        },
      }),
    ).toThrow('STALE_AFTER_CLOSE');
  });

  it('preserves coalescing, saved baseline dirty tracking, and Undo/Redo without retaining transient commit JSON (B-R001)', () => {
    const store = new EditorProjectStore();
    const initial = { ...migrateProject(exampleProject), name: 'Initial' };
    store.open('C:/projects/br001', initial);

    // Coalesced gesture updates collapse into one History entry.
    store.editProject((current) => ({ ...current, name: 'Drag Step 1' }), {
      label: 'Rename gesture',
      history: { coalescing: { key: 'rename-gesture', gestureId: 'gesture-1' } },
    });
    store.editProject((current) => ({ ...current, name: 'Drag Step 2' }), {
      label: 'Rename gesture',
      history: { coalescing: { key: 'rename-gesture', gestureId: 'gesture-1' } },
    });
    expect(store.history.getSnapshot().undoCount).toBe(1);
    expect(store.getSnapshot()).toMatchObject({ dirty: true, revision: 2, project: { name: 'Drag Step 2' } });

    // Mark saved at Drag Step 2, then Undo -> dirty must become true (differs from saved baseline).
    store.markSaved(store.getSnapshot()!.project, store.getSnapshot()!.revision);
    expect(store.getSnapshot()?.dirty).toBe(false);

    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()).toMatchObject({ dirty: true, revision: 3, project: { name: 'Initial' } });

    // Redo back to Drag Step 2 -> dirty must become false again against the saved baseline.
    expect(store.redo()).toBe(true);
    expect(store.getSnapshot()).toMatchObject({ dirty: false, revision: 4, project: { name: 'Drag Step 2' } });
  });
});

it('shares untouched validated catalogs across a Shot edit and keeps Undo/Redo atomic', () => {
  const store = new EditorProjectStore();
  store.open('D:\\project.pandastage', migrateProject(exampleProject));
  const before = store.getSnapshot()!;
  store.editProject(current => ({ ...current, shots: current.shots.map((shot, index) =>
    index === 0 ? { ...shot, name: 'New shot name' } : shot) }));
  const edited = store.getSnapshot()!;
  expect(edited.revision).toBe(before.revision + 1);
  expect(edited.project.assets).toBe(before.project.assets);
  expect(edited.project.animations).toBe(before.project.animations);
  expect(edited.project.characters).toBe(before.project.characters);
  expect(edited.project.shots[0]?.name).toBe('New shot name');
  expect(edited.project.shots[0]?.layers[0]).toBe(before.project.shots[0]?.layers[0]);
  expect(edited.project.shots[0]?.timelineEvents).toBe(before.project.shots[0]?.timelineEvents);
  expect(edited.project.shots[1]).toBe(before.project.shots[1]);
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()?.project).toBe(before.project);
  expect(store.redo()).toBe(true);
  expect(store.getSnapshot()?.project).toBe(edited.project);
  store.editProject(current => ({ ...current, assets: current.assets.map((asset, index) =>
    index === 0 ? { ...asset, name: '  Renamed asset  ' } : asset) }));
  const afterAsset = store.getSnapshot()!.project;
  expect(afterAsset.assets).not.toBe(edited.project.assets);
  expect(afterAsset.assets[0]?.name).toBe('Renamed asset');
});
