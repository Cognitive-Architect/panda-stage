import { expect, it, vi } from 'vitest';
import { LayerService, ProjectSchema, type Project } from '../../src/domain';
import { buildSourceGraphicMultiFrameFixture } from '../helpers/nativeGraphicExposureFixtures';
import { placeGraphicLayer, SOURCE_RECT_PATH } from '../helpers/nativeGraphicProject';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
  '<path d="M1 1 L52 1 L52 52 L1 52 Z" fill="#e03c3c" fill-opacity=".75"/>' +
  '<path d="M60 1 L98 1 L98 32 L60 32 Z" fill="#000000"/></svg>';
const colors = [{ from: '#E03C3C', to: '#83152A' }];

function fixture() {
  const { project, definition } = buildSourceGraphicMultiFrameFixture();
  const shotId = project.shots[0]!.id, animationId = definition.id;
  // The circle already has an authored green override. The rectangle and the
  // second frame intentionally read the same source SVG.
  delete definition.flaGraphicSharedShapeOverrides!['0']![JSON.stringify(SOURCE_RECT_PATH)];
  const first = placeGraphicLayer({ ...project, animations: [definition] }, shotId, animationId);
  const second = placeGraphicLayer(first.project, shotId, animationId);
  const layer = (p: Project, id = first.layerId) => p.shots[0]!.layers.find(l => l.id === id)!;
  return { project: second.project, other: second.layerId, layer, target: { shotId, layerId: first.layerId, animationId } };
}

it('maps the selected palette once across the authored frames of one instance, keeping alpha, siblings and shared data', async () => {
  const { project, target, other, layer } = fixture();
  const service = new LayerService();
  const read = vi.fn(async () => svg);
  const preview = await service.planGraphicPalette(project, target, read);
  expect(preview.project).toBe(project);
  expect(preview.value.colors).toContainEqual(expect.objectContaining({ color: '#E03C3C' }));
  expect(layer(project).flaGraphicInstanceShapeOverrides).toBeUndefined();
  expect(preview.value.colors).toContainEqual({ color: '#33AA66', occurrences: 1 });
  read.mockClear();
  const recolored = await service.planGraphicPalette(project, { ...target, colors, layerNames: ['来源图层'] }, read);
  expect(recolored.value.changedFrames).toBe(2);
  expect(read).toHaveBeenCalledTimes(1);
  expect(recolored.project.animations).toEqual(project.animations);
  expect(layer(recolored.project, other)).toEqual(layer(project, other));
  const overrides = layer(recolored.project).flaGraphicInstanceShapeOverrides!;
  expect(Object.keys(overrides)).toEqual(['0', '1']);
  for (const shape of Object.values(overrides).flatMap(frame => Object.values(frame))) {
    expect(shape.regions.map(r => r.fill.color?.toUpperCase())).toEqual(['#83152A', '#000000']);
    expect(shape.regions[0]?.fill.opacity).toBe(.75);
  }
  expect(layer(project).flaGraphicInstanceShapeOverrides).toBeUndefined();
  expect(ProjectSchema.safeParse(recolored.project).success).toBe(true);
  const same = await service.planGraphicPalette(recolored.project, { ...target, colors }, read);
  expect(same.project).toBe(recolored.project);
  const again = await service.planGraphicPalette(recolored.project, { ...target, colors: [{ from: '#83152A', to: '#391522' }] }, read);
  expect(again.value.changedFrames).toBe(2);
});

it('does not touch protected layers, unknown colors or unavailable drawings', async () => {
  const { project, target, layer } = fixture();
  const service = new LayerService();
  const read = vi.fn(async () => svg);
  const outside = await service.planGraphicPalette(project, { ...target, colors, layerNames: ['衣服'] }, read);
  expect(outside.project).toBe(project);
  expect(read).not.toHaveBeenCalled();
  const missing = await service.planGraphicPalette(project, { ...target, colors }, async () => undefined);
  expect(missing.project).toBe(project);
  expect(missing.value.skippedShapes).toBeGreaterThan(0);
  const locked = structuredClone(project);
  layer(locked).locked = true;
  await expect(service.planGraphicPalette(locked, { ...target, colors }, read)).rejects.toThrow(/锁定/u);
  await expect(service.planGraphicPalette(project, { ...target, animationId: crypto.randomUUID(), colors }, read)).rejects.toThrow();
});

it('uses the original palette for every swap and leaves the same red on protected parts alone', async () => {
  const { project, target, layer } = fixture();
  const animation = project.animations[0]!;
  if (animation.kind !== 'fla-graphic' || !animation.structure) throw Error('No graphic');
  animation.structure.frames[1]!.layers[0]!.name = '发带';
  const read = vi.fn(async () => svg);
  const result = await new LayerService().planGraphicPalette(project, { ...target,
    layerNames: ['来源图层'], colors: [{ from: '#e03c3c', to: '#000000' }, { from: '#000000', to: '#e03c3c' }] }, read);
  expect(result.value).toMatchObject({ changedFrames: 1, changedRegions: 2, layerNames: ['来源图层', '发带'] });
  const changed = layer(result.project).flaGraphicInstanceShapeOverrides!;
  expect(changed['1']).toBeUndefined();
  expect(changed['0']![JSON.stringify(SOURCE_RECT_PATH)]!.regions.map(r => r.fill.color)).toEqual(['#000000', '#E03C3C']);
});
