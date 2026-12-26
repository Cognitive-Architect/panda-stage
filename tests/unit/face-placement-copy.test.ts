import { IDS } from './domain/testProject';
import { expect, it } from 'vitest';
import { evaluateShotAtTime, evaluatedLayerWorldMatrix, LayerService, type Project } from '../../src/domain';
import { facePlacementChoices } from '../../src/domain/services/FacePlacementCopy';
import { invertAffineMatrix, multiplyAffineMatrices } from '../../src/shared/affine-matrix';
import { facePlacementFixture } from '../helpers/facePlacementFixture';
import { saveAndReopenProject } from '../helpers/saveAndReopenProject';

const relative = (project: Project, index: number, timeMs: number, faceActor: string) => {
  const shot = project.shots[index]!;
  const face = shot.layers.find(l => l.source.kind === 'character' && l.source.characterId === faceActor)!;
  const rows = evaluateShotAtTime(shot, timeMs, project).layers;
  const pose = (id: string) => evaluatedLayerWorldMatrix(rows.find(r => r.id === id)!);
  return multiplyAffineMatrices(invertAffineMatrix(pose(face.parentLayerId!))!, pose(face.id));
};

it('fits the same local pose under a moving, mirrored and rotated body even after native reopen', async () => {
  const { project, shotId, layerId, faceActor, add, adjust } = facePlacementFixture();
  const service = new LayerService();
  const result = service.copyFacePlacement(project, shotId, layerId, [add, adjust]);
  const saved = await saveAndReopenProject(result.project);
  for (const time of [0, 500, 750, 1000]) {
    const source = relative(saved, 0, time, faceActor);
    for (const target of [1, 2]) {
      const placed = relative(saved, target, time, faceActor);
      for (const key of ['a', 'b', 'c', 'd', 'tx', 'ty'] as const) expect(placed[key]).toBeCloseTo(source[key], 6);
    }
  }
  const shot = saved.shots[0]!;
  expect(facePlacementChoices(saved, shot, shot.layers.find(l => l.id === layerId)!).map(c => c.action)).toEqual(['matched', 'matched']);
  expect(service.copyFacePlacement(saved, shotId, layerId, [adjust]).project).toBe(saved);
  expect(() => service.copyFacePlacement(saved, shotId, layerId, [add])).toThrow(/变化/);
  expect(saved.shots.map(s => s.timelineEvents)).toEqual(project.shots.map(s => s.timelineEvents));
});

it('keeps alternate poses, locks and hidden bodies out of a whole-image fitting', () => {
  const { project, shotId, layerId, add } = facePlacementFixture();
  const [source, second] = project.shots;
  const body = second!.layers.find(l => l.id === add.bodyLayerId)!;
  const inspect = () => facePlacementChoices(project, source!, source!.layers.find(l => l.id === layerId)!).find(c => c.shotId === add.shotId);
  body.locked = true;
  expect(inspect()?.action).toBe('skip');
  expect(() => new LayerService().copyFacePlacement(project, shotId, layerId, [add])).toThrow(/锁定/);
  body.locked = false;
  body.visible = false;
  expect(inspect()?.action).toBe('skip');
  body.visible = true;
  if (body.source.kind !== 'character') throw new Error('character fixture');
  body.source.expressionId = project.characters[0]!.expressions![1]!.id;
  expect(inspect()).toBeUndefined();
});

it('uses the actual body drawing and keeps other faces or masks from being stamped over', () => {
  const { project, layerId, add } = facePlacementFixture();
  const [first, shot] = project.shots;
  const face = first!.layers.find(l => l.id === layerId)!;
  const body = shot!.layers[0]!;
  const inspect = () => facePlacementChoices(project, first!, face).find(c => c.shotId === add.shotId);
  body.characterAppearance = { whole: { assetId: IDS.assetChar, framing: { width: 200, height: 400, scale: 1, offsetX: 150, offsetY: 0 } } };
  expect(inspect()?.action).toBe('skip');
  body.characterAppearance = { expressionImages: { [IDS.expressionNormal]: IDS.assetChar2 } };
  expect(inspect()?.action).toBe('skip');
  delete body.characterAppearance;
  for (const startMs of [0, 500]) {
    shot!.timelineEvents.push({ id: crypto.randomUUID(), type: 'expression', layerId: body.id,
      startMs, endMs: startMs, expressionId: IDS.expressionAngry });
    expect(inspect()?.action).toBe('skip');
    shot!.timelineEvents.pop();
  }
  const cover = shot!.layers[1]!;
  body.maskTargets = [cover.id];
  expect(inspect()?.action).toBe('skip');
  delete body.maskTargets;
  cover.maskTargets = [body.id];
  expect(inspect()?.action).toBe('skip');
  delete cover.maskTargets;
  shot!.layers.push({ ...face, id: crypto.randomUUID(), parentLayerId: body.id, source: body.source });
  expect(inspect()?.action).toBe('skip');
  shot!.layers.pop();
  expect(inspect()?.action).toBe('add');
  face.maskTargets = [face.parentLayerId!];
  expect(inspect()).toBeUndefined();
});

it('carries the face artwork but follows the destination fade and hide cues, without copying acting', async () => {
  const { project, shotId, layerId, add } = facePlacementFixture();
  const face = project.shots[0]!.layers.find(l => l.id === layerId)!;
  if (face.source.kind !== 'character') throw new Error('missing face');
  face.characterAppearance = { expressionImages: { [face.source.expressionId!]: IDS.assetChar2 } };
  face.opacity = 0.8;
  const shot = project.shots[1]!, body = shot.layers[0]!;
  body.opacity = 0.5;
  shot.timelineEvents.push({ id: crypto.randomUUID(), type: 'opacity', layerId: body.id,
    startMs: 0, endMs: 1000, from: 0.5, to: 0, easing: 'linear' },
  { id: crypto.randomUUID(), type: 'visibility', layerId: body.id, startMs: 900, endMs: 900, visible: false });
  const copied = new LayerService().copyFacePlacement(project, shotId, layerId, [add]);
  const saved = await saveAndReopenProject(copied.project);
  const added = saved.shots[1]!.layers[1]!;
  expect(added.characterAppearance).toEqual(face.characterAppearance);
  expect(saved.shots[1]!.timelineEvents.filter(e => e.layerId === added.id).map(e => e.type)).toEqual(['opacity', 'visibility']);
  const frame = (timeMs: number) => evaluateShotAtTime(saved.shots[1]!, timeMs, saved).layers.find(row => row.id === added.id)!;
  expect(frame(500).opacity).toBeCloseTo(0.2);
  expect(frame(950).visible).toBe(false);
});

it('aligns the rendered face crop, even when both Layer transforms already match', () => {
  const { project, shotId, layerId, adjust, faceActor } = facePlacementFixture();
  const source = project.shots[0]!, face = source.layers.find(l => l.id === layerId)!;
  const target = project.shots[2]!.layers.find(l => l.id === adjust.faceLayerId)!;
  target.x = face.x;
  face.characterAppearance = { whole: { assetId: IDS.assetChar, framing: {
    width: 320, height: 320, scale: 1.5, offsetX: 150, offsetY: -20 } } };
  expect(facePlacementChoices(project, source, face).at(-1)?.action).toBe('align');
  const placed = new LayerService().copyFacePlacement(project, shotId, layerId, [adjust]).project;
  const rendered = multiplyAffineMatrices(relative(project, 0, 0, faceActor), { a: 0.75, b: 0, c: 0, d: 0.75, tx: 150, ty: -20 });
  const after = relative(placed, 2, 0, faceActor);
  for (const key of ['a', 'b', 'c', 'd', 'tx', 'ty'] as const) expect(after[key]).toBeCloseTo(rendered[key], 6);
  expect(placed.shots[2]!.layers[1]!.characterAppearance).toEqual(target.characterAppearance);
  expect(facePlacementChoices(placed, source, face).at(-1)?.action).toBe('matched');
});

it('skips only the body whose action switches to an independently placed animation', () => {
  const { project, layerId, add } = facePlacementFixture();
  const actor = project.characters[0]!, actionId = crypto.randomUUID();
  if (actor.mode !== 'single-image') throw new Error('missing body');
  actor.actions = [{ id: actionId, name: '坐下', animationId: crypto.randomUUID(),
    placement: { offsetX: 90, offsetY: 0, scale: 1.4 } }];
  project.shots[1]!.timelineEvents.push({ type: 'character-action', id: crypto.randomUUID(), actionId,
    layerId: add.bodyLayerId, startMs: 200, endMs: 600 });
  const shot = project.shots[0]!;
  expect(facePlacementChoices(project, shot, shot.layers.find(l => l.id === layerId)!).map(c => c.action))
    .toEqual(['skip', 'align']);
});
