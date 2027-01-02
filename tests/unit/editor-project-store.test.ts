import { describe, expect, it, vi } from 'vitest';
import { DialogueService, ShotService, ProjectSchema, migrateProject, type Project } from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import exampleProject from '../../demo-project/project-v1.example.json';
import { buildProject, IDS } from './domain/testProject';

describe('EditorProjectStore', () => {
  it('gives captures a second quiet frame without delaying a local flush or sliding the deadline', async () => {
    const store = new EditorProjectStore();
    const project = migrateProject(exampleProject);
    store.open('D:/capture.pandastage', project);
    const view = vi.fn(store.isPresentingBatch);
    const off = store.subscribePresentation(view);
    vi.useFakeTimers();
    vi.stubGlobal('window', { document: { hidden: false }, setTimeout, clearTimeout,
      requestAnimationFrame: (fn: () => void) => setTimeout(fn, 10), cancelAnimationFrame: clearTimeout });
    const edit = (name: string) => store.runCoalescedPresentation(() => store.updateProject({ ...project, name }));
    try {
      edit('one');
      store.trackSnapshotSync(Promise.resolve());
      await vi.advanceTimersByTimeAsync(20);
      expect(view).not.toHaveBeenCalled();
      expect(store.getSnapshot()?.project.name).toBe('one');
      await vi.advanceTimersByTimeAsync(20);
      expect(view).toHaveBeenCalledTimes(1);
      edit('two');
      store.trackSnapshotSync(Promise.resolve());
      expect(store.flushPresentation()).toBe(true);
      expect(view).toHaveBeenCalledTimes(2);
      for (const name of ['three', 'four', 'five', 'six']) {
        edit(name);
        store.trackSnapshotSync(Promise.resolve());
        await vi.advanceTimersByTimeAsync(20);
      }
      expect(view).toHaveBeenCalledTimes(3);
      expect(store.getSnapshot()?.project.name).toBe('six');
      edit('plain');
      await vi.advanceTimersByTimeAsync(20);
      expect(view).toHaveBeenCalledTimes(4);
      expect(view).toHaveLastReturnedWith(false);
      await vi.advanceTimersByTimeAsync(100);
      edit('spaced capture');
      store.trackSnapshotSync(Promise.resolve());
      await vi.advanceTimersByTimeAsync(20);
      expect(view).toHaveBeenCalledTimes(5);
      for (const name of ['seven', 'eight', 'nine']) {
        edit(name);
        store.trackSnapshotSync(Promise.resolve());
        await vi.advanceTimersByTimeAsync(18);
      }
      const latest = store.getSnapshot()!;
      store.flushPresentationAfterCapture(latest);
      expect(view).toHaveBeenCalledTimes(6);
      expect(store.isPresentingBatch()).toBe(true);
      await Promise.resolve();
      expect(store.isPresentingBatch()).toBe(false);
      await vi.advanceTimersByTimeAsync(30);
      expect(view).toHaveBeenCalledTimes(6);
    } finally {
      store.flushPresentation();
      off();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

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

  it('keeps a newer formal save as the Undo baseline after a delayed native close acknowledgement', () => {
    const store = new EditorProjectStore();
    const project = migrateProject(exampleProject);
    store.open('a.pandastage', project);
    const first = { ...project, name: 'First' }, second = { ...project, name: 'Second' };
    store.updateProject(first);
    store.updateProject(second);
    store.markSaved(second, 2);
    expect(store.markSaved(first, 1)).toBe('stale');
    expect(store.getSnapshot()?.dirty).toBe(false);
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()).toMatchObject({ project: first, dirty: true });
    expect(store.getSavedProjectSnapshot()?.project).toEqual(second);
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

  it('checks a single new PNG locally and falls back for damaged or conflicting input', () => {
    const store = new EditorProjectStore();
    const project = migrateProject(exampleProject);
    store.open('D:/project.pandastage', project);
    const image = { id: crypto.randomUUID(), kind: 'image' as const, name: 'New', relativePath: 'assets/extra.png',
      mimeType: 'image/png', width: 16, height: 12, sha256: 'd'.repeat(64), usage: 'uncategorized' as const, keywords: [] };
    const saved = { ...project, assets: [...project.assets, image] };
    expect(() => store.applyAssetImport({ ...saved, name: '' }, [image], 0, 1)).toThrow();
    expect(() => store.applyAssetImport({ ...saved, assets: [...project.assets, { ...image, width: -1 }] },
      [image], 0, 1)).toThrow();
    const runs = vi.spyOn(ProjectSchema._zod, 'run');
    try {
      expect(store.applyAssetImport(structuredClone(saved), [image], 0, 1)).toBe('current');
      expect(runs).not.toHaveBeenCalled();
      const duplicate = { ...image, relativePath: 'assets/duplicate.png' };
      expect(() => store.applyAssetImport({ ...saved, assets: [...saved.assets, duplicate] }, [duplicate], 1, 2)).toThrow();
      expect(runs).toHaveBeenCalled();
    } finally { runs.mockRestore(); }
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

  it('compares canonical content without serializing the project during ordinary edits or replay', () => {
    const store = new EditorProjectStore();
    store.open('D:/history.pandastage', buildProject());
    const initial = store.getSnapshot()!;
    const observed = vi.fn();
    store.subscribeChanges(observed);
    const rename = (name: string) => store.editProject(project => ({
      ...project, shots: project.shots.map(shot => ({ ...shot, name })),
    }));
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      // Canonical JSON omits undefined keys and treats signed zeros identically.
      store.editProject(project => ({ ...project, shots: project.shots.map(shot => ({
        ...shot, camera: undefined,
        layers: shot.layers.map(layer => ({ ...layer, rotationDeg: -0 })),
      })) }));
      expect(store.getSnapshot()).toBe(initial);
      expect(observed).not.toHaveBeenCalled();

      const edited = rename('Revised');
      expect(store.getSnapshot()!.dirty).toBe(true);
      expect(store.undo()).toBe(true);
      expect(store.getSnapshot()!.dirty).toBe(false);
      expect(store.redo()).toBe(true);
      expect(store.markSaved(structuredClone(edited), 3)).toBe('current');
      expect(store.getSnapshot()!.project).toBe(edited);
      rename('Other');
      const restored = rename('Revised');
      expect(restored).not.toBe(edited);
      expect(store.getSnapshot()).toMatchObject({ revision: 5, dirty: false });
      expect(observed).toHaveBeenLastCalledWith(expect.objectContaining({
        changedFields: ['shots'], changedShotIds: [IDS.shot], dirtyChanged: true,
      }));
      expect(stringify.mock.calls.some(([value]) => value && typeof value === 'object' && 'shots' in value)).toBe(false);
    } finally {
      stringify.mockRestore();
    }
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

it('shares validated motion layers and ordered arrays across an event-only edit, without reviving detached dialogue ownership', () => {
  const lineId = '71000000-0000-4000-8000-000000000001';
  const anchorId = '71000000-0000-4000-8000-000000000002';
  const visibilityId = '71000000-0000-4000-8000-000000000003';
  const project = new DialogueService({ createId: () => lineId }).create(buildProject(), {
    shotId: IDS.shot, text: 'Motion cue', pointTimeMs: 0, speakerType: 'narrator',
  });
  const store = new EditorProjectStore();
  store.open('D:/project.pandastage', ProjectSchema.parse({
    ...project, shots: project.shots.map(shot => ({
      ...shot, dialogueAnchors: [{ id: anchorId, dialogueId: lineId, edge: 'start', offsetMs: 125,
        target: { kind: 'motion', layerId: IDS.layerChar, keyCount: 1 } }],
      layers: shot.layers.map(layer => layer.id !== IDS.layerChar && layer.id !== IDS.layerAsset ? layer : {
        ...layer, shotMotion: { tracks: [{
          target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX',
          keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'linear' },
            { timeMs: 125, value: 15, interpolationToNext: 'linear',
              ...(layer.id === IDS.layerChar ? { dialogueAnchorId: anchorId } : {}) },
          ],
        }] },
      }),
    })),
  }));

  const current = () => store.getSnapshot()!.project;
  const rig = (value: Project) => value.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)!;
  const prop = (value: Project) => value.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!;
  const owner = (value: Project) => rig(value).shotMotion?.tracks[0]?.keys[1]?.dialogueAnchorId;

  const opened = current();
  expect(owner(opened)).toBe(anchorId);
  store.editProject(value => ({ ...value, shots: value.shots.map(shot => ({
    ...shot, timelineEvents: [...shot.timelineEvents, { id: visibilityId, layerId: IDS.layerAsset,
      type: 'visibility', startMs: 500, endMs: 500, visible: false }],
  })) }), 'Change timeline only');
  const edited = current();
  expect(rig(edited)).toBe(rig(opened));
  expect(prop(edited)).toBe(prop(opened));
  expect(edited.shots[0]!.layers).toBe(opened.shots[0]!.layers);
  expect(edited.shots[0]!.timelineEvents[0]).toMatchObject({ id: visibilityId, visible: false });
  expect(owner(edited)).toBe(anchorId);
  expect(ProjectSchema.parse(edited)).toEqual(edited);

  const withoutLine = (value: Project): Project => ({ ...value, shots: value.shots.map(shot => ({
    ...shot, dialogues: [], timelineEvents: [...shot.timelineEvents],
  })) });
  const expected = ProjectSchema.parse(withoutLine(edited));
  store.editProject(withoutLine, 'Delete dialogue');
  const detached = current();
  expect(detached).toEqual(expected);
  expect(owner(detached)).toBeUndefined();
  expect(detached.shots[0]!.dialogueAnchors).toBeUndefined();
  expect(rig(detached)).not.toBe(rig(edited));
  expect(prop(detached)).toBe(prop(edited));
  expect(detached.shots[0]!.timelineEvents).toBe(edited.shots[0]!.timelineEvents);
  expect(store.undo()).toBe(true);
  expect(current()).toBe(edited);
  expect(owner(current())).toBe(anchorId);
  expect(store.redo()).toBe(true);
  expect(current()).toBe(detached);
  expect(owner(current())).toBeUndefined();
});

it('publishes canonical, revision-scoped ChangeSets on the existing edit and history path', () => {
  const store = new EditorProjectStore();
  const project = buildProject();
  const otherShot = { ...project.shots[0]!, id: '50000000-0000-4000-8000-000000000008', name: 'Elsewhere' };
  const changes = vi.fn();
  const release = store.subscribeChanges(changes);
  store.open('D:/project.pandastage', { ...project, shots: [project.shots[0]!, otherShot] });
  expect(changes).toHaveBeenLastCalledWith(expect.objectContaining({
    instanceChanged: true, previousRevision: null, revision: 0, shotListChanged: true,
  }));

  const initial = store.getSnapshot()!.project;
  const editSecond = store.editProject(current => ({
    ...current, shots: [current.shots[0]!, { ...current.shots[1]!, name: '  Revised  ' }],
  }));
  expect(editSecond.shots[1]?.name).toBe('Revised');
  expect(editSecond.shots[0]).toBe(initial.shots[0]);
  expect(changes).toHaveBeenLastCalledWith({
    instanceId: store.getProjectInstanceId(), instanceChanged: false,
    previousRevision: 0, revision: 1, dirtyChanged: true,
    changedFields: ['shots'], shotListChanged: false, changedShotIds: [otherShot.id],
  });

  const beforeNoOp = changes.mock.calls.length;
  store.editProject(current => ({
    ...current, shots: [current.shots[0]!, { ...current.shots[1]!, name: ' Revised ' }],
  }));
  expect(changes).toHaveBeenCalledTimes(beforeNoOp);
  expect(store.history.getSnapshot().undoCount).toBe(1);
  expect(store.undo()).toBe(true);
  expect(changes).toHaveBeenLastCalledWith(expect.objectContaining({
    previousRevision: 1, revision: 2, changedFields: ['shots'], changedShotIds: [otherShot.id],
  }));
  expect(store.redo()).toBe(true);
  store.markSaved(store.getSnapshot()!.project, 3);
  expect(changes).toHaveBeenLastCalledWith(expect.objectContaining({
    previousRevision: 3, revision: 3, changedFields: [], changedShotIds: [],
    dirtyChanged: true, shotListChanged: false,
  }));

  store.editProject(current => ({ ...current, shots: [...current.shots].reverse() }));
  expect(changes).toHaveBeenLastCalledWith(expect.objectContaining({
    changedShotIds: [], changedFields: ['shots'], shotListChanged: true,
  }));
  store.clear();
  expect(changes).toHaveBeenLastCalledWith(expect.objectContaining({
    revision: null, instanceChanged: true, shotListChanged: true,
    changedShotIds: [otherShot.id, IDS.shot],
  }));
  release();
});

it('validates changed Shots locally and falls back to full guards on reference or topology changes', () => {
  const store = new EditorProjectStore();
  const project = buildProject();
  const otherShot = { ...project.shots[0]!, id: '50000000-0000-4000-8000-000000000008' };
  store.open('D:/project.pandastage', { ...project, shots: [project.shots[0]!, otherShot] });
  const fullParse = vi.spyOn(ProjectSchema, 'parse');
  try {
    const changed = store.editProject(current => ({
      ...current,
      shots: [current.shots[0]!, { ...current.shots[1]!, name: 'Edited locally' }],
    }));
    expect(fullParse).not.toHaveBeenCalled();
    expect(changed.shots[1]?.name).toBe('Edited locally');

    const beforeFailure = store.getSnapshot();
    expect(() => store.editProject(current => ({
      ...current,
      shots: [current.shots[0]!, {
        ...current.shots[1]!,
        defaultSubtitleStyleId: '40000000-0000-4000-8000-000000000099',
      }],
    }))).toThrow('unknown subtitle style');
    expect(store.getSnapshot()).toBe(beforeFailure);

    // Changing a shared catalog must revalidate even an unchanged reference
    // in a different Shot, with the original full-project issue paths.
    expect(() => store.editProject(current => ({
      ...current, assets: current.assets.filter(asset => asset.id !== IDS.assetBg),
    }))).toThrow('unknown or non-image asset');
    expect(() => store.editProject(current => ({
      ...current, shots: [current.shots[0]!, { ...current.shots[1]!, id: IDS.shot }],
    }))).toThrow('Duplicate id');
    expect(fullParse).toHaveBeenCalledTimes(3);
    expect(store.getSnapshot()).toBe(beforeFailure);
    expect(store.history.getSnapshot().undoCount).toBe(1);
  } finally {
    fullParse.mockRestore();
  }
});

it('keeps the current shot and catalog identities, and revalidates stale inputs and cross-project references', () => {
  const store = new EditorProjectStore();
  store.open('D:/local.pandastage', buildProject());
  const first = store.getSnapshot()!.project;
  const service = new ShotService();
  const parse = vi.spyOn(ProjectSchema, 'parse');
  try {
    store.editProject(base => service.rename(base, IDS.shot, 'Changed'));
    const changed = store.getSnapshot()!.project;
    expect(changed.assets).toBe(first.assets);
    const styles = changed.subtitleStyles.map(style => ({ ...style, name: 'Subtitles' }));
    const catalog = store.editProject(base => ({ ...base, subtitleStyles: styles }));
    expect(catalog.shots).toBe(changed.shots);
    expect(catalog.characters).toBe(changed.characters);
    expect(catalog.subtitleStyles[0]!.name).toBe('Subtitles');
    expect(parse).not.toHaveBeenCalled();
    expect(() => store.editProject(base => ({ ...base, characters: [] }))).toThrow();
    expect(store.getSnapshot()?.project).toBe(catalog);
    expect(parse).toHaveBeenCalledTimes(1);
    service.rename(first, IDS.shot, 'Detached');
    expect(parse).toHaveBeenCalledTimes(2);
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()?.project).toBe(changed);
    expect(store.redo()).toBe(true);
    expect(store.getSnapshot()?.project).toBe(catalog);
  } finally { parse.mockRestore(); }
});

it('checks replaced layers and retains unchanged arrays on an anchor-free shot', () => {
  const store = new EditorProjectStore();
  store.open('D:/local.pandastage', buildProject());
  const project = store.getSnapshot()!.project;
  const shot = project.shots[0]!;
  const move = (x: number) => ({ ...project, shots: project.shots.map(before => before !== shot ? before : {
    ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x } : layer),
  }) });
  expect(() => store.updateProject(move(NaN))).toThrow();
  expect(store.getSnapshot()!.project).toBe(project);
  const candidate = move(413);
  store.updateProject(candidate);
  const edited = store.getSnapshot()!.project;
  expect(edited).toEqual(ProjectSchema.parse(candidate));
  expect(edited.shots[0]!.dialogues).toBe(shot.dialogues);
  expect(edited.shots[0]!.audioClips).toBe(shot.audioClips);
  expect(edited.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)?.x).toBe(413);
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()!.project).toBe(project);
});
