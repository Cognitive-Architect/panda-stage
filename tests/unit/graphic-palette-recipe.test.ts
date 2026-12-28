import { expect, it } from 'vitest';
import { LayerService, ProjectSchema, resolveInstanceDrawings, type Project } from '../../src/domain';
import { buildSourceGraphicFixture, placeGraphicLayer, SOURCE_RECT_PATH } from '../helpers/nativeGraphicProject';

it('keeps the original layers and adjustable rules in a shot, then replays one named look on another instance', async () => {
  const { project, shotId, definitionId: animationId } = buildSourceGraphicFixture();
  const a = placeGraphicLayer(project, shotId, animationId);
  const b = placeGraphicLayer(a.project, shotId, animationId);
  const service = new LayerService();
  const read = async () => undefined;
  const target = { shotId, animationId, layerId: a.layerId };
  const recipe = { recipeName: '落雨后', layerNames: ['来源图层'],
    colors: [{ from: '#CC5533', to: '#81182B', tolerance: 9 }] };
  const first = await service.planGraphicPalette(b.project, { ...target, ...recipe }, read);
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(first.project)));
  const layer = (p: Project, id: string) => p.shots[0]!.layers.find(l => l.id === id)!;
  const fill = (p: Project, id: string) => resolveInstanceDrawings(layer(p, id).flaGraphicInstanceShapeOverrides)!['0']![JSON.stringify(SOURCE_RECT_PATH)]!.regions[0]!.fill.color;
  const source = await service.planGraphicPalette(saved, target, read);
  expect(source.value.recipes).toEqual([recipe]);
  expect(layer(saved, b.layerId).flaGraphicPaletteSteps).toBeUndefined();
  const replay = await service.planGraphicPalette(saved, { ...target, layerId: b.layerId, ...source.value.recipes[0]! }, read);
  expect(fill(replay.project, b.layerId)).toBe(fill(saved, a.layerId));
  expect(replay.project.animations).toEqual(project.animations);
  expect(layer(replay.project, a.layerId)).toEqual(layer(saved, a.layerId));
  const next = await service.planGraphicPalette(saved, { ...target, layerId: b.layerId, ...recipe,
    colors: [{ from: '#CC5533', to: '#225588' }] }, read);
  expect(fill(next.project, b.layerId)).toBe('#225588');
  expect(fill(next.project, a.layerId)).toBe('#81182B');
  const mismatch = await service.planGraphicPalette(saved, { ...target, layerId: b.layerId,
    ...recipe, layerNames: ['其他衣服'] }, read);
  expect(mismatch.project).toBe(saved);
  expect(mismatch.value.missingLayers).toEqual(['其他衣服']);
});

it('replays one complete ordered look once, permits a separate step revision on a fresh instance and identifies missing input without partial adoption', async () => {
  const { project, shotId, definitionId: animationId } = buildSourceGraphicFixture();
  const a = placeGraphicLayer(project, shotId, animationId);
  const b = placeGraphicLayer(a.project, shotId, animationId);
  const c = placeGraphicLayer(b.project, shotId, animationId);
  const service = new LayerService(), read = async () => undefined;
  const target = { shotId, animationId, layerId: a.layerId };
  const steps = [
    { recipeName: '第一步', layerNames: ['来源图层'], colors: [{ from: '#CC5533', to: '#81182B' }] },
    { recipeName: '第二步', layerNames: ['来源图层'], colors: [{ from: '#81182B', to: '#225588' }] },
  ];
  const one = await service.planGraphicPalette(c.project, { ...target, ...steps[0]! }, read);
  const two = await service.planGraphicPalette(one.project, { ...target, ...steps[1]! }, read);
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(two.project)));
  const layer = (p: Project, id: string) => p.shots[0]!.layers.find(l => l.id === id)!;
  const fill = (p: Project, id: string) => resolveInstanceDrawings(layer(p, id).flaGraphicInstanceShapeOverrides)!['0']![JSON.stringify(SOURCE_RECT_PATH)]!.regions[0]!.fill.color;
  const recipeSteps = layer(saved, a.layerId).flaGraphicPaletteSteps!;
  const replay = await service.planGraphicPalette(saved, { ...target, layerId: b.layerId, recipeSteps }, read);
  expect(replay.value.chain?.status).toBe('ready');
  expect(replay.value.chain?.steps.map(row => row.status)).toEqual(['ready', 'ready']);
  expect(fill(replay.project, b.layerId)).toBe('#225588');
  expect(replay.project.animations).toEqual(saved.animations);
  expect(layer(replay.project, a.layerId)).toEqual(layer(saved, a.layerId));
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(replay.project)));
  const again = await service.planGraphicPalette(reopened, { ...target, layerId: b.layerId, recipeSteps }, read);
  expect(again.project).toBe(reopened);
  expect(again.value.chain?.status).toBe('already-recorded');
  const adjusted = [recipeSteps[0]!, { ...recipeSteps[1]!, colors: [{ from: '#81182B', to: '#113355' }] }];
  const blocked = await service.planGraphicPalette(reopened, { ...target, layerId: b.layerId, recipeSteps: adjusted }, read);
  expect(blocked.project).toBe(reopened);
  expect(blocked.value.chain?.status).toBe('blocked');
  const missing = await service.planGraphicPalette(reopened, { ...target, layerId: c.layerId, recipeSteps: [
    recipeSteps[0]!, { ...recipeSteps[1]!, layerNames: ['不存在的部件'] },
  ] }, read);
  expect(missing.project).toBe(reopened);
  expect(missing.value.chain?.steps[1]).toMatchObject({ status: 'blocked', missingLayers: ['不存在的部件'] });
  const revised = await service.planGraphicPalette(reopened, { ...target, layerId: c.layerId, recipeSteps: adjusted }, read);
  expect(fill(revised.project, c.layerId)).toBe('#113355');
  expect(fill(revised.project, b.layerId)).toBe('#225588');
  expect(revised.project.animations).toEqual(saved.animations);
});

it('includes native visibility steps in the same chain and refuses unrecorded instance edits', async () => {
  const { project, shotId, definitionId: animationId } = buildSourceGraphicFixture();
  const a = placeGraphicLayer(project, shotId, animationId), b = placeGraphicLayer(a.project, shotId, animationId);
  const service = new LayerService(), read = async () => undefined;
  const target = { shotId, animationId, layerId: b.layerId };
  const recipeSteps = [
    { colors: [{ from: '#CC5533', to: '#81182B', tolerance: 9 }] },
    { colors: [], visibility: [{ name: '来源图层', visible: false }] },
  ];
  const result = await service.planGraphicPalette(b.project, { ...target, recipeSteps }, read);
  const find = (p: Project, id: string) => p.shots[0]!.layers.find(l => l.id === id)!;
  expect(result.value.chain?.status).toBe('ready');
  expect(find(result.project, b.layerId).flaGraphicHiddenLayers).toEqual(['来源图层']);
  expect(find(result.project, a.layerId)).toEqual(find(b.project, a.layerId));
  expect((await service.planGraphicPalette(result.project, { ...target, recipeSteps }, read)).project).toBe(result.project);
  const manuallyEdited = { ...b.project, shots: b.project.shots.map(shot => shot.id === shotId ? { ...shot,
    layers: shot.layers.map(row => row.id === b.layerId ? { ...row, flaGraphicHiddenLayers: ['来源图层'] } : row) } : shot) };
  const denied = await service.planGraphicPalette(manuallyEdited, { ...target, recipeSteps }, read);
  expect(denied.value.chain?.status).toBe('blocked');
  expect(denied.project).toBe(manuallyEdited);
});

it('does not call a near-color rule compatible when the exact protected color owns every matching region', async () => {
  const { project, shotId, definitionId: animationId } = buildSourceGraphicFixture();
  const a = placeGraphicLayer(project, shotId, animationId);
  const service = new LayerService(), target = { shotId, animationId, layerId: a.layerId }, read = async () => undefined;
  const near = { from: '#CC5534', to: '#115599', tolerance: 9 };
  const unrelated = { from: '#33AA66', to: '#225588' };
  const protectedRed = { from: '#CC5533', to: '#CC5533' };
  const refused = await service.planGraphicPalette(a.project, { ...target,
    recipeSteps: [{ colors: [near, protectedRed, unrelated] }] }, read);
  expect(refused.value.chain?.status).toBe('blocked');
  expect(refused.value.chain?.steps[0]).toMatchObject({ missingColors: [near.from] });
  expect(refused.project).toBe(a.project);
  const actual = await service.planGraphicPalette(a.project, { ...target,
    recipeSteps: [{ colors: [near, { ...unrelated, to: unrelated.from }] }] }, read);
  expect(actual.value.chain?.status).toBe('ready');
  expect(actual.project).not.toBe(a.project);
});
