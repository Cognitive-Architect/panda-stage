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
