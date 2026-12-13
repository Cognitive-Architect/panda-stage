import { afterEach, expect, it } from 'vitest';
import { LayerService, ProjectSchema, ShotService, type Layer, type Project, type TimelineEvent } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from './domain/testProject';

const sessionId = '13500000-0000-4000-8000-000000000001';
const requestId = '13500000-0000-4000-8000-000000000002';
const motionId = '13500000-0000-4000-8000-000000000003';
const scaleId = '13500000-0000-4000-8000-000000000004';
const opacityId = '13500000-0000-4000-8000-000000000005';

function request(command: unknown) {
  return DesktopAutomationRendererRequestSchema.safeParse({
    requestId, sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000, command,
  });
}

function run(command: unknown) {
  const parsed = request(command);
  if (!parsed.success) throw parsed.error;
  return executeDesktopAutomation(parsed.data, () => false);
}

function open(project: Project) {
  editorProjectStore.open('C:/tmp/cli-base-transform.pandastage', project);
  const current = run({ name: 'state' });
  if (!current.ok) throw new Error(current.message);
  return current.data.session;
}

function savedLayer(shotId: string, layerId: string): Layer {
  return editorProjectStore.getSnapshot()!.project.shots.find(({ id }) => id === shotId)!
    .layers.find(({ id }) => id === layerId)!;
}

function edit(session: unknown, shotId: string, layerId: string, transform: Record<string, number>,
  mode: 'absolute' | 'relative' = 'absolute') {
  return { session, name: 'layer.edit', expectedRevision: editorProjectStore.getSnapshot()!.revision, shotId, layerId,
    edit: { kind: 'transform', scope: 'base', mode, transform } };
}

function motionProject(events: readonly TimelineEvent[], appearance?: Partial<Layer>) {
  const project = buildProject();
  const shot = project.shots[0]!;
  return ProjectSchema.parse({ ...project, shots: [{ ...shot, timelineEvents: [...events],
    layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, ...appearance } : layer) }] });
}

function move(easing: 'linear' | 'ease-in-out' = 'linear'): TimelineEvent {
  return { type: 'move', id: motionId, layerId: IDS.layerAsset, startMs: 0, endMs: 1000,
    from: { x: 500, y: 600 }, to: { x: 700, y: 800 }, easing };
}

afterEach(() => { editorProjectStore.clear(); });

it('edits the explicit inactive Shot and returns authored values without changing selection or unedited scale axes', () => {
  const project = new ShotService().duplicate(motionProject([], { scaleX: 1.5, scaleY: 0.75 }), IDS.shot);
  const targetShot = project.shots[1]!;
  const layerId = targetShot.layers.find(layer => layer.name === '道具')!.id;
  const session = open(project);
  shotStore.select(IDS.shot);
  selectionStore.select(IDS.layerChar);

  const before = editorProjectStore.getSnapshot()!;
  const transformed = run(edit(session, targetShot.id, layerId, { x: 630, scaleY: 0.85 }));
  expect(transformed).toMatchObject({ ok: true, data: {
    shotId: targetShot.id, layerId, action: 'transform', scope: 'base', changed: true, dirty: true,
    revision: before.revision + 1, transform: { x: 630, y: 600, scaleX: 1.5, scaleY: 0.85 },
  } });
  expect(run(edit(session, targetShot.id, layerId, { rotationDeg: 225, opacity: -0.25 }, 'relative'))).toMatchObject({
    ok: true, data: { transform: { x: 630, y: 600, rotationDeg: -135, opacity: 0.75, scaleX: 1.5, scaleY: 0.85 } },
  });
  expect(run(edit(session, targetShot.id, layerId, { x: 0, rotationDeg: 0 }, 'relative'))).toMatchObject({
    ok: true, data: { changed: false, revision: before.revision + 2 },
  });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
  expect(shotStore.getCurrentShotId()).toBe(IDS.shot);
  expect(selectionStore.getSelectedLayerId()).toBe(IDS.layerChar);
  expect(editorProjectStore.getSnapshot()?.project.shots[0]).toEqual(project.shots[0]);
  expect(editorProjectStore.undo()).toBe(true);
  expect(savedLayer(targetShot.id, layerId)).toMatchObject({ rotationDeg: 0, scaleX: 1.5, scaleY: 0.85 });
});

it('updates the formal managed Position basis in one undo while retaining existing root motion keys', () => {
  const tracks: NonNullable<Layer['shotMotion']>['tracks'] = [{
    target: { kind: 'layer', layerId: IDS.layerAsset }, property: 'transform.rotationDeg',
    keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 1000, value: 10, interpolationToNext: 'linear' }],
  }];
  const project = motionProject([move()], { shotMotion: { tracks } });
  const session = open(project);
  expect(run(edit(session, IDS.shot, IDS.layerAsset, { x: 10, y: -20 }, 'relative'))).toMatchObject({
    ok: true, data: { changed: true, transform: { x: 510, y: 580 } },
  });
  expect(savedLayer(IDS.shot, IDS.layerAsset).shotMotion?.tracks).toEqual(tracks);
  expect(editorProjectStore.getSnapshot()?.project.shots[0]?.timelineEvents).toEqual([
    { ...move(), from: { x: 510, y: 580 } },
  ]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(project);
});

it('preserves parent binding and offset when editing authored space', () => {
  const project = new LayerService().setParent(buildProject(), IDS.shot, IDS.layerAsset, IDS.layerChar, 0);
  const session = open(project);
  const prior = savedLayer(IDS.shot, IDS.layerAsset);
  expect(prior.parentLayerId).toBe(IDS.layerChar);
  expect(run(edit(session, IDS.shot, IDS.layerAsset, { x: 10 }, 'relative'))).toMatchObject({
    ok: true, data: { transform: { x: prior.x + 10 } },
  });
  const changed = savedLayer(IDS.shot, IDS.layerAsset);
  expect(changed.parentLayerId).toBe(prior.parentLayerId);
  expect(changed.parentSpaceOffset).toEqual(prior.parentSpaceOffset);
  expect(changed.parentKeys).toEqual(prior.parentKeys);
});

it('rejects protected, invalid, or legacy-event-controlled fields without committing part of an edit', () => {
  const project = motionProject([
    move('ease-in-out'),
    { type: 'scale', id: scaleId, layerId: IDS.layerAsset, startMs: 0, endMs: 1000,
      from: { x: 1, y: 1 }, to: { x: 1.2, y: 1.2 }, easing: 'linear' },
    { type: 'opacity', id: opacityId, layerId: IDS.layerAsset, startMs: 0, endMs: 1000,
      from: 0.5, to: 1, easing: 'linear' },
  ]);
  const locked = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => ({
    ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerChar ? { ...layer, locked: true } : layer),
  })) });
  const session = open(locked);
  const before = editorProjectStore.getSnapshot();
  for (const candidate of [
    edit(session, IDS.shot, IDS.layerBg, { x: 500 }),
    edit(session, IDS.shot, IDS.layerChar, { x: 500 }),
    edit(session, IDS.shot, IDS.unknownExpression, { x: 500 }),
    edit(session, IDS.shot, IDS.layerAsset, { x: 550, rotationDeg: 30 }),
    edit(session, IDS.shot, IDS.layerAsset, { scaleX: 2, rotationDeg: 30 }),
    edit(session, IDS.shot, IDS.layerAsset, { opacity: 0.5, rotationDeg: 30 }),
    edit(session, IDS.shot, IDS.layerAsset, { scaleY: 100, rotationDeg: 30 }),
  ]) {
    expect(run(candidate)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(editorProjectStore.getSnapshot()).toBe(before);
  }
  const valid = edit(session, IDS.shot, IDS.layerAsset, { rotationDeg: 30 });
  expect(request({ ...valid, edit: { ...valid.edit, scope: 'keyframe' } }).success).toBe(false);
  expect(request({ ...valid, edit: { ...valid.edit, timeMs: 500 } }).success).toBe(false);
  expect(request({ ...valid, edit: { ...valid.edit, transform: {} } }).success).toBe(false);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  expect(run(valid)).toMatchObject({ ok: true, data: { transform: { rotationDeg: 30 } } });
  expect(editorProjectStore.getSnapshot()?.project.shots[0]?.timelineEvents).toEqual(locked.shots[0]?.timelineEvents);
});

it('uses the formal scale range and rejects a base scale that would exceed it under existing keys', () => {
  const tracks: NonNullable<Layer['shotMotion']>['tracks'] = [{
    target: { kind: 'layer', layerId: IDS.layerAsset }, property: 'transform.scaleX',
    keys: [{ timeMs: 0, value: 1, interpolationToNext: 'linear' }, { timeMs: 1000, value: 2, interpolationToNext: 'linear' }],
  }];
  const project = motionProject([], { shotMotion: { tracks } });
  const session = open(project);
  const before = editorProjectStore.getSnapshot();
  expect(run(edit(session, IDS.shot, IDS.layerAsset, { scaleX: 12, x: 400 }))).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  expect(run(edit(session, IDS.shot, IDS.layerAsset, { scaleX: 0.25 }, 'relative'))).toMatchObject({
    ok: true, data: { transform: { scaleX: 1.25, scaleY: 1 } },
  });
  expect(savedLayer(IDS.shot, IDS.layerAsset).shotMotion?.tracks).toEqual(tracks);
});

it('refuses new geometry when the formal parent space is singular', () => {
  const bound = new LayerService().setParent(buildProject(), IDS.shot, IDS.layerAsset, IDS.layerChar, 0);
  const project = ProjectSchema.parse({ ...bound, shots: bound.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer =>
    layer.id === IDS.layerChar ? { ...layer, parentSpaceOffset: { a: 0, b: 0, c: 0, d: 1, tx: 0, ty: 0 } } : layer,
  ) })) });
  const session = open(project);
  const before = editorProjectStore.getSnapshot();
  expect(run(edit(session, IDS.shot, IDS.layerAsset, { x: 520 }))).toMatchObject({
    ok: false, code: 'COMMAND_FAILED', message: expect.stringContaining('parent space'),
  });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
});
