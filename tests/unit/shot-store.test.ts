import { describe, expect, it } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { ProjectSchema, migrateProject, ShotService } from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { ShotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

function setup() {
  let counter = 0;
  const editor = new EditorProjectStore();
  const service = new ShotService({
    createId: () =>
      `d2020000-0000-4000-8000-${String(++counter).padStart(12, '0')}`,
  });
  const store = new ShotStore(editor, service);
  editor.open(
    'D:\\镜头 项目.pandastage',
    migrateProject(exampleProject),
  );
  return { editor, store };
}

describe('ShotStore', () => {
  it('retains authored content when explicitly shortening a shot while keeping the strict option available', () => {
    const { editor, store } = setup();
    const base = buildProject();
    const event = { id: 'd2020000-0000-4000-8000-000000000120', type: 'opacity', layerId: IDS.layerAsset,
      startMs: 1500, endMs: 2750, from: 1, to: 0.5, easing: 'linear' };
    const project = ProjectSchema.parse({ ...base, shots: [{ ...base.shots[0]!, timelineEvents: [event] }] });
    editor.open('D:/shorten.pandastage', project);
    const before = editor.getSnapshot()!;
    expect(() => store.setDuration(IDS.shot, 2000)).toThrow(/镜头内容延伸/);
    expect(editor.getSnapshot()).toBe(before);

    const shortened = store.setDuration(IDS.shot, 2000, { nonDestructive: true });
    expect(shortened.shots[0]!.timelineEvents).toEqual([{ ...event, endMs: 2000 }]);
    expect(shortened.shots[0]!.retainedBeyondDuration?.timelineEvents).toEqual([event]);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots[0]!.timelineEvents).toEqual([event]);
    store.dispose();
  });

  it('does not dirty, revise, or notify autosave subscribers for a no-op move', () => {
    const { editor, store } = setup();
    const cleanProject = new ShotService({
      createId: (() => {
        let counter = 0;
        return () =>
          `d2060000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;
      })(),
    }).duplicate(
      editor.getSnapshot()!.project,
      editor.getSnapshot()!.project.shots[0]!.id,
    );
    editor.open('D:\\clean two-shot project.pandastage', cleanProject);
    const cleanSnapshot = editor.getSnapshot()!;
    let editorNotifications = 0;
    const unsubscribe = editor.subscribe(() => {
      editorNotifications += 1;
    });

    const unchanged = store.move(cleanProject.shots[0]!.id, 0);

    expect(unchanged).toBe(cleanSnapshot.project);
    expect(editor.getSnapshot()).toBe(cleanSnapshot);
    expect(editor.getSnapshot()).toMatchObject({
      dirty: false,
      revision: 0,
    });
    expect(editorNotifications).toBe(0);

    store.move(cleanProject.shots[0]!.id, 1);
    expect(editor.getSnapshot()).toMatchObject({
      dirty: true,
      revision: 1,
    });
    expect(
      editor.getSnapshot()!.project.shots.map((shot) => shot.id),
    ).toEqual([
      cleanProject.shots[1]!.id,
      cleanProject.shots[0]!.id,
    ]);
    expect(editorNotifications).toBe(1);

    unsubscribe();
    store.dispose();
  });

  it('keeps current selection session-only and marks every model mutation dirty', () => {
    const { editor, store } = setup();
    const originalId = editor.getSnapshot()!.project.shots[0]!.id;
    expect(store.getCurrentShotId()).toBe(originalId);
    store.duplicate(originalId);
    const copyId = store.getCurrentShotId();
    expect(copyId).not.toBe(originalId);
    expect(editor.getSnapshot()).toMatchObject({ dirty: true, revision: 1 });

    store.move(copyId!, 0);
    expect(store.getCurrentShotId()).toBe(copyId);
    expect(editor.getSnapshot()!.project.shots[0]!.id).toBe(copyId);
    expect(
      JSON.stringify(editor.getSnapshot()!.project),
    ).not.toContain('currentShot');
    store.dispose();
  });

  it('selects the next stable neighbor, then previous, then null when removing the current shot', () => {
    const { editor, store } = setup();
    const firstId = store.getCurrentShotId()!;
    store.duplicate(firstId);
    const secondId = store.getCurrentShotId()!;
    store.select(firstId);
    store.remove(firstId);
    expect(store.getCurrentShotId()).toBe(secondId);
    store.remove(secondId);
    expect(store.getCurrentShotId()).toBeNull();
    expect(editor.getSnapshot()!.project.shots).toEqual([]);
    store.dispose();
  });

  it('reconciles stale selection to the first shot when another project is opened', () => {
    const { editor, store } = setup();
    store.select(editor.getSnapshot()!.project.shots[0]!.id);
    const empty = migrateProject({
      ...exampleProject,
      id: 'd2020000-0000-4000-8000-000000000099',
      shots: [],
    });
    editor.open('D:\\empty.pandastage', empty);
    expect(store.getCurrentShotId()).toBeNull();
    store.create({ name: 'First', durationMs: 500 });
    expect(store.getCurrentShotId()).toBe(
      editor.getSnapshot()!.project.shots[0]!.id,
    );
    store.dispose();
  });

  it('resets the current shot when the project root changes even if shot IDs are reused', () => {
    const { editor, store } = setup();
    const firstProject = editor.getSnapshot()!.project;
    const secondShot = {
      ...structuredClone(firstProject.shots[0]),
      id: 'd2020000-0000-4000-8000-000000000099',
      name: 'Second shot',
    };
    const secondProject = ProjectSchema.parse({
      ...firstProject,
      shots: [firstProject.shots[0], secondShot],
    });
    editor.open('D:\\two-shots.pandastage', secondProject);
    const secondShotId = secondProject.shots[1]!.id;

    store.select(secondShotId);
    expect(store.getCurrentShotId()).toBe(secondShotId);

    editor.open('D:\\reused-shot-ids.pandastage', secondProject);

    expect(store.getCurrentShotId()).toBe(secondProject.shots[0]!.id);
    store.dispose();
  });

  it('notifies subscribers once with the planned neighbor when removing current middle or last shot, and keeps selection on non-current or failed removal (B-R002)', () => {
    const { editor, store } = setup();
    const a = store.getCurrentShotId()!;
    store.create({ name: 'B', durationMs: 1000 });
    const b = store.getCurrentShotId()!;
    store.create({ name: 'C', durationMs: 1000 });
    const c = store.getCurrentShotId()!;
    store.create({ name: 'D', durationMs: 1000 });
    const d = store.getCurrentShotId()!;

    // Select C in [A, B, C, D]; removing C must jump directly C -> D in a single notification (never C -> A -> D).
    store.select(c);
    const seen: Array<string | null> = [];
    const unsubscribe = store.subscribe(() => {
      seen.push(store.getCurrentShotId());
    });

    store.remove(c);
    expect(seen).toEqual([d]);
    expect(store.getCurrentShotId()).toBe(d);

    // Removing current last shot D in [A, B, D] must jump directly D -> B (not shots[0] = A) in a single notification.
    seen.length = 0;
    store.remove(d);
    expect(seen).toEqual([b]);
    expect(store.getCurrentShotId()).toBe(b);

    // Removing non-current A must not change current shot B or emit a shot change.
    seen.length = 0;
    store.remove(a);
    expect(seen).toEqual([]);
    expect(store.getCurrentShotId()).toBe(b);

    // Failed removal (unknown shot ID) must not alter current shot or emit notifications.
    seen.length = 0;
    expect(() => store.remove('00000000-0000-4000-8000-000000000000')).toThrow();
    expect(seen).toEqual([]);
    expect(store.getCurrentShotId()).toBe(b);

    // Subsequent Undo/Redo must remain unaffected by any prior removal plan.
    seen.length = 0;
    expect(editor.undo()).toBe(true);
    expect(store.getCurrentShotId()).toBe(b);
    expect(editor.redo()).toBe(true);
    expect(store.getCurrentShotId()).toBe(b);

    // Removing the final remaining shot B transitions once to null.
    seen.length = 0;
    store.remove(b);
    expect(seen).toEqual([null]);
    expect(store.getCurrentShotId()).toBeNull();

    unsubscribe();
    store.dispose();
  });
});
