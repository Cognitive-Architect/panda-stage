import { describe, expect, it } from 'vitest';
import { AnimationDefinitionSchema, type Layer, type Project } from '../../../src/domain';
import { evaluateLayerPreTrackState, resolveAnimationPlaybackFrameState } from '../../../src/domain/evaluate-shot-at-time';
import { LayerService } from '../../../src/domain/services/LayerService';
import { buildProjectWithAnimation, IDS } from './testProject';

function clip() {
  const project = buildProjectWithAnimation();
  const base = project.animations[0]!;
  const frames = base.frames.slice(0, 3).map((frame, i) => ({
    ...frame, startMs: [0, 80, 790][i]!, durationMs: [80, 710, 210][i]!,
  }));
  return { ...base, durationMs: 1000, frames, source: {
    ...base.source, targetKind: 'video-frames' as const, basename: '灯.gif',
    mediaRange: { startMs: 750, endMs: 1750 }, endFrameIndex: 2, sourceFps: 3,
  } };
}

describe('imported timed frames', () => {
  it('keeps exact visible holds and original clip bounds without relaxing numbered or FLA sequences', () => {
    const timed = clip();
    expect(AnimationDefinitionSchema.parse(timed)).toEqual(timed);
    const { mediaRange, ...source } = timed.source;
    expect(AnimationDefinitionSchema.safeParse({ ...timed, source }).success).toBe(false);
    expect(AnimationDefinitionSchema.safeParse({ ...timed, source: { ...source, targetKind: 'scene' } }).success).toBe(false);
    expect(AnimationDefinitionSchema.safeParse({ ...timed,
      source: { ...source, mediaRange: { ...mediaRange, endMs: 1760 } } }).success).toBe(false);
    timed.frames[1]!.startMs++;
    expect(AnimationDefinitionSchema.safeParse(timed).success).toBe(false);
  });

  it('follows original timestamps in the editor with a delayed start, loop, first frame and holds', () => {
    const timed = clip();
    const at = (ms: number, mode: 'loop' | 'once' | 'single-frame' = 'once', first = 0) =>
      resolveAnimationPlaybackFrameState(timed, 1000, first, { mode, endBehavior: 'hold' }, ms + 1000);
    expect([0, 79, 80, 500, 789, 790, 999, 1000].map(ms => at(ms)?.frame.ordinal)).toEqual([0, 0, 1, 1, 1, 2, 2, 2]);
    expect(at(999)?.completedOnce).toBe(false);
    expect(at(1000)?.completedOnce).toBe(true);
    expect(at(1000, 'loop')?.frame.ordinal).toBe(0);
    expect(at(710, 'loop', 1)?.frame.ordinal).toBe(2);
    expect(at(920, 'loop', 1)?.frame.ordinal).toBe(1);
    expect(at(1000, 'single-frame', 1)?.frame.ordinal).toBe(1);
  });

  it.each([undefined, 0, 1, 2])('applies the original play count of %s only on new placements', playCount => {
    const timed = clip();
    const source = { ...timed.source, ...(playCount !== undefined && { playCount }) };
    const project: Project = { ...buildProjectWithAnimation(), animations: [AnimationDefinitionSchema.parse({ ...timed, source })] };
    const shot = project.shots[0]!;
    const service = new LayerService();
    const created = service.createFromAnimation(project, shot.id, {
      animationId: timed.id, startTimeMs: 100, position: { x: 20, y: 20 },
    });
    const frames = (layer: Layer) => [1000, 1300, 2000, 2300].map(ms =>
      evaluateLayerPreTrackState(shot, layer, layer.startTimeMs! + ms, project).animationFrame?.frameOrdinal);
    const expected = playCount === 0 ? [0, 1, 0, 1] : playCount === 2 ? [0, 1, 2, 2] : [2, 2, 2, 2];
    expect(frames(created.layer)).toEqual(expected);
    if (playCount !== 2) return;
    let current = created.project;
    const change = (edit: Parameters<LayerService['updateAnimationPlayback']>[3]) => {
      current = service.updateAnimationPlayback(current, shot.id, created.layer.id, edit);
      return current.shots[0]!.layers.find(item => item.id === created.layer.id)!;
    };
    const delayed = change({ startTimeMs: 250 });
    expect(frames(delayed)).toEqual(expected);
    const segment = { ...delayed, animationSourceRange: { firstFrame: 1, lastFrame: 2 } };
    expect([920, 1840].map(ms => evaluateLayerPreTrackState(shot, segment, 250 + ms, project)
      .animationFrame?.frameOrdinal)).toEqual([1, 2]);
    expect(frames(change({ mode: 'loop' }))).toEqual([0, 1, 0, 1]);
    expect(frames(change({ mode: 'once' }))).toEqual([2, 2, 2, 2]);
    expect(frames(change({ mode: 'source' }))).toEqual(expected);
    const hidden = change({ endBehavior: 'hide' });
    expect([249, 250, 1250, 2249, 2250].map(ms => evaluateLayerPreTrackState(shot, hidden, ms, project)
      .animationVisible)).toEqual([false, true, true, true, false]);
  });

  it('also respects a shot segment and its hide boundary', () => {
    const project: Project = { ...buildProjectWithAnimation(), animations: [AnimationDefinitionSchema.parse(clip())] };
    const shot = project.shots[0]!;
    const layer: Layer = {
      ...shot.layers[0]!, id: IDS.animationLayer, source: { kind: 'animation', animationId: IDS.animation },
      animationSourceRange: { firstFrame: 1, lastFrame: 1 },
      startTimeMs: 0, animationPlayback: { mode: 'once', endBehavior: 'hide' },
    };
    const at = (ms: number) => evaluateLayerPreTrackState(shot, layer, ms, project);
    expect(at(709).animationFrame?.frameOrdinal).toBe(1);
    expect(at(709).animationVisible).toBe(true);
    expect(at(710).animationVisible).toBe(false);
  });
});
