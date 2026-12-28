import { expect, it, vi } from 'vitest';
import { LayerService, ProjectSchema, type Project, evaluateFlaGraphicVisual } from '../../src/domain';
import { resolveInstanceDrawings } from '../../src/domain/fla-shape-vector';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { runDesktopGraphicPalette } from '../../src/renderer/shell/graphicPaletteSource';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { buildSourceGraphicMultiFrameFixture, SECOND_FRAME_ASSET_ID } from '../helpers/nativeGraphicExposureFixtures';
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

it('stows a named prop on this instance only and reuses the source when it is shown again', async () => {
  const { project, target, other, layer } = fixture();
  const read = async () => svg;
  const service = new LayerService();
  const input = { ...target, colors: [], visibility: [{ name: '来源图层', visible: false }, { name: '旧剑', visible: false }] };
  const result = await service.planGraphicPalette(project, input, read);
  expect(result.value).toMatchObject({ changedFrames: 2, changedRegions: 0, hiddenLayers: ['来源图层'], missingLayers: ['旧剑'] });
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)));
  const animation = saved.animations[0]!;
  if (!('kind' in animation) || animation.kind !== 'fla-graphic') throw Error('No graphic');
  const show = (p: Project, id: string, frameOrdinal: number) => evaluateFlaGraphicVisual({
    mode: 'instance', definition: animation, frameOrdinal, hiddenLayers: layer(p, id).flaGraphicHiddenLayers,
  })!.layers!.map(l => l.name);
  for (const ordinal of [0, 1]) {
    expect(show(saved, other, ordinal)).toContain('来源图层');
    expect(show(saved, target.layerId, ordinal)).not.toContain('来源图层');
    expect(show(saved, other, ordinal)).toContain('来源图层');
  }
  expect(layer(saved).flaGraphicInstanceShapeOverrides).toBeUndefined();
  expect(layer(saved).flaGraphicPaletteSteps?.[0]?.visibility).toEqual([{ name: '来源图层', visible: false }]);
  expect((await service.planGraphicPalette(saved, input, read)).project).toBe(saved);
  const restored = await service.planGraphicPalette(saved, { ...target, visibility: [{ name: '来源图层', visible: true }] }, read);
  expect(layer(restored.project).flaGraphicHiddenLayers).toBeUndefined();
  expect(show(restored.project, target.layerId, 0)).toContain('来源图层');
  expect(restored.project.animations).toEqual(saved.animations);
});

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

it('keeps complex ornaments intact when their drawing cannot fit a saved palette edit', async () => {
  const { project, target, layer } = fixture();
  const paths = Array.from({ length: 513 }, (_, i) =>
    '<path d="M' + i + ' 0 l.5 0 l0 1 l-.5 0 Z" fill="#33aa66"/>');
  const read = vi.fn(async () => '<svg viewBox="0 0 513 1">' + paths.join('') + '</svg>');
  const service = new LayerService();
  const input = { ...target, colors: [{ from: '#33AA66', to: '#83152A' }] };
  const result = await service.planGraphicPalette(project, input, read);
  expect(result.value).toMatchObject({ changedFrames: 1, changedRegions: 1, skippedShapes: 2 });
  expect(result.value.colors).toContainEqual({ color: '#33AA66', occurrences: 1, replacement: '#83152A' });
  expect(read).toHaveBeenCalledTimes(1);
  const saved = ProjectSchema.parse(result.project);
  const overrides = layer(saved).flaGraphicInstanceShapeOverrides!;
  expect(overrides['0']![JSON.stringify(SOURCE_RECT_PATH)]).toBeUndefined();
  expect(overrides['1']).toBeUndefined();
  expect(saved.animations).toEqual(project.animations);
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
  if (!('kind' in animation) || animation.kind !== 'fla-graphic' || !animation.structure) throw Error('No graphic');
  animation.structure.frames[1]!.layers[0]!.name = '发带';
  const read = vi.fn(async () => svg);
  const result = await new LayerService().planGraphicPalette(project, { ...target,
    layerNames: ['来源图层'], colors: [{ from: '#e03c3c', to: '#000000' }, { from: '#000000', to: '#e03c3c' }] }, read);
  expect(result.value).toMatchObject({ changedFrames: 1, changedRegions: 2, layerNames: ['来源图层', '发带'] });
  const changed = layer(result.project).flaGraphicInstanceShapeOverrides!;
  expect(changed['1']).toBeUndefined();
  expect(changed['0']![JSON.stringify(SOURCE_RECT_PATH)]!.regions.map(r => r.fill.color)).toEqual(['#000000', '#E03C3C']);
});

it('reads only verified project art, previews without history, and commits the whole palette as one undoable edit', async () => {
  const { project, target, layer } = fixture();
  const root = 'D:/test/palette.pandastage';
  const asset = project.assets.find(a => a.mimeType === 'image/svg+xml')!;
  const bytes = new TextEncoder().encode(svg);
  const reply = { ok: true, status: 'ready', assetId: asset.id, mimeType: asset.mimeType, bytes,
    byteLength: bytes.length, width: 100, height: 100 } as const;
  const readCanvasImage = vi.fn().mockResolvedValue(reply);
  editor.open(root, project);
  try {
    const before = editor.getSnapshot()!;
    const sessionId = crypto.randomUUID();
    const session = { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId()! };
    let expectedRevision = before.revision;
    const run = (name: string, canCommit = true) => {
      const req = DesktopAutomationRendererRequestSchema.parse({
        requestId: crypto.randomUUID(), sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000,
        command: { name, session, expectedRevision, ...target, colors },
      });
      if (req.command.name !== 'graphic.palette.plan' && req.command.name !== 'graphic.palette.apply') throw Error('Bad command');
      return runDesktopGraphicPalette(req, req.command, { readCanvasImage }, () => canCommit);
    };
    expect(await run('graphic.palette.plan')).toMatchObject({ ok: true,
      data: { revision: before.revision, changed: false, changedFrames: 2, changedRegions: 2, recipes: [] } });
    expect(readCanvasImage).toHaveBeenCalledWith({ projectRoot: root, assetId: asset.id, sha256: asset.sha256 });
    expect(await run('graphic.palette.apply', false)).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    expect(await run('graphic.palette.apply')).toMatchObject({ ok: true, data: { changed: true, changedFrames: 2, recipes: [{ colors }] } });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(await run('graphic.palette.apply')).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(layer(editor.getSnapshot()!.project).flaGraphicInstanceShapeOverrides).toBeDefined();
    expect(editor.undo()).toBe(true);
    expect(layer(editor.getSnapshot()!.project)).toEqual(layer(before.project));
    expect(editor.redo()).toBe(true);
    expect(layer(editor.getSnapshot()!.project).flaGraphicInstanceShapeOverrides).toBeDefined();

    expect(editor.undo()).toBe(true);
    expectedRevision = editor.getSnapshot()!.revision;
    readCanvasImage.mockResolvedValueOnce({ ...reply, assetId: crypto.randomUUID() });
    expect(await run('graphic.palette.apply')).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    readCanvasImage.mockImplementationOnce(async () => {
      editor.editProject(p => ({ ...p, name: '保留这一笔' }));
      return reply;
    });
    expectedRevision = editor.getSnapshot()!.revision;
    expect(await run('graphic.palette.apply')).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editor.getSnapshot()!.project.name).toBe('保留这一笔');
    editor.open(root, project);
    expect(await run('graphic.palette.apply')).toMatchObject({ ok: false, code: 'STALE_SESSION' });
  } finally { editor.clear(); }
});

it('stores identical drawings once, and detaches only the frame edited after reopening', async () => {
  const { project, target, layer } = fixture();
  const animation = project.animations[0]!;
  if (!('kind' in animation) || !animation.structure) throw Error('No graphic');
  const frames = animation.structure.frames;
  const rect = frames[0]!.layers[0]!.nodes.find(n => n.id === SOURCE_RECT_PATH[0])!;
  frames[1]!.layers[0]!.nodes = [{ ...rect, drawOrder: 0, id: 'frame-1-shape' }];
  const service = new LayerService();
  const result = await service.planGraphicPalette(project, { ...target, colors }, async () => svg);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)));
  const saved = layer(reopened).flaGraphicInstanceShapeOverrides!;
  expect(Object.values(saved).flatMap(f => Object.values(f))).toHaveLength(1);
  const resolved = resolveInstanceDrawings(saved)!;
  const key = JSON.stringify(SOURCE_RECT_PATH), otherKey = '["frame-1-shape"]';
  expect(resolved['1']![otherKey]).toEqual(resolved['0']![key]);
  const updated = service.updateFlaGraphicShapeRegionFillColor(reopened, { ...target,
    nodePath: SOURCE_RECT_PATH, frameOrdinal: 0, mode: 'instance',
    regionRef: resolved['0']![key]!.regions[0]!.regionRef, color: '#FFDDAA' });
  const next = resolveInstanceDrawings(layer(updated).flaGraphicInstanceShapeOverrides)!;
  expect(next['0']![key]!.regions[0]!.fill.color).toBe('#FFDDAA');
  expect(next['1']![otherKey]!.regions[0]!.fill.color).toBe('#83152A');
  expect(resolveInstanceDrawings(saved)!['0']![key]!.regions[0]!.fill.color).toBe('#83152A');
});

it('overlaps independent SVG reads without reading an already edited shape or a protected part', async () => {
  const { project, target } = fixture();
  const anim = project.animations[0]!;
  if (!('kind' in anim) || !anim.structure) throw Error('No graphic');
  const frame = anim.structure.frames[0]!;
  const rect = frame.layers[0]!.nodes[1]!;
  if (rect.type !== 'opaque') throw Error('No shape');
  frame.layers[0]!.nodes.push({ ...rect, drawOrder: frame.layers[0]!.nodes.length, id: 'hat',
    sourceAddress: 'graphic:source/hat', fallbackAssetId: SECOND_FRAME_ASSET_ID });
  let active = 0, peak = 0;
  const read = vi.fn(async () => {
    peak = Math.max(++active, peak);
    await Promise.resolve();
    active--;
    return svg;
  });
  const service = new LayerService(), cache = new Map();
  const result = await service.planGraphicPalette(project, { ...target, colors }, read, cache);
  expect(peak).toBe(2);
  expect(read).toHaveBeenCalledTimes(2);
  expect(result.value.changedRegions).toBe(3);
  await service.planGraphicPalette(project, target, read, cache);
  expect(read).toHaveBeenCalledTimes(2);
});

it('decomposes one SVG just once across separate source addresses while preserving each region’s provenance', async () => {
  const { project, target, layer } = fixture();
  const animation = project.animations[0]!;
  if (!('kind' in animation) || !animation.structure) throw Error('No graphic');
  const second = animation.structure.frames[1]!.layers[0]!.nodes[0]!;
  if (second.type !== 'opaque') throw Error('No shape');
  second.fallbackViewBox = { x: 0, y: 0, width: 80, height: 60 };
  const cache = new Map();
  const saved = await new LayerService().planGraphicPalette(project, { ...target, colors }, async () => svg, cache);
  expect(cache.size).toBe(1);
  const resolved = resolveInstanceDrawings(layer(saved.project).flaGraphicInstanceShapeOverrides)!;
  expect(resolved['0']![JSON.stringify(SOURCE_RECT_PATH)]!.regions.map(r => r.sourceShapeRef))
    .toEqual(['fla-shape-rect', 'fla-shape-rect']);
  expect(resolved['1']!['["frame-1-shape"]']!.regions.map(r => r.sourceShapeRef))
    .toEqual(['fla-shape-frame-1', 'fla-shape-frame-1']);
});

it('runs the same ordered replay through the formal Agent command without stacking or partial writes', async () => {
  const { project, target, layer } = fixture();
  const asset = project.assets.find(a => a.mimeType === 'image/svg+xml')!;
  const bytes = new TextEncoder().encode(svg);
  const readCanvasImage = vi.fn().mockResolvedValue({ ok: true, status: 'ready', assetId: asset.id,
    mimeType: asset.mimeType, bytes, byteLength: bytes.length, width: 100, height: 100 });
  editor.open('D:/test/chain.pandastage', project);
  try {
    const sessionId = crypto.randomUUID();
    const session = { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId()! };
    const steps = [{ colors }, { colors: [{ from: '#83152A', to: '#391522' }] }];
    const run = (name: string, recipeSteps = steps) => {
      const req = DesktopAutomationRendererRequestSchema.parse({ requestId: crypto.randomUUID(), sessionId, appVersion: '0.1.0',
        deadlineMs: Date.now() + 5000, command: { name, session, expectedRevision: editor.getSnapshot()!.revision, ...target, recipeSteps } });
      if (req.command.name !== 'graphic.palette.plan' && req.command.name !== 'graphic.palette.apply') throw Error('Bad command');
      return runDesktopGraphicPalette(req, req.command, { readCanvasImage }, () => true);
    };
    const before = editor.getSnapshot()!;
    const missing = [steps[0]!, { colors: [{ from: '#112233', to: '#445566' }] }];
    expect(await run('graphic.palette.apply', missing)).toMatchObject({ ok: true,
      data: { changed: false, changedFrames: 0, chain: { status: 'blocked', steps: [{ status: 'ready' }, { status: 'blocked', missingColors: ['#112233'] }] } } });
    expect(editor.getSnapshot()).toBe(before);
    expect(await run('graphic.palette.plan')).toMatchObject({ ok: true, data: { changed: false, chain: { status: 'ready' } } });
    expect(await run('graphic.palette.apply')).toMatchObject({ ok: true, data: { changed: true, chain: { status: 'ready' }, recipes: steps } });
    const finished = editor.getSnapshot()!;
    expect(layer(finished.project).flaGraphicPaletteSteps).toEqual(steps);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(await run('graphic.palette.apply')).toMatchObject({ ok: true, data: { changed: false, chain: { status: 'already-recorded' } } });
    expect(editor.getSnapshot()).toBe(finished);
    expect(editor.undo()).toBe(true);
    expect(layer(editor.getSnapshot()!.project)).toEqual(layer(before.project));
  } finally { editor.clear(); }
});
