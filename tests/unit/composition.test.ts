import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { collectExportPreparationMedia } from '../../src/domain/export-preparation';
import { evaluateShotAtTime, ProjectSchema, scanAssetReferences } from '../../src/domain';
import { addCompositionInstance, createBlankComposition, planCompositionSeal, sealComposition } from '../../src/domain/services/CompositionService';
import { resolveCompositionAudioClips } from '../../src/domain/composition-playback';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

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
  expect(planCompositionSeal(withSound, shot.id, { layerIds: [IDS.layerAsset] }).blockers.join()).toContain('跨选区');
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
