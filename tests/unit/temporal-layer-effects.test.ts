import { buildDirectFrameSignature } from '../../src/renderer/stage/direct-painter/frameSignature';
import { canDirectPaintModel, buildLocalEffectsCacheKey } from '../../src/renderer/stage/direct-painter/canDirectPaint';
import { DirectStagePainter } from '../../src/renderer/stage/direct-painter/DirectStagePainter';
import { expect, it, vi } from 'vitest';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { resolveLayerVisualParts } from '../../src/domain/selectors/visualParts';
import { ProjectSchema, type Project } from '../../src/domain/models/project';
import { orderedEffectDefaults } from '../../src/domain/models/layerEffectStack';
import { editLayerEffectStack } from '../../src/domain/services/LayerEffectStackService';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { buildProject, IDS } from './domain/testProject';

const movement = 'bd100000-0001-4000-8000-000000000001';
function movingProject() {
  const raw = buildProject();
  const shot = raw.shots[0]!;
  const moving = ProjectSchema.parse({ ...raw, shots: [{ ...shot,
    timelineEvents: [{ id: movement, type: 'move', layerId: IDS.layerChar, startMs: 0, endMs: 1800,
      from: { x: 500, y: 480 }, to: { x: 1040, y: 480 }, easing: 'linear' }],
  }] });
  const withGlow = editLayerEffectStack(moving, shot.id, [IDS.layerChar], { kind: 'add', settings: orderedEffectDefaults.glow });
  return editLayerEffectStack(withGlow, shot.id, [IDS.layerChar], { kind: 'add', settings: {
    kind: 'afterimage', count: 3, offsetMs: 200, intervalMs: 200, strength: 0.8, decay: 0.5, tint: true, color: '#11bbff',
  } });
}
function model(project: Project, time: number, formal = false) {
  const shot = project.shots[0]!;
  const evaluated = formal ? evaluateExportShotAtTime(project, shot, time) : evaluateShotAtTime(shot, time, project);
  const urls = Object.fromEntries(project.assets.map(asset => [asset.id, asset.relativePath]));
  return buildStageRenderModel(project, evaluated, urls).layers.find(layer => layer.id === IDS.layerChar)!;
}

it('re-samples the exact earlier pose on a direct seek, backward playback and reopen without recursively sampling itself', () => {
  const project = movingProject();
  expect(model(project, 0).historyGroups).toBeUndefined();
  expect(model(project, 100).historyGroups).toBeUndefined();
  const history = model(project, 1000).historyGroups!;
  expect(history.map(group => group.sample.sourceMs)).toEqual([400, 600, 800]);
  expect(history.map(group => group.sample.opacity)).toEqual([0.2, 0.4, 0.8]);
  expect(history.map(group => group.sample.matrix.tx * model(project, 1000).render.scaleX)).toEqual([-180, -120, -60]);
  expect(history.every(group => !group.sample.visual.history && group.sample.prefix.every(row => row.settings.kind !== 'afterimage'))).toBe(true);
  for (const time of [200, 350, 510, 1500, 1100, 2000]) model(project, time);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
  expect(model(reopened, 1000, true).historyGroups).toEqual(history);
});

it('orders the history source prefix, updates old edits and leaves existing editable image copies untouched', () => {
  const original = movingProject();
  const shot = original.shots[0]!;
  const [glow, trail] = shot.layers.find(row => row.id === IDS.layerChar)!.effectStack!;
  expect(model(original, 1000).historyGroups?.[0]?.sample.prefix.map(row => row.settings.kind)).toEqual(['glow', 'silhouette']);
  const reordered = editLayerEffectStack(original, shot.id, [IDS.layerChar], { kind: 'order', effectIds: [trail!.id, glow!.id] });
  expect(model(reordered, 1000).historyGroups?.[0]?.sample.prefix.map(row => row.settings.kind)).toEqual(['silhouette']);
  const oldPose = model(original, 1000).historyGroups?.[0]?.sample.matrix.tx;
  const modified = ProjectSchema.parse({ ...original, shots: [{ ...shot, timelineEvents: shot.timelineEvents.map(row =>
    row.id === movement && row.type === 'move' ? { ...row, from: { ...row.from, x: 440 } } : row) }] });
  expect(model(modified, 1000, true).historyGroups?.[0]?.sample.matrix.tx).not.toBe(oldPose);
  const stopped = editLayerEffectStack(modified, shot.id, [IDS.layerChar], { kind: 'enable', effectIds: [trail!.id], enabled: false });
  expect(stopped.shots[0]?.layers).toHaveLength(shot.layers.length);
  const evaluated = evaluateShotAtTime(stopped.shots[0]!, 1000, stopped).layers.find(row => row.id === IDS.layerChar)!;
  expect(resolveLayerVisualParts(stopped, stopped.shots[0]!, evaluated, 1000).history).toBeUndefined();
});

it('keeps history in deterministic source time inside a genuinely reversed composition instance', async () => {
  const { sealComposition, saveCompositionContent, setCompositionTiming } = await import('../../src/domain/services/CompositionService');
  const source = movingProject();
  const shot = source.shots[0]!;
  const stack = shot.layers.find(row => row.id === IDS.layerChar)?.effectStack;
  const plain = ProjectSchema.parse({ ...source, shots: [{ ...shot, layers: shot.layers.map(row => ({
    ...row, effectStack: undefined,
  })) }] });
  const composed = sealComposition(plain, IDS.shot, { name: 'Moving actor', layerIds: [IDS.layerChar] });
  const content = { ...composed.definition.content, layers: composed.definition.content.layers.map(row => ({ ...row, effectStack: stack })) };
  const edited = saveCompositionContent(composed.project, composed.definition.id, content);
  const reversed = setCompositionTiming(edited, IDS.shot, composed.instance.id, { firstFrame: 0, endFrameExclusive: 48,
    startMs: 0, reverse: true, rate: 1, loop: false, endBehavior: 'release' });
  const original = reversed.shots[0]!;
  const urls = Object.fromEntries(reversed.assets.map(asset => [asset.id, asset.relativePath]));
  const at = (time: number, formal: boolean) => {
    const row = buildStageRenderModel(reversed, formal
      ? evaluateExportShotAtTime(reversed, original, time) : evaluateShotAtTime(original, time, reversed), urls)
      .layers.find(layer => layer.id === composed.instance.id);
    return [...row?.historyGroups ?? [], ...row?.parts.flatMap(part => part.nestedGroup?.histories ?? []) ?? []].map(group => group.sample.sourceMs);
  };
  const first = at(250, false);
  expect(first).toHaveLength(3);
  expect(at(500, true)?.[0]).toBeLessThan(first![0]!);
  expect(at(250, true)).toEqual(first);
});

it('invalidates both direct caches when only a prior pose changes', () => {
  const project = movingProject(), shot = project.shots[0]!;
  const frame = buildStageRenderModel(project, evaluateExportShotAtTime(project, shot, 1000),
    Object.fromEntries(project.assets.map(asset => [asset.id, asset.relativePath])));
  const owner = frame.layers.find(layer => layer.id === IDS.layerChar)!;
  const current = { ...frame, layers: [owner] };
  expect(canDirectPaintModel(current)).toEqual({ supported: true });
  const edited = { ...owner, historyGroups: owner.historyGroups!.map(({ sample, ...group }, index) =>
    ({ ...group, sample: index ? sample : { ...sample, matrix: { ...sample.matrix, tx: sample.matrix.tx + 1 } } })) };
  expect(buildDirectFrameSignature(current, null, [])).not.toEqual(
    buildDirectFrameSignature({ ...frame, layers: [edited] }, null, []));
  expect(buildLocalEffectsCacheKey(owner, null)).not.toEqual(buildLocalEffectsCacheKey(edited, null));
  expect(canDirectPaintModel(current, { hasOcclusionSplits: true }).supported).toBe(false);

  const matrix = vi.fn(), noop = () => {};
  class Surface {
    constructor(public width: number, public height: number) {}
    context = { canvas: this, transform: matrix, getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
      save: noop, restore: noop, setTransform: noop, clearRect: noop, translate: noop, rotate: noop,
      scale: noop, fillRect: noop, putImageData: noop, drawImage: noop,
      getImageData: () => ({ width: this.width, height: this.height, data: new Uint8ClampedArray(4) }) };
    getContext() { return this.context; }
  }
  vi.stubGlobal('OffscreenCanvas', Surface);
  try {
    const painter = new DirectStagePainter();
    for (const part of owner.parts) painter.setAssetBitmap(part.asset.id, {} as ImageBitmap);
    const target = new OffscreenCanvas(frame.width, frame.height);
    for (const layer of [owner, edited]) {
      matrix.mockClear();
      painter.paintFrame(target, { ...frame, layers: [layer] });
      for (const { sample: { matrix: { a, b, c, d, tx, ty } } } of layer.historyGroups!)
        expect(matrix).toHaveBeenCalledWith(a, b, c, d, tx, ty);
    }
  } finally { vi.unstubAllGlobals(); }
});
