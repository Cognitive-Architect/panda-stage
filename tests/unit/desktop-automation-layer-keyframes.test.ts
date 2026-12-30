import { afterEach, expect, it, vi } from 'vitest';
import { applyDesktopLayerKeyframe } from '../../src/renderer/shell/desktopAutomationLayerKeyframe';
import { DialogueService, evaluateShotAtTime, frameTimeMs, LayerService, ProjectSchema, ShotService, resizeShotDurationNonDestructive, type Project } from '../../src/domain';
import { applyOrdinaryPositionRangeRetime, planOrdinaryPositionComposition } from '../../src/domain/ordinary-layer-performance';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';
import { buildProject, IDS } from './domain/testProject';

const sessionId = '13800000-0000-4000-8000-000000000001';
const requestId = '13800000-0000-4000-8000-000000000002';
const lineId = '13800000-0000-4000-8000-000000000003';
const anchorId = '13800000-0000-4000-8000-000000000004';

function execute(command: unknown) {
  return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId, sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000, command,
  }), () => false);
}

function workspace(project?: Project, preferred?: { shotId: string; layerId: string }) {
  const base = project ?? new ShotService().duplicate(buildProject(), IDS.shot);
  const shotId = preferred?.shotId ?? base.shots.at(-1)!.id;
  const placed = preferred ? { project: base, layer: { id: preferred.layerId } } : new LayerService().createControl(base, shotId);
  const layerId = placed.layer.id;
  editorProjectStore.open('C:/tmp/cli-layer-keys.pandastage', placed.project);
  shotStore.select(IDS.shot);
  const initial = execute({ name: 'state' });
  if (!initial.ok) throw new Error(initial.message);
  const { session } = initial.data;
  const snapshot = () => editorProjectStore.getSnapshot()!;
  const shot = () => snapshot().project.shots.find(candidate => candidate.id === shotId)!;
  const layer = () => shot().layers.find(candidate => candidate.id === layerId)!;
  const keyframe = (edit: unknown, expectedRevision = snapshot().revision, target = layerId) => execute({
    name: 'layer.keyframe', session, expectedRevision, shotId, layerId: target, edit,
  });
  return { snapshot, shot, layer, keyframe, shotId, layerId, session };
}

afterEach(() => { editorProjectStore.clear(); });

it('validates current key inserts and changes locally but checks detached projects in full', () => {
  const view = workspace();
  const before = view.snapshot().project;
  const upsert = (value: number, timeMs = 125) => ({
    kind: 'upsert' as const, timeMs, values: { 'transform.offsetX': value },
  });
  const parse = vi.spyOn(ProjectSchema, 'parse');
  try {
    expect(view.keyframe(upsert(12))).toMatchObject({ ok: true, data: { changed: true } });
    const inserted = view.snapshot().project;
    expect(view.keyframe(upsert(26))).toMatchObject({ ok: true, data: { changed: true } });
    const edited = view.snapshot().project;
    expect(edited.shots[0]).toBe(before.shots[0]);
    expect(edited.assets).toBe(before.assets);
    expect(parse).not.toHaveBeenCalled();
    expect(editorProjectStore.undo()).toBe(true);
    expect(view.snapshot().project).toBe(inserted);
    expect(editorProjectStore.redo()).toBe(true);
    expect(view.snapshot().project).toBe(edited);

    // A different object with the same project ID is not a trusted editor snapshot.
    const detached = { ...edited, shots: edited.shots.map((shot, index) =>
      index === 0 ? { ...shot, durationMs: -1 } : shot) };
    for (const timeMs of [125, 250]) {
      expect(() => applyDesktopLayerKeyframe(detached, { name: 'layer.keyframe',
        shotId: view.shotId, layerId: view.layerId, edit: upsert(37, timeMs) })).toThrow();
    }
    expect(parse).toHaveBeenCalledTimes(2);
    expect(view.snapshot().project).toBe(edited);
  } finally {
    parse.mockRestore();
  }
});

it('places explicit neutral and changed root keys on native frames without mutating the base or changing GUI shot', () => {
  const view = workspace();
  const before = view.snapshot();
  const base = view.layer();
  expect(view.keyframe({ kind: 'upsert', timeMs: 42, values: { 'transform.offsetX': 0 } })).toMatchObject({
    ok: true, data: { shotId: view.shotId, layerId: view.layerId, action: 'upsert', timeMs: 42, frame: 1,
      keyValues: { 'transform.offsetX': 0 }, revision: before.revision + 1, changed: true, dirty: true },
  });
  expect(view.keyframe({ kind: 'upsert', timeMs: 125, values: { 'transform.offsetX': 120, 'transform.offsetY': -20 } }))
    .toMatchObject({ ok: true, data: { timeMs: 125, frame: 3, changed: true } });
  expect(view.layer()).toMatchObject({ x: base.x, y: base.y, scaleX: base.scaleX, scaleY: base.scaleY });
  const pose = evaluateShotAtTime(view.shot(), 125, view.snapshot().project).layers.find(layer => layer.id === view.layerId);
  expect(pose).toMatchObject({ x: base.x + 120, y: base.y - 20 });
  const after = view.snapshot();
  expect(view.keyframe({ kind: 'upsert', timeMs: 125, values: { 'transform.offsetX': 120 } }))
    .toMatchObject({ ok: true, data: { changed: false } });
  expect(view.snapshot()).toBe(after);
  expect(shotStore.getCurrentShotId()).toBe(IDS.shot);
  expect(view.snapshot().project.shots[0]).toEqual(before.project.shots[0]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
  expect(editorProjectStore.undo()).toBe(true);
  expect(view.layer().shotMotion?.tracks.map(track => track.keys.map(key => key.timeMs))).toEqual([[0, 42]]);
});

it('places a plain image and authors its first native root key at F118 without a rig', () => {
  const base = buildProject();
  const project = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({ ...shot, durationMs: 6000 })) });
  const view = workspace(project, { shotId: IDS.shot, layerId: IDS.layerAsset });
  const placement = execute({ name: 'layer.place', session: view.session,
    expectedRevision: view.snapshot().revision, shotId: view.shotId,
    source: { kind: 'image', assetId: IDS.assetBg }, position: { x: 600, y: 330 } });
  if (!placement.ok) throw new Error(placement.message);
  const layerId = placement.data.layerId;
  if (typeof layerId !== 'string') throw new Error('Missing placed layer ID');
  const timeMs = frameTimeMs(118);
  expect(view.keyframe({ kind: 'upsert', timeMs, values: { 'transform.offsetX': -50 } },
    view.snapshot().revision, layerId)).toMatchObject({
    ok: true, data: { layerId, frame: 118, keyValues: { 'transform.offsetX': -50 } },
  });
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(view.snapshot().project)));
  const shot = reopened.shots.find(item => item.id === view.shotId)!;
  const layer = shot.layers.find(item => item.id === layerId)!;
  expect(layer).toMatchObject({ x: 600, y: 330, source: { kind: 'asset', assetId: IDS.assetBg } });
  expect(layer.shotMotion?.graphicBasis).toBeUndefined();
  expect(evaluateShotAtTime(shot, timeMs, reopened).layers.find(item => item.id === layerId))
    .toMatchObject({ x: 550, y: 330 });
  expect(editorProjectStore.undo()).toBe(true);
  expect(view.shot().layers.find(item => item.id === layerId)?.shotMotion).toBeUndefined();
});

it('moves, copies, and removes authored composite root keys without altering neighboring frames', () => {
  const view = workspace();
  const add = (timeMs: number, values: Record<string, number>) => view.keyframe({ kind: 'upsert', timeMs, values });
  expect(add(42, { 'transform.offsetX': 15, 'transform.offsetY': -7 }).ok).toBe(true);
  expect(add(125, { 'transform.offsetX': 80 }).ok).toBe(true);
  const before = view.snapshot();
  for (const edit of [
    { kind: 'move', fromTimeMs: 42, toTimeMs: 125 },
    { kind: 'move', fromTimeMs: 0, toTimeMs: 83 },
    { kind: 'copy', fromTimeMs: 42, toTimeMs: 125 },
    { kind: 'delete', timeMs: 0 },
  ]) {
    expect(view.keyframe(edit)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(view.snapshot()).toBe(before);
  }
  expect(view.keyframe({ kind: 'move', fromTimeMs: 42, toTimeMs: 83 })).toMatchObject({
    ok: true, data: { fromTimeMs: 42, timeMs: 83, frame: 2, keyValues: { 'transform.offsetX': 15, 'transform.offsetY': -7 } },
  });
  expect(view.keyframe({ kind: 'copy', fromTimeMs: 83, toTimeMs: 167 })).toMatchObject({
    ok: true, data: { fromTimeMs: 83, timeMs: 167, frame: 4, keyValues: { 'transform.offsetX': 15, 'transform.offsetY': -7 } },
  });
  expect(view.keyframe({ kind: 'delete', timeMs: 83 })).toMatchObject({ ok: true, data: { timeMs: 83, keyValues: null } });
  const times = Object.fromEntries(view.layer().shotMotion!.tracks.map(({ property, keys }) => [property, keys.map(key => key.timeMs)]));
  expect(times).toEqual({ 'transform.offsetX': [0, 125, 167], 'transform.offsetY': [0, 167] });
});

it('holds four frames of a moving layer, preserving the curved approach, release and later cues in one undo', () => {
  const view = workspace();
  const hold = { kind: 'hold', fromTimeMs: frameTimeMs(9), toTimeMs: frameTimeMs(13) };
  expect(view.keyframe(hold)).toMatchObject({ ok: true, data: { changed: false } });
  expect(view.keyframe({ kind: 'upsert-many', keys: [
    { timeMs: 500, values: { 'transform.offsetX': 72 } },
    { timeMs: 1000, values: { 'transform.offsetX': 190, 'transform.rotationDeg': 26 } },
  ] }).ok).toBe(true);
  expect(view.keyframe({ kind: 'easing', timeMs: 0, property: 'transform.rotationDeg',
    curve: { kind: 'bezier', bezier: { x1: 0.2, y1: 0.6, x2: 0.4, y2: 1 } } }).ok).toBe(true);
  const pose = (frame: number) => evaluateShotAtTime(view.shot(), frameTimeMs(frame), view.snapshot().project).layers
    .find(l => l.id === view.layerId)!;
  const before = view.shot();
  const samples = Array.from({ length: 25 }, (_, i) => pose(i));
  expect(view.keyframe({ ...hold, toTimeMs: hold.fromTimeMs }).ok).toBe(false);
  expect(view.keyframe(hold)).toMatchObject({ ok: true, data: { changed: true, action: 'hold' } });
  samples.forEach((sample, frame) => {
    const expected = frame >= 9 && frame < 13 ? samples[9]! : sample;
    expect(pose(frame).x).toBeCloseTo(expected.x, 5);
    expect(pose(frame).rotationDeg).toBeCloseTo(expected.rotationDeg, 5);
  });
  expect(view.keyframe(hold)).toMatchObject({ ok: true, data: { changed: false } });
  expect(editorProjectStore.undo()).toBe(true);
  expect(view.shot()).toEqual(before);
});

it('edits the outgoing native property curve and keeps custom easing on later value edits', () => {
  const view = workspace();
  const property = 'transform.offsetX';
  const bezier = { x1: 0.15, y1: 0.8, x2: 0.3, y2: 1 };
  expect(view.keyframe({ kind: 'upsert', timeMs: 125, values: { [property]: 120, 'transform.offsetY': 50 } }).ok).toBe(true);
  const poseDelta = () => evaluateShotAtTime(view.shot(), 42, view.snapshot().project).layers.find(layer => layer.id === view.layerId)!.x - view.layer().x;
  const linear = poseDelta();
  const before = view.snapshot();
  expect(view.keyframe({ kind: 'easing', timeMs: 125, property, curve: { kind: 'preset', easing: 'ease-in' } }))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(view.snapshot()).toBe(before);
  expect(view.keyframe({ kind: 'easing', timeMs: 0, property, curve: { kind: 'bezier', bezier } }))
    .toMatchObject({ ok: true, data: { timeMs: 0, property, key: { curveToNext: { bezier } } } });
  expect(poseDelta()).toBeGreaterThan(linear);
  expect(view.keyframe({ kind: 'upsert', timeMs: 0, values: { [property]: 20 } }).ok).toBe(true);
  const keys = view.layer().shotMotion!.tracks.find(track => track.property === property)!.keys;
  expect(keys[0]).toMatchObject({ value: 20, curveToNext: { bezier } });
  expect(view.layer().shotMotion!.tracks.find(track => track.property === 'transform.offsetY')!.keys[0]?.curveToNext).toBeUndefined();
  expect(view.keyframe({ kind: 'easing', timeMs: 0, property, curve: { kind: 'preset', easing: 'step' } }))
    .toMatchObject({ ok: true, data: { key: { interpolationToNext: 'step' } } });
  expect(view.layer().shotMotion!.tracks.find(track => track.property === property)!.keys[0]?.curveToNext).toBeUndefined();
});

it('rejects stale tokens, invalid frames, invalid scale values and unsupported or locked layer targets', () => {
  const base = buildProject();
  const layerService = new LayerService();
  const created = layerService.createControl(base, IDS.shot);
  const locked = layerService.createControl(created.project, IDS.shot);
  const view = workspace(layerService.setLocked(locked.project, IDS.shot, locked.layer.id, true),
    { shotId: IDS.shot, layerId: created.layer.id });
  const before = view.snapshot();
  const legal = { kind: 'upsert', timeMs: 42, values: { 'transform.offsetX': 1 } };
  expect(view.keyframe(legal, before.revision + 1)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  for (const target of [IDS.layerBg, IDS.layerChar, locked.layer.id, IDS.unknownExpression]) {
    expect(view.keyframe(legal, before.revision, target).ok).toBe(false);
  }
  for (const edit of [
    { ...legal, timeMs: 41 }, { ...legal, timeMs: 3042 },
    { ...legal, values: { 'transform.scaleX': 0 } },
    { ...legal, values: { 'transform.scaleY': 100 } },
  ]) expect(view.keyframe(edit)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(view.snapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
});

it('preserves dialogue ownership across value edits and refuses to silently split an anchored column', () => {
  const base = new DialogueService({ createId: () => lineId }).create(buildProject(), {
    shotId: IDS.shot, text: 'Anchor', pointTimeMs: 0, speakerType: 'narrator',
  });
  const placed = new LayerService().createControl(base, IDS.shot);
  const layerId = placed.layer.id;
  const project = ProjectSchema.parse({ ...placed.project, shots: placed.project.shots.map(shot => ({
    ...shot,
    dialogueAnchors: [{ id: anchorId, dialogueId: lineId, edge: 'start', offsetMs: 125,
      target: { kind: 'motion', layerId, keyCount: 1 } }],
    layers: shot.layers.map(layer => layer.id === layerId ? { ...layer, shotMotion: { tracks: [{
      target: { kind: 'layer', layerId }, property: 'transform.offsetX', keys: [
        { timeMs: 0, value: 0, interpolationToNext: 'linear' },
        { timeMs: 125, value: 15, interpolationToNext: 'linear', dialogueAnchorId: anchorId },
      ],
    }] } } : layer),
  })) });
  const view = workspace(project, { shotId: IDS.shot, layerId });
  const before = view.snapshot();
  for (const edit of [
    { kind: 'move', fromTimeMs: 125, toTimeMs: 167 },
    { kind: 'hold', fromTimeMs: 42, toTimeMs: 167 },
    { kind: 'delete', timeMs: 125 },
    { kind: 'upsert', timeMs: 125, values: { 'transform.offsetY': 5 } },
  ]) expect(view.keyframe(edit)).toMatchObject({ ok: false, code: 'COMMAND_FAILED', message: expect.stringContaining('dialogue') });
  expect(view.snapshot()).toBe(before);
  expect(view.keyframe({ kind: 'upsert', timeMs: 125, values: { 'transform.offsetX': 20 } }).ok).toBe(true);
  expect(view.layer().shotMotion?.tracks[0]?.keys.at(-1)).toMatchObject({ dialogueAnchorId: anchorId, value: 20 });
  expect(view.shot().dialogueAnchors).toEqual(project.shots[0]?.dialogueAnchors);
});

it('creates a native root clip on a placed FLA Graphic without editing the shared definition', () => {
  const placed = new LayerService().createFromAnimation(graphicFaceProject(), IDS.shot, {
    animationId: FACE_GRAPHIC_ID, position: { x: 400, y: 300 }, startTimeMs: 0,
    playback: { mode: 'loop', endBehavior: 'hold' },
  });
  const view = workspace(placed.project, { shotId: IDS.shot, layerId: placed.layer.id });
  expect(view.keyframe({ kind: 'upsert', timeMs: 125, values: { 'transform.offsetX': 90 } })).toMatchObject({
    ok: true, data: { changed: true, keyValues: { 'transform.offsetX': 90 } },
  });
  expect(view.layer().shotMotion?.graphicBasis).toMatchObject({
    target: { kind: 'layer', layerId: view.layerId }, animationId: FACE_GRAPHIC_ID,
    baseTransform: { x: 400, y: 300 },
  });
  expect(evaluateShotAtTime(view.shot(), 125, view.snapshot().project).layers.find(({ id }) => id === view.layerId))
    .toMatchObject({ x: 490, y: 300 });
  expect(view.snapshot().project.animations).toEqual(placed.project.animations);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
});

it('retimes a face turn independently of same-frame body keys and handles mixed selections', () => {
  const base = buildProject();
  const project = ProjectSchema.parse({ ...base, characters: [{ ...base.characters[0], mode: 'composite',
    bodyAssetId: IDS.assetBg, facePlacement: { offsetX: 0, offsetY: -35, scale: 1 } }] });
  const ctx = workspace(project);
  const turn = { kind: 'upsert', timeMs: 125, values: { 'transform.rotationDeg': 14 } };
  expect(ctx.keyframe(turn).ok).toBe(true);
  expect(execute({ name: 'character.face.keyframe', session: ctx.session, expectedRevision: ctx.snapshot().revision,
    shotId: ctx.shotId, layerId: IDS.layerChar, edit: turn })).toMatchObject({ ok: true });
  const before = ctx.snapshot();
  const trackTarget = { kind: 'character-node', layerId: IDS.layerChar, nodeId: 'face' };
  const body = { id: 'body', layerId: ctx.layerId, startMs: 125, endMs: 125, keyTimesMs: [125] };
  const face = { ...body, id: 'look', layerId: IDS.layerChar, trackTarget };
  const shift = { name: 'timeline.shift.plan', session: ctx.session, expectedRevision: before.revision,
    shotId: ctx.shotId, deltaMs: 500, layerMotionSpans: [face] };
  expect(execute({ ...shift, layerMotionSpans: [body, face] })).toMatchObject({ ok: true, data: {
    changedCount: 2, actionPlan: { motionSpanEntries: [{ spanId: 'body' }, { spanId: 'look', trackTarget }] },
  } });
  expect(execute({ ...shift, name: 'timeline.shift.apply' })).toMatchObject({ ok: true, data: { changed: true } });
  const times = (kind: string) => ctx.shot().layers.flatMap(layer => layer.shotMotion?.tracks ?? []).find(t => t.target.kind === kind &&
    t.property === 'transform.rotationDeg')!.keys.map(k => k.timeMs);
  expect(times('layer')).toContain(125);
  expect(times('character-node')).toContain(625);
  expect(times('character-node')).not.toContain(125);
  expect(editorProjectStore.undo()).toBe(true);
  expect(ctx.snapshot().project).toEqual(before.project);
  expect(execute({ name: 'character.face.keyframe', session: ctx.session, expectedRevision: ctx.snapshot().revision,
    shotId: ctx.shotId, layerId: IDS.layerChar, edit: { ...turn, timeMs: 375, values: { 'transform.rotationDeg': -1 } } }).ok).toBe(true);
  expect(execute({ ...shift, expectedRevision: ctx.snapshot().revision }).ok).toBe(false);
  expect(times('character-node')).toEqual([0, 125, 375]);
});

it('pins neutral facial keys and offsets them from the original placement without a jump', () => {
  const base = buildProject();
  const project = ProjectSchema.parse({ ...base, characters: [{ ...base.characters[0], mode: 'composite',
    bodyAssetId: IDS.assetBg, facePlacement: { offsetX: -56, offsetY: -288, scale: 0.81 } }] });
  const ctx = workspace(project, { shotId: IDS.shot, layerId: IDS.layerChar });
  const record = (timeMs: number, dx: number) => execute({ name: 'character.face.keyframe',
    session: ctx.session, expectedRevision: ctx.snapshot().revision, shotId: ctx.shotId, layerId: ctx.layerId,
    edit: { kind: 'upsert', space: 'relative', timeMs, values: {
      'transform.offsetX': dx, 'transform.offsetY': 0, 'transform.scaleX': 1,
    } } });
  expect(record(125, 0)).toMatchObject({ ok: true });
  expect(record(250, 5)).toMatchObject({ ok: true });
  const tracks = ctx.layer().shotMotion!.tracks;
  const keys = (property: string) => tracks.find(t => t.property === property)!.keys.map(k => [k.timeMs, k.value]);
  expect(keys('transform.offsetX')).toEqual([[0, 0], [125, 0], [250, 5]]);
  expect(keys('transform.offsetY')).toEqual([[0, 0], [125, 0], [250, 0]]);
  expect(keys('transform.scaleY')).toEqual([[0, 1], [125, 1], [250, 1]]);
  expect(ctx.layer().shotMotion!.nodeBases![0]!.baseTransform).toMatchObject({ x: -56, y: -288, scaleX: 0.81 });
  expect(record(250, 5)).toMatchObject({ ok: true, data: { changed: false } });
});

it('shifts explicit authored keys through the mixed timeline planner and undoes together', () => {
  const ctx = workspace();
  expect(ctx.keyframe({ kind: 'upsert', timeMs: 125, values: { 'transform.offsetX': 57 } }).ok).toBe(true);
  const before = ctx.snapshot();
  const params = { session: ctx.session, expectedRevision: before.revision, shotId: ctx.shotId, deltaMs: 125,
    layerMotionSpans: [{ id: 'span', layerId: ctx.layerId, startMs: 125, endMs: 250, keyTimesMs: [125] }] };
  expect(execute({ name: 'timeline.shift.plan', ...params })).toMatchObject({ ok: true, data: { deltaMs: 125 } });
  expect(ctx.snapshot()).toBe(before);
  expect(execute({ name: 'timeline.shift.apply', ...params })).toMatchObject({ ok: true, data: { changed: true } });
  expect(ctx.layer().shotMotion?.tracks[0]?.keys).toContainEqual(expect.objectContaining({ timeMs: 250, value: 57 }));
  expect(editorProjectStore.undo()).toBe(true);
  expect(ctx.snapshot().project).toEqual(before.project);
});

it('plans then inserts a native gap without moving the current selection or splitting History', () => {
  const ctx = workspace();
  expect(ctx.keyframe({ kind: 'upsert', timeMs: 125, values: { 'transform.offsetX': 57 } }).ok).toBe(true);
  const before = ctx.snapshot();
  const params = { session: ctx.session, expectedRevision: before.revision, shotId: ctx.shotId,
    layerIds: [ctx.layerId], atMs: 125, durationMs: 125 };
  expect(execute({ name: 'timeline.gap.plan', ...params })).toMatchObject({ ok: true, data: { changedCount: 1, effectiveDeltaMs: 125 } });
  expect(ctx.snapshot()).toBe(before);
  expect(execute({ name: 'timeline.gap.apply', ...params })).toMatchObject({ ok: true, data: { changed: true, revision: before.revision + 1 } });
  expect(ctx.layer().shotMotion?.tracks[0]?.keys).toContainEqual(expect.objectContaining({ timeMs: 250, value: 57 }));
  expect(shotStore.getCurrentShotId()).toBe(IDS.shot);
  expect(execute({ name: 'timeline.gap.apply', ...params })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(editorProjectStore.undo()).toBe(true);
  expect(ctx.snapshot().project).toEqual(before.project);
});

it('captures a formal motion preset and applies it to a different shot without changing the original', () => {
  const base = buildProject();
  const source = new LayerService().createControl(base, IDS.shot);
  const two = new ShotService().duplicate(source.project, IDS.shot);
  const view = workspace(two, { shotId: IDS.shot, layerId: source.layer.id });
  const target = two.shots.at(-1)!;
  const targetLayer = target.layers.find(layer => layer.name === source.layer.name)!;
  expect(view.keyframe({ kind: 'upsert', timeMs: 125, values: { 'transform.offsetX': 75 } }).ok).toBe(true);
  const run = (name: string, params: Record<string, unknown>) =>
    execute({ name, session: view.session, expectedRevision: view.snapshot().revision, ...params });
  const saved = run('motion-preset.save', { shotId: IDS.shot, layerId: source.layer.id, startMs: 0, endMs: 125, title: '滑入' });
  if (!saved.ok) throw new Error(saved.message);
  const presetId = saved.data.presetId;
  expect(execute({ name: 'motion-preset.list', session: view.session })).toMatchObject({
    ok: true, data: { presets: [{ id: presetId, name: '滑入' }] },
  });
  const sourceBefore = view.shot();
  const beforePlan = view.snapshot();
  const placement = { shotId: target.id, layerId: targetLayer.id, timeMs: 250, presetId };
  expect(run('motion-preset.plan', placement)).toMatchObject({ ok: true, data: {
    startMs: 250, endMs: 375, restoreAtMs: 417, tracks: expect.arrayContaining([
      expect.objectContaining({ property: 'transform.offsetX', keys: expect.arrayContaining([
        expect.objectContaining({ timeMs: 375, value: 75 })]) })]),
  } });
  expect(view.snapshot()).toBe(beforePlan);
  expect(run('motion-preset.apply', { shotId: target.id, layerId: targetLayer.id, timeMs: 250, presetId }))
    .toMatchObject({ ok: true, data: { changed: true } });
  expect(run('motion-preset.plan', placement)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  const result = view.snapshot().project.shots.find(shot => shot.id === target.id)!;
  expect(result.layers.find(layer => layer.id === targetLayer.id)?.shotMotion?.tracks[0]?.keys)
    .toContainEqual(expect.objectContaining({ timeMs: 375, value: 75 }));
  expect(view.shot()).toEqual(sourceBefore);
  expect(run('motion-preset.delete', { presetId })).toMatchObject({ ok: true, data: { changed: true } });
  expect(view.snapshot().project.shots.find(shot => shot.id === target.id)).toEqual(result);
});

it('copies a key selection at frame-relative offsets without overwriting by default', () => {
  const view = workspace();
  const property = 'transform.offsetX';
  for (const timeMs of [42, 125]) {
    expect(view.keyframe({ kind: 'upsert', timeMs, values: { [property]: timeMs } }).ok).toBe(true);
  }
  const before = view.snapshot();
  const key = (timeMs: number) => ({ layerId: view.layerId, target: { kind: 'layer', layerId: view.layerId },
    property, timeMs });
  const copy = (name: 'plan' | 'apply', targetTimeMs: number, conflictPolicy = 'preserve') => execute({
    name: `timeline.keys.retime.${name}`, session: view.session, shotId: view.shotId, expectedRevision: before.revision,
    keys: [key(42), key(125)], edit: { kind: 'copy', targetTimeMs }, conflictPolicy,
  });
  expect(copy('apply', 125)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(copy('plan', 125, 'replace')).toMatchObject({ ok: true, data: { plan: { replacedKeys: [key(125)] } } });
  expect(copy('plan', 250)).toMatchObject({ ok: true, data: { remappedKeys: [key(250), key(333)] } });
  expect(view.snapshot()).toBe(before);
  expect(copy('apply', 250)).toMatchObject({ ok: true, data: { changed: true } });
  const keys = view.layer().shotMotion?.tracks.find(track => track.property === property)?.keys;
  expect(keys?.filter(k => k.timeMs > 0).map(k => [k.timeMs, k.value])).toEqual([[42, 42], [125, 125], [250, 42], [333, 125]]);
  expect(editorProjectStore.undo()).toBe(true);
  expect(view.snapshot().project).toEqual(before.project);
});

it('plans and scales only addressed property keys, retaining unselected keys, values and one Undo', () => {
  const view = workspace();
  const add = (timeMs: number, values: Record<string, number>) => view.keyframe({ kind: 'upsert', timeMs, values });
  expect(add(42, { 'transform.offsetX': 15, 'transform.offsetY': -7 }).ok).toBe(true);
  expect(add(125, { 'transform.offsetX': 80 }).ok).toBe(true);
  expect(add(167, { 'transform.offsetX': 90 }).ok).toBe(true);
  const before = view.snapshot();
  const key = (timeMs: number) => ({ layerId: view.layerId, target: { kind: 'layer', layerId: view.layerId },
    property: 'transform.offsetX', timeMs });
  const retime = (name: 'plan' | 'apply', keys: unknown[], edit: unknown, requested: Record<string, unknown> = {}) =>
    execute({ name: `timeline.keys.retime.${name}`, session: view.session,
      shotId: view.shotId, expectedRevision: before.revision, keys, edit, ...requested });
  expect(retime('plan', [key(0)], { kind: 'move', deltaFrames: 2 })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(retime('apply', [key(42)], { kind: 'move', deltaFrames: 2 })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(retime('plan', [key(42)], { kind: 'move', deltaFrames: 2 }, { conflictPolicy: 'replace' }))
    .toMatchObject({ ok: true, data: { plan: { replacedKeys: [key(125)] } } });
  const edit = { kind: 'scale', anchorTimeMs: 0, scaleFactor: 2 };
  expect(retime('plan', [key(42), key(125)], edit)).toMatchObject({ ok: true, data: {
    plan: { changed: true, moves: [{ key: key(42), toTimeMs: 83 }, { key: key(125), toTimeMs: 250 }] },
    remappedKeys: [key(83), key(250)],
  } });
  expect(view.snapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);
  expect(retime('apply', [key(42), key(125)], edit)).toMatchObject({ ok: true, data: { changed: true, remappedKeys: [key(83), key(250)] } });
  const tracks = view.layer().shotMotion!.tracks;
  expect(tracks.find(track => track.property === 'transform.offsetX')?.keys.map(({ timeMs, value }) => [timeMs, value]))
    .toEqual([[0, 0], [83, 15], [167, 90], [250, 80]]);
  expect(tracks.find(track => track.property === 'transform.offsetY')?.keys.map(({ timeMs, value }) => [timeMs, value]))
    .toEqual([[0, 0], [42, -7]]);
  expect(retime('apply', [key(42), key(125)], edit)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(4);
  expect(editorProjectStore.undo()).toBe(true);
  expect(view.snapshot().project).toEqual(before.project);
});

it('combines matching values on a snapped frame and rejects conflicting values without partial edits', () => {
  const view = workspace();
  const before = view.snapshot();
  const key = (timeMs: number, x: number) => ({ timeMs, values: { 'transform.offsetX': x } });
  expect(view.keyframe({ kind: 'upsert-many', keys: [key(41, 5), key(42, 7)] }))
    .toMatchObject({ ok: false, message: expect.stringMatching(/F1.*offsetX.*冲突/) });
  expect(view.snapshot()).toBe(before);
  expect(view.keyframe({ kind: 'upsert-many', keys: [key(41, 5), key(42, 5),
    { timeMs: 42, values: { 'transform.offsetY': 3 } }] })).toMatchObject({ ok: true });
  expect(view.layer().shotMotion!.tracks.map(track => track.keys.map(k => [k.timeMs, k.value])))
    .toEqual([[[0, 0], [42, 5]], [[0, 0], [42, 3]]]);
  expect(editorProjectStore.undo()).toBe(true);
  expect(view.snapshot().project).toEqual(before.project);
});

it('explains an illegal composed scale with the shot, axis, frame and correction', () => {
  const base = buildProject();
  const layer = base.shots[0]!.layers.find(item => item.id === IDS.layerAsset)!;
  layer.scaleX = 0.88;
  const view = workspace(base, { shotId: IDS.shot, layerId: IDS.layerAsset });
  const before = view.snapshot();
  const response = view.keyframe({ kind: 'upsert-many', keys: [{ timeMs: 125, values: { 'transform.scaleX': 0.05 } }] });
  expect(response).toMatchObject({ ok: false, message: expect.stringContaining(view.shot().name) });
  expect(response).toMatchObject({ message: expect.stringMatching(/F3.*scaleX.*0\.88.*0\.05.*0\.044.*0\.05–20.*调高/) });
  expect(view.snapshot()).toBe(before);
});

it('edits 100 keys in one native Undo, keeps net zero, and refuses the entire invalid batch', () => {
  const base = buildProject();
  const large = { ...base, shots: base.shots.map(shot => ({ ...shot, durationMs: 5000 })) };
  const placed = new LayerService().createControl(large, IDS.shot);
  const view = workspace(placed.project, { shotId: IDS.shot, layerId: placed.layer.id });
  const before = view.snapshot();
  const keys = Array.from({ length: 100 }, (_, i) => ({ timeMs: frameTimeMs(i + 1), values: { 'transform.offsetX': i + 1 } }));
  expect(view.keyframe({ kind: 'upsert-many', keys: [keys[0], { ...keys[1], timeMs: 41 }] }))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(view.snapshot()).toBe(before);
  expect(view.keyframe({ kind: 'upsert-many', keys })).toMatchObject({
    ok: true, data: { action: 'upsert-many', requestedKeyCount: 100, changed: true, revision: before.revision + 1 },
  });
  expect(view.layer().shotMotion?.tracks[0]?.keys.slice(1).map(key => key.value)).toEqual(keys.map(key => key.values['transform.offsetX']));
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  const after = view.snapshot();
  expect(view.keyframe({ kind: 'upsert-many', keys })).toMatchObject({ ok: true, data: { changed: false } });
  expect(view.snapshot()).toBe(after);
  expect(editorProjectStore.undo()).toBe(true);
  expect(view.snapshot().project).toEqual(before.project);
  expect(editorProjectStore.redo()).toBe(true);
  expect(view.snapshot().project).toEqual(after.project);
});

it('revises only a second shake on a plain staged image, protecting a manually edited key', () => {
  const base = buildProject();
  const project = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({ ...shot, durationMs: 7000 })) });
  const view = workspace(project, { shotId: IDS.shot, layerId: IDS.layerAsset });
  const x = 'transform.offsetX';
  const native = (frame: number, value: number) => ({ timeMs: frameTimeMs(frame), values: { [x]: value } });
  const beats = [[110, -700], [114, -700], [118, -50], [120, 25], [122, 0], [125, 9], [126, -9],
    [127, 0], [130, 8], [131, -8], [132, 0], [138, 0], [144, 800]]
    .map(([frame, value]) => native(frame!, value!));
  const initial = view.snapshot();
  expect(view.keyframe({ kind: 'upsert-many', keys: beats })).toMatchObject({ ok: true, data: { changed: true } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(view.layer().source.kind).toBe('asset');
  const easing = { x1: 0.15, y1: 0.8, x2: 0.3, y2: 1 };
  expect(view.keyframe({ kind: 'easing', timeMs: frameTimeMs(130), property: x, curve: { kind: 'bezier', bezier: easing } }).ok).toBe(true);
  expect(view.keyframe({ kind: 'upsert', ...native(131, -7) }).ok).toBe(true);
  const handEdited = view.snapshot();
  const replacement = (frame: number, expected: number, value: number) => ({ ...native(frame, value), expectedValues: { [x]: expected } });
  expect(view.keyframe({ kind: 'replace-authored', keys: [replacement(130, 8, 18), replacement(131, -8, -18)] }))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(view.snapshot()).toBe(handEdited);
  expect(view.keyframe({ kind: 'replace-authored', keys: [replacement(133, 0, 18)] }))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(view.snapshot()).toBe(handEdited);
  expect(view.keyframe({ kind: 'replace-authored', keys: [replacement(130, 8, 18)] }))
    .toMatchObject({ ok: true, data: { action: 'replace-authored', changed: true } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(4);
  const reopen = ProjectSchema.parse(JSON.parse(JSON.stringify(view.snapshot().project)));
  const reopenedShot = reopen.shots.find(shot => shot.id === IDS.shot)!;
  const reopenedLayer = reopenedShot.layers.find(layer => layer.id === IDS.layerAsset)!;
  expect(reopenedLayer.shotMotion?.tracks.find(track => track.property === x)?.keys.find(key => key.timeMs === frameTimeMs(130)))
    .toMatchObject({ value: 18, curveToNext: { bezier: easing } });
  const pose = (frame: number) => evaluateShotAtTime(reopenedShot, frameTimeMs(frame), reopen).layers.find(row => row.id === IDS.layerAsset)!.x;
  for (const [frame, value] of [[110, -700], [118, -50], [120, 25], [126, -9], [130, 18], [131, -7], [138, 0], [144, 800]]) {
    expect(pose(frame!)).toBeCloseTo(reopenedLayer.x + value!, 5);
  }
  for (const frame of [120, 130, 131, 144]) {
    const exportPose = evaluateExportShotAtTime(reopen, reopenedShot, frameTimeMs(frame)).layers.find(row => row.id === IDS.layerAsset);
    expect(exportPose?.x).toBeCloseTo(pose(frame), 5);
  }
  expect(editorProjectStore.undo()).toBe(true);
  expect(view.snapshot().project).toEqual(handEdited.project);
  expect(editorProjectStore.redo()).toBe(true);
  expect(view.snapshot().project).toEqual(reopen);
  expect(view.snapshot().project.characters).toEqual(initial.project.characters);
});

it('authors a complete native two-shake performance on a picture and refuses to overwrite the director’s keys', () => {
  const base = buildProject();
  const project = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({ ...shot, durationMs: 7000 })) });
  const view = workspace(project, { shotId: IDS.shot, layerId: IDS.layerAsset });
  const property = 'transform.offsetX';
  const xKey = (frame: number, value: number) => ({ timeMs: frameTimeMs(frame), values: { [property]: value } });
  const performance = { kind: 'author-pop-shake', startFrame: 110,
    waitFrames: 4, entranceFrames: 6, settleFrames: 2,
    shakeFrames: 3, betweenShakesFrames: 4, holdFrames: 5, exitFrames: 6,
    entryOffsetX: -700, overshootOffsetX: 25, firstShake: 9, secondShake: 8, exitOffsetX: 800 };
  expect(view.keyframe({ kind: 'upsert', ...xKey(90, -50) }).ok).toBe(true);
  const before = view.snapshot();
  expect(view.keyframe(performance)).toMatchObject({ ok: true, data: {
    action: 'author-pop-shake', changed: true, timeDomain: 'shot-local',
    phases: { wait: [110, 114], entrance: [114, 120], settle: [120, 122],
      firstShake: [122, 125], secondShake: [129, 132], hold: [132, 137], exit: [137, 143] },
  } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
  const authored = view.snapshot();
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(authored.project)));
  const shot = reopened.shots.find(item => item.id === IDS.shot)!;
  const layer = shot.layers.find(item => item.id === IDS.layerAsset)!;
  expect(layer.source.kind).toBe('asset');
  expect(reopened.characters).toEqual(project.characters);
  const preStartMidpoint = Math.floor((frameTimeMs(109) + frameTimeMs(110)) / 2);
  const preStartPose = evaluateShotAtTime(shot, preStartMidpoint, reopened).layers.find(row => row.id === IDS.layerAsset);
  expect(preStartPose?.x).toBeCloseTo(layer.x - 50, 5);
  for (const [frame, value] of [[90, -50], [109, -50], [110, -750], [114, -750], [120, -25], [122, -50],
    [123, -41], [124, -59], [129, -50], [130, -42], [131, -58], [132, -50], [137, -50], [143, 750]] as const) {
    const editorPose = evaluateShotAtTime(shot, frameTimeMs(frame), reopened).layers.find(row => row.id === IDS.layerAsset);
    const exportedPose = evaluateExportShotAtTime(reopened, shot, frameTimeMs(frame)).layers.find(row => row.id === IDS.layerAsset);
    expect(editorPose?.x).toBeCloseTo(layer.x + value, 5);
    expect(exportedPose?.x).toBeCloseTo(layer.x + value, 5);
  }
  expect(view.keyframe({ kind: 'upsert', ...xKey(131, -55) }).ok).toBe(true);
  const handEdited = view.snapshot();
  expect(view.keyframe({ ...performance, secondShake: 18 })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(view.snapshot()).toBe(handEdited);
  expect(view.keyframe({ kind: 'replace-authored', keys: [{ ...xKey(130, -32), expectedValues: { [property]: -42 } }] }))
    .toMatchObject({ ok: true, data: { changed: true } });
  const revised = view.layer().shotMotion!.tracks.find(track => track.property === property)!.keys;
  const old = layer.shotMotion!.tracks.find(track => track.property === property)!.keys;
  expect(revised.filter(key => key.timeMs < frameTimeMs(129) || key.timeMs > frameTimeMs(132)))
    .toEqual(old.filter(key => key.timeMs < frameTimeMs(129) || key.timeMs > frameTimeMs(132)));
  expect(revised.find(key => key.timeMs === frameTimeMs(131))?.value).toBe(-55);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.undo()).toBe(true);
  expect(view.snapshot().project).toEqual(authored.project);
  expect(editorProjectStore.undo()).toBe(true);
  expect(view.snapshot().project).toEqual(before.project);
});

it('preserves a previous-frame authored horizontal key rather than silently changing its interpolation', () => {
  const base = buildProject();
  const project = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({ ...shot, durationMs: 7000 })) });
  const view = workspace(project, { shotId: IDS.shot, layerId: IDS.layerAsset });
  const timeMs = frameTimeMs(109);
  const property = 'transform.offsetX';
  expect(view.keyframe({ kind: 'upsert', timeMs, values: { [property]: 12 } }).ok).toBe(true);
  expect(view.layer().shotMotion!.tracks.find(track => track.property === property)!.keys.at(-1))
    .toMatchObject({ timeMs, value: 12, interpolationToNext: 'linear' });
  const before = view.snapshot();
  const performance = { kind: 'author-pop-shake', startFrame: 110,
    waitFrames: 4, entranceFrames: 6, settleFrames: 2,
    shakeFrames: 3, betweenShakesFrames: 4, holdFrames: 5, exitFrames: 6,
    entryOffsetX: -700, overshootOffsetX: 25, firstShake: 9, secondShake: 8, exitOffsetX: 800 };
  expect(view.keyframe(performance)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(view.snapshot()).toBe(before);
  expect(view.keyframe({ ...performance, startFrame: 111 }).ok).toBe(true);
  expect(view.layer().shotMotion!.tracks.find(track => track.property === property)!.keys.find(key => key.timeMs === timeMs))
    .toMatchObject({ timeMs, value: 12, interpolationToNext: 'linear' });
});

it('previews and regenerates only the receipt-owned second shake after reopening native keys', () => {
  const base = buildProject();
  const project = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({ ...shot, durationMs: 7000 })) });
  const target = { shotId: IDS.shot, layerId: IDS.layerAsset };
  const view = workspace(project, target);
  const x = 'transform.offsetX';
  const xKey = (frame: number, value: number) => ({ kind: 'upsert', timeMs: frameTimeMs(frame), values: { [x]: value } });
  expect(view.keyframe(xKey(90, -50)).ok).toBe(true);
  const generated = view.keyframe({ kind: 'author-pop-shake', startFrame: 110,
    waitFrames: 4, entranceFrames: 6, settleFrames: 2,
    shakeFrames: 6, betweenShakesFrames: 4, holdFrames: 5, exitFrames: 6,
    entryOffsetX: -700, overshootOffsetX: 25, firstShake: 9, secondShake: 8, exitOffsetX: 800 });
  if (!generated.ok) throw new Error(generated.message);
  expect(generated.data.secondShakeReceipt).toMatchObject({ projectId: project.id, ...target, repeat: 2, startFrame: 132, shakeFrames: 6 });
  expect(view.keyframe(xKey(124, -37)).ok).toBe(true); // hand-edited first shake
  expect(view.keyframe({ kind: 'upsert', timeMs: frameTimeMs(134), values: { 'transform.offsetY': 7 } }).ok).toBe(true);
  const reopened = workspace(ProjectSchema.parse(JSON.parse(JSON.stringify(view.snapshot().project))), target);
  const receipt: unknown = JSON.parse(JSON.stringify(generated.data.secondShakeReceipt));
  const before = reopened.snapshot();
  const undoCount = editorProjectStore.history.getSnapshot().undoCount;
  const revision = { kind: 'revise-second-shake', receipt, amplitude: 18 };

  for (const handEdit of [
    xKey(134, -34), xKey(135, -40),
    { kind: 'easing', timeMs: frameTimeMs(134), property: x, curve: { kind: 'preset', easing: 'ease-in' } },
  ]) {
    expect(reopened.keyframe(handEdit).ok).toBe(true);
    const handEdited = reopened.snapshot();
    expect(reopened.keyframe({ ...revision, preview: true })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(reopened.keyframe(revision)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(reopened.snapshot()).toBe(handEdited);
    expect(editorProjectStore.undo()).toBe(true);
  }

  const current = reopened.snapshot();
  const preview = reopened.keyframe({ ...revision, preview: true });
  expect(preview).toMatchObject({ ok: true, data: { preview: true, changed: false, keys: [
    { timeMs: frameTimeMs(134), expectedValues: { [x]: -42 }, values: { [x]: -32 } },
    { timeMs: frameTimeMs(136), expectedValues: { [x]: -58 }, values: { [x]: -68 } },
  ] } });
  expect(reopened.snapshot()).toBe(current);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoCount);
  expect(reopened.keyframe(revision, current.revision - 1)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  const applied = reopened.keyframe(revision);
  expect(applied).toMatchObject({ ok: true, data: { preview: false, changed: true } });
  if (!applied.ok) throw new Error(applied.message);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoCount + 1);
  expect(reopened.keyframe(revision)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });

  const getTracks = (p: Project) => p.shots.find(shot => shot.id === target.shotId)!.layers
    .find(layer => layer.id === target.layerId)!.shotMotion!.tracks;
  const peaks = [frameTimeMs(134), frameTimeMs(136)];
  const withoutRevisedPeaks = (p: Project) => getTracks(p).map(track => track.property === x
    ? { ...track, keys: track.keys.filter(key => !peaks.includes(key.timeMs)) } : track);
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(reopened.snapshot().project)));
  expect(withoutRevisedPeaks(saved)).toEqual(withoutRevisedPeaks(before.project));
  const shot = saved.shots.find(row => row.id === target.shotId)!;
  const layer = shot.layers.find(row => row.id === target.layerId)!;
  for (const [frame, value] of [[110, -750], [124, -37], [134, -32], [136, -68], [138, -50], [149, 750]]) {
    const time = frameTimeMs(frame!);
    expect(evaluateShotAtTime(shot, time, saved).layers.find(row => row.id === layer.id)!.x).toBeCloseTo(layer.x + value!, 5);
    expect(evaluateExportShotAtTime(saved, shot, time).layers.find(row => row.id === layer.id)!.x).toBeCloseTo(layer.x + value!, 5);
  }
  expect(reopened.keyframe({ ...revision, receipt: applied.data.secondShakeReceipt })).toMatchObject({ ok: true, data: { changed: false } });
  expect(editorProjectStore.undo()).toBe(true);
  expect(reopened.snapshot().project).toEqual(before.project);
  expect(editorProjectStore.redo()).toBe(true);
  expect(reopened.snapshot().project).toEqual(saved);
});


it('protects the stored generation source and does not promote a legacy externally retained receipt', () => {
  const base = buildProject();
  const project = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({ ...shot, durationMs: 7000 })) });
  const target = { shotId: IDS.shot, layerId: IDS.layerAsset };
  const view = workspace(project, target);
  const generated = view.keyframe({ kind: 'author-pop-shake', startFrame: 110,
    waitFrames: 4, entranceFrames: 6, settleFrames: 2, shakeFrames: 6, betweenShakesFrames: 4, holdFrames: 5, exitFrames: 6,
    entryOffsetX: -700, overshootOffsetX: 25, firstShake: 9, secondShake: 8, exitOffsetX: 800 });
  if (!generated.ok) throw Error(generated.message);
  const authored = view.snapshot().project;
  const layer = view.layer(), receipt = layer.ordinaryPopShakes![0]!.receipt;
  const changedAsset = ProjectSchema.parse({ ...authored, assets: authored.assets.map(asset =>
    layer.source.kind === 'asset' && asset.id === layer.source.assetId ? { ...asset, sha256: 'a'.repeat(64) } : asset) });
  const changed = workspace(changedAsset, target), prior = changed.snapshot();
  expect(changed.keyframe({ kind: 'revise-second-shake', receipt, amplitude: 18 })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(changed.snapshot()).toBe(prior);
  const clone = new ShotService().duplicate(authored, IDS.shot);
  expect(clone.shots.find(row => row.id !== IDS.shot)?.layers.find(row => row.name === layer.name)?.ordinaryPopShakes).toBeUndefined();
  const legacy = ProjectSchema.parse({ ...authored, shots: authored.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(row => row.id === IDS.layerAsset ? { ...row, ordinaryPopShakes: undefined } : row) })) });
  const old = workspace(legacy, target);
  expect(old.keyframe({ kind: 'revise-second-shake', receipt, amplitude: 18 })).toMatchObject({ ok: true, data: { changed: true } });
  expect(old.layer().ordinaryPopShakes).toBeUndefined();
});

it('compares ordinary relative position modes with bounded native keys and does not overwrite source or authored destination', () => {
  const view = workspace(buildProject(), { shotId: IDS.shot, layerId: IDS.layerAsset });
  const place = (x: number) => {
    const result = execute({ name: 'layer.place', session: view.session, expectedRevision: view.snapshot().revision,
      shotId: view.shotId, source: { kind: 'image', assetId: IDS.assetBg }, position: { x, y: 200 } });
    if (!result.ok) throw Error(result.message);
    return result.data.layerId as string;
  };
  const first = place(100), second = place(300), destination = place(500);
  for (const [id, amount] of [[first, 20], [second, 40]] as const) {
    expect(view.keyframe({ kind: 'upsert', timeMs: frameTimeMs(2), values: { 'transform.offsetX': 0 } }, view.snapshot().revision, id).ok).toBe(true);
    expect(view.keyframe({ kind: 'upsert', timeMs: frameTimeMs(12), values: { 'transform.offsetX': amount } }, view.snapshot().revision, id).ok).toBe(true);
  }
  const base = view.snapshot();
  const input = { kind: 'compose-position', firstLayerId: first, secondLayerId: second,
    startFrame: 2, endFrame: 12, targetStartFrame: 14 };
  const modes = [['override', 40], ['add', 60], ['blend', 25], ['off', 0]] as const;
  for (const [mode, amount] of modes) {
    const preview = view.keyframe({ ...input, mode, ...(mode === 'blend' && { weight: .25 }), preview: true }, base.revision, destination);
    if (!preview.ok) throw Error(preview.message);
    expect(preview.data.conflictProperties).toEqual(['transform.offsetX']);
    const keys = preview.data.keys as { timeMs: number; values: Record<string, number> }[];
    if (mode === 'off') expect(keys).toEqual([]);
    else expect(keys.find(row => row.timeMs === frameTimeMs(24))?.values['transform.offsetX']).toBe(amount);
    expect(view.snapshot()).toBe(base);
  }
  const historyBefore = editorProjectStore.history.getSnapshot().undoCount;
  expect(view.keyframe({ ...input, mode: 'add' }, base.revision, destination)).toMatchObject({ ok: true, data: { changed: true } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(historyBefore + 1);
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(view.snapshot().project)));
  const shot = saved.shots.find(row => row.id === view.shotId)!;
  for (const [frame, x] of [[13, 500], [14, 500], [24, 560], [25, 500]] as const) {
    expect(evaluateShotAtTime(shot, frameTimeMs(frame), saved).layers.find(row => row.id === destination)?.x).toBeCloseTo(x, 5);
    expect(evaluateExportShotAtTime(saved, shot, frameTimeMs(frame)).layers.find(row => row.id === destination)?.x).toBeCloseTo(x, 5);
  }
  expect(shot.layers.find(row => row.id === first)).toEqual(base.project.shots[0]!.layers.find(row => row.id === first));
  const applied = view.snapshot();
  expect(view.keyframe({ ...input, mode: 'override' }, applied.revision, destination)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(view.snapshot()).toBe(applied);
  expect(editorProjectStore.undo()).toBe(true);
  expect(view.snapshot().project).toEqual(base.project);
});

it('composes two authored disjoint transform ranges into the same image free tail without changing source keys', () => {
  const view = workspace(buildProject(), { shotId: IDS.shot, layerId: IDS.layerAsset });
  const placed = execute({ name: 'layer.place', session: view.session, expectedRevision: view.snapshot().revision,
    shotId: view.shotId, source: { kind: 'image', assetId: IDS.assetBg }, position: { x: 500, y: 200 } });
  if (!placed.ok) throw Error(placed.message);
  const id = placed.data.layerId as string;
  for (const [frame, x, angle, scale] of [[2, 0, 0, 1], [12, 20, 30, 1.2], [16, 20, 30, 1.2], [26, 60, 90, 1.8]] as const)
    expect(view.keyframe({ kind: 'upsert', timeMs: frameTimeMs(frame),
      values: { 'transform.offsetX': x, 'transform.rotationDeg': angle, 'transform.scaleX': scale } }, view.snapshot().revision, id).ok).toBe(true);
  const base = view.snapshot();
  const input = { kind: 'compose-position', firstLayerId: id, secondLayerId: id,
    startFrame: 2, endFrame: 12, secondStartFrame: 16, targetStartFrame: 30 };
  for (const [mode, x, angle, multiplier] of [['override', 100, 150, 2.7], ['add', 120, 180, 3.06],
    ['blend', 85, 127.5, 2.295], ['off', 60, 90, 1.8]] as const) {
    const preview = view.keyframe({ ...input, mode, ...(mode === 'blend' && { weight: .25 }), preview: true }, base.revision, id);
    if (!preview.ok) throw Error(preview.message);
    expect(preview.data.conflictProperties).toEqual(['transform.offsetX', 'transform.rotationDeg', 'transform.scaleX']);
    const keys = preview.data.keys as { timeMs: number; values: Record<string, number> }[];
    if (mode === 'off') expect(keys).toEqual([]);
    else {
      const values = keys.find(row => row.timeMs === frameTimeMs(40))!.values;
      expect(values['transform.offsetX']).toBeCloseTo(x);
      expect(values['transform.rotationDeg']).toBeCloseTo(angle);
      expect(values['transform.scaleX']).toBeCloseTo(multiplier);
    }
    expect(view.snapshot()).toBe(base);
  }
  expect(() => view.keyframe({ ...input, secondStartFrame: 10, mode: 'add' }, base.revision, id)).toThrow();
  expect(view.keyframe({ ...input, targetStartFrame: 26, mode: 'add' }, base.revision, id).ok).toBe(false);
  // Both source ranges contain actual keys, but the target guard/bake
  // would alter the selected held tail (B16–30, guard29).
  expect(view.keyframe({ ...input, startFrame: 0, endFrame: 14, mode: 'add' }, base.revision, id)).toMatchObject({
    ok: false, message: expect.stringContaining('must not intersect either selected source range'),
  });
  // The earlier action ends in the changing segment from F16 to F26.
  expect(view.keyframe({ ...input, endFrame: 18, secondStartFrame: 30, mode: 'add' }, base.revision, id)).toMatchObject({
    ok: false, message: expect.stringContaining('changing neighboring curve'),
  });
  // Native held boundaries are valid if they remain before the guard.
  expect(view.keyframe({ ...input, startFrame: 0, endFrame: 12, mode: 'add', preview: true }, base.revision, id).ok).toBe(true);
  expect(view.snapshot()).toBe(base);
  const history = editorProjectStore.history.getSnapshot().undoCount;
  expect(view.keyframe({ ...input, mode: 'add' }, base.revision, id)).toMatchObject({ ok: true, data: { changed: true } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(history + 1);
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(view.snapshot().project)));
  const layer = (project: Project) => project.shots[0]!.layers.find(row => row.id === id)!;
  for (const track of layer(base.project).shotMotion!.tracks) {
    expect(layer(saved).shotMotion!.tracks.find(row => row.property === track.property)!.keys
      .filter(key => key.timeMs <= frameTimeMs(26))).toEqual(track.keys);
  }
  for (const [frame, x, angle, scale] of [[26, 560, 90, 1.8], [29, 560, 90, 1.8], [30, 560, 90, 1.8],
    [40, 620, 180, 3.06], [41, 560, 90, 1.8]] as const) {
    for (const evaluated of [evaluateShotAtTime(saved.shots[0]!, frameTimeMs(frame), saved), evaluateExportShotAtTime(saved, saved.shots[0]!, frameTimeMs(frame))]) {
      const row = evaluated.layers.find(row => row.id === id)!;
      expect(row.x).toBeCloseTo(x); expect(row.rotationDeg).toBeCloseTo(angle); expect(row.scaleX).toBeCloseTo(scale);
    }
  }
  expect(editorProjectStore.undo()).toBe(true);
  expect(view.snapshot().project).toEqual(base.project);
});

it('moves only the X recoil between exact impact and return keys, leaving simultaneous tracks and later edits intact', () => {
  const view = workspace(buildProject(), { shotId: IDS.shot, layerId: IDS.layerAsset });
  const placed = execute({ name: 'layer.place', session: view.session, expectedRevision: view.snapshot().revision,
    shotId: view.shotId, source: { kind: 'image', assetId: IDS.assetBg }, position: { x: 500, y: 200 } });
  if (!placed.ok) throw Error(placed.message);
  const id = placed.data.layerId as string, property = 'transform.offsetX';
  const write = (frame: number, x: number) => expect(view.keyframe({ kind: 'upsert', timeMs: frameTimeMs(frame), values: {
    [property]: x, 'transform.offsetY': 72, 'transform.rotationDeg': 15, 'transform.scaleX': 0.6, 'transform.scaleY': 0.6,
  } }, view.snapshot().revision, id).ok).toBe(true);
  for (const [frame, value] of [[32, -1680], [34, -468], [38, 71], [42, 35], [48, -350], [49, -1680]] as const) write(frame, value);
  const keys = (p: Project) => p.shots[0]!.layers.find(item => item.id === id)!.shotMotion!.tracks
    .find(row => row.property === property)!.keys;
  const original = keys(view.snapshot().project);
  const edit = { kind: 'retime-position-range', property, mode: 'move', frames: -1,
    expectedKeys: original.slice(-3, -1), fixedEdges: { before: original.at(-4), after: original.at(-1) } };
  write(54, -1600);
  const before = view.snapshot();
  const move = (patch = {}) => view.keyframe({ ...edit, ...patch }, view.snapshot().revision, id);
  expect(move({ preview: true })).toMatchObject({ ok: true, data: { changed: false } });
  expect(view.snapshot()).toBe(before);
  expect(move({ frames: -4 }).ok).toBe(false);
  expect(move({ frames: 1 }).ok).toBe(false);
  expect(() => move({ fixedEdges: undefined })).toThrow();
  expect(view.snapshot()).toBe(before);
  expect(move()).toMatchObject({ ok: true, data: { changed: true } });
  const expected = structuredClone(before.project);
  keys(expected).find(key => key.timeMs === 1750)!.timeMs = 1708;
  keys(expected).find(key => key.timeMs === 2000)!.timeMs = 1958;
  expect(view.snapshot().project.shots).toEqual(expected.shots);
  expect(editorProjectStore.undo()).toBe(true);
  expect(view.snapshot().project).toEqual(before.project);
  write(38, 72);
  const manual = view.snapshot();
  expect(move().ok).toBe(false);
  expect(view.snapshot()).toBe(manual);
  expect(editorProjectStore.undo()).toBe(true);
  editorProjectStore.editProject(p => ({ ...p, shots: p.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === id ? { ...layer, locked: true } : layer) })) }), '保护拳头');
  const locked = view.snapshot();
  expect(move().ok).toBe(false);
  expect(view.snapshot()).toBe(locked);
});

it('retimes a closed ordinary pulse only from exact native keys and leaves the next repeat intact', () => {
  const view = workspace(buildProject(), { shotId: IDS.shot, layerId: IDS.layerAsset });
  const placed = execute({ name: 'layer.place', session: view.session, expectedRevision: view.snapshot().revision,
    shotId: view.shotId, source: { kind: 'image', assetId: IDS.assetBg }, position: { x: 500, y: 200 } });
  if (!placed.ok) throw Error(placed.message);
  const id = placed.data.layerId as string, property = 'transform.offsetX';
  for (const [frame, value] of [[2, 0], [4, 30], [8, -20], [12, 0], [16, 0], [18, 30], [22, -20], [26, 0]] as const)
    expect(view.keyframe({ kind: 'upsert', timeMs: frameTimeMs(frame), values: { [property]: value } }, view.snapshot().revision, id).ok).toBe(true);
  const before = view.snapshot(), layer = (project: Project) => project.shots[0]!.layers.find(row => row.id === id)!;
  const keys = (project: Project) => layer(project).shotMotion!.tracks.find(row => row.property === property)!.keys;
  const expectedKeys = keys(before.project).filter(key => key.timeMs >= frameTimeMs(2) && key.timeMs <= frameTimeMs(12));
  const edit = { kind: 'retime-position-range', property, expectedKeys, mode: 'scale', frames: 8 };
  expect(view.keyframe({ kind: 'upsert', timeMs: frameTimeMs(5), values: { [property]: 19 } }, before.revision, id).ok).toBe(true);
  const manual = view.snapshot();
  expect(view.keyframe(edit, manual.revision, id)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(view.snapshot()).toBe(manual);
  expect(editorProjectStore.undo()).toBe(true);
  const hold = view.keyframe({ ...edit, mode: 'hold', frames: 2 }, view.snapshot().revision, id);
  expect(hold).toMatchObject({ ok: true, data: { changed: true } });
  expect(keys(view.snapshot().project).find(key => key.timeMs === frameTimeMs(14))?.value).toBe(0);
  expect(editorProjectStore.undo()).toBe(true);
  const current = view.snapshot();
  expect(view.keyframe({ ...edit, preview: true }, current.revision, id)).toMatchObject({ ok: true, data: { changed: false } });
  expect(view.snapshot()).toBe(current);
  expect(view.keyframe(edit, current.revision, id)).toMatchObject({ ok: true, data: { changed: true } });
  const changed = view.snapshot();
  expect(keys(changed.project).filter(key => key.timeMs >= frameTimeMs(16))).toEqual(keys(before.project).filter(key => key.timeMs >= frameTimeMs(16)));
  expect(view.keyframe(edit, changed.revision, id)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.undo()).toBe(true);
  expect(view.snapshot().project).toEqual(before.project);
  const reversed = view.keyframe({ kind: 'retime-position-range', mode: 'reverse', property, expectedKeys }, view.snapshot().revision, id);
  expect(reversed).toMatchObject({ ok: true, data: { changed: true } });
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(view.snapshot().project)));
  expect(keys(saved).find(key => key.timeMs === frameTimeMs(6))?.value).toBe(-20);
  expect(keys(saved).find(key => key.timeMs === frameTimeMs(10))?.value).toBe(30);
  for (const frame of [10, 2, 6, 12, 18, 22]) {
    const oldTime = frameTimeMs(frame >= 2 && frame <= 12 ? 14 - frame : frame);
    const old = evaluateShotAtTime(before.project.shots[0]!, oldTime, before.project).layers.find(row => row.id === id)!;
    const shot = saved.shots[0]!;
    expect(evaluateShotAtTime(shot, frameTimeMs(frame), saved).layers.find(row => row.id === id)!.x).toBeCloseTo(old.x, 5);
    expect(evaluateExportShotAtTime(saved, shot, frameTimeMs(frame)).layers.find(row => row.id === id)!.x).toBeCloseTo(old.x, 5);
  }
});

it('composes ordinary frame-visibility switches separately from continuous motion, requiring an explicit conflict side', () => {
  const view = workspace(buildProject(), { shotId: IDS.shot, layerId: IDS.layerAsset });
  const place = (x: number) => {
    const r = execute({ name: 'layer.place', session: view.session, expectedRevision: view.snapshot().revision,
      shotId: view.shotId, source: { kind: 'image', assetId: IDS.assetBg }, position: { x, y: 200 } });
    if (!r.ok) throw Error(r.message);
    return r.data.layerId as string;
  };
  const a = place(100), b = place(200), destination = place(500);
  for (const [id, value] of [[a, 20], [b, 40]] as const)
    expect(view.keyframe({ kind: 'upsert', timeMs: frameTimeMs(10), values: { 'transform.offsetX': value } }, view.snapshot().revision, id).ok).toBe(true);
  for (const [id, frame, visible] of [[a, 3, false], [a, 6, true], [b, 5, false], [b, 11, true]] as const)
    expect(execute({ name: 'layer.temporal.edit', session: view.session, expectedRevision: view.snapshot().revision,
      shotId: view.shotId, layerId: id, edit: { kind: 'visibility.set', timeMs: frameTimeMs(frame), visible } }).ok).toBe(true);
  const before = view.snapshot();
  const input = { kind: 'compose-position', firstLayerId: a, secondLayerId: b, startFrame: 0, endFrame: 10, targetStartFrame: 14 };
  expect(view.keyframe({ ...input, mode: 'blend', weight: .3, preview: true }, before.revision, destination))
    .toMatchObject({ ok: false, code: 'COMMAND_FAILED', message: expect.stringContaining('显隐') });
  expect(view.snapshot()).toBe(before);
  for (const [mode, policy, weight, x, hidden] of [
    ['override', undefined, undefined, 540, [19, 20, 21, 22, 23, 24]],
    ['add', 'first', undefined, 560, [17, 18, 19]],
    ['blend', 'second', .25, 525, [19, 20, 21, 22, 23, 24]],
    ['off', undefined, undefined, 500, []],
  ] as const) {
    const edit = { ...input, mode, ...(policy ? { visibilityConflict: policy } : {}), ...(weight !== undefined ? { weight } : {}) };
    const preview = view.keyframe({ ...edit, preview: true }, view.snapshot().revision, destination);
    if (!preview.ok) throw Error(preview.message);
    expect(preview.data.conflictProperties).toContain('appearance.visible');
    expect(view.snapshot().project).toEqual(before.project);
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    const applied = view.keyframe(edit, view.snapshot().revision, destination);
    if (!applied.ok) throw Error(applied.message);
    const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(view.snapshot().project)));
    const shot = saved.shots.find(row => row.id === view.shotId)!;
    const events = shot.timelineEvents.filter(event => event.layerId === destination);
    expect(events).toHaveLength(mode === 'off' ? 0 : 2);
    expect(events.every(event => event.type === 'visibility' && event.switchClock === 'frame' && event.startMs === event.endMs)).toBe(true);
    for (const frame of [13, 14, 17, 18, 19, 20, 21, 22, 23, 24, 25].reverse()) {
      for (const sample of [evaluateShotAtTime(shot, frameTimeMs(frame), saved), evaluateExportShotAtTime(saved, shot, Math.floor(frame * 1000 / 24))]) {
        const row = sample.layers.find(layer => layer.id === destination)!;
        expect(row.visible).toBe(!hidden.some(value => value === frame));
      }
    }
    expect(evaluateShotAtTime(shot, frameTimeMs(24), saved).layers.find(row => row.id === destination)?.x).toBeCloseTo(x);
    expect(shot.timelineEvents.filter(event => event.layerId !== destination)).toEqual(before.project.shots[0]!.timelineEvents);
    if (mode !== 'off') {
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
      expect(editorProjectStore.undo()).toBe(true);
    } else expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
    expect(view.snapshot().project).toEqual(before.project);
  }
  const destinationEdit = execute({ name: 'layer.temporal.edit', session: view.session, expectedRevision: view.snapshot().revision,
    shotId: view.shotId, layerId: destination, edit: { kind: 'visibility.set', timeMs: frameTimeMs(18), visible: false } });
  expect(destinationEdit.ok).toBe(true);
  const hand = view.snapshot();
  expect(view.keyframe({ ...input, mode: 'override' }, hand.revision, destination)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(view.snapshot()).toBe(hand);
});

it('retimes exact closed rotation and scale ranges while preserving independent keys and the next cycle', () => {
  const view = workspace(buildProject(), { shotId: IDS.shot, layerId: IDS.layerAsset });
  const placed = execute({ name: 'layer.place', session: view.session, expectedRevision: view.snapshot().revision,
    shotId: view.shotId, source: { kind: 'image', assetId: IDS.assetBg }, position: { x: 500, y: 200 } });
  if (!placed.ok) throw Error(placed.message);
  const id = placed.data.layerId as string;
  for (const [frame, value] of [[2, 0], [4, 30], [8, -20], [12, 0], [16, 0], [18, 30], [22, -20], [26, 0]] as const)
    expect(view.keyframe({ kind: 'upsert', timeMs: frameTimeMs(frame), values: {
      'transform.rotationDeg': value, 'transform.scaleY': 1 + value / 100, 'transform.offsetX': frame,
    } }, view.snapshot().revision, id).ok).toBe(true);
  const before = view.snapshot();
  const tracks = (project: Project) => project.shots[0]!.layers.find(row => row.id === id)!.shotMotion!.tracks;
  for (const property of ['transform.rotationDeg', 'transform.scaleY'] as const) {
    const keys = tracks(before.project).find(row => row.property === property)!.keys;
    const expectedKeys = keys.filter(key => key.timeMs >= frameTimeMs(2) && key.timeMs <= frameTimeMs(12));
    for (const [mode, frames, at, expected] of [['scale', 8, 10, 0], ['hold', 2, 14, 0], ['reverse', undefined, 6, -20]] as const) {
      const edit = { kind: 'retime-position-range', property, expectedKeys, mode, ...(frames ? { frames } : {}) };
      const snapshot = view.snapshot();
      expect(view.keyframe({ ...edit, preview: true }, snapshot.revision, id)).toMatchObject({ ok: true, data: { changed: false } });
      expect(view.snapshot()).toBe(snapshot);
      expect(view.keyframe(edit, snapshot.revision, id)).toMatchObject({ ok: true, data: { changed: true } });
      const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(view.snapshot().project)));
      const actual = tracks(saved).find(row => row.property === property)!.keys;
      expect(actual.find(key => key.timeMs === frameTimeMs(at))?.value).toBeCloseTo(property === 'transform.scaleY' ? 1 + expected / 100 : expected);
      expect(actual.filter(key => key.timeMs >= frameTimeMs(16))).toEqual(keys.filter(key => key.timeMs >= frameTimeMs(16)));
      expect(tracks(saved).filter(row => row.property !== property)).toEqual(tracks(before.project).filter(row => row.property !== property));
      for (const frame of [26, 22, 18, 16, 1, 0]) {
        const sample = evaluateShotAtTime(saved.shots[0]!, frameTimeMs(frame), saved).layers.find(row => row.id === id)!;
        const old = evaluateShotAtTime(before.project.shots[0]!, frameTimeMs(frame), before.project).layers.find(row => row.id === id)!;
        expect(sample.rotationDeg).toBeCloseTo(old.rotationDeg);
        expect(sample.scaleY).toBeCloseTo(old.scaleY);
      }
      expect(editorProjectStore.undo()).toBe(true);
      expect(view.snapshot().project).toEqual(before.project);
    }
    expect(view.keyframe({ kind: 'upsert', timeMs: frameTimeMs(5), values: { [property]: property === 'transform.scaleY' ? 1.11 : 11 } },
      view.snapshot().revision, id).ok).toBe(true);
    const hand = view.snapshot();
    expect(view.keyframe({ kind: 'retime-position-range', property, expectedKeys, mode: 'reverse' }, hand.revision, id)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(view.snapshot()).toBe(hand);
    expect(editorProjectStore.undo()).toBe(true);
  }
  const ordinary = (project: Project) => project.shots[0]!.layers.find(row => row.id === id)!;
  const property = 'transform.rotationDeg' as const;
  for (const extra of [{ locked: true }, { contactMarks: [{ id: 'a2000000-0000-4000-8000-000000000031', name: 'Grip', kind: 'grip', start: { x: 0, y: 0 } }] }]) {
    const unsafe = ProjectSchema.parse({ ...before.project, shots: before.project.shots.map(shot => ({ ...shot,
      layers: shot.layers.map(layer => layer.id === id ? { ...ordinary(before.project), ...extra } : layer),
    })) });
    const expected = tracks(unsafe).find(row => row.property === property)!.keys.filter(key => key.timeMs <= frameTimeMs(12));
    expect(() => applyOrdinaryPositionRangeRetime(unsafe, view.shotId, id, { property, mode: 'hold', frames: 1, expectedKeys: expected })).toThrow();
  }
  // A hidden retained successor after shortening is still a real interpolation
  // endpoint. The visible tail is not a proven hold merely because it has no next editable key.
  const shortened = resizeShotDurationNonDestructive(before.project, view.shotId, 700).project;
  const expected = tracks(shortened).find(row => row.property === property)!.keys.filter(key => key.timeMs <= frameTimeMs(16));
  expect(shortened.shots[0]!.retainedBeyondDuration?.motionKeys.some(row => row.property === property && row.key.value === 30)).toBe(true);
  expect(() => applyOrdinaryPositionRangeRetime(shortened, view.shotId, id, { property, mode: 'scale', frames: 12, expectedKeys: expected }))
    .toThrow(/independent hold/);
});

it('admits native visibility-only source actions without creating transform tracks and protects legacy timed switches', () => {
  const view = workspace(buildProject(), { shotId: IDS.shot, layerId: IDS.layerAsset });
  const place = (x: number) => {
    const r = execute({ name: 'layer.place', session: view.session, expectedRevision: view.snapshot().revision,
      shotId: view.shotId, source: { kind: 'image', assetId: IDS.assetBg }, position: { x, y: 200 } });
    if (!r.ok) throw Error(r.message);
    return r.data.layerId as string;
  };
  const a = place(100), b = place(200), destination = place(500);
  for (const [id, frame] of [[a, 3], [b, 5]] as const)
    expect(execute({ name: 'layer.temporal.edit', session: view.session, expectedRevision: view.snapshot().revision,
      shotId: view.shotId, layerId: id, edit: { kind: 'visibility.set', timeMs: frameTimeMs(frame), visible: false } }).ok).toBe(true);
  const before = view.snapshot();
  const input = { firstLayerId: a, secondLayerId: b, startFrame: 0, endFrame: 10, targetStartFrame: 14,
    mode: 'add' as const, visibilityConflict: 'first' as const };
  const legacy = ProjectSchema.parse({ ...before.project, shots: before.project.shots.map(shot => ({ ...shot,
    timelineEvents: shot.timelineEvents.map(event => event.type === 'visibility' && event.layerId === a ? { ...event, switchClock: undefined } : event),
  })) });
  expect(() => planOrdinaryPositionComposition(legacy, view.shotId, destination, input)).toThrow(/dependent layers/);
  expect(() => planOrdinaryPositionComposition(before.project, view.shotId, a, { ...input, targetStartFrame: 8 }))
    .toThrow(/must not intersect/);
  expect(view.keyframe({ ...input, kind: 'compose-position' }, before.revision, destination)).toMatchObject({ ok: true, data: { changed: true, keys: [], sampling: 'native-frame-switch-visibility' } });
  const saved = view.snapshot().project;
  const layer = saved.shots[0]!.layers.find(row => row.id === destination)!;
  expect(layer.shotMotion).toBeUndefined();
  for (const [frame, visible] of [[16, true], [17, false], [24, false], [25, true]] as const)
    expect(evaluateExportShotAtTime(saved, saved.shots[0]!, Math.floor(frame * 1000 / 24)).layers.find(row => row.id === destination)?.visible).toBe(visible);
  expect(editorProjectStore.undo()).toBe(true);
  expect(view.snapshot().project).toEqual(before.project);
});
