import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { collectExportPreparationMedia } from '../../src/domain/export-preparation';
import { DialogueService, evaluateShotAtTime, ProjectSchema, scanAssetReferences } from '../../src/domain';
import { addCompositionInstance, copyCompositionPerformanceRange, createBlankComposition, forkCompositionInstance, planCompositionSeal, planCompositionUnwrap, saveCompositionContent, sealComposition, setCompositionCrop, setCompositionInstanceCrop, setCompositionTiming, unwrapCompositionInstance } from '../../src/domain/services/CompositionService';
import { resolveCompositionAudioClips } from '../../src/domain/composition-playback';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { sampleCompositionSource } from '../../src/domain/composition-source-time';
import { exportFrameTimeMs, frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { ShotSchema } from '../../src/domain/models/shot';
import { projectCompositionExport } from '../../src/shared/composition-export';
import { formalFrameCount, iterateScopedExportFrames, resolveExportScope } from '../../src/shared/export-types';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

it.each([[1, 60, 41], [2, 83, 83], [4, 167, 166]])(
  'reopens and formally exports a short editable %i-frame composition without relaxing the Shot minimum',
  (frames, lastMs, durationMs) => {
    const raw = buildProject();
    const base = ProjectSchema.parse({ ...raw, shots: raw.shots.map(shot => ({ ...shot, timelineEvents: [{
      id: randomUUID(), layerId: IDS.layerAsset, type: 'move', startMs: 0, endMs: 1000,
      from: { x: 400, y: 480 }, to: { x: 800, y: 480 }, easing: 'linear',
    }] })) });
    expect(ShotSchema.safeParse({ ...base.shots[0]!, durationMs }).success).toBe(false);
    const created = copyCompositionPerformanceRange(base, IDS.shot,
      { layerIds: [IDS.layerAsset], name: '精确短段', startMs: 42, endMs: lastMs });
    expect(created).toMatchObject({ firstFrame: 1, endFrameExclusive: 1 + frames, durationMs });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(created.project)));
    const definition = reopened.compositions!.find(row => row.id === created.compositionId)!;
    expect(definition.content).toMatchObject({ durationMs });
    expect(definition.content.projectedCompositionId).toBeUndefined();
    expect(reopened.shots).toEqual(base.shots);
    const original = reopened.compositions!.find(row => row.id === created.sourceCompositionId)!;
    const timing = definition.content.layers[0]!.compositionTiming;
    for (let index = 0; index < frames; index++) {
      expect(sampleCompositionSource(original.content.durationMs, base.fps, exportFrameTimeMs(index), timing)?.frameIndex).toBe(1 + index);
      expect(sampleCompositionSource(original.content.durationMs, base.fps, frameTimeMs(index), timing)?.frameIndex).toBe(1 + index);
    }
    const verifyExport = (snapshot: ReturnType<typeof projectCompositionExport>) => {
      const scope = resolveExportScope(snapshot.project, snapshot.scope);
      expect(scope.durationMs).toBe(durationMs);
      expect(formalFrameCount(scope.durationMs, snapshot.project.fps)).toBe(frames);
    };
    const projection = projectCompositionExport(reopened, { kind: 'definition', compositionId: definition.id });
    verifyExport(projection);
    const urls = Object.fromEntries(base.assets.map(asset => [asset.id, asset.relativePath]));
    let placementOffset = 0;
    for (let index = 0; index < frames; index++) {
      const evaluated = evaluateExportShotAtTime(projection.project, projection.project.shots[0]!, exportFrameTimeMs(index));
      const row = buildStageRenderModel(projection.project, evaluated, urls).layers[0]!;
      const expected = evaluateShotAtTime(base.shots[0]!, (1 + index) * 1000 / base.fps, base).layers.find(layer => layer.id === IDS.layerAsset)!;
      const sampled = row.render.x + row.parts[0]!.render.x;
      if (index === 0) placementOffset = sampled - expected.x;
      expect(sampled - placementOffset).toBeCloseTo(expected.x);
    }
    const used = addCompositionInstance(reopened, IDS.shot, definition.id);
    verifyExport(projectCompositionExport(used.project, { kind: 'instance', shotId: IDS.shot, layerId: used.layer.id }));
    const store = new EditorProjectStore();
    store.open('/short-composition', reopened);
    const projected = store.enterComposition(definition.id);
    expect(store.getEditingSnapshot()!.project.shots.find(shot => shot.id === projected))
      .toMatchObject({ durationMs, projectedCompositionId: definition.id });
    store.editProject(view => ProjectSchema.parse({ ...view, shots: view.shots.map(shot => shot.id === projected ?
      { ...shot, layers: shot.layers.map(layer => ({ ...layer, x: layer.x + 13 })) } : shot) }));
    const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(store.getSnapshot()!.project)));
    const edited = saved.compositions!.find(row => row.id === definition.id)!;
    expect(edited.content.durationMs).toBe(durationMs);
    expect(edited.content.layers[0]?.x).toBe(definition.content.layers[0]!.x + 13);
    expect(edited.content.projectedCompositionId).toBeUndefined();
    expect(saved.shots).toEqual(base.shots);
    verifyExport(projectCompositionExport(saved, { kind: 'definition', compositionId: definition.id }));
  },
);

it('keeps the original draw order, keyframe time, sound and linked parent when sealing a contiguous selection', () => {
  const raw = buildProject();
  const shot = raw.shots[0]!;
  const audioId = randomUUID(), clipId = randomUUID();
  const withSound = ProjectSchema.parse({ ...raw,
    assets: [...raw.assets, { id: audioId, name: 'Cue', kind: 'audio', mimeType: 'audio/wav', durationMs: 1000,
      relativePath: 'cue.wav', sha256: 'a'.repeat(64) }],
    shots: [{ ...shot, audioClips: [{ id: clipId, assetId: audioId, name: 'Cue', startMs: 500, endMs: 1000, offsetMs: 0, role: 'sfx', volume: 1 }],
      layers: shot.layers.map(layer => layer.id === IDS.layerChar ? { ...layer, parentLayerId: IDS.layerAsset } : layer),
      timelineEvents: [{ id: randomUUID(), type: 'move', layerId: IDS.layerAsset, startMs: 250, endMs: 650,
        from: { x: 300, y: 330 }, to: { x: 600, y: 390 }, easing: 'linear' }],
    }],
  });
  expect(planCompositionSeal(withSound, shot.id, { layerIds: [IDS.layerChar] }).blockers.join()).toContain('跨选区');
  const { project, instance, definition } = sealComposition(withSound, shot.id, {
    name: 'Action', layerIds: [IDS.layerAsset, IDS.layerChar], audioClipIds: [clipId],
  });
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
  expect(reopened.shots[0]?.layers.map(item => item.id)).toEqual([IDS.layerBg, instance.id]);
  expect(reopened.compositions?.[0]?.content.layers[1]?.parentLayerId).toBe(IDS.layerAsset);
  expect(definition.content.timelineEvents[0]).toMatchObject({ layerId: IDS.layerAsset, startMs: 250, endMs: 650 });
  expect(reopened.shots[0]?.audioClips).toEqual([]);
  expect(resolveCompositionAudioClips(reopened, reopened.shots[0]!)).toMatchObject([{ assetId: audioId, startMs: 500, endMs: 1000 }]);
  expect(collectExportPreparationMedia(reopened).map(row => row.asset.id)).toContain(audioId);
  expect(scanAssetReferences(reopened, audioId).some(row => row.path.startsWith('compositions['))).toBe(true);

  const urls = Object.fromEntries(raw.assets.map(asset => [asset.id, asset.relativePath]));
  const original = buildStageRenderModel(withSound, evaluateShotAtTime(withSound.shots[0]!, 500, withSound), urls);
  const after = buildStageRenderModel(reopened, evaluateShotAtTime(reopened.shots[0]!, 500, reopened), urls);
  const composite = after.layers.find(layer => layer.id === instance.id)!;
  const imagesBefore = original.layers.filter(layer => layer.id !== IDS.layerBg).flatMap(layer => layer.parts);
  expect(composite.parts.map(part => part.asset.id)).toEqual(imagesBefore.map(part => part.asset.id));
  expect(composite.visual?.compositionSize).toEqual({ width: 1920, height: 1080 });
  const staticAsset = original.layers.find(layer => layer.id === IDS.layerAsset)!;
  expect(composite.render.x + composite.parts[0]!.render.x).toBeCloseTo(staticAsset.render.x + staticAsset.parts[0]!.render.x);
  expect(composite.render.y + composite.parts[0]!.render.y).toBeCloseTo(staticAsset.render.y + staticAsset.parts[0]!.render.y);
});

it('previews the exact dialogue and automatically linked voice before sealing, and leaves unrelated audio outside', () => {
  const raw = buildProject();
  const audioId = randomUUID(), pinned = randomUUID();
  const base = ProjectSchema.parse({ ...raw, assets: [...raw.assets, {
    id: audioId, name: '对话录音', kind: 'audio', mimeType: 'audio/wav', durationMs: 1000, relativePath: 'line.wav',
  }], shots: raw.shots.map(shot => ({ ...shot, audioClips: [{ id: pinned, assetId: audioId, name: '环境音', role: 'sfx',
    startMs: 500, endMs: 900, offsetMs: 0, volume: 1 }] })) });
  const voiced = new DialogueService().createManyTimed(base, { shotId: IDS.shot, lines: [{ text: '这一句要保留。', speakerType: 'character',
    characterId: IDS.character, speakerLayerId: IDS.layerChar, audioAssetId: audioId, startMs: 1000, endMs: 2000, audioEndMs: 2000 }] }).project;
  const line = voiced.shots[0]!.dialogues[0]!;
  const snapshot = JSON.stringify(voiced);
  const selection = { layerIds: [IDS.layerChar] };
  const preview = planCompositionSeal(voiced, IDS.shot, selection);
  expect(preview.blockers).toEqual([]);
  expect(preview.media.dialogues).toEqual([{ id: line.id, text: line.text, speakerLayerId: IDS.layerChar, audioClipId: line.audioClipId }]);
  expect(preview.media.audio).toEqual([{ id: line.audioClipId, name: expect.any(String), linkedOnly: true }]);
  expect(planCompositionSeal(voiced, IDS.shot, { layerIds: [IDS.layerAsset] }).media).toEqual({ audio: [], dialogues: [] });
  expect(JSON.stringify(voiced)).toBe(snapshot);
  const next = sealComposition(voiced, IDS.shot, { ...selection, name: '对白与关联声音' });
  expect(next.definition.content.audioClips.map(clip => clip.id)).toEqual(preview.media.audio.map(clip => clip.id));
  expect(next.project.shots[0]!.audioClips.map(clip => clip.id)).toEqual([pinned]);
});

it('restores inner markers and linked effects without widening the adjustment to the outside stage', async () => {
  const { followEffectCues, setEffectMarker } = await import('../../src/domain/services/EffectCueService');
  const { setAdjustmentLayer } = await import('../../src/domain/services/AdjustmentLayerService');
  const raw = buildProject();
  const fixture = sealComposition(raw, IDS.shot, { name: '封装效果', layerIds: [IDS.layerAsset] });
  const insideId = fixture.definition.content.id;
  const marker = { id: randomUUID(), name: '落点', timeMs: 250 };
  const effect = saveCompositionContent(fixture.project, fixture.definition.id, { ...fixture.definition.content,
    timelineMarkers: [marker], effectCues: [{ id: randomUUID(), name: '联动', driver: { kind: 'marker', id: marker.id },
      lastDriverMs: 250, layerIds: [IDS.layerAsset], eventIds: [], audioClipIds: [] }] });
  const adjusted = setAdjustmentLayer(effect, insideId, { adjustment: { enabled: true, scope: { kind: 'below' } } });
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(adjusted.project)));
  const flat = unwrapCompositionInstance(reopened, IDS.shot, fixture.instance.id).project;
  expect(flat.shots[0]?.timelineMarkers).toEqual([marker]);
  expect(flat.shots[0]?.effectCues?.[0]).toMatchObject({ driver: { kind: 'marker', id: marker.id },
    layerIds: [IDS.layerAsset] });
  expect(flat.shots[0]?.layers.find(layer => layer.id === adjusted.layer.id)?.adjustment?.scope)
    .toEqual({ kind: 'below', layerIds: [IDS.layerAsset] });
  const moved = setEffectMarker(flat, IDS.shot, { ...marker, timeMs: 500 });
  expect(followEffectCues(flat, moved.project).shots[0]?.effectCues?.[0]?.lastDriverMs).toBe(500);
  const conflicting = ProjectSchema.parse({ ...reopened, shots: reopened.shots.map(shot => ({ ...shot, timelineMarkers: [{ ...marker, timeMs: 400 }] })) });
  expect(planCompositionUnwrap(conflicting, IDS.shot, fixture.instance.id).blockers).toEqual([expect.stringContaining('不同修改')]);
});

it('applies an independent crop to one reused instance and restores the shared default', () => {
  const raw = buildProject();
  const first = sealComposition(raw, IDS.shot, { name: '两处复用', layerIds: [IDS.layerAsset] });
  const second = addCompositionInstance(first.project, IDS.shot, first.definition.id);
  const defaults = setCompositionCrop(second.project, first.definition.id, { x: 0, y: 0, width: 600, height: 480 });
  const different = setCompositionInstanceCrop(defaults, IDS.shot, second.layer.id, { x: 10, y: 20, width: 300, height: 120 });
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(different)));
  const model = buildStageRenderModel(reopened, evaluateShotAtTime(reopened.shots[0]!, 0, reopened),
    Object.fromEntries(reopened.assets.map(asset => [asset.id, asset.relativePath])));
  expect(model.layers.find(layer => layer.id === first.instance.id)?.visual?.compositionCrop?.width).toBe(600);
  expect(model.layers.find(layer => layer.id === second.layer.id)?.visual?.compositionCrop?.width).toBe(300);
  expect(reopened.compositions?.[0]?.crop?.width).toBe(600);
  expect(() => setCompositionInstanceCrop(reopened, IDS.shot, first.instance.id, { x: 1919, y: 0, width: 9, height: 8 }))
    .toThrow(/画幅内/);
  const reset = setCompositionInstanceCrop(reopened, IDS.shot, second.layer.id, null);
  expect(reset.shots[0]?.layers.find(layer => layer.id === second.layer.id)?.compositionCrop).toBeUndefined();
});

it('starts with a transparent separate stage, edits the same definition through a projected Shot and undoes a seal in one step', () => {
  const base = buildProject();
  const blank = createBlankComposition(base, { name: 'Inset', width: 320, height: 240, durationMs: 1200 });
  const placed = addCompositionInstance(blank.project, IDS.shot, blank.definition.id, { x: 500, y: 300 });
  const urls = Object.fromEntries(base.assets.map(asset => [asset.id, asset.relativePath]));
  const output = buildStageRenderModel(placed.project, evaluateShotAtTime(placed.project.shots[0]!, 100, placed.project), urls);
  expect(output.layers.some(layer => layer.id === placed.layer.id)).toBe(false);
  expect(() => addCompositionInstance(placed.project, blank.definition.content.id, blank.definition.id)).toThrow(/acyclic/);

  const store = new EditorProjectStore();
  store.open('D:/sandbox', base);
  const sealed = store.editProjectWithResult(project => {
    const next = sealComposition(project, IDS.shot, { name: 'Duo', layerIds: [IDS.layerAsset, IDS.layerChar] });
    return { project: next.project, value: next.definition.id };
  });
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()!.project.shots[0]!.layers).toEqual(base.shots[0]!.layers);
  expect(store.redo()).toBe(true);
  const editorId = store.enterComposition(sealed.value);
  expect(store.getSnapshot()!.project.shots).toHaveLength(1);
  expect(store.getEditingSnapshot()!.project.shots.some(shot => shot.id === editorId)).toBe(true);
  store.editProject(project => ({ ...project, shots: project.shots.map(shot => shot.id === editorId
    ? { ...shot, layers: shot.layers.map(item => item.id === IDS.layerAsset ? { ...item, x: 786 } : item) } : shot),
  }), 'Move inside composite');
  expect(store.getSnapshot()!.project.shots).toHaveLength(1);
  expect(store.getSnapshot()!.project.compositions?.[0]?.content.layers[0]?.x).toBe(786);
});

it('keeps a formal composition edit when an unchanged temporary editing shot exists', async () => {
  const { setAdjustmentLayer } = await import('../../src/domain/services/AdjustmentLayerService');
  const project = buildProject();
  const seed = sealComposition(project, IDS.shot, { name: '可编辑合成', layerIds: [IDS.layerAsset] });
  const store = new EditorProjectStore();
  store.open('D:/sandbox-formal-composition', seed.project);
  const editShotId = store.enterComposition(seed.definition.id);
  const original = store.getSnapshot()!.project;
  store.editProject(view => {
    const next = setAdjustmentLayer(view, seed.definition.content.id, {
      title: '正式效果', adjustment: { enabled: true, scope: { kind: 'objects', layerIds: [IDS.layerAsset] } },
    });
    return next.project;
  }, 'Formal adjustment');
  const saved = store.getSnapshot()!.project;
  expect(saved.compositions![0]!.content.layers.some(layer => layer.name === '正式效果')).toBe(true);
  expect(store.getEditingSnapshot()!.project.shots.find(shot => shot.id === editShotId)?.layers.some(layer => layer.name === '正式效果')).toBe(true);
  expect(ProjectSchema.parse(JSON.parse(JSON.stringify(saved))).compositions).toEqual(saved.compositions);
  expect(store.history.getSnapshot().undoCount).toBe(1);
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()?.project).toEqual(original);
});

it('uses the normal Animator edit path inside a stable composition and restores the outer selection', async () => {
  const [{ executeDesktopAutomation }, { editorProjectStore }, { shotStore }, { selectionStore }, { DesktopAutomationRendererRequestSchema }] =
    await Promise.all([import('../../src/renderer/shell/desktopAutomationCommands'),
      import('../../src/renderer/stores/EditorProjectStore'), import('../../src/renderer/stores/shotStore'),
      import('../../src/renderer/stores/selectionStore'), import('../../src/shared/desktop-automation-api')]);
  const { canvasViewportStore } = await import('../../src/renderer/stores/canvasViewportStore');
  const sessionId = randomUUID();
  editorProjectStore.open('D:/sandbox-composition-animator', buildProject());
  function run(command: Record<string, unknown>) {
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId, appVersion: '1.0.0', deadlineMs: Date.now() + 10000, command,
    }), () => false);
    if (!result.ok) throw new Error(result.message);
    return result.data;
  }
  try {
    const session = run({ name: 'state' }).session;
    const call = (name: string, data: Record<string, unknown> = {}) => run({ name, session,
      expectedRevision: editorProjectStore.getSnapshot()!.revision, ...data });
    call('composition.create', { title: 'Blank', width: 320, height: 240, durationMs: 1000 });
    const sealed = call('composition.seal', { title: 'Native Duo', shotId: IDS.shot, layerIds: [IDS.layerAsset, IDS.layerChar] });
    shotStore.select(IDS.shot);
    selectionStore.select(sealed.layerId as string);
    canvasViewportStore.navigate(1.6, { x: 47, y: -12 });
    const entered = call('composition.enter', { compositionId: sealed.definitionId, layerId: sealed.layerId });
    expect(shotStore.getCurrentShotId()).toBe(entered.editShotId);
    expect(editorProjectStore.getSnapshot()!.project.shots).toHaveLength(1);
    expect(canvasViewportStore.getSnapshot().navigation.zoom).toBe(1);
    call('layer.edit', { shotId: entered.editShotId, layerId: IDS.layerAsset,
      edit: { kind: 'transform', scope: 'base', mode: 'absolute', transform: { x: 712 } } });
    expect(editorProjectStore.getSnapshot()!.project.compositions?.find(item => item.id === sealed.definitionId)?.content.layers[0]?.x).toBe(712);
    call('composition.exit');
    expect(shotStore.getCurrentShotId()).toBe(IDS.shot);
    expect(selectionStore.getSelectedLayerId()).toBe(sealed.layerId);
    expect(canvasViewportStore.getSnapshot().navigation).toMatchObject({ zoom: 1.6, pan: { x: 47, y: -12 } });
  } finally { editorProjectStore.clear(); canvasViewportStore.reset(); }
});


it('forks a definition without disturbing the original and unwraps only an unmodified compatible instance', () => {
  const base = buildProject();
  const sealed = sealComposition(base, IDS.shot, { name: 'Duo', layerIds: [IDS.layerAsset, IDS.layerChar] });
  const forked = forkCompositionInstance(sealed.project, IDS.shot, sealed.instance.id, 'Duo independent');
  expect(forked.instance.id).toBe(sealed.instance.id);
  expect(forked.definition.content.id).not.toBe(sealed.definition.content.id);
  const updated = saveCompositionContent(forked.project, sealed.definition.id, { ...sealed.definition.content,
    layers: sealed.definition.content.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: 123 } : layer),
  });
  expect(updated.compositions?.find(item => item.id === forked.definition.id)?.content.layers[0]?.x)
    .toBe(base.shots[0]?.layers.find(layer => layer.id === IDS.layerAsset)?.x);
  const restored = unwrapCompositionInstance(updated, IDS.shot, sealed.instance.id);
  expect(restored.project.shots[0]?.layers).toEqual(base.shots[0]?.layers);
  expect(restored.project.compositions).toHaveLength(2);
  const altered = ProjectSchema.parse({ ...sealed.project, shots: sealed.project.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === sealed.instance.id ? { ...layer, scaleX: 1.3 } : layer),
  })) });
  expect(planCompositionUnwrap(altered, IDS.shot, sealed.instance.id).blockers.join()).toContain('不能无损展开');
  expect(() => unwrapCompositionInstance(altered, IDS.shot, sealed.instance.id)).toThrow();
});

it('keeps public overrides local and preserves their effective values when making a composition independent', async () => {
  const { effectiveCompositionContent, exposeCompositionParameter, setCompositionParameterOverride } =
    await import('../../src/domain/services/CompositionParameterService');
  const source = buildProject();
  const first = sealComposition(source, IDS.shot, { name: 'Actor and prop', layerIds: [IDS.layerAsset, IDS.layerChar] });
  const second = addCompositionInstance(first.project, IDS.shot, first.definition.id, { x: 1100 });
  const exposed = exposeCompositionParameter(second.project, first.definition.id, 'Prop strength', { kind: 'opacity', layerId: IDS.layerAsset });
  const withOverride = setCompositionParameterOverride(exposed.project, IDS.shot, first.instance.id, exposed.parameter.id, { kind: 'opacity', opacity: 0.4 });
  const shared = withOverride.compositions![0]!;
  const changed = saveCompositionContent(withOverride, shared.id, { ...shared.content,
    layers: shared.content.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, opacity: 0.7 } : layer),
  });
  const current = changed.compositions![0]!;
  const occurrences = changed.shots[0]!.layers.filter(layer => layer.source.kind === 'composition');
  expect(occurrences.map(layer => effectiveCompositionContent(changed, current, layer).content.layers[0]?.opacity)).toEqual([0.4, 0.7]);
  const forked = forkCompositionInstance(changed, IDS.shot, first.instance.id, 'Independent');
  expect(forked.instance.compositionOverrides).toBeUndefined();
  expect(forked.definition.content.layers[0]?.opacity).toBe(0.4);
  expect(forked.project.compositions![0]!.content.layers[0]?.opacity).toBe(0.7);
  expect(() => setCompositionParameterOverride(changed, IDS.shot, first.instance.id, exposed.parameter.id,
    { kind: 'subtitle-text', text: 'Wrong unit' })).toThrow(/类型/);
});

it('forwards an outside prop to an internal moving layer and restores its original parent on unwrap', () => {
  const raw = buildProject();
  const base = ProjectSchema.parse({ ...raw, shots: raw.shots.map(shot => ({
    ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerChar ? { ...layer, parentLayerId: IDS.layerAsset } : layer),
    timelineEvents: [{ id: randomUUID(), type: 'move', layerId: IDS.layerAsset, startMs: 0, endMs: 1200,
      from: { x: 300, y: 380 }, to: { x: 500, y: 610 }, easing: 'linear' }],
  })) });
  const sealed = sealComposition(base, IDS.shot, { name: 'Moving attachment', layerIds: [IDS.layerAsset] });
  const child = sealed.project.shots[0]?.layers.find(layer => layer.id === IDS.layerChar);
  expect(child).toMatchObject({ parentLayerId: sealed.instance.id, parentAttachment: {
    target: { kind: 'composition-child', layerId: IDS.layerAsset },
  } });
  for (const at of [0, 500, 1199]) {
    const original = evaluateShotAtTime(base.shots[0]!, at, base).layers.find(layer => layer.id === IDS.layerChar);
    const resolved = evaluateShotAtTime(sealed.project.shots[0]!, at, sealed.project).layers.find(layer => layer.id === IDS.layerChar);
    expect(resolved?.parentAttachmentFallback).toBeUndefined();
    expect(resolved?.parentSpace?.tx).toBeCloseTo(original!.parentSpace!.tx);
    expect(resolved?.parentSpace?.ty).toBeCloseTo(original!.parentSpace!.ty);
  }
  const restored = unwrapCompositionInstance(sealed.project, IDS.shot, sealed.instance.id).project;
  expect(restored.shots[0]?.layers.find(layer => layer.id === IDS.layerChar)?.parentLayerId).toBe(IDS.layerAsset);
  expect(restored.shots[0]?.layers.find(layer => layer.id === IDS.layerChar)?.parentAttachment).toBeUndefined();
});

it('uses the formal cast swap only for the composition occurrence receiving an actor parameter', async () => {
  const { effectiveCompositionContent, exposeCompositionParameter, setCompositionParameterOverride } =
    await import('../../src/domain/services/CompositionParameterService');
  const raw = buildProject();
  const original = raw.characters[0]!;
  if (original.mode !== 'single-image') throw new Error('Expected flat actors.');
  const actorId = randomUUID(), voiceId = randomUUID(), expressionId = randomUUID();
  const source = ProjectSchema.parse({ ...raw,
    characters: [...raw.characters, { ...original, id: actorId, name: 'Stand-in',
      baseAssetId: IDS.assetChar2, defaultVoiceProfileId: voiceId, defaultExpressionId: expressionId,
      expressions: [{ id: expressionId, name: '正常', assetId: IDS.assetChar2 }] }],
    voiceProfiles: [...raw.voiceProfiles, { ...raw.voiceProfiles[0], id: voiceId, characterId: actorId }],
  });
  const sealed = sealComposition(source, IDS.shot, { name: 'Actor', layerIds: [IDS.layerChar] });
  const second = addCompositionInstance(sealed.project, IDS.shot, sealed.definition.id);
  const exposed = exposeCompositionParameter(second.project, sealed.definition.id, '主演', { kind: 'actor', layerId: IDS.layerChar });
  const changed = setCompositionParameterOverride(exposed.project, IDS.shot, second.layer.id, exposed.parameter.id,
    { kind: 'actor', characterId: actorId });
  const definition = changed.compositions![0]!;
  const instances = changed.shots[0]!.layers.filter(layer => layer.source.kind === 'composition');
  const shown = instances.map(instance => effectiveCompositionContent(changed, definition, instance));
  expect(shown.map(item => item.warnings)).toEqual([[], []]);
  expect(shown.map(item => item.content.layers[0]?.source)).toMatchObject([{ characterId: IDS.character }, { characterId: actorId }]);
  expect(shown[1]?.content.layers[0]?.id).toBe(IDS.layerChar);
});

it('reports an unsupported cross-boundary mask without modifying any original layers', () => {
  const raw = buildProject();
  const project = ProjectSchema.parse({ ...raw, shots: raw.shots.map(shot => ({
    ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, maskTargets: [IDS.layerChar] } : layer),
  })) });
  const original = JSON.stringify(project);
  const selection = { name: 'Masked', layerIds: [IDS.layerAsset] };
  expect(planCompositionSeal(project, IDS.shot, selection).blockers.join(' ')).toContain('遮罩');
  expect(() => sealComposition(project, IDS.shot, selection)).toThrow(/遮罩/);
  expect(JSON.stringify(project)).toBe(original);
});

it('clips a composition in its own stage and keeps the outer opacity separate from its two render parts', () => {
  const base = buildProject();
  const authored = sealComposition(base, IDS.shot, { name: 'RGBA work', layerIds: [IDS.layerAsset, IDS.layerChar] });
  const cropped = setCompositionCrop(authored.project, authored.definition.id, { x: 27, y: 43, width: 240, height: 180 });
  const half = ProjectSchema.parse({ ...cropped, shots: cropped.shots.map(shot => ({
    ...shot, layers: shot.layers.map(layer => layer.id === authored.instance.id ? { ...layer, opacity: 0.5 } : layer),
  })) });
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(half)));
  const urls = Object.fromEntries(base.assets.map(asset => [asset.id, asset.relativePath]));
  const show = () => buildStageRenderModel(reopened, evaluateShotAtTime(reopened.shots[0]!, 500, reopened), urls)
    .layers.find(layer => layer.id === authored.instance.id)!;
  expect(show().visual?.compositionCrop).toEqual({ x: -933, y: -497, width: 240, height: 180 });
  expect(show().render.opacity).toBe(0.5);
  expect(show().parts.map(part => part.render.opacity)).toEqual([1, 1]);
  expect(() => setCompositionCrop(half, authored.definition.id, { x: 1900, y: 0, width: 50, height: 1 })).toThrow(/crop/);
});

it('keeps an internal mask as composited coverage, and invalidates the cache when the mask moves', async () => {
  const { createStageCompositeCacheSignature } = await import('../../src/renderer/stage/compositeCacheSignature');
  const raw = buildProject();
  const source = ProjectSchema.parse({ ...raw, shots: raw.shots.map(shot => ({
    ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, maskTargets: [IDS.layerChar] } : layer),
    timelineEvents: [{ id: randomUUID(), type: 'move', layerId: IDS.layerAsset, startMs: 0, endMs: 1000,
      from: { x: 250, y: 390 }, to: { x: 550, y: 410 }, easing: 'linear' }],
  })) });
  const sealed = sealComposition(source, IDS.shot, { name: 'Mask group', layerIds: [IDS.layerAsset, IDS.layerChar] });
  const urls = Object.fromEntries(source.assets.map(asset => [asset.id, asset.relativePath]));
  const show = (time: number) => buildStageRenderModel(sealed.project, evaluateShotAtTime(sealed.project.shots[0]!, time, sealed.project), urls)
    .layers.find(item => item.id === sealed.instance.id)!;
  const first = show(0), end = show(999);
  expect(first.parts).toHaveLength(1);
  expect(first.parts[0]?.compositionClips?.[0]?.clip.maskLayerId).toBe(IDS.layerAsset);
  expect(first.parts[0]?.compositionClips?.[0]?.clip.paths).not.toEqual(end.parts[0]?.compositionClips?.[0]?.clip.paths);
  const signature = (layer: typeof first) => createStageCompositeCacheSignature({
    ownerLayerId: layer.id, composite: true, complete: true, orderedParts: layer.parts,
    visualBounds: layer.visual!.combinedLocalBounds, headGroup: null, images: new Map(),
  });
  expect(signature(first)).not.toBe(signature(end));
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(sealed.project)));
  expect(buildStageRenderModel(reopened, evaluateShotAtTime(reopened.shots[0]!, 0, reopened), urls)
    .layers.find(item => item.id === sealed.instance.id)?.parts[0]?.compositionClips).toEqual(first.parts[0]?.compositionClips);
});

it('accepts Animator transparent PNG and atlas targets through the same isolated composition output plan', async () => {
  const { ExportTargetSchema } = await import('../../src/shared/desktop-export-target');
  const { planPngSequenceFrames, scopeShotForLayerExport } = await import('../../src/shared/export-types');
  const base = buildProject();
  const raw = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, source: { kind: 'asset', assetId: IDS.assetChar2 } } : layer),
  })) });
  const authored = sealComposition(raw, IDS.shot, { name: 'Transparent sequence', layerIds: [IDS.layerAsset, IDS.layerChar] });
  const shot = authored.project.shots[0]!;
  const options = { shotId: shot.id, layerId: authored.instance.id, transparent: true, range: { startMs: 100, endMs: 200 } };
  const png = ExportTargetSchema.parse({ format: 'png-sequence', options });
  const atlas = ExportTargetSchema.parse({ format: 'sprite-sheet', options });
  expect(png.format).toBe('png-sequence');
  expect(atlas.format).toBe('sprite-sheet');
  expect(ExportTargetSchema.safeParse({ format: 'png-sequence', options: { ...options, transparent: false } }).success).toBe(false);
  expect(scopeShotForLayerExport(shot, authored.instance.id).shot.layers.map(layer => layer.id)).toEqual([authored.instance.id]);
  const sourceIds = collectExportPreparationMedia(authored.project, authored.instance.id).map(row => row.asset.id);
  expect(sourceIds).toContain(IDS.assetChar);
  expect(sourceIds).not.toContain(IDS.assetBg);
  expect(planPngSequenceFrames(authored.project, options).totalFrames).toBeGreaterThan(0);
});

it('keeps an exterior emitter at the original composition origin and redirects a single-child grade', async () => {
  const { setParticleEmitter } = await import('../../src/domain/services/ParticleEmitterService');
  const { setAdjustmentLayer } = await import('../../src/domain/services/AdjustmentLayerService');
  const { DEFAULT_PARTICLE_EMITTER } = await import('../../src/domain/models/particleEmitter');
  const { sampleAttachedParticles } = await import('../../src/domain/particle-attachment');
  const { layerAdjustmentPasses } = await import('../../src/domain/adjustment-layer-effects');
  const sealed = sealComposition(buildProject(), IDS.shot, { name: '演员原点', layerIds: [IDS.layerChar] });
  const emitter = setParticleEmitter(sealed.project, IDS.shot, { emitter: {
    ...DEFAULT_PARTICLE_EMITTER, appearance: { kind: 'disc', color: '#ffffff' }, anchor: { layerId: sealed.instance.id, target: { kind: 'object' }, offset: { x: 11, y: -7 } },
  } });
  const adjusted = setAdjustmentLayer(emitter.project, IDS.shot, {
    adjustment: { enabled: true, scope: { kind: 'objects', layerIds: [sealed.instance.id] } },
    effectStack: [{ id: randomUUID(), enabled: true, settings: { kind: 'grade', hue: 0, saturation: 1, brightness: 1.1, contrast: 1 } }],
  }).project;
  const sample = (project: typeof adjusted) => {
    const shot = project.shots[0]!;
    const authored = shot.layers.find(layer => layer.id === emitter.layer.id)!;
    const evaluated = evaluateShotAtTime(shot, 83, project).layers.find(layer => layer.id === authored.id)!;
    return sampleAttachedParticles(project, shot, authored, evaluated, 83);
  };
  const before = sample(adjusted);
  expect(before).not.toHaveLength(0);
  expect(planCompositionUnwrap(adjusted, IDS.shot, sealed.instance.id).blockers).toEqual([]);
  const unwrapped = unwrapCompositionInstance(adjusted, IDS.shot, sealed.instance.id).project;
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(unwrapped)));
  expect(sample(reopened)).toEqual(before);
  const shot = reopened.shots[0]!;
  expect(shot.layers.find(row => row.id === sealed.instance.id)?.source).toEqual({ kind: 'control' });
  const pass = (id: string) => layerAdjustmentPasses(shot, shot.layers.find(row => row.id === id)!, 83);
  expect(pass(IDS.layerChar)).toHaveLength(1);
  expect(pass(IDS.layerAsset)).toEqual([]);
});

it('preserves detached particle position and keeps a same-z grade off the unwrapped actor', async () => {
  const { setParticleEmitter } = await import('../../src/domain/services/ParticleEmitterService');
  const { setAdjustmentLayer } = await import('../../src/domain/services/AdjustmentLayerService');
  const { DEFAULT_PARTICLE_EMITTER } = await import('../../src/domain/models/particleEmitter');
  const { sampleAttachedParticles } = await import('../../src/domain/particle-attachment');
  const { layerAdjustmentPasses } = await import('../../src/domain/adjustment-layer-effects');
  const sealed = sealComposition(buildProject(), IDS.shot, { name: '脱离父层的演员', layerIds: [IDS.layerChar] });
  const emitter = setParticleEmitter(sealed.project, IDS.shot, { emitter: {
    ...DEFAULT_PARTICLE_EMITTER, appearance: { kind: 'disc', color: '#ffffff' },
    anchor: { layerId: sealed.instance.id, target: { kind: 'object' }, offset: { x: 11, y: -7 } },
  } });
  const grade = setAdjustmentLayer(emitter.project, IDS.shot, { adjustment: { enabled: true, scope: { kind: 'below' } },
    effectStack: [{ id: randomUUID(), enabled: true, settings: { kind: 'grade', hue: 0, saturation: 1, brightness: 1.5, contrast: 1 } }] });
  const longName = '锚'.repeat(200);
  const detached = ProjectSchema.parse({ ...grade.project, shots: grade.project.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === sealed.instance.id ? { ...layer, name: longName, zIndex: 1,
      parentSpaceOffset: { a: 1, b: 0, c: 0, d: 1, tx: 40, ty: 0 } } : layer.id === grade.layer.id ? { ...layer, zIndex: 1 }
      : layer.id === IDS.layerBg ? { ...layer, zIndex: 0 } : { ...layer, zIndex: 3 }),
  })) });
  const sample = (project: typeof detached) => {
    const shot = project.shots[0]!;
    const layer = shot.layers.find(row => row.id === emitter.layer.id)!;
    const frame = evaluateShotAtTime(shot, 83, project).layers.find(row => row.id === layer.id)!;
    return sampleAttachedParticles(project, shot, layer, frame, 83);
  };
  const passes = (project: typeof detached, id: string) => {
    const shot = project.shots[0]!;
    return layerAdjustmentPasses(shot, shot.layers.find(row => row.id === id)!, 83).map(pass => pass.id);
  };
  expect(passes(detached, sealed.instance.id)).toEqual([]);
  expect(passes(detached, IDS.layerBg)).toEqual([grade.layer.id]);
  const flat = unwrapCompositionInstance(detached, IDS.shot, sealed.instance.id).project;
  expect(sample(detached).length).toBeGreaterThan(0);
  expect(sample(flat)).toEqual(sample(detached));
  expect(flat.shots[0]?.layers.find(row => row.id === sealed.instance.id)?.name).toBe(longName);
  expect(flat.shots[0]?.layers.find(row => row.id === IDS.layerChar)?.parentSpaceOffset).toMatchObject({ tx: 40 });
  expect(passes(flat, IDS.layerChar)).toEqual([]);
  expect(passes(flat, IDS.layerBg)).toEqual([grade.layer.id]);
});

it.each([false, true])('rejects moving a spatial shadow into a rotated layer (terminal key: %s)', async terminal => {
  const { setAdjustmentLayer } = await import('../../src/domain/services/AdjustmentLayerService');
  const sealed = sealComposition(buildProject(), IDS.shot, { name: '旋转图块', layerIds: [IDS.layerAsset] });
  const aimed = saveCompositionContent(sealed.project, sealed.definition.id, { ...sealed.definition.content,
    layers: sealed.definition.content.layers.map(layer => ({ ...layer, rotationDeg: 90 })),
  });
  const effect = setAdjustmentLayer(aimed, IDS.shot, { title: '右侧红影',
    adjustment: { enabled: true, scope: { kind: 'objects', layerIds: [sealed.instance.id] } },
    effectStack: [{ id: randomUUID(), enabled: true, settings: { kind: 'shadow', radius: 0, color: '#ff0000', x: 8, y: 0, strength: 1 },
      ...(terminal ? { keys: [
        { property: 'enabled', timeMs: 0, value: false, interpolation: 'step' },
        { property: 'enabled', timeMs: aimed.shots[0]!.durationMs, value: true, interpolation: 'step' },
      ] } : {}) }],
  });
  expect(planCompositionUnwrap(effect.project, IDS.shot, sealed.instance.id).blockers)
    .toContainEqual(expect.stringContaining('右侧红影'));
  expect(() => unwrapCompositionInstance(effect.project, IDS.shot, sealed.instance.id)).toThrow(/合成坐标/);
});

it('keeps a valid no-target mask scope and enabled state after expanding an unrelated instance', async () => {
  const { setAdjustmentLayer } = await import('../../src/domain/services/AdjustmentLayerService');
  const sealed = sealComposition(buildProject(), IDS.shot, { name: '无关合成', layerIds: [IDS.layerChar] });
  const mask = { kind: 'mask' as const, maskLayerId: IDS.layerBg };
  const effect = setAdjustmentLayer(sealed.project, IDS.shot, { zIndex: 1,
    adjustment: { enabled: true, scope: mask },
    effectStack: [{ id: randomUUID(), enabled: true, settings: { kind: 'grade', hue: 0, saturation: 1, brightness: 1.5, contrast: 1 } }],
  });
  const arranged = ProjectSchema.parse({ ...effect.project, shots: effect.project.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => ({ ...layer, zIndex: layer.id === IDS.layerBg ? 0 :
      layer.id === effect.layer.id ? 1 : layer.id === sealed.instance.id ? 2 : 3 })),
  })) });
  const unwrapped = unwrapCompositionInstance(arranged, IDS.shot, sealed.instance.id).project;
  expect(unwrapped.shots[0]?.layers.find(layer => layer.id === effect.layer.id)?.adjustment)
    .toEqual({ enabled: true, scope: mask });
});

it('allows disabled shadows and filtered temporal effects to remain configured after a safe unwrap', async () => {
  const { setAdjustmentLayer } = await import('../../src/domain/services/AdjustmentLayerService');
  const sealed = sealComposition(buildProject(), IDS.shot, { name: '单个图块', layerIds: [IDS.layerAsset] });
  const stack = [
    { id: randomUUID(), enabled: true, settings: { kind: 'grade' as const, hue: 0, saturation: 1, brightness: 1.5, contrast: 1 } },
    { id: randomUUID(), enabled: false, settings: { kind: 'shadow' as const, radius: 0, color: '#ff0000', x: 8, y: 0, strength: 1 } },
  ];
  const effect = setAdjustmentLayer(sealed.project, IDS.shot, { title: '带备用阴影',
    adjustment: { enabled: true, scope: { kind: 'objects', layerIds: [sealed.instance.id] } }, effectStack: stack,
  });
  const plan = planCompositionUnwrap(effect.project, IDS.shot, sealed.instance.id);
  expect(plan.blockers).toEqual([]);
  const result = unwrapCompositionInstance(effect.project, IDS.shot, sealed.instance.id);
  expect(result.notices).toEqual([expect.stringContaining('带备用阴影')]);
  expect(result.project.shots[0]?.layers.find(layer => layer.id === effect.layer.id)?.effectStack).toEqual(stack);
  const temporal = setAdjustmentLayer(sealed.project, IDS.shot, { title: '仅过滤的运动模糊',
    adjustment: { enabled: true, scope: { kind: 'objects', layerIds: [sealed.instance.id] } },
    effectStack: [{ id: randomUUID(), enabled: true, settings: { kind: 'motion-blur', count: 5, offsetMs: 8, intervalMs: 8, strength: 0.27, decay: 0.82, tint: false, color: '#ffffff' } }],
  });
  expect(planCompositionUnwrap(temporal.project, IDS.shot, sealed.instance.id).blockers).toEqual([]);
});

it.each([64, 65])('preserves a below adjustment on %i flattened internal layers without leaking to the outside', async count => {
  const { setAdjustmentLayer } = await import('../../src/domain/services/AdjustmentLayerService');
  const fixture = sealComposition(buildProject(), IDS.shot, { name: '内调色', layerIds: [IDS.layerAsset] });
  const layers = Array.from({ length: count }, (_, zIndex) => ({ ...fixture.definition.content.layers[0]!, id: randomUUID(), zIndex }));
  const authored = saveCompositionContent(fixture.project, fixture.definition.id, { ...fixture.definition.content, layers });
  const adjustment = setAdjustmentLayer(authored, fixture.definition.content.id, { title: '内侧限制',
    adjustment: { enabled: true, scope: { kind: 'below' } } });
  expect(planCompositionUnwrap(adjustment.project, IDS.shot, fixture.instance.id).blockers).toEqual([]);
  const unwrapped = unwrapCompositionInstance(adjustment.project, IDS.shot, fixture.instance.id).project;
  expect(unwrapped.shots[0]?.layers.find(row => row.id === adjustment.layer.id)?.adjustment?.scope)
    .toEqual({ kind: 'below', layerIds: layers.map(row => row.id) });
});

it('excludes the private media of a permanently hidden nested composition but includes it on reveal', () => {
  const base = buildProject(), privateAsset = randomUUID();
  const raw = ProjectSchema.parse({ ...base, assets: [...base.assets, {
    ...base.assets.find(row => row.id === IDS.assetBg)!, id: privateAsset, name: '仅隐藏层使用', relativePath: 'hidden.png',
  }], shots: base.shots.map(shot => ({ ...shot, layers: shot.layers.map(row =>
    row.id === IDS.layerAsset ? { ...row, source: { kind: 'asset', assetId: privateAsset } } : row),
  })) });
  const a = sealComposition(raw, IDS.shot, { name: '可见内层', layerIds: [IDS.layerChar] });
  const b = sealComposition(a.project, IDS.shot, { name: '隐藏内层', layerIds: [IDS.layerAsset] });
  const w = sealComposition(b.project, IDS.shot, { name: '外层', layerIds: [a.instance.id, b.instance.id] });
  const secret = raw.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.source;
  if (secret.kind !== 'asset') throw new Error('Expected an ordinary source image.');
  const content = { ...w.definition.content,
    layers: w.definition.content.layers.map(row => row.id === b.instance.id ? { ...row, visible: false } : row) };
  const hidden = saveCompositionContent(w.project, w.definition.id, content);
  const assets = (project: typeof hidden) => collectExportPreparationMedia(project).map(row => row.asset.id);
  expect(assets(hidden)).not.toContain(secret.assetId);
  const revealed = saveCompositionContent(hidden, w.definition.id, { ...content, timelineEvents: [...content.timelineEvents,
    { id: randomUUID(), type: 'visibility', layerId: b.instance.id, startMs: 500, endMs: 700, visible: true }] });
  expect(assets(revealed)).toContain(secret.assetId);
});

it.each([[83, 6, 0], [100, 6, 0], [83, 6, 1], [100, 1, 0]])(
  'exports exactly the relative instance frames from %i ms (%i frames, source in %i)',
  (origin, count, first) => {
    const raw = buildProject();
    const blank = createBlankComposition(raw, { name: '可辨认的相对帧', durationMs: 1000 });
    const prop = { ...raw.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!, id: randomUUID() };
    const authored = saveCompositionContent(blank.project, blank.definition.id, { ...blank.definition.content, layers: [prop],
      timelineEvents: [{ id: randomUUID(), type: 'move', layerId: prop.id, startMs: 0, endMs: 1000, easing: 'linear',
        from: { x: 100, y: 200 }, to: { x: 700, y: 200 } }] });
    const instance = addCompositionInstance(authored, IDS.shot, blank.definition.id);
    const directed = setCompositionTiming(instance.project, IDS.shot, instance.layer.id, { startMs: origin, firstFrame: first,
      endFrameExclusive: first + count, rate: 1, loop: false, reverse: false, endBehavior: 'release' });
    const cropped = projectCompositionExport(directed, { kind: 'instance', shotId: IDS.shot, layerId: instance.layer.id });
    const frames = [...iterateScopedExportFrames(cropped.project, cropped.scope, 24)];
    expect(frames).toHaveLength(count);
    const source = cropped.project.shots[0]!;
    const positions = frames.map((frame, index) => {
      expect(frame.compositionSampleTimeMs).toBeCloseTo(origin + index * 1000 / 24, 9);
      const evalFrame = evaluateExportShotAtTime(cropped.project, source, frame.shotLocalTimeMs,
        undefined, undefined, undefined, frame.compositionSampleTimeMs);
      return buildStageRenderModel(cropped.project, evalFrame, Object.fromEntries(cropped.project.assets.map(asset => [asset.id, asset.relativePath])))
        .layers.find(row => row.id === instance.layer.id)?.parts[0]?.render.x;
    });
    expect(new Set(positions.filter(value => typeof value === 'number')).size).toBe(count);
    positions.slice(1).forEach((value, index) => expect(value!).toBeGreaterThan(positions[index]!));
  },
);
