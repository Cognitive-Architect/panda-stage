import { buildProject, IDS } from './domain/testProject';
import { ProjectSchema, evaluateShotAtTime } from '../../src/domain';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { iterateScopedExportFrames } from '../../src/shared/export-types';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { addCompositionInstance, createBlankComposition, saveCompositionContent, setCompositionTiming } from '../../src/domain/services/CompositionService';
import { observeCompositionPath, locateCompositionSourceFrame } from '../../src/domain/services/CompositionPathService';
import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { exportFrameTimeMs, frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { parentTimeForCompositionSample, sampleCompositionSource } from '../../src/domain/composition-source-time';
import type { CompositionPlayback } from '../../src/domain/models/compositionPlayback';

const firstPass: CompositionPlayback = { startMs: 0, firstFrame: 24, endFrameExclusive: 72,
  rate: 2, reverse: false, loop: true, passes: 2, endBehavior: 'hold' };

it('samples the 24–72 exclusive window at 2x and restarts exactly once at a loop seam', () => {
  expect([0, 250, 1000].map(time => sampleCompositionSource(4000, 24, time, firstPass)?.frameIndex)).toEqual([24, 36, 24]);
  expect(sampleCompositionSource(4000, 24, 0, { ...firstPass, reverse: true })?.frameIndex).toBe(71);
  expect(sampleCompositionSource(4000, 24, 1000, firstPass)?.pass).toBe(1);
  expect(sampleCompositionSource(4000, 24, 2000, firstPass)).toMatchObject({ frameIndex: 71, pass: 1, holding: true });
  expect(sampleCompositionSource(4000, 24, 2000, { ...firstPass, endBehavior: 'release' })).toBeUndefined();
  expect(parentTimeForCompositionSample(4000, 24, 1500, 1, firstPass)).toBe(1250);
  expect(parentTimeForCompositionSample(4000, 24, 1500, 2, firstPass)).toBeUndefined();
});

it('samples every frame once across a reversed window on the exact frame grid', () => {
  const timing = { ...firstPass, firstFrame: 0, endFrameExclusive: 24, rate: 1, reverse: true, loop: false, passes: undefined };
  const frames = Array.from({ length: 24 }, (_, frame) => sampleCompositionSource(1000, 24, frame * 1000 / 24, timing)?.frameIndex);
  expect(frames).toEqual(Array.from({ length: 24 }, (_, frame) => 23 - frame));
});

it('normalizes outer authoring and export frames relative to a framed instance start, not intermediate clocks', () => {
  const start = frameTimeMs(1, 24);
  const timing = { ...firstPass, startMs: start, firstFrame: 0, endFrameExclusive: 24, rate: 1, loop: false, passes: undefined };
  const authored = frameTimeMs(3, 24);
  const delivered = exportFrameTimeMs(3, 24);
  for (const time of [authored, delivered]) {
    expect(sampleCompositionSource(1000, 24, time, timing, 'frame-sample')?.frameIndex).toBe(2);
  }
  expect(sampleCompositionSource(1000, 24, authored, timing, 'continuous')?.sourceTimeMs).toBe(83);
});

it('does not round a nested source between two reversals', () => {
  const reverse = { ...firstPass, firstFrame: 0, endFrameExclusive: 96, rate: 1, reverse: true, loop: false, passes: undefined };
  const outer = sampleCompositionSource(4000, 24, 613.33, reverse)!;
  const inner = sampleCompositionSource(4000, 24, outer.sourceTimeMs, reverse)!;
  expect(inner.sourceTimeMs).toBeCloseTo(613.33, 7);
  expect(inner.frameIndex).toBe(14);
});

it('follows the concrete nested instance path, exposes distinct concurrent frames, and refuses a stale slot', () => {
  const root = buildProject();
  const first = createBlankComposition(root, { name: 'Source stage', durationMs: 4000 });
  const prop = { ...root.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!, id: randomUUID() };
  const populated = saveCompositionContent(first.project, first.definition.id, { ...first.definition.content, layers: [prop],
    timelineEvents: [{ id: randomUUID(), layerId: prop.id, type: 'move', startMs: 0, endMs: 4000, easing: 'linear',
      from: { x: 100, y: 200 }, to: { x: 500, y: 200 } }],
  });
  const normal = addCompositionInstance(populated, IDS.shot, first.definition.id);
  const reversed = addCompositionInstance(normal.project, IDS.shot, first.definition.id);
  const firstClock = setCompositionTiming(reversed.project, IDS.shot, normal.layer.id, firstPass);
  const both = setCompositionTiming(firstClock, IDS.shot, reversed.layer.id, { ...firstPass, reverse: true });
  expect(observeCompositionPath(both, IDS.shot, 0, [normal.layer.id]).samples[0]?.frameIndex).toBe(24);
  expect(observeCompositionPath(both, IDS.shot, 0, [reversed.layer.id]).samples[0]?.frameIndex).toBe(71);
  const stage = buildStageRenderModel(both, evaluateShotAtTime(both.shots[0]!, 0, both),
    Object.fromEntries(both.assets.map(asset => [asset.id, asset.relativePath])));
  const normalX = stage.layers.find(layer => layer.id === normal.layer.id)?.parts[0]?.render.x;
  const reverseX = stage.layers.find(layer => layer.id === reversed.layer.id)?.parts[0]?.render.x;
  expect(reverseX! - normalX!).toBeCloseTo(195.8, 3);
  const second = createBlankComposition(both, { name: 'Nested stage', durationMs: 4000 });
  const inside = addCompositionInstance(second.project, second.definition.content.id, first.definition.id);
  const reverse = { ...firstPass, firstFrame: 0, endFrameExclusive: 96, rate: 1, reverse: true, loop: false, passes: undefined };
  const configured = setCompositionTiming(inside.project, second.definition.content.id, inside.layer.id, reverse);
  const outside = addCompositionInstance(configured, IDS.shot, second.definition.id);
  const nested = setCompositionTiming(outside.project, IDS.shot, outside.layer.id, reverse);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(nested)));
  const path = [outside.layer.id, inside.layer.id];
  const result = observeCompositionPath(reopened, IDS.shot, 600, path);
  expect(result.samples.at(-1)).toMatchObject({ contentId: first.definition.content.id, frameIndex: 14, sourceTimeMs: 600 });
  expect(locateCompositionSourceFrame(reopened, IDS.shot, path, 14, [0, 0]).samples.at(-1)?.frameIndex).toBe(14);
  const original = JSON.stringify(reopened);
  expect(() => observeCompositionPath(reopened, IDS.shot, 600, [outside.layer.id, reversed.layer.id])).toThrow(/路径已失效/);
  expect(JSON.stringify(reopened)).toBe(original);
  expect(() => addCompositionInstance(reopened, first.definition.content.id, second.definition.id)).toThrow(/acyclic/);
});

it('locates a partially visible source frame at the end of a parent shot', () => {
  const base = buildProject();
  const root = { ...base, shots: base.shots.map(shot => ({ ...shot, durationMs: 1000 })) };
  const blank = createBlankComposition(root, { name: 'Only the first fraction', durationMs: 1000 });
  const placed = addCompositionInstance(blank.project, IDS.shot, blank.definition.id);
  const timed = setCompositionTiming(placed.project, IDS.shot, placed.layer.id, {
    startMs: 990, firstFrame: 0, endFrameExclusive: 24, rate: 1, reverse: false, loop: false, endBehavior: 'release',
  });
  const read = locateCompositionSourceFrame(timed, IDS.shot, [placed.layer.id], 0, [0]);
  expect(read.samples[0]).toMatchObject({ parentTimeMs: 995, frameIndex: 0, pass: 0, holding: false });
  expect(() => locateCompositionSourceFrame(timed, IDS.shot, [placed.layer.id], 1, [0])).toThrow(/没有出现/);
});

it.each([true, false])('uses the accumulated direction at every nested frame boundary (inner reverse %s)', innerReverse => {
  const root = buildProject();
  const leaf = createBlankComposition(root, { name: 'Frame signatures', durationMs: 1000 });
  const prop = { ...root.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!, id: randomUUID() };
  const painted = saveCompositionContent(leaf.project, leaf.definition.id, { ...leaf.definition.content, layers: [prop],
    timelineEvents: [{ id: randomUUID(), layerId: prop.id, type: 'move', startMs: 0, endMs: 1000,
      easing: 'linear', from: { x: 100, y: 200 }, to: { x: 700, y: 200 } }],
  });
  const wrapper = createBlankComposition(painted, { name: 'Direction holder', durationMs: 1000 });
  const inside = addCompositionInstance(wrapper.project, wrapper.definition.content.id, leaf.definition.id);
  const timing = { startMs: 0, firstFrame: 0, endFrameExclusive: 24, rate: 1, reverse: true,
    loop: false, endBehavior: 'release' as const };
  const armed = setCompositionTiming(inside.project, wrapper.definition.content.id, inside.layer.id, { ...timing, reverse: innerReverse });
  const outside = addCompositionInstance(armed, IDS.shot, wrapper.definition.id);
  const project = setCompositionTiming(outside.project, IDS.shot, outside.layer.id, timing);
  const decoded = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
  const shot = decoded.shots[0]!, path = [outside.layer.id, inside.layer.id];
  const pathFrames: (number | null | undefined)[] = [], renderedPositions: (number | undefined)[] = [];
  for (let i = 0; i < 24; i++) {
    const time = frameTimeMs(i, 24);
    pathFrames.push(observeCompositionPath(decoded, IDS.shot, time, path).samples.at(-1)?.frameIndex);
    const model = buildStageRenderModel(decoded, evaluateShotAtTime(shot, time, decoded),
      Object.fromEntries(decoded.assets.map(asset => [asset.id, asset.relativePath])));
    renderedPositions.push(model.layers.find(row => row.id === outside.layer.id)?.parts[0]?.render.x);
  }
  expect(pathFrames).toEqual(Array.from({ length: 24 }, (_, i) => innerReverse ? i : 23 - i));
  expect(new Set(renderedPositions).size).toBe(24);
  const direction = innerReverse ? 1 : -1;
  renderedPositions.slice(1).forEach((x, index) => expect(direction * (x! - renderedPositions[index]!)).toBeGreaterThan(0));

  const heldOuter = setCompositionTiming(decoded, IDS.shot, outside.layer.id, { ...timing, endBehavior: 'hold' });
  const held = setCompositionTiming(heldOuter, wrapper.definition.content.id, inside.layer.id, {
    ...timing, reverse: innerReverse, endBehavior: 'hold',
  });
  const urls = Object.fromEntries(held.assets.map(asset => [asset.id, asset.relativePath]));
  for (const rate of [1, 0.5, 0.25, 0.2, 0.125, 0.05]) {
    const retimed = setCompositionTiming(held, wrapper.definition.content.id, inside.layer.id, {
      ...timing, rate, reverse: innerReverse, endBehavior: 'hold',
    });
    for (const time of [958, 1000, 1042, 1250, 1500]) {
      expect(observeCompositionPath(retimed, IDS.shot, time, path).samples.at(-1)?.frameIndex).toBe(innerReverse ? 23 : 0);
      expect(buildStageRenderModel(retimed, evaluateShotAtTime(retimed.shots[0]!, time, retimed), urls)
        .layers.find(row => row.id === outside.layer.id)?.parts[0]?.render.x).toBe(renderedPositions.at(-1));
      if (time >= 1000) expect(observeCompositionPath(decoded, IDS.shot, time, path).visible).toBe(false);
    }
  }
});

it.each([[1, 1], [4, 1], [4, 6]])('exports every released instance frame at authored start %s with %s source frames', (startFrame, count) => {
  const project = buildProject();
  const source = createBlankComposition(project, { name: 'Formal parity', durationMs: 1000 });
  const image = { ...project.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!, id: randomUUID() };
  const painted = saveCompositionContent(source.project, source.definition.id, { ...source.definition.content, layers: [image] });
  const placed = addCompositionInstance(painted, IDS.shot, source.definition.id);
  const timed = setCompositionTiming(placed.project, IDS.shot, placed.layer.id, { startMs: frameTimeMs(startFrame, 24),
    firstFrame: 0, endFrameExclusive: count, rate: 1, reverse: false, loop: false, endBehavior: 'release' });
  const shot = timed.shots[0]!;
  const urls = Object.fromEntries(timed.assets.map(asset => [asset.id, asset.relativePath]));
  const frames = [...iterateScopedExportFrames(timed, { kind: 'shot', shotId: shot.id }, 24)];
  expect(frames.flatMap(row => buildStageRenderModel(timed, evaluateExportShotAtTime(timed, shot, row.shotLocalTimeMs), urls)
    .layers.find(layer => layer.id === placed.layer.id)?.parts.length ? [row.frameIndex] : []))
    .toEqual(Array.from({ length: count }, (_, i) => startFrame + i));
});

it('starts the next trimmed pass on its exact sixth frame boundary', () => {
  const timing = { ...firstPass, firstFrame: 1, endFrameExclusive: 7, rate: 1 };
  expect(sampleCompositionSource(1000, 24, 250, timing)).toMatchObject({ frameIndex: 1, pass: 1 });
  expect(sampleCompositionSource(1000, 24, 250, { ...timing, loop: false, endBehavior: 'release' })).toBeUndefined();
});
