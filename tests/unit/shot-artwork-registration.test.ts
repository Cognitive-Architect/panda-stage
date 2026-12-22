import { expect, it } from 'vitest';
import { evaluateShotAtTime, frameTimeMs, LayerMotionService, ProjectSchema, resolveLayerVisualParts, ShotService } from '../../src/domain';
import { evaluatedLayerWorldMatrix } from '../../src/domain/layer-parent-space';
import { pointThroughContactMatrix } from '../../src/domain/services/LayerContactMarkService';
import { planShotArtworkReturn, registerArtwork } from '../../src/domain/services/ShotArtworkReturnService';
import { applyRehearsalChanges, invertRehearsalChanges, rehearsalChanges } from '../../src/domain/services/RehearsalChanges';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { buildProject, IDS } from './domain/testProject';

const calibration = { original: [{ x: 20, y: 30 }, { x: 80, y: 30 }], replacement: [{ x: 90, y: 80 }, { x: 90, y: 110 }] } as Parameters<typeof registerArtwork>[2];
const replacementId = '10000000-0000-4000-8000-000000000099';
const markId = '10000000-0000-4000-8000-000000000098';
function setup() {
  let project = buildProject();
  const original = project.assets.find(asset => asset.id === IDS.assetBg)!;
  if (original.kind !== 'image') throw Error('fixture');
  const old = { ...original, width: 100, height: 80, sha256: 'a'.repeat(64) };
  project = ProjectSchema.parse({ ...project, assets: [...project.assets.map(asset => asset.id === old.id ? old : asset),
    { ...old, id: replacementId, name: '精稿', relativePath: 'new.png', width: 180, height: 150, sha256: 'b'.repeat(64) }],
    shots: project.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => layer.id !== IDS.layerAsset ? layer : { ...layer,
      contactMarks: [{ id: markId, name: '握点', kind: 'grip', start: { x: -30, y: -10 } }],
    }) })) });
  const motion = new LayerMotionService();
  for (const [frame, x, rotation] of [[2, 30, 0], [5, 90, 30], [10, 150, 80], [15, 200, 130]]) {
    project = motion.applyKeys(project, { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: frameTimeMs(frame!) },
      { 'transform.offsetX': x, 'transform.rotationDeg': rotation });
  }
  return project;
}
const input = { originalAssetId: IDS.assetBg, replacementAssetId: replacementId, calibration, targets: [{ layerId: IDS.layerAsset }] };
it('retains grip and direction, trajectory, depth and export part transform at four frames; old source and unrelated manual edit survive withdrawal', () => {
  const before = setup();
  expect(planShotArtworkReturn(before, { ...input, calibration: undefined }).rows.find(row => row.layerId === IDS.layerAsset)?.blocked).toContain('校准');
  const plan = planShotArtworkReturn(before, input, IDS.shot);
  const after = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project)));
  const oldShot = before.shots[0]!, newShot = after.shots[0]!;
  const oldLayer = oldShot.layers.find(layer => layer.id === IDS.layerAsset)!;
  const newLayer = newShot.layers.find(layer => layer.id === IDS.layerAsset)!;
  expect({ ...newLayer, source: oldLayer.source }).toEqual(oldLayer);
  expect(newShot.layers.filter(layer => layer.id !== IDS.layerAsset)).toEqual(oldShot.layers.filter(layer => layer.id !== IDS.layerAsset));
  expect(after.assets).toEqual(before.assets);
  const urls = Object.fromEntries(after.assets.filter(asset => asset.kind === 'image').map(asset => [asset.id, `memory:${asset.id}`]));
  for (const frame of [2, 5, 10, 15]) {
    const oldAt = evaluateShotAtTime(oldShot, frameTimeMs(frame), before);
    const newAt = evaluateShotAtTime(newShot, frameTimeMs(frame), after);
    const a = oldAt.layers.find(layer => layer.id === IDS.layerAsset)!;
    const b = newAt.layers.find(layer => layer.id === IDS.layerAsset)!;
    expect(evaluatedLayerWorldMatrix(b)).toEqual(evaluatedLayerWorldMatrix(a));
    expect(b.zIndex).toBe(a.zIndex);
    const part = resolveLayerVisualParts(after, newShot, b, frameTimeMs(frame)).parts[0]!;
    for (let i = 0; i < 2; i++) {
      const local = pointThroughContactMatrix(part.imageTransform!, calibration.replacement[i]!);
      const actual = pointThroughContactMatrix(evaluatedLayerWorldMatrix(b), local);
      const point = calibration.original[i]!;
      const expected = pointThroughContactMatrix(evaluatedLayerWorldMatrix(a), { x: point.x - 50, y: point.y - 40 });
      expect(actual.x).toBeCloseTo(expected.x, 8); expect(actual.y).toBeCloseTo(expected.y, 8);
    }
    const rendered = buildStageRenderModel(after, newAt, urls).layers.find(layer => layer.id === IDS.layerAsset)!.parts[0]!;
    expect(rendered.asset.id).toBe(replacementId);
    expect(rendered.render.rotationDeg).toBeCloseTo(-90);
    expect(rendered.render.scaleX).toBeCloseTo(2);
    expect(rendered.render.x).toBeCloseTo(part.imageTransform!.tx);
  }
  const changes = rehearsalChanges(before, after, [IDS.shot]);
  expect(changes).toHaveLength(1);
  expect(changes[0]!.path.at(-1)).toEqual({ field: 'source' });
  const edited = { ...after, shots: after.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, opacity: 0.5 } : layer) })) };
  const reverted = applyRehearsalChanges(edited, invertRehearsalChanges(changes));
  expect(reverted.conflicts).toEqual([]);
  expect(reverted.project.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)).toEqual({ ...oldLayer, opacity: 0.5 });
  const invalid = { ...input, calibration: { ...calibration, replacement: [{ x: 1000, y: 0 }, calibration.replacement[1]] } as typeof calibration };
  expect(() => planShotArtworkReturn(before, invalid, IDS.shot)).toThrow(/不兼容/);
});

it('composes an already registered picture and refuses coincident points rather than guessing', () => {
  const old = { width: 100, height: 80 }, next = { width: 180, height: 150 };
  const first = registerArtwork(old, next, calibration);
  const back = registerArtwork(next, old, { original: calibration.replacement, replacement: calibration.original }, first);
  expect(back.scale).toBeCloseTo(1); expect(back.rotationDeg).toBeCloseTo(0); expect(back.x).toBeCloseTo(-50); expect(back.y).toBeCloseTo(-40);
  expect(() => registerArtwork(old, next, { ...calibration, original: [calibration.original[0], calibration.original[0]] })).toThrow(/至少/);
});

it('limits replacement to selected shots while preserving old copies and the source image', () => {
  const initial = setup();
  const multiple = new ShotService().duplicate(new ShotService().duplicate(initial, IDS.shot), IDS.shot);
  const one = planShotArtworkReturn(multiple, input, IDS.shot).project;
  expect(one.shots.slice(1)).toEqual(multiple.shots.slice(1));
  const second = one.shots[1]!;
  const prop = second.layers.find(layer => layer.name === '道具')!;
  const two = planShotArtworkReturn(one, { ...input, targets: [{ layerId: prop.id }] }, second.id).project;
  expect(two.shots[0]).toEqual(one.shots[0]);
  expect(two.shots[2]).toEqual(multiple.shots[2]);
  expect(two.assets).toEqual(multiple.assets);
});
