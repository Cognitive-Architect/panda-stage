import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { runIndependentMp4 } from '../../src/main/services/export-independent-mp4';

function exportSegments(badSegment?: string) {
  const finished: string[] = [];
  const started: string[] = [];
  let peak = 0;
  const layout = ['a', 'b', 'c'].map((name, from) => ({ from, name, count: 1, cacheKey: name }));
  const join = vi.fn(async () => { finished.push('join'); });
  const result = runIndependentMp4({
    layout, directory: '.', cacheRoot: '.', outputPath: 'result',
    cachePlan: { slotLimit: 0, writes: 0 },
    profile: { width: 2, height: 2, fps: 24, raw: true },
    signal: new AbortController().signal, verifyRoute: () => true,
    fs: { cleanupFinalOutputStaging: vi.fn(async () => {}) },
    adapter: {
      async encodeIndependentMp4Segment({ outputPath }, stream) {
        started.push(path.basename(outputPath));
        peak = Math.max(peak, started.length - finished.length);
        stream.resume();
        await setImmediate();
      },
      async inspectIndependentMp4(file) {
        const name = path.basename(file);
        finished.push(name);
        if (name === badSegment) throw new Error('Invalid packet clock');
        return 'same decoder';
      },
      joinIndependentMp4Segments: join,
    },
    async render(io) {
      for (const { from } of layout) {
        expect(await io.skip(from)).toBe(false);
        await io.write(from, new Uint8Array(16));
      }
    },
  });
  return { result, finished, join, peak: () => peak };
}

it('renders the next segment while the last one drains, keeping at most two in flight', async () => {
  const run = exportSegments();
  await run.result;
  expect(run.peak()).toBe(2);
  expect(run.finished).toEqual(['a', 'b', 'c', 'join', 'result']);
});

it('never joins a video when the preceding segment fails validation in the background', async () => {
  const run = exportSegments('a');
  await expect(run.result).rejects.toMatchObject({ stage: '片段校验' });
  expect(run.join).not.toHaveBeenCalled();
});
