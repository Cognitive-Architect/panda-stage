import { expect, it } from 'vitest';
import { buildProject, IDS } from './domain/testProject';
import { ProjectSchema, type Project } from '../../src/domain/models/project';
import { sealComposition, setCompositionCrop } from '../../src/domain/services/CompositionService';
import { setAdjustmentLayer } from '../../src/domain/services/AdjustmentLayerService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { prepareShotCached } from '../../src/domain/prepared-shot';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { evaluatePreparedShotObjectAtTime, evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { editLayerEffectStack } from '../../src/domain/services/LayerEffectStackService';
import { orderedEffectDefaults } from '../../src/domain/models/layerEffectStack';

const gradeId = '32219000-0000-4000-8000-000000000071';
function model(project: Project, time = 0) {
  const shot = project.shots[0]!;
  return buildStageRenderModel(project, evaluateShotAtTime(shot, time, project),
    Object.fromEntries(project.assets.map(asset => [asset.id, asset.relativePath])));
}

it('applies an in-composition adjustment only to its named lower layer and preserves native scope after reopening', () => {
  const source = buildProject();
  const sealed = sealComposition(source, IDS.shot, { name: 'Actors', layerIds: [IDS.layerAsset, IDS.layerChar] });
  const scope = sealed.definition.content.id;
  const ctor = setAdjustmentLayer(sealed.project, scope, { title: 'Actor only',
    adjustment: { enabled: true, scope: { kind: 'objects', layerIds: [IDS.layerChar] } },
    effectStack: [{ id: gradeId, settings: { kind: 'grade', hue: 100, brightness: 1, contrast: 1.2, saturation: 1.4 }, enabled: true }],
  });
  const opened = ProjectSchema.parse(JSON.parse(JSON.stringify(ctor.project)));
  const visual = model(opened).layers.find(row => row.id === sealed.instance.id)?.visual;
  expect(visual?.parts.filter(row => row.nestedGroup).map(row => row.nestedGroup?.id)).toEqual([IDS.layerChar]);
  expect(visual?.parts.some(row => !row.nestedGroup && row.partId.includes(IDS.layerAsset))).toBe(true);
  const grade = visual?.parts.find(row => row.nestedGroup)?.nestedGroup?.prefix[0];
  expect(grade?.id).toBe(ctor.layer.id + ':' + gradeId);
  expect(grade?.settings).toMatchObject({ kind: 'grade', hue: 100 });
  expect(() => setAdjustmentLayer(opened, IDS.shot, { layerId: ctor.layer.id,
    adjustment: { enabled: true, scope: { kind: 'below' } } })).toThrow(/作用域/);
  expect(() => setAdjustmentLayer(opened, scope, { layerId: ctor.layer.id, zIndex: 0,
    adjustment: { enabled: true, scope: { kind: 'objects', layerIds: [IDS.layerChar] } } })).toThrow(/下方/);
  const off = setAdjustmentLayer(opened, scope, { layerId: ctor.layer.id,
    adjustment: { enabled: false, scope: { kind: 'objects', layerIds: [IDS.layerChar] } } });
  expect(model(off.project).layers.find(row => row.id === sealed.instance.id)?.visual?.parts.some(row => row.nestedGroup)).toBe(false);
  expect(off.project.shots[0]?.layers).toEqual(opened.shots[0]?.layers);
});

it('projects mask coverage into only the chosen target and keeps outer effect bounds distinct from explicit crops', () => {
  const source = buildProject();
  const adjusted = setAdjustmentLayer(source, IDS.shot, { title: 'Mask area',
    adjustment: { enabled: true, scope: { kind: 'mask', maskLayerId: IDS.layerAsset, layerIds: [IDS.layerChar] } },
    effectStack: [{ id: gradeId, settings: orderedEffectDefaults.silhouette, enabled: true }],
  });
  const actors = model(adjusted.project).layers;
  expect(actors.find(row => row.id === IDS.layerChar)?.visual?.adjustedEffects?.[0]?.coverage?.clip.maskLayerId).toBe(IDS.layerAsset);
  expect(actors.find(row => row.id === IDS.layerBg)?.visual?.adjustedEffects).toBeUndefined();
  expect(actors.some(row => row.id === adjusted.layer.id)).toBe(false);

  const sealed = sealComposition(source, IDS.shot, { name: 'Outer glow', layerIds: [IDS.layerChar] });
  const glow = editLayerEffectStack(sealed.project, IDS.shot, [sealed.instance.id], { kind: 'add', settings: orderedEffectDefaults.glow });
  expect(model(glow).layers.find(row => row.id === sealed.instance.id)?.visual).toMatchObject({ explicitCompositionCrop: false });
  const clipped = setCompositionCrop(glow, sealed.definition.id, { x: 0, y: 0, width: 800, height: 640 });
  expect(model(clipped).layers.find(row => row.id === sealed.instance.id)?.visual).toMatchObject({ explicitCompositionCrop: true });
});

it('keeps a held bitmap and parent component exact across keyed adjustment seeks, edits, undo and reopen', () => {
  const source = buildProject();
  const shot = source.shots[0]!;
  const parentId = '32219000-0000-4000-8000-000000000072';
  const normalized = ProjectSchema.parse({ ...source, shots: [{ ...shot, layers: [
    ...shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, parentLayerId: parentId } : layer),
    { id: parentId, name: 'Static parent', source: { kind: 'control' }, x: 20, y: 0,
      anchor: 'center', zIndex: Math.max(...shot.layers.map(row => row.zIndex)) + 1, flipX: false, locked: false },
  ], timelineEvents: [] }] });
  const result = setAdjustmentLayer(normalized, IDS.shot, {
    title: 'Held prop grade', adjustment: { enabled: true, scope: { kind: 'objects', layerIds: [IDS.layerAsset] } },
    effectStack: [{ id: gradeId, enabled: true, settings: { kind: 'grade', hue: 0, brightness: 1, contrast: 1, saturation: 1 },
      keys: [
        { property: 'brightness', timeMs: 0, value: 1, interpolation: 'linear' },
        { property: 'brightness', timeMs: 1000, value: 2, interpolation: 'linear' },
      ] }],
  });
  const store = new EditorProjectStore();
  store.open('/tmp/held-grade.pandastage', result.project);
  const current = () => store.getSnapshot()!.project;
  const brightness = (project: Project, timeMs: number, value: number) => {
    const currentShot = project.shots[0]!;
    const prepared = prepareShotCached(project, currentShot);
    expect(prepared.localActivityByLayerId.has(IDS.layerAsset)).toBe(true);
    const formal = evaluateExportShotAtTime(project, currentShot, timeMs);
    const target = formal.layers.find(row => row.id === IDS.layerAsset)!;
    expect(target.adjustments?.[0]?.effects[0]?.settings).toMatchObject({ kind: 'grade', brightness: value });
    expect(formal.layers.find(row => row.id === IDS.layerBg)?.adjustments).toBeUndefined();
    const cold = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
    expect(formal).toEqual(evaluateExportShotAtTime(cold, cold.shots[0]!, timeMs));
    expect(evaluatePreparedShotObjectAtTime(prepared, IDS.layerAsset, timeMs)?.layer.adjustments).toEqual(target.adjustments);
    return target;
  };
  const first = current();
  const original = brightness(first, 0, 1);
  const mid = brightness(first, 500, 1.5);
  expect(mid.parentSpace).toEqual(original.parentSpace);
  brightness(first, 0, 1);
  // Reconcile the official layer effect edit through the formal editor
  // transaction while keeping the unchanged validated target reference.
  const change = editLayerEffectStack(first, IDS.shot, [result.layer.id], { kind: 'key.set', effectId: gradeId,
    key: { property: 'brightness', timeMs: 1000, value: 3, interpolation: 'linear' } });
  const updatedAdjustment = change.shots[0]!.layers.find(row => row.id === result.layer.id)!;
  store.updateProject({ ...first, shots: first.shots.map(row => row.id === IDS.shot ? {
    ...row, layers: row.layers.map(layer => layer.id === updatedAdjustment.id ? updatedAdjustment : layer),
  } : row), updatedAt: new Date().toISOString() }, 'grade key');
  const edited = current();
  expect(edited.shots[0]!.layers.find(row => row.id === IDS.layerAsset))
    .toBe(first.shots[0]!.layers.find(row => row.id === IDS.layerAsset));
  expect(prepareShotCached(edited, edited.shots[0]!).localActivityByLayerId.get(IDS.layerAsset))
    .toBe(prepareShotCached(first, first.shots[0]!).localActivityByLayerId.get(IDS.layerAsset));
  brightness(edited, 500, 2);
  expect(store.undo()).toBe(true);
  brightness(current(), 500, 1.5);
  expect(store.redo()).toBe(true);
  brightness(current(), 500, 2);
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(current())));
  store.open('/tmp/reopened-held-grade.pandastage', saved);
  brightness(current(), 500, 2);
  brightness(current(), 1000, 3);
  brightness(current(), 0, 1);
});
