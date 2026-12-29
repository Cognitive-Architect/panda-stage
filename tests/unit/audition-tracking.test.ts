import { describe, expect, it } from 'vitest';
import { auditionDifferences } from '../../src/renderer/features/assets/auditionDifferences';
import { followRegion, type Track } from '../../src/renderer/features/assets/auditionTracking';
import type { Sample } from '../../src/renderer/features/assets/auditionClock';

const region = { x: 18.5, y: 16.5, size: 12 };
function frames(count: number, part = false) {
  const samples = new Map<number, Sample | null>();
  for (let frameIndex = 0; frameIndex < count; frameIndex++) samples.set(frameIndex, {
    frameIndex, frameCount: count, kind: 'motion', pngBase64: String(frameIndex),
    sourceRect: { x: 0, y: 0, width: 40, height: 32 },
    parts: part ? [{ path: '袖/手', matrix: { a: 1, b: 0, c: 0, d: 1, tx: 15 + 3 * frameIndex, ty: 16 } }] : undefined,
  });
  return samples;
}
function plane(frame: Sample, cut = false) {
  const data = new Uint8ClampedArray(40 * 32 * 4);
  if (cut) data.fill(255);
  for (let y = 13; y < 20; y++) for (let x = 12; x < 19; x++)
    data.set([180, 40, 50, 255], (y * 40 + x + 3 * frame.frameIndex) * 4);
  return { data, width: 40, height: 32 };
}

describe('audition focus', () => {
  it('follows the authored attachment both ways and freezes after a missing part', async () => {
    const source = frames(5, true);
    source.get(3)!.parts = [];
    const track = await followRegion(source, 1, region, () => true, async f => plane(f));
    expect(track?.part).toBe('袖/手');
    expect(track?.points.get(0)).toMatchObject({ x: 15.5, source: '分件' });
    expect(track?.points.get(2)).toMatchObject({ x: 21.5, source: '分件' });
    for (const i of [3, 4]) expect(track?.points.get(i)).toMatchObject({ x: 21.5, source: '失跟' });
  });
  it('tracks visible pixels, stops at a cut, supports reselection and drops cancelled reads', async () => {
    const source = frames(5);
    const read = async (f: Sample) => plane(f, f.frameIndex === 3);
    const track = await followRegion(source, 1, region, () => true, read);
    expect(track?.points.get(2)?.source).toBe('图像');
    expect(Math.abs(track!.points.get(2)!.x - 21.5)).toBeLessThan(1);
    expect(track?.points.get(4)).toMatchObject({ x: track?.points.get(2)?.x, source: '失跟' });
    const again = await followRegion(source, 4, { ...region, x: 27.5 }, () => true, read);
    expect(again?.points.get(4)?.source).toBe('圈选');
    expect(await followRegion(source, 1, { ...region, x: 1 }, () => true, read)).toBeUndefined();
    expect(await followRegion(source, 1, region, () => false, read)).toBeUndefined();
  });
  it('reports event-aligned grip drift and source holds separately, excluding unknown readings', () => {
    const a = frames(60), b = frames(24);
    b.get(3)!.pngBase64 = b.get(2)!.pngBase64;
    b.get(3)!.heldSpan = true;
    b.set(5, null);
    const trace = (n: number, drift = false): Track => ({
      region, start: 0, points: new Map(Array.from({ length: n }, (_, i) => [i,
        { source: i === 23 ? '失跟' : '图像', x: drift && i > 37 ? i > 45 ? 5 : i - 37 : 0, y: 0 }])),
    });
    const { results, checked, missed, contactFrames } = auditionDifferences([
      { count: 60, event: 37, fps: 24 }, { count: 24, event: 16, fps: 12 },
    ], 'event', [a, b], [[trace(60), trace(60, true)], [trace(24), trace(24)]],
    [{ x: 0, y: 0, height: 100 }, { x: 0, y: 0, height: 100 }]);
    expect(results.get('握点滑动')?.first.frames).toEqual([39, 17]);
    expect(results.get('握点滑动')?.peak.frames).toEqual([45, 20]);
    expect(results.get('画面或失跟')?.first.frames).toEqual([15, 5]);
    expect(results.get('停顿')?.first.frames).toEqual([11, 3]);
    expect({ checked, missed, contactFrames }).toEqual({ checked: 21, missed: 3, contactFrames: 7 });
  });
});
