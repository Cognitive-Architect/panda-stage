import { describe, expect, it } from 'vitest';
import { auditionClock, auditionTime, describeSample, previewFrames, type Clock, type Pair, type Sample } from '../../src/renderer/features/assets/auditionClock';
import { auditionLayout } from '../../src/renderer/features/assets/ArsenalAudition';

const sources: Pair<Clock> = [{ count: 24, fps: 12, event: 16 }, { count: 60, fps: 24, event: 37 }];
const img = (frameIndex: number, y = 0, width = 60, height = 100): Sample => ({
  kind: 'motion', pngBase64: 'AQID', frameIndex, frameCount: 24, sourceRect: { x: 0, y, width, height },
});

describe('two-source audition', () => {
  it('uses elapsed time and preserves the shorter last frame, even after a master switch or a late timer', () => {
    const { at, sample, duration } = auditionClock(sources, 'time');
    expect(duration).toBe(2500);
    expect(sample(1, at(0, 7)).frame).toBe(14);
    expect(sample(0, at(1, 15)).frame).toBe(7);
    expect(sample(0, 2110)).toMatchObject({ ended: true, frame: 23 });
    expect(sample(1, 2110)).toMatchObject({ ended: false, frame: 50 });
    expect(auditionTime(7670, 0, duration, true)).toEqual({ time: 170, done: false });
    expect(auditionTime(7670, 0, duration, false)).toEqual({ time: duration, done: true });
    expect(auditionTime(3830, 100, 350, true)).toEqual({ time: 330, done: false });
  });
  it('aligns events with held lead-in, progress by native counts, and independent local clocks', () => {
    const event = auditionClock(sources, 'event');
    expect(event.sample(0, 0).waiting).toBe(true);
    expect(event.sample(1, event.at(0, 16)).frame).toBe(37);
    expect(event.sample(0, event.at(1, 39)).frame).toBe(17);
    const progress = auditionClock(sources, 'progress');
    expect(progress.sample(1, progress.at(0, 12)).frame).toBe(30);
    const solo = auditionClock(sources, 'individual');
    expect(solo.sample(0, 500 * 0.5).frame).toBe(3);
    expect(solo.sample(1, 500 * 0.25).frame).toBe(3);
  });
  it('distinguishes failed reads, preview skipping, a held drawing, repeats, and original motion in equal cropped rasters', () => {
    expect(previewFrames(24)).toHaveLength(24);
    expect(previewFrames(109)).toEqual(Array.from({ length: 55 }, (_, i) => i * 2));
    const samples = new Map([[0, img(0)], [1, { ...img(1), heldSpan: true as const }], [2, img(2)], [3, img(3, -20)], [4, null]]);
    expect([0, 1, 2, 3, 4, 5].map(frame => describeSample(samples, frame))).toEqual(['', '源时间轴停帧', '画面重复', '', '源帧未读到', '预览抽帧']);
  });
  it('uses one standing calibration for jumping, crouching and differing native actor sizes', () => {
    const standing = img(0), leap = img(1, -62), crouch = img(2, 35, 60, 65), tall = img(0, 0, 90, 150);
    const a = { frame: 0, area: { x: 0, y: 0, width: 1, height: 1 }, rect: standing.sourceRect! };
    const b = { ...a, rect: tall.sourceRect! };
    const layout = (original: boolean) => auditionLayout([a, b], [new Map([[0, standing], [1, leap], [2, crouch]]),
      new Map([[0, tall]])], original, [0, 0], [0, 0]);
    const same = layout(false), actual = layout(true);
    const bottom = (f: Sample) => parseFloat(same(0, f).top) + parseFloat(same(0, f).height);
    expect(parseFloat(same(0, leap).top)).toBeGreaterThan(2);
    expect(same(0, leap).height).toBe(same(0, standing).height);
    expect(bottom(leap)).toBeLessThan(bottom(standing));
    expect(bottom(crouch)).toBeCloseTo(bottom(standing));
    expect(parseFloat(same(1, tall).height)).toBeCloseTo(parseFloat(same(0, standing).height));
    expect(parseFloat(actual(1, tall).height)).toBeCloseTo(1.5 * parseFloat(actual(0, standing).height));
  });
});
