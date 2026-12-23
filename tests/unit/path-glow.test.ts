import { expect, it } from 'vitest';
import { buildProject, IDS } from './domain/testProject';
import { LayerMotionService, LayerService, ProjectSchema, evaluateShotAtTime, type Project } from '../../src/domain';
import { editLayerEffectStack, type LayerEffectStackEdit } from '../../src/domain/services/LayerEffectStackService';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';

it('authors and retimes four independent local phases with stable effect identity and native export parity', () => {
  const fixture = buildProject(), wave = crypto.randomUUID();
  const base = ProjectSchema.parse({ ...fixture, assets: [...fixture.assets, { id: wave, name: '门响', kind: 'audio',
    mimeType: 'audio/wav', durationMs: 200, relativePath: 'door.wav', sha256: 'b'.repeat(64) }],
    shots: fixture.shots.map(shot => ({ ...shot, audioClips: [{ id: crypto.randomUUID(), assetId: wave, name: '门响',
      startMs: 750, endMs: 900, role: 'sfx' }] })) });
  const service = new LayerService(), motion = new LayerMotionService();
  const placed = service.createFromAsset(base, IDS.shot, { version: 2, type: 'asset-image', assetId: IDS.assetBg, position: { x: 600, y: 400 } });
  const moved = motion.applyTransform(placed.project, { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 750, autoKey: true },
    { x: 700, y: 500, rotationDeg: 90 });
  const original = editLayerEffectStack(moved, IDS.shot, [IDS.layerAsset], { kind: 'add', settings: { kind: 'grade', hue: 0, saturation: 1, brightness: 1, contrast: 1 } });
  const editor = new EditorProjectStore();
  editor.open('door.pandastage', original);
  const shot = (p: Project) => p.shots[0]!, door = (p: Project) => shot(p).layers.find(row => row.id === IDS.layerAsset)!;
  const schedule: LayerEffectStackEdit = { kind: 'path-glow.schedule', settings: { kind: 'path-glow', points: [{ x: .1, y: .5 }, { x: .6, y: .2 }, { x: .9, y: .7 }],
    radius: 4, color: '#ffcc88', width: 3, progress: 0, strength: 0 }, startMs: 100, fullMs: 500, fadeMs: 800, endMs: 1000 };
  DesktopAutomationRendererRequestSchema.parse({ requestId: crypto.randomUUID(), sessionId: crypto.randomUUID(), deadlineMs: Date.now()+5000, appVersion: 'test',
    command: { name: 'effects.stack.edit', session: { projectId: base.id, instanceId: editor.getProjectInstanceId()!, sessionId: crypto.randomUUID() },
      expectedRevision: 0, shotId: IDS.shot, layerIds: [IDS.layerAsset], edit: schedule } });
  const saved = editor.editProject(p => editLayerEffectStack(p, IDS.shot, [IDS.layerAsset], schedule));
  const effect = door(saved).effectStack!.at(-1)!;
  const state = (p: Project, t: number, formal = false) => {
    const frame = formal ? evaluateExportShotAtTime(p, shot(p), t) : evaluateShotAtTime(shot(p),t,p);
    return frame.layers.find(row => row.id === IDS.layerAsset)!.effectStack?.find(row => row.id === effect.id)?.settings;
  };
  expect([0,100,300,500,800,900,1000].map(t => state(saved,t))).toEqual(
    [[0,0],[0,1],[.5,1],[1,1],[1,1],[1,.5],[1,0]].map(([progress,strength]) => ({ ...schedule.settings, progress, strength })));
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(saved)));
  for (const t of [0,100,300,500,750,900,1000,300,750]) expect(state(reopened,t,true)).toEqual(state(saved,t));
  const retimed = editor.editProject(p => editLayerEffectStack(p, IDS.shot, [IDS.layerAsset], { ...schedule, effectId: effect.id, startMs: 150, endMs: 1200 }));
  expect(door(retimed).effectStack?.at(-1)?.id).toBe(effect.id);
  expect(door(retimed).effectStack?.[0]).toEqual(door(original).effectStack?.[0]);
  expect(door(retimed).shotMotion).toEqual(door(original).shotMotion);
  expect(shot(retimed).timelineEvents).toEqual(shot(original).timelineEvents);
  expect(shot(retimed).audioClips).toEqual(shot(original).audioClips);
  expect(retimed.assets).toEqual(original.assets);
  expect(shot(retimed).layers.filter(row => row.id !== IDS.layerAsset)).toEqual(shot(original).layers.filter(row => row.id !== IDS.layerAsset));
  const copied = editLayerEffectStack(retimed, IDS.shot, [placed.layer.id], { kind: 'copy', sourceLayerId: IDS.layerAsset, effectIds: [effect.id] });
  const copy = shot(copied).layers.find(row => row.id === placed.layer.id)!.effectStack![0]!;
  expect(copy.id).not.toBe(effect.id);
  const changed = editLayerEffectStack(copied, IDS.shot, [placed.layer.id], { kind: 'settings', effectId: copy.id, settings: { ...schedule.settings, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] } });
  expect(door(changed).effectStack).toEqual(door(retimed).effectStack);
  const disabled = editLayerEffectStack(changed, IDS.shot, [IDS.layerAsset], { kind: 'enable', effectIds: [effect.id], enabled: false });
  expect(state(disabled,750,true)).toBeUndefined();
  expect(editor.history.getSnapshot().undoCount).toBe(2);
  expect(editor.undo()).toBe(true);
  expect(door(editor.getSnapshot()!.project).effectStack).toEqual(door(saved).effectStack);
  expect(() => editLayerEffectStack(saved, IDS.shot, [IDS.layerChar], schedule)).toThrow();
  expect(() => editLayerEffectStack(saved, IDS.shot, [IDS.layerAsset], { ...schedule, endMs: 90 })).toThrow();
});

it('fails closed for artwork-registered bitmaps at the authoritative schema, add, schedule, and copy entry points', () => {
  const initial = buildProject();
  const source = initial.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!;
  if (source.source.kind !== 'asset') throw Error('fixture');
  const assetId = source.source.assetId;
  const copy = new LayerService().createFromAsset(initial, IDS.shot, { version: 2, type: 'asset-image', assetId, position: { x: 900, y: 500 } });
  const target = copy.layer.id;
  const registered = ProjectSchema.parse({ ...copy.project, shots: copy.project.shots.map(shot => ({
    ...shot, layers: shot.layers.map(layer => layer.id !== target ? layer : {
      ...layer, source: { kind: 'asset', assetId,
        artworkRegistration: { x: 10, y: 20, scale: 1.5, rotationDeg: 40 } },
    }),
  })) });
  const settings = { kind: 'path-glow' as const, points: [{ x: .2, y: .2 }, { x: .8, y: .8 }], radius: 4, width: 3, color: '#ffffff', progress: 0, strength: 0 };
  const edit = { kind: 'path-glow.schedule' as const, settings, startMs: 0, fullMs: 100, fadeMs: 300, endMs: 500 };
  expect(() => editLayerEffectStack(registered, IDS.shot, [target], edit)).toThrow(/未注册校准/);
  expect(() => editLayerEffectStack(registered, IDS.shot, [target], { kind: 'add', settings })).toThrow(/未注册校准/);
  const supported = editLayerEffectStack(registered, IDS.shot, [source.id], edit);
  const effect = supported.shots[0]!.layers.find(row => row.id === source.id)!.effectStack![0]!;
  expect(() => editLayerEffectStack(supported, IDS.shot, [target], { kind: 'copy', sourceLayerId: source.id, effectIds: [effect.id] })).toThrow(/未注册校准/);
  expect(ProjectSchema.safeParse({ ...registered, shots: registered.shots.map(shot => ({
    ...shot, layers: shot.layers.map(row => row.id === target ? { ...row, effectStack: [effect] } : row),
  })) }).success).toBe(false);
  // Other existing effects are still supported for a registered bitmap.
  expect(() => editLayerEffectStack(registered, IDS.shot, [target], { kind: 'add', settings: { kind: 'glow', radius: 4, color: '#ffffff' } })).not.toThrow();
});

it.each([false, true])('retimes only the edited light phase and retains manually authored keys through undo and reopen (legacy %s)', legacy => {
  const schedule = {
    kind: 'path-glow.schedule' as const, settings: { kind: 'path-glow' as const,
      points: [{ x: .1, y: .2 }, { x: .9, y: .8 }], radius: 4, color: '#ffcc88', width: 3, progress: 0, strength: 0 },
    startMs: 100, fullMs: 500, fadeMs: 800, endMs: 1000,
  };
  const door = (project: Project) => project.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!;
  const original = editLayerEffectStack(buildProject(), IDS.shot, [IDS.layerAsset], schedule);
  const effectId = door(original).effectStack![0]!.id;
  const progress = { property: 'progress', timeMs: 250, value: .2, interpolation: 'ease-out' as const,
    curve: { bezier: { x1: .2, y1: .1, x2: .8, y2: .9 } } };
  const strength = { property: 'strength', timeMs: 900, value: .3, interpolation: 'ease-in' as const };
  const manual = editLayerEffectStack(editLayerEffectStack(original, IDS.shot, [IDS.layerAsset],
    { kind: 'key.set', effectId, key: progress }), IDS.shot, [IDS.layerAsset],
    { kind: 'key.set', effectId, key: strength });
  const editor = new EditorProjectStore();
  const document = JSON.parse(JSON.stringify(manual)) as Project;
  if (legacy) delete door(document).effectStack![0]!.pathGlowPhases;
  editor.open('door.pandastage', ProjectSchema.parse(document));
  const before = editor.getSnapshot()!.project;
  const retimed = editor.editProject(project => editLayerEffectStack(project, IDS.shot, [IDS.layerAsset], {
    ...schedule, effectId, endMs: 1200,
  }));
  const keys = door(retimed).effectStack![0]!.keys!;
  expect(keys).toHaveLength(7);
  expect(keys).toEqual(expect.arrayContaining([
    { property: 'progress', timeMs: 100, value: 0, interpolation: 'linear' },
    progress, { property: 'progress', timeMs: 500, value: 1, interpolation: 'linear' },
    { property: 'strength', timeMs: 100, value: 1, interpolation: 'linear' },
    { property: 'strength', timeMs: 800, value: 1, interpolation: 'linear' },
    strength, { property: 'strength', timeMs: 1200, value: 0, interpolation: 'linear' },
  ]));
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(retimed)));
  const evaluate = (project: Project, timeMs: number, exported: boolean) => (exported
    ? evaluateExportShotAtTime(project, project.shots[0]!, timeMs)
    : evaluateShotAtTime(project.shots[0]!, timeMs, project)).layers
      .find(layer => layer.id === IDS.layerAsset)!.effectStack![0]!.settings;
  expect(evaluate(reopened, 250, false)).toMatchObject({ progress: .2 });
  expect(evaluate(reopened, 900, false)).toMatchObject({ strength: .3 });
  for (const timeMs of [250, 375, 800, 900, 1050, 1200]) {
    expect(evaluate(reopened, timeMs, true)).toEqual(evaluate(retimed, timeMs, false));
  }
  // A conflicting destination cannot silently replace the independently authored key.
  expect(() => editor.editProject(project => editLayerEffectStack(project, IDS.shot, [IDS.layerAsset], {
    ...schedule, effectId, endMs: 900,
  }))).toThrow(/手工关键帧冲突/);
  expect(door(editor.getSnapshot()!.project).effectStack).toEqual(door(retimed).effectStack);
  expect(editor.undo()).toBe(true);
  expect(door(editor.getSnapshot()!.project).effectStack).toEqual(door(before).effectStack);
});

it.each([false, true])('refuses uncertain legacy phase identity across successive retimes (extra manual key %s)', extra => {
  const schedule = {
    kind: 'path-glow.schedule' as const, settings: { kind: 'path-glow' as const,
      points: [{ x: .1, y: .2 }, { x: .9, y: .8 }], radius: 4, color: '#ffcc88', width: 3, progress: 0, strength: 0 },
    startMs: 100, fullMs: 500, fadeMs: 800, endMs: 1000,
  };
  const effect = (project: Project) => project.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!.effectStack![0]!;
  const project = editLayerEffectStack(buildProject(), IDS.shot, [IDS.layerAsset], schedule);
  const effectId = effect(project).id;
  const manual = { property: 'strength', timeMs: 900, value: .3, interpolation: 'ease-in' as const };
  const legacy = editLayerEffectStack(project, IDS.shot, [IDS.layerAsset],
    { kind: 'key.set', effectId, key: { property: 'progress', timeMs: 500, value: .7, interpolation: 'ease-in' } });
  const changed = extra ? editLayerEffectStack(legacy, IDS.shot, [IDS.layerAsset],
    { kind: 'key.set', effectId, key: manual }) : legacy;
  const document = JSON.parse(JSON.stringify(changed)) as Project;
  delete effect(document).pathGlowPhases;
  const reopened = ProjectSchema.parse(document);
  const editor = new EditorProjectStore();
  editor.open('legacy.pandastage', reopened);
  const before = structuredClone(effect(editor.getSnapshot()!.project));
  for (const endMs of [900, 1200]) {
    expect(() => editor.editProject(p => editLayerEffectStack(p, IDS.shot, [IDS.layerAsset], {
      ...schedule, effectId, endMs,
    }))).toThrow(/无法确认旧光效阶段/);
    expect(effect(editor.getSnapshot()!.project)).toEqual(before);
  }
  expect(editor.history.getSnapshot().undoCount).toBe(0);
  expect(effect(editor.getSnapshot()!.project).pathGlowPhases).toBeUndefined();
  if (extra) expect(effect(editor.getSnapshot()!.project).keys).toContainEqual(manual);
});

it('retimes the original legacy end key after manual zero and interpolation edits, preserving the manual key on reopen and undo', () => {
  const schedule = {
    kind: 'path-glow.schedule' as const, settings: { kind: 'path-glow' as const,
      points: [{ x: .1, y: .2 }, { x: .9, y: .8 }], radius: 4, color: '#ffcc88', width: 3, progress: 0, strength: 0 },
    startMs: 100, fullMs: 500, fadeMs: 800, endMs: 1000,
  };
  const effect = (p: Project) => p.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!.effectStack![0]!;
  const legacy = editLayerEffectStack(buildProject(), IDS.shot, [IDS.layerAsset], schedule);
  const effectId = effect(legacy).id;
  delete effect(legacy).pathGlowPhases;
  const editor = new EditorProjectStore();
  editor.open('legacy-door.pandastage', ProjectSchema.parse(legacy));
  const manual = { property: 'strength', timeMs: 900, value: 0, interpolation: 'ease-in' as const };
  const ending = { property: 'strength', timeMs: 1000, value: 0, interpolation: 'ease-out' as const };
  for (const key of [manual, ending]) {
    editor.editProject(p => editLayerEffectStack(p, IDS.shot, [IDS.layerAsset], { kind: 'key.set', effectId, key }));
  }
  const authored = ProjectSchema.parse(JSON.parse(JSON.stringify(editor.getSnapshot()!.project)));
  editor.open('legacy-door.pandastage', authored);
  const changed = editor.editProject(p => editLayerEffectStack(p, IDS.shot, [IDS.layerAsset], { ...schedule, effectId, endMs: 1200 }));
  expect(effect(changed).keys).toEqual(expect.arrayContaining([manual, { ...ending, timeMs: 1200 }]));
  expect(effect(changed).keys).not.toContainEqual(ending);
  expect(effect(changed).keys).toHaveLength(6);
  expect(effect(ProjectSchema.parse(JSON.parse(JSON.stringify(changed))))).toEqual(effect(changed));
  expect(editor.undo()).toBe(true);
  expect(effect(editor.getSnapshot()!.project)).toEqual(effect(authored));
});

it.each([false, true])('leaves ambiguous imported legacy zero-strength anchors unchanged (reordered end %s)', reorder => {
  const schedule = {
    kind: 'path-glow.schedule' as const, settings: { kind: 'path-glow' as const,
      points: [{ x: .1, y: .2 }, { x: .9, y: .8 }], radius: 4, color: '#ffcc88', width: 3, progress: 0, strength: 0 },
    startMs: 100, fullMs: 500, fadeMs: 800, endMs: 1000,
  };
  const effect = (p: Project) => p.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!.effectStack![0]!;
  const initial = editLayerEffectStack(buildProject(), IDS.shot, [IDS.layerAsset], schedule);
  const effectId = effect(initial).id;
  const manual = { property: 'strength', timeMs: 900, value: 0, interpolation: 'ease-in' as const };
  const ending = { property: 'strength', timeMs: 1000, value: 0, interpolation: 'ease-out' as const };
  const withManual = editLayerEffectStack(initial, IDS.shot, [IDS.layerAsset], { kind: 'key.set', effectId, key: manual });
  const imported = reorder ? editLayerEffectStack(withManual, IDS.shot, [IDS.layerAsset], { kind: 'key.set', effectId, key: ending }) : withManual;
  delete effect(imported).pathGlowPhases;
  const editor = new EditorProjectStore();
  editor.open('legacy-door.pandastage', ProjectSchema.parse(JSON.parse(JSON.stringify(imported))));
  const before = effect(editor.getSnapshot()!.project);
  expect(() => editor.editProject(p => editLayerEffectStack(p, IDS.shot, [IDS.layerAsset], { ...schedule, effectId, endMs: 1200 })))
    .toThrow(/无法确认旧光效阶段关键帧（完全消退：900 \/ 1000 ms）/);
  expect(effect(editor.getSnapshot()!.project)).toEqual(before);
  expect(editor.history.getSnapshot().undoCount).toBe(0);
});

it.each([[900, 0], [1100, 0], [1100, .4]] as const)(
  'requires the original end when edited brightness competes with a manual key at %i ms (%f)', (timeMs, value) => {
  const schedule = {
    kind: 'path-glow.schedule' as const, settings: { kind: 'path-glow' as const,
      points: [{ x: .1, y: .2 }, { x: .9, y: .8 }], radius: 4, color: '#ffcc88', width: 3, progress: 0, strength: 0 },
    startMs: 100, fullMs: 500, fadeMs: 800, endMs: 1000,
  };
  const effect = (p: Project) => p.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!.effectStack![0]!;
  const initial = editLayerEffectStack(buildProject(), IDS.shot, [IDS.layerAsset], schedule);
  const effectId = effect(initial).id;
  const ending = { property: 'strength', timeMs: 1000, value: .2, interpolation: 'ease-out' as const };
  const manual = { property: 'strength', timeMs, value, interpolation: 'ease-in' as const };
  const legacy = [ending, manual].reduce((p, key) =>
    editLayerEffectStack(p, IDS.shot, [IDS.layerAsset], { kind: 'key.set', effectId, key }), initial);
  delete effect(legacy).pathGlowPhases;
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(legacy)));
  const retime = (endMs?: number) => editLayerEffectStack(reopened, IDS.shot, [IDS.layerAsset], {
    ...schedule, effectId, endMs: 1200,
    ...(endMs !== undefined && { originalPhases: { startMs: 100, fullMs: 500, fadeMs: 800, endMs } }),
  });
  expect(() => retime()).toThrow(/完全消退/);
  expect(() => retime(950)).toThrow();
  const changed = retime(1000);
  expect(effect(changed).keys).toEqual(expect.arrayContaining([manual, { ...ending, timeMs: 1200 }]));
  expect(effect(changed).keys).not.toContainEqual(ending);
  expect(effect(changed).pathGlowPhases?.endMs).toBe(1200);
});

it('pins the exact legacy start pair only on a timing edit, preserving adjacent manual keys when the start is moved', () => {
  const schedule = {
    kind: 'path-glow.schedule' as const, settings: { kind: 'path-glow' as const,
      points: [{ x: .1, y: .2 }, { x: .9, y: .8 }], radius: 4, color: '#ffcc88', width: 3, progress: 0, strength: 0 },
    startMs: 100, fullMs: 500, fadeMs: 800, endMs: 1000,
  };
  const effect = (p: Project) => p.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!.effectStack![0]!;
  const legacy = editLayerEffectStack(buildProject(), IDS.shot, [IDS.layerAsset], schedule);
  const effectId = effect(legacy).id;
  delete effect(legacy).pathGlowPhases;
  const edit = (p: Project, key: NonNullable<ReturnType<typeof effect>['keys']>[number]) =>
    editLayerEffectStack(p, IDS.shot, [IDS.layerAsset], { kind: 'key.set', effectId, key });
  const width = { property: 'width', timeMs: 100, value: 4, interpolation: 'linear' as const };
  const styled = edit(legacy, width);
  expect(effect(styled).pathGlowPhases).toBeUndefined();
  const start = { property: 'progress', timeMs: 100, value: .1, interpolation: 'ease-in' as const };
  const manual = { property: 'strength', timeMs: 150, value: .3, interpolation: 'ease-out' as const };
  const authored = edit(edit(styled, start), manual);
  expect(effect(authored).pathGlowPhases).toEqual({ startMs: 100, fullMs: 500, fadeMs: 800, endMs: 1000 });
  expect(() => editLayerEffectStack(authored, IDS.shot, [IDS.layerAsset], { ...schedule, effectId, startMs: 150 })).toThrow(/手工关键帧冲突/);
  const retimed = editLayerEffectStack(authored, IDS.shot, [IDS.layerAsset], { ...schedule, effectId, startMs: 200 });
  expect(effect(retimed).keys).toEqual(expect.arrayContaining([
    width, manual, { ...start, timeMs: 200 }, { property: 'strength', timeMs: 200, value: 1, interpolation: 'linear' },
  ]));
  expect(effect(retimed).keys).not.toContainEqual(start);
});

it('retains known legacy phase identity through actual removal without pinning on a missing-key no-op', () => {
  const schedule = {
    kind: 'path-glow.schedule' as const, settings: { kind: 'path-glow' as const,
      points: [{ x: .1, y: .2 }, { x: .9, y: .8 }], radius: 4, color: '#ffcc88', width: 3, progress: 0, strength: 0 },
    startMs: 100, fullMs: 500, fadeMs: 800, endMs: 1000,
  };
  const effect = (p: Project) => p.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!.effectStack![0]!;
  const legacy = editLayerEffectStack(buildProject(), IDS.shot, [IDS.layerAsset], schedule);
  const effectId = effect(legacy).id;
  delete effect(legacy).pathGlowPhases;
  const remove = (p: Project, timeMs: number) =>
    editLayerEffectStack(p, IDS.shot, [IDS.layerAsset], { kind: 'key.remove', effectId, property: 'strength', timeMs });
  expect(effect(remove(legacy, 900)).pathGlowPhases).toBeUndefined();
  // A second candidate for full progress must not erase end identity.
  const competing = structuredClone(legacy);
  effect(competing).keys!.push({ property: 'progress', timeMs: 600, value: .7, interpolation: 'linear' });
  expect(() => remove(competing, 1000)).toThrow(/确认并保存原阶段/);
  const confirmed = editLayerEffectStack(competing, IDS.shot, [IDS.layerAsset], {
    ...schedule, effectId, originalPhases: { startMs: 100, fullMs: 500, fadeMs: 800, endMs: 1000 },
  });
  expect(effect(remove(confirmed, 1000)).pathGlowPhases?.endMs).toBe(1000);
  const removed = remove(legacy, 1000);
  expect(effect(removed).pathGlowPhases?.endMs).toBe(1000);
  expect(effect(removed).keys?.find(key => key.property === 'strength' && key.timeMs === 1000)).toBeUndefined();
  const manual = { property: 'strength', timeMs: 900, value: 0, interpolation: 'ease-in' as const };
  const authored = editLayerEffectStack(removed, IDS.shot, [IDS.layerAsset], { kind: 'key.set', effectId, key: manual });
  const retimed = editLayerEffectStack(authored, IDS.shot, [IDS.layerAsset], { ...schedule, effectId, endMs: 1200 });
  expect(effect(retimed).keys).toContainEqual({ property: 'strength', timeMs: 1200, value: 0, interpolation: 'linear' });
  expect(effect(retimed).keys).toContainEqual(manual);
  expect(effect(retimed).keys).toHaveLength(6);
});
