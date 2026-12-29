import { expect, it } from 'vitest';
import { LayerService } from '../../src/domain/services/LayerService';
import { listWorkshopTargets, planWorkshopBatch } from '../../src/domain/services/GraphicWorkshopBatch';
import { editShotApproval } from '../../src/domain/services/ShotFinalService';
import { captureGraphicWorkshop } from '../../src/domain/services/GraphicWorkshopPiece';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { buildProject, IDS } from './domain/testProject';
import { ProjectSchema, resolveInstanceDrawings, type Project } from '../../src/domain';
import { currentWorkshopRequest, planGraphicWorkshop, workshopReceipt } from '../../src/domain/services/GraphicWorkshopService';
import { buildSourceGraphicFixture, placeGraphicLayer, SOURCE_RECT_PATH } from '../helpers/nativeGraphicProject';

function fixture() {
  const { project, shotId, definitionId: animationId } = buildSourceGraphicFixture();
  const a = placeGraphicLayer(project, shotId, animationId);
  const b = placeGraphicLayer(a.project, shotId, animationId);
  const target = { shotId, animationId, layerId: b.layerId };
  const targetLayer = (p: Project) => p.shots[0]!.layers.find(l => l.id === b.layerId)!;
  const fill = (p: Project) => resolveInstanceDrawings(targetLayer(p).flaGraphicInstanceShapeOverrides)?.['0']?.[JSON.stringify(SOURCE_RECT_PATH)]?.regions[0]?.fill.color;
  const steps = [
    { id: 'cloth', look: { layerNames: ['缺失衣领'], colors: [{ from: '#33AA66', to: '#81182B' }] } },
    { id: 'trim', dependsOn: ['cloth'], look: { colors: [{ from: '#81182B', to: '#001122' }] } },
    { id: 'cuff', look: { layerNames: ['来源图层'], colors: [{ from: '#CC5533', to: '#225588' }] } },
  ];
  return { original: b.project, target, targetLayer, fill, steps, otherId: a.layerId };
}

it('keeps the second copy’s earlier recipe on a fork and restores both copies by source', async () => {
  const { original, target, fill, steps } = fixture();
  const read = async () => undefined;
  const first = await planGraphicWorkshop(original, target, { name: '衣色', steps: [steps[2]!] }, read, 'workbench');
  const selected = listWorkshopTargets(first.project, target).map(row => row.selection);
  steps[2]!.look.colors[0]!.to = '#445566';
  const next = await planWorkshopBatch(first.project, target, { kind: 'update', targets: selected,
    recipe: { name: '衣色改稿', saveAsTake: '夜景', steps: [steps[2]!] } }, read, 'workbench');
  expect(next.report.canApply).toBe(true);
  expect(fill(next.project)).toBe('#445566');
  const back = await planWorkshopBatch(next.project, target, { kind: 'withdraw', id: next.report.id }, read, 'workbench');
  expect(back.report.canApply).toBe(true);
  expect(back.project.shots).toEqual(first.project.shots);
  expect(workshopReceipt(back.project, target)?.request.name).toBe('衣色');
  const old = editShotTake(back.project, target.shotId, { kind: 'switch', takeId: back.project.shotTakes![0]!.takes[0]!.id });
  expect(old.shots).toEqual(first.project.shots);
  expect(workshopReceipt(old, target)?.request.name).toBe('衣色');
});

it('rechecks final, source and hand edits before applying or withdrawing a selected batch', async () => {
  const { original, target, targetLayer, fill, steps } = fixture();
  const first = listWorkshopTargets(original, target).find(row => row.selection.layerId === target.layerId)!;
  const recipe = { name: '改袖口', steps: [steps[2]!] };
  const input = { kind: 'update' as const, targets: [first.selection], recipe };
  const read = async () => undefined;
  const final = editShotApproval(original, target.shotId, 'finalize');
  const locked = structuredClone(original);
  targetLayer(locked).locked = true;
  for (const current of [final, locked]) {
    const held = await planWorkshopBatch(current, target, input, read, 'workbench');
    expect(held.report.canApply).toBe(false);
    expect(held.project).toBe(current);
  }
  const changed = structuredClone(original);
  changed.animations.find(row => row.id === target.animationId)!.name = '替换版';
  expect((await planWorkshopBatch(changed, target, input, read, 'assistant')).report.items[0]?.reason).toContain('版本');
  const adopted = await planWorkshopBatch(original, target, input, read, 'workbench');
  const hand = (await new LayerService().planGraphicPalette(adopted.project, { ...target,
    colors: [{ from: '#225588', to: '#FFDDEE' }] }, read)).project;
  const back = await planWorkshopBatch(hand, target, { kind: 'withdraw', id: adopted.report.id }, read, 'workbench');
  expect(back.report.canApply).toBe(false);
  expect(back.report.items[0]?.conflicts).toHaveLength(1);
  expect(fill(back.project)).toBe('#FFDDEE');
  recipe.steps[0]!.look.colors[0]!.to = '#FF0000';
  const collision = await planWorkshopBatch(hand, target, input, read, 'assistant');
  expect(collision.report.canApply).toBe(false);
  expect(collision.report.items[0]?.conflicts).toHaveLength(1);
  expect(fill(collision.project)).toBe('#FFDDEE');
});

it('keeps independent steps playable when a piece is missing, and resumes from the original with the fixed dependency', async () => {
  const { original, target, fill, steps, otherId } = fixture();
  const live = structuredClone(original);
  const partial = await planGraphicWorkshop(original, target, { name: '雨夜', steps }, async () => undefined, 'assistant');
  expect(partial.report.steps.map(row => row.status)).toEqual(['blocked','skipped','ready']);
  expect(partial.report.canApply).toBe(false);
  expect(fill(partial.project)).toBe('#225588');
  expect(original).toEqual(live);
  const accepted = await planGraphicWorkshop(original, target, { name: '雨夜', steps, acceptPartial: true }, async () => undefined, 'workbench');
  expect(accepted.report.canApply).toBe(true);
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(accepted.project)));
  expect(saved.graphicWorkshops![0]!.author).toBe('workbench');
  expect(saved.graphicWorkshops![0]!.request.steps).toHaveLength(3);
  steps[0]!.look.layerNames = ['来源图层'];
  const resumed = await planGraphicWorkshop(saved, target, { name: '雨夜', steps }, async () => undefined, 'assistant');
  expect(resumed.report.steps.map(row => row.status)).toEqual(['ready','ready','ready']);
  expect(resumed.report.canApply).toBe(true);
  expect(resumed.project.shots[0]!.layers.find(row => row.id === otherId)).toEqual(original.shots[0]!.layers.find(row => row.id === otherId));
  expect(fill(resumed.project)).toBe('#225588');
  expect((await planGraphicWorkshop(resumed.project, target, { name: '雨夜', steps }, async () => undefined, 'assistant')).project).toBe(resumed.project);
});

it('offers only contested regions, preserves hand-painted changes, and forks without rewriting the active take', async () => {
  const { original, target, fill, steps } = fixture();
  const recipe = { name: '夜色', steps: [steps[2]!] };
  const read = async () => undefined;
  const first = await planGraphicWorkshop(original, target, recipe, read, 'workbench');
  const hand = (await new LayerService().planGraphicPalette(first.project, { ...target,
    colors: [{ from: '#225588', to: '#FFDDEE' }] }, read)).project;
  expect(fill(hand)).toBe('#FFDDEE');
  const unchanged = await planGraphicWorkshop(hand, target, recipe, read, 'assistant');
  expect(unchanged.report.conflicts).toEqual([]);
  expect(fill(unchanged.project)).toBe('#FFDDEE');
  recipe.steps[0]!.look.colors[0]!.to = '#998800';
  const collision = await planGraphicWorkshop(hand, target, recipe, read, 'assistant');
  expect(collision.report.canApply).toBe(false);
  expect(collision.report.conflicts).toHaveLength(1);
  const key = collision.report.conflicts[0]!.key;
  for (const choice of ['keep', 'replace'] as const) {
    const preview = await planGraphicWorkshop(hand, target, { ...recipe, conflicts: { [key]: choice } }, read, 'workbench');
    expect(preview.report.canApply).toBe(true);
    expect(fill(preview.project)).toBe(choice === 'keep' ? '#FFDDEE' : '#998800');
  }
  const fork = await planGraphicWorkshop(hand, target, { ...recipe, saveAsTake: '灯下' }, read, 'workbench');
  expect(fill(fork.project)).toBe('#998800');
  const restored = editShotTake(fork.project, target.shotId, { kind: 'switch', takeId: fork.project.shotTakes![0]!.takes[0]!.id });
  expect(restored.shots).toEqual(hand.shots);
  expect(restored.graphicWorkshops).toHaveLength(2);
});

it('retains previously adopted artwork if the replacement fails, and asks again on the next partial adoption', async () => {
  const { original, target, fill, steps } = fixture();
  const read = async () => undefined;
  const first = await planGraphicWorkshop(original, target, { name: '领口', steps: [steps[2]!] }, read, 'assistant');
  const broken = { name: '改款', steps: [
    { id: 'cuff', look: { ...steps[2]!.look, layerNames: ['坏件'] } },
    { id: 'cloth', look: { ...steps[0]!.look, layerNames: ['来源图层'] } },
  ], acceptPartial: true as const };
  const second = await planGraphicWorkshop(first.project, target, broken, read, 'workbench');
  expect(second.report.steps.map(row => row.status)).toEqual(['blocked', 'ready']);
  expect(second.report.canApply).toBe(true);
  expect(fill(second.project)).toBe('#225588');
  const again = currentWorkshopRequest(second.project, target, 0);
  expect(again.acceptPartial).toBeUndefined();
  expect((await planGraphicWorkshop(second.project, target, again, read, 'assistant')).report.canApply).toBe(false);
});

it('captures a registered patch and an assembly, preserving offsets through opposing poses and repeated applications', async () => {
  const project = buildProject();
  const original = project.shots[0]!;
  const source = original.layers[1]!;
  const digest = 'a'.repeat(64);
  project.assets[0]!.sha256 = digest;
  const patchId = crypto.randomUUID();
  project.assets.push({ ...project.assets[0]!, id: patchId, name: '补片', width: 4, height: 6, relativePath: 'patch.png', sha256: 'b'.repeat(64),
    derivedSource: { origin: 'gap-patch', originalFormat: 'png', sourceAssetId: IDS.assetBg, gapPatch: {
      projectId: project.id, shotId: original.id, targetLayerId: source.id, targetAssetId: IDS.assetBg, targetSha256: digest, sourceSha256: digest,
      crop: { x: 0, y: 0, width: 4, height: 6 }, basis: 'inferred-color', color: '#442211', note: '试补局部' } } } as Project['assets'][number]);
  original.layers.push({ ...source, id: crypto.randomUUID(), source: { kind: 'asset', assetId: patchId }, x: 480, y: 595, zIndex: 3 },
    { ...source, id: crypto.randomUUID(), name: '袖扣', x: 8, y: -10, parentLayerId: source.id, zIndex: 4 });
  const next = { ...source, id: crypto.randomUUID(), flipX: true, scaleY: 1.3, rotationDeg: 42, x: 342 };
  const nextShot = { ...original, id: crypto.randomUUID(), name: '回身', layers: [next], backgroundLayerId: null };
  project.shots.push(nextShot);
  const before = ProjectSchema.parse(project);
  const recipe = captureGraphicWorkshop(before, { shotId: original.id, layerId: source.id }, 0);
  expect(recipe.steps.map(row => row.piece?.kind)).toEqual(['patch', 'assembly']);
  recipe.steps[0]!.piece!.rotationDeg = 15;
  const target = { shotId: nextShot.id, layerId: next.id, animationId: IDS.assetBg };
  const apply = (p: Project) => planGraphicWorkshop(p, target, recipe, async () => undefined, 'assistant');
  const first = await apply(before);
  expect(first.report.steps.map(row => row.status)).toEqual(['ready', 'ready']);
  expect(first.project.shots[0]).toEqual(original);
  expect(first.project.shots[1]!.layers[1]).toMatchObject({ parentLayerId: next.id, rotationDeg: 15, parentSpaceOffset: { tx: -20, ty: -5 } });
  expect(first.project.shots[1]!.layers[2]).toMatchObject({ parentLayerId: next.id, parentSpaceOffset: { tx: 8, ty: -10 } });
  const repeated = await apply(first.project);
  expect(repeated.project).toBe(first.project);
  recipe.steps[0]!.enabled = false;
  const disabled = await apply(first.project);
  expect(disabled.project.shots[1]!.layers.map(row => row.name)).toEqual([next.name, '袖扣']);
  recipe.steps[0]!.enabled = true;
  const resumed = await apply(disabled.project);
  expect(resumed.project.shots[1]!.layers).toHaveLength(3);
  expect(resumed.project.shots[0]).toEqual(original);
});

it('rebinds animated pieces including their own visibility cues and removes just those cues when disabled', async () => {
  const { target, original, otherId } = fixture();
  const shot = original.shots[0]!;
  const visibility = { type: 'visibility' as const, id: crypto.randomUUID(), layerId: otherId, startMs: 0, endMs: 0,
    switchClock: 'frame' as const, visible: false };
  shot.timelineEvents.push(visibility);
  const project = ProjectSchema.parse(original);
  const recipe = { name: '汗滴', steps: [{ id: '先藏后显', piece: { kind: 'assembly' as const, shotId: target.shotId, layerId: otherId } }] };
  const apply = (p: Project, enabled: boolean) => planGraphicWorkshop(p, target, { ...recipe,
    steps: [{ ...recipe.steps[0]!, enabled }] }, async () => undefined, 'assistant');
  const first = await apply(project, true);
  expect(first.report.steps[0]!.status).toBe('ready');
  const id = first.report.results[0]!.pieceId;
  expect(first.project.shots[0]!.timelineEvents).toMatchObject([visibility, { layerId: id, visible: false }]);
  expect((await apply(first.project, true)).project).toBe(first.project);
  expect((await apply(first.project, false)).project.shots).toEqual(project.shots);
});
