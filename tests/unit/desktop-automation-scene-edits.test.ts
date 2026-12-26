import { afterEach, expect, it } from 'vitest';
import { evaluatedLayerWorldMatrix, evaluateShotAtTime, LayerService, ProjectSchema, ShotService, type Project } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { sealComposition } from '../../src/domain/services/CompositionService';
import { facePlacementFixture } from '../helpers/facePlacementFixture';
import { buildProject, IDS } from './domain/testProject';

const id = (n: number) => `13801000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const projectNow = () => editorProjectStore.getSnapshot()!.project;
const layerNow = (layerId: string) => projectNow().shots[0]!.layers.find(layer => layer.id === layerId)!;

function request(command: unknown) {
  return { requestId: id(1), sessionId: id(2), appVersion: '0.1.0', deadlineMs: Date.now() + 5000, command };
}

function open(project: Project) {
  editorProjectStore.open('C:/temp/scene-edits.pandastage', project);
  const session = { sessionId: id(2), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const edit = (command: Record<string, unknown>) =>
    executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse(request({
      session, expectedRevision: editorProjectStore.getSnapshot()!.revision, ...command,
    })), () => false);
  return { session, edit };
}

afterEach(() => editorProjectStore.clear());

it('switches props exactly on their entry and exit frames without changing scale or base visibility', () => {
  const base = buildProject();
  const { edit } = open(base);
  const change = (data: object, layerId: string = IDS.layerAsset) =>
    edit({ name: 'layer.temporal.edit', shotId: IDS.shot, layerId, edit: data });
  const set = (timeMs: number, visible: boolean) => change({ kind: 'visibility.set', timeMs, visible });
  const read = (timeMs: number) => evaluateShotAtTime(projectNow().shots[0]!, timeMs, projectNow()).layers
    .find(layer => layer.id === IDS.layerAsset)!.visible;
  expect(change({ kind: 'visibility.set', timeMs: 0, visible: false }, IDS.layerBg)).toMatchObject({ ok: false });
  expect(set(0, false)).toMatchObject({ ok: true, data: { visible: false } });
  expect(set(375, true)).toMatchObject({ ok: true });
  expect(set(625, false)).toMatchObject({ ok: true });
  expect(set(625, false)).toMatchObject({ ok: true, data: { changed: false } });
  expect([0, 333, 375, 583, 625].map(read)).toEqual([false, false, true, true, false]);
  expect(layerNow(IDS.layerAsset)).toEqual(base.shots[0]!.layers.find(l => l.id === IDS.layerAsset));
  const last = projectNow().shots[0]!.timelineEvents.find(e => e.layerId === IDS.layerAsset && e.type === 'visibility' && e.startMs === 625)!;
  expect(change({ kind: 'visibility.remove', eventId: last.id }, IDS.layerChar)).toMatchObject({ ok: false });
  expect(change({ kind: 'visibility.remove', eventId: last.id })).toMatchObject({ ok: true });
  expect(read(625)).toBe(true);
  expect(editorProjectStore.undo()).toBe(true);
  expect(read(625)).toBe(false);
});

it.each([false, true])('pins different contact points through a rotating off-centre controller in one undo (mirror %s)', flipX => {
  const service = new LayerService();
  const actor = service.updateTransform(buildProject(), IDS.shot, IDS.layerChar,
    { x: flipX ? 1510 : 410, y: 600, scale: 1.2, rotationDeg: 0, opacity: 1, flipX });
  const created = service.createControllerAndBindLayers(actor, IDS.shot, [IDS.layerChar], 0);
  const before = service.updateTransform(created.project, IDS.shot, created.layer.id,
    { x: 940, y: 520, scale: 0.94, rotationDeg: 5, opacity: 1, flipX: false });
  const { edit } = open(before);
  const keys = [
    { timeMs: 250, localPoint: { x: 50, y: 275 }, stagePoint: { x: 550, y: 910 }, rotationDeg: -20, scaleX: 0.9, scaleY: 1.1 },
    { timeMs: 500, localPoint: { x: 50, y: 275 }, stagePoint: { x: 550, y: 910 }, rotationDeg: 25 },
    { timeMs: 750, localPoint: { x: 80, y: -130 }, stagePoint: { x: 932, y: 964 }, rotationDeg: 82 },
  ];
  const place = (anchorLayerId: string) => edit({ name: 'layer.keyframe', shotId: IDS.shot, layerId: created.layer.id,
    edit: { kind: 'place-points', anchorLayerId, keys } });
  expect(place(IDS.layerAsset)).toMatchObject({ ok: false });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  expect(place(IDS.layerChar)).toMatchObject({ ok: true, data: { action: 'place-points', requestedKeyCount: 3 } });
  for (const { timeMs, localPoint, stagePoint } of keys) {
    const pose = evaluateShotAtTime(projectNow().shots[0]!, timeMs, projectNow()).layers.find(l => l.id === IDS.layerChar)!;
    const m = evaluatedLayerWorldMatrix(pose);
    expect(m.tx + m.a * localPoint.x + m.c * localPoint.y).toBeCloseTo(stagePoint.x, 7);
    expect(m.ty + m.b * localPoint.x + m.d * localPoint.y).toBeCloseTo(stagePoint.y, 7);
  }
  expect(editorProjectStore.undo()).toBe(true);
  expect(projectNow().shots).toEqual(before.shots);
});

it.each([false, true])('binds an off-centre support without moving the actor and reports the moving pivot (mirror %s)', flipX => {
  const target = { x: flipX ? 1510 : 410, y: 930 };
  const base = new LayerService().updateTransform(buildProject(), IDS.shot, IDS.layerChar,
    { x: target.x, y: 600, scale: 1.2, rotationDeg: 0, opacity: 1, flipX });
  const { edit } = open(base);
  const world = () => evaluatedLayerWorldMatrix(evaluateShotAtTime(projectNow().shots[0]!, 500, projectNow()).layers
    .find(layer => layer.id === IDS.layerChar)!);
  const before = world();
  const created = edit({ name: 'layer.controller.create-and-bind', shotId: IDS.shot, timeMs: 500, pivot: target, childLayerIds: [IDS.layerChar] });
  if (!created.ok) throw new Error(created.message);
  const layerId = String(created.data.layerId);
  expect(layerNow(layerId)).toMatchObject(target);
  Object.values(world()).forEach((value, axis) => expect(value).toBeCloseTo(Object.values(before)[axis]!, 10));
  expect(edit({ name: 'layer.keyframe', shotId: IDS.shot, layerId, edit: { kind: 'upsert', timeMs: 500,
    values: { 'transform.offsetX': 17, 'transform.rotationDeg': 90 } } })).toMatchObject({ ok: true });
  const inspect = () => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse(request({
    name: 'query', target: { kind: 'actor-performance', shotId: IDS.shot, layerId: IDS.layerChar, timeMs: 500,
      localPoint: { x: 20, y: 275 } },
  })), () => false);
  const response = inspect();
  if (!response.ok) throw new Error(response.message);
  expect(response.data).toMatchObject({ motionTarget: { layerId, source: 'control', stagePivot: { x: target.x + 17, y: target.y },
    shared: false, animated: true }, stagePoint: { x: expect.closeTo(target.x + 17), y: expect.closeTo(target.y + (flipX ? -24 : 24)) } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
});

it('deletes only an explicitly confirmed Shot using the native neighbor fallback and one Undo', () => {
  let nextId = 3;
  const service = new ShotService({ createId: () => id(nextId++) });
  const second = service.create(buildProject(), { name: 'Second', durationMs: 3000 });
  const project = service.create(second, { name: 'Third', durationMs: 3000 });
  const { id: secondId } = project.shots[1]!;
  const { id: thirdId } = project.shots[2]!;
  const { session, edit } = open(project);
  shotStore.select(secondId);
  const command = { name: 'shot.edit', shotId: secondId };
  const before = editorProjectStore.getSnapshot()!;
  expect(DesktopAutomationRendererRequestSchema.safeParse(request({ ...command, session, expectedRevision: before.revision,
    edit: { kind: 'delete' } })).success).toBe(false);
  expect(edit({ ...command, expectedRevision: before.revision + 1, edit: { kind: 'delete', confirm: true } }))
    .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(edit({ ...command, edit: { kind: 'delete', confirm: true } }))
    .toMatchObject({ ok: true, data: { changed: true, action: 'delete', currentShotId: thirdId } });
  expect(shotStore.getCurrentShotId()).toBe(thirdId);
  expect(projectNow().shots.map(shot => shot.id)).toEqual([IDS.shot, thirdId]);
  expect(projectNow().assets).toEqual(project.assets);
  expect(projectNow().characters).toEqual(project.characters);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(projectNow().shots.map(shot => shot.id)).toEqual([IDS.shot, secondId, thirdId]);
  expect(edit({ ...command, edit: { kind: 'delete', confirm: true } })).toMatchObject({ ok: true, data: { currentShotId: thirdId } });
});

it('writes authored visibility only, retaining visibility events and locked/protected rules', () => {
  const base = buildProject();
  const native = new LayerService().createControl(base, IDS.shot);
  const project = ProjectSchema.parse({ ...native.project, shots: native.project.shots.map(shot => ({ ...shot,
    timelineEvents: [{ id: id(6), layerId: IDS.layerAsset, type: 'visibility', startMs: 500, endMs: 500, visible: true }],
  })) });
  const { edit } = open(project);
  const setVisible = (layerId: string, visible: boolean) => edit({ name: 'layer.edit', shotId: IDS.shot, layerId,
    edit: { kind: 'visibility', scope: 'base', visible } });
  expect(setVisible(IDS.layerBg, false)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(setVisible(native.layer.id, false)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(setVisible(IDS.layerAsset, true)).toMatchObject({ ok: true, data: { changed: false } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  expect(setVisible(IDS.layerAsset, false)).toMatchObject({ ok: true, data: { changed: true, visible: false } });
  expect(layerNow(IDS.layerAsset).visible).toBe(false);
  const shot = projectNow().shots[0]!;
  expect(shot.timelineEvents).toEqual(project.shots[0]!.timelineEvents);
  expect(evaluateShotAtTime(shot, 500, projectNow()).layers.find(layer => layer.id === IDS.layerAsset)?.visible).toBe(true);
  expect(editorProjectStore.undo()).toBe(true);
  expect(layerNow(IDS.layerAsset).visible).toBe(true);
  expect(edit({ name: 'layer.edit', shotId: IDS.shot, layerId: IDS.layerAsset,
    edit: { kind: 'lock', locked: true } })).toMatchObject({ ok: true });
  const locked = editorProjectStore.getSnapshot();
  expect(setVisible(IDS.layerAsset, false)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(locked);
});

it('changes base parenting at the given Shot time without moving pixels or overwriting later keys', () => {
  const layers = new LayerService();
  const transformed = layers.updateTransform(buildProject(), IDS.shot, IDS.layerAsset,
    { x: 800, y: 300, scale: 1.3, rotationDeg: 25, opacity: 1, flipX: false });
  const base = layers.setParentKey(transformed, IDS.shot, IDS.layerChar, 1000, null);
  const { edit } = open(base);
  const setParent = (layerId: string, parentLayerId: string | null, timeMs = 500) =>
    edit({ name: 'layer.edit', shotId: IDS.shot, layerId,
      edit: { kind: 'parent', scope: 'base', parentLayerId, timeMs } });
  const world = () => evaluatedLayerWorldMatrix(evaluateShotAtTime(projectNow().shots[0]!, 500, projectNow()).layers
    .find(layer => layer.id === IDS.layerChar)!);
  const before = editorProjectStore.getSnapshot();
  const beforeWorld = Object.values(world());
  const expectPoseKept = () => Object.values(world()).forEach((component, index) =>
    expect(component).toBeCloseTo(beforeWorld[index]!, 10));
  const keys = layerNow(IDS.layerChar).parentKeys;
  expect(setParent(IDS.layerChar, id(7))).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(setParent(IDS.layerChar, IDS.layerAsset, 3000)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(setParent(IDS.layerBg, IDS.layerAsset)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(before);

  expect(setParent(IDS.layerChar, IDS.layerAsset)).toMatchObject({ ok: true, data: { changed: true, parentLayerId: IDS.layerAsset } });
  expectPoseKept();
  expect(layerNow(IDS.layerChar).parentKeys).toEqual(keys);
  expect(setParent(IDS.layerAsset, IDS.layerChar)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(setParent(IDS.layerChar, IDS.layerAsset)).toMatchObject({ ok: true, data: { changed: false } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(setParent(IDS.layerChar, null)).toMatchObject({ ok: true, data: { changed: true, parentLayerId: null } });
  expectPoseKept();
  expect(editorProjectStore.undo()).toBe(true);
  expect(layerNow(IDS.layerChar)).toMatchObject({ parentLayerId: IDS.layerAsset, parentKeys: keys });
});

it('identifies an unbound actor and reuses only its exact stable controller without adding undo steps', () => {
  const { edit } = open(buildProject());
  const inspect = () => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse(request({
    name: 'query', target: { kind: 'actor-performance', shotId: IDS.shot, layerId: IDS.layerChar, timeMs: 0 },
  })), () => false);
  const ensure = (childLayerIds: string[], x = 660) => edit({ name: 'layer.controller.create-and-bind',
    shotId: IDS.shot, timeMs: 0, childLayerIds, reuseExisting: true, pivot: { x, y: 494 } });
  expect(inspect()).toMatchObject({ ok: true, data: { motionTarget: { layerId: IDS.layerChar,
    supportsRootKeys: false, needsController: true } } });
  const initial = ensure([IDS.layerChar, IDS.layerAsset]);
  if (!initial.ok) throw new Error(initial.message);
  const stable = editorProjectStore.getSnapshot();
  expect(inspect()).toMatchObject({ ok: true, data: { motionTarget: { layerId: initial.data.layerId,
    supportsRootKeys: true, needsController: false, shared: true } } });
  expect(ensure([IDS.layerAsset, IDS.layerChar])).toMatchObject({ ok: true, data: {
    layerId: initial.data.layerId, changed: false, reused: true, pivot: { x: 660, y: 494 } } });
  expect(ensure([IDS.layerChar])).toMatchObject({ ok: false });
  expect(ensure([IDS.layerChar, IDS.layerAsset], 540)).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(stable);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
});

it('creates and binds a controller atomically, then manages handoff keys without changing base parenting', () => {
  const active = open(buildProject());
  const { edit } = active;
  const initial = editorProjectStore.getSnapshot();
  const make = (childLayerIds: string[]) => edit({ name: 'layer.controller.create-and-bind', shotId: IDS.shot, timeMs: 500, childLayerIds });
  expect(make([IDS.layerAsset, IDS.layerBg])).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  const formalPose = (id: string, time: number) => evaluatedLayerWorldMatrix(evaluateShotAtTime(projectNow().shots[0]!, time, projectNow())
    .layers.find(item => item.id === id)!);
  const before = [formalPose(IDS.layerAsset, 500), formalPose(IDS.layerChar, 500)];
  const created = make([IDS.layerAsset, IDS.layerChar]);
  if (!created.ok) throw new Error(created.message);
  const controllerId = String(created.data.layerId);
  expect(layerNow(controllerId).source.kind).toBe('control');
  expect(layerNow(IDS.layerAsset).parentLayerId).toBe(controllerId);
  expect(layerNow(IDS.layerChar).parentLayerId).toBe(controllerId);
  const after = [formalPose(IDS.layerAsset, 500), formalPose(IDS.layerChar, 500)];
  for (let i = 0; i < before.length; i++) {
    Object.values(after[i]!).forEach((value, axis) => expect(value).toBeCloseTo(Object.values(before[i]!)[axis]!, 9));
  }
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  const key = (changes: unknown) => edit({ name: 'layer.edit', shotId: IDS.shot, layerId: IDS.layerChar, edit: changes });
  expect(key({ kind: 'parent-key.set', timeMs: 800, parentLayerId: null })).toMatchObject({ ok: true, data: {
    parentKeys: [{ timeMs: 792, parentLayerId: null }],
  } });
  expect(key({ kind: 'parent-key.move', fromTimeMs: 792, toTimeMs: 1000 })).toMatchObject({ ok: true, data: {
    parentKeys: [{ timeMs: 1000, parentLayerId: null }],
  } });
  const details = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse(request({
    name: 'query', target: { kind: 'parent-keys', shotId: IDS.shot, layerId: IDS.layerChar },
  })), () => false);
  expect(details).toMatchObject({ ok: true, data: { timeDomain: 'shot-local', baseParentLayerId: controllerId,
    items: [{ timeMs: 1000, parentLayerId: null }] } });
  expect(key({ kind: 'parent-key.remove', timeMs: 1000 })).toMatchObject({ ok: true, data: { parentKeys: [] } });
  expect(layerNow(IDS.layerChar).parentLayerId).toBe(controllerId);
  expect(editorProjectStore.undo()).toBe(true);
  expect(layerNow(IDS.layerChar).parentKeys).toMatchObject([{ timeMs: 1000, parentLayerId: null }]);
});

it('plans visible-bounds alignment and commits only the explicitly accepted eligible subset', () => {
  const stage = new LayerService().updateTransform(buildProject(), IDS.shot, IDS.layerChar,
    { x: 850, y: 380, scale: 1.3, rotationDeg: 0, opacity: 1, flipX: false });
  const { edit } = open(stage);
  const params = { shotId: IDS.shot, layerIds: [IDS.layerAsset, IDS.layerChar, IDS.layerBg],
    action: 'align-center-x', referenceLayerId: IDS.layerAsset, timeMs: 500, autoKey: false };
  const snapshot = editorProjectStore.getSnapshot()!;
  expect(edit({ name: 'layer.layout.plan', ...params })).toMatchObject({ ok: true, data: {
    revision: snapshot.revision, plan: { ok: true, changedCount: 1, referenceLayerId: IDS.layerAsset,
      skipped: [{ layerId: IDS.layerBg, reason: 'background-layer' }] },
  } });
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  expect(edit({ name: 'layer.layout.apply', ...params })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  expect(edit({ name: 'layer.layout.apply', ...params, allowSkipped: true }))
    .toMatchObject({ ok: true, data: { changed: true, plan: { changedCount: 1 } } });
  expect(layerNow(IDS.layerBg)).toEqual(snapshot.project.shots[0]!.layers.find(item => item.id === IDS.layerBg));
  expect(edit({ name: 'layer.layout.plan', ...params })).toMatchObject({ ok: true, data: { plan: { changedCount: 0 } } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(projectNow()).toEqual(snapshot.project);
});

it('keeps temporary composition editor shots out of cross-shot placement', () => {
  const { project, shotId, layerId, add } = facePlacementFixture();
  const sealed = sealComposition(project, add.shotId, { name: '临时合成', layerIds: [add.bodyLayerId] });
  const { edit } = open(sealed.project);
  const temporary = editorProjectStore.enterComposition(sealed.definition.id);
  try {
    const before = projectNow();
    const args = { shotId, layerId, operation: { kind: 'face-follow' } };
    expect(edit({ name: 'layer.copy.plan', ...args })).toMatchObject({ ok: true, data: { count: 0, choices: [{ action: 'align' }] } });
    expect(edit({ name: 'layer.copy.apply', ...args, operation: { ...args.operation, targets: [{ ...add, shotId: temporary }] } }))
      .toMatchObject({ ok: false });
    expect(projectNow()).toBe(before);
  } finally {
    editorProjectStore.exitComposition();
  }
});

it('copies the attached face placement, keeping other performances and the source untouched', () => {
  const { project, shotId, layerId, add, adjust } = facePlacementFixture();
  const { edit } = open(project);
  const before = projectNow();
  const args = { shotId, layerId, operation: { kind: 'face-follow', targets: [add, adjust] } };
  expect(edit({ name: 'layer.copy.plan', ...args })).toMatchObject({ ok: true, data: { count: 2, added: 1, adjusted: 1 } });
  expect(projectNow()).toBe(before);
  expect(edit({ name: 'layer.copy.apply', ...args, operation: { kind: 'face-follow', targets: [add, { ...adjust, faceLayerId: undefined }] } }))
    .toMatchObject({ ok: false });
  expect(projectNow()).toBe(before);
  expect(edit({ name: 'layer.copy.apply', ...args })).toMatchObject({ ok: true, data: { changed: true, count: 2 } });
  const applied = projectNow();
  expect(applied.shots[0]).toEqual(before.shots[0]);
  expect(applied.shots[1]!.layers[1]).toMatchObject({ zIndex: 1, parentLayerId: add.bodyLayerId });
  expect(applied.shots.map(s => s.timelineEvents)).toEqual(before.shots.map(s => s.timelineEvents));
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  editorProjectStore.undo();
  expect(projectNow()).toEqual(before);
});

it('plans without allocating persistent identities and returns committed copy IDs in one undo', () => {
  const { edit } = open(buildProject());
  const before = projectNow();
  const args = { shotId: IDS.shot, layerId: IDS.layerAsset, operation: { kind: 'duplicate' } };
  expect(edit({ name: 'layer.copy.plan', ...args })).toMatchObject({ ok: true, data: { count: 1 } });
  expect(projectNow()).toBe(before);
  const result = edit({ name: 'layer.copy.apply', ...args });
  const copies = projectNow().shots[0]!.layers.filter(layer => !before.shots[0]!.layers.some(old => layer.id === old.id));
  expect(copies).toHaveLength(1);
  expect(result).toMatchObject({ ok: true, data: { layerIds: [copies[0]!.id] } });
  expect(editorProjectStore.undo()).toBe(true);
  expect(projectNow()).toEqual(before);
});

it('isolates typed references in atomic production batches and preserves independent sequence successes', () => {
  const { edit } = open(buildProject());
  const before = projectNow();
  const create = { name: 'character.create', title: 'Hero', assetId: IDS.assetChar2, as: 'hero' };
  const metadata = { name: 'asset.edit', edit: { kind: 'image', assetId: IDS.assetBg, changes: { name: 'Sky' } } };
  const expression = { name: 'character.definition.edit', characterId: { ref: 'hero' },
    edit: { kind: 'expression.add', name: 'Wow', source: { kind: 'image', assetId: IDS.assetChar2 } } };
  expect(edit({ name: 'batch', operations: [create, metadata, { name: 'shot.rename', shotId: { ref: 'hero' }, title: 'Bad' }] }))
    .toMatchObject({ ok: false });
  expect(projectNow()).toBe(before);
  const result = edit({ name: 'batch', operations: [create, expression, metadata] });
  expect(result).toMatchObject({ ok: true, data: { references: { hero: expect.any(String) } } });
  expect(projectNow().characters.find(item => item.name === 'Hero')?.expressions).toHaveLength(2);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(projectNow()).toEqual(before);
  expect(edit({ name: 'sequence', operations: [
    { ...metadata, edit: { ...metadata.edit, assetId: id(800) } }, metadata,
  ] })).toMatchObject({ ok: true, data: { allSucceeded: false, steps: [{ result: { ok: false } }, { result: { ok: true } }] } });
  expect(projectNow().assets.find(asset => asset.id === IDS.assetBg)?.name).toBe('Sky');
});

it('plans a native motion template without writing and publishes real point event IDs', () => {
  const { edit } = open(buildProject());
  const before = projectNow();
  const params = { shotId: IDS.shot, layerId: IDS.layerChar, edit: {
    kind: 'teleport', templateName: 'Hop', startMs: 500, endMs: 500, amplitude: 100, cycles: 1,
  } };
  expect(edit({ name: 'motion.template.plan', ...params })).toMatchObject({
    ok: true, data: { events: [{ type: 'move', startMs: 500, endMs: 500 }] },
  });
  expect(projectNow()).toBe(before);
  expect(edit({ name: 'motion.template.apply', ...params })).toMatchObject({
    ok: true, data: { events: [{ type: 'move', id: expect.any(String) }] },
  });
  expect(editorProjectStore.undo()).toBe(true);
  expect(projectNow()).toEqual(before);
});
