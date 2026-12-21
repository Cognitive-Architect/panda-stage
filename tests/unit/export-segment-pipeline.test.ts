import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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

it('reuses the decoder check only for the same verified bytes and profile in the same editor', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-segment-'));
  const verifiedSegments = new Map<string, string>();
  const checked: string[] = [];
  try {
    const build = async (turn: string, width: number, proofs = verifiedSegments) => {
      const directory = path.join(root, turn);
      await mkdir(directory);
      return runIndependentMp4({
        layout: [{ name: 'one.mp4', from: 0, count: 1, cacheKey: 'one' }], directory, cacheRoot: root,
        verifiedSegments: proofs, outputPath: path.join(directory, 'track.mp4'),
        profile: { width, height: 2, fps: 24, raw: true },
        signal: new AbortController().signal, verifyRoute: () => true, fs: { cleanupFinalOutputStaging: async () => {} },
        adapter: {
          async encodeIndependentMp4Segment({ outputPath }, stream) {
            stream.resume();
            await writeFile(outputPath, 'encoded ' + turn);
          },
          async inspectIndependentMp4(file) { checked.push(path.basename(file)); return 'decoder'; },
          async joinIndependentMp4Segments() {},
        },
        async render(io) { if (!await io.skip(0)) await io.write(0, new Uint8Array(16)); },
      });
    };
    await build('first', 2);
    expect((await build('again', 2)).encodedFramesReused).toBe(1);
    expect(checked.splice(0)).toEqual(['one.mp4', 'track.mp4', 'track.mp4']);
    await build('fresh', 2, new Map());
    await build('other-size', 4);
    expect(checked.splice(0)).toEqual(['one.mp4', 'track.mp4', 'one.mp4', 'track.mp4']);
    await writeFile(path.join(root, 'segments', '0', 'silent.track'), 'encoded wrong');
    expect((await build('replaced', 2)).encodedFramesReused).toBe(0);
    expect(checked).toEqual(['one.mp4', 'track.mp4']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
