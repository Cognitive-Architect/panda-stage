import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { deliveryProcessor } from '../../src/main/services/delivery-processor';
import { mergeIntervals, parseSignals, processDelivery } from '../../src/main/services/delivery-review';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import type { ReviewResult, ReviewWork } from '../../src/shared/export-review';
import { deliveryMedia } from '../../src/main/services/delivery-media';
import { readDeliveryIdentity, sameTargetIdentity } from '../../src/main/services/ExportPreparationService';
import type { VideoProbeResult } from '../../src/shared/ffmpeg-types';

const probe: VideoProbeResult = { width: 640, height: 360, fps: 24, frameCount: 240, durationSeconds: 10,
  videoStartSeconds: 0, hasAudio: true, audioCodecName: 'aac', audioStartSeconds: 0,
  audioDurationSeconds: 10, audioSampleRate: 48000, audioChannels: 2, codecName: 'h264', pixelFormat: 'yuv420p',
  formatDurationSeconds: 10, raw: { private: 'discard' } };

it('only retains delivery metadata and flags audio skew without blocking a valid output', () => {
  expect(deliveryMedia(probe)).toMatchObject({ durationMs: 10000, frames: 240, warnings: [] });
  expect(deliveryMedia(probe)).not.toHaveProperty('raw');
  expect(deliveryMedia({ ...probe, audioStartSeconds: 0.3, audioDurationSeconds: 9.7 }))
    .toMatchObject({ audioOffsetMs: 300, audioLengthDeltaMs: -300, warnings: ['AUDIO_OFFSET', 'AUDIO_LENGTH'] });
  expect(deliveryMedia({ ...probe, hasAudio: false, audioCodecName: null, audioDurationSeconds: null }))
    .toMatchObject({ audio: null, warnings: [] });
  expect(deliveryMedia({ ...probe, durationSeconds: Number.NaN })).toBeUndefined();
});


it('merges changed intervals with context, bounds EOF and reports intentional silence for review', () => {
  expect(mergeIntervals([{ startMs: 1800, endMs: 1950 }, { startMs: 10, endMs: 200 },
    { startMs: 400, endMs: 750 }], 2000, 100)).toEqual([{ startMs: 0, endMs: 850 }, { startMs: 1700, endMs: 2000 }]);
  expect(parseSignals('black_start:1 black_end:4 black_duration:3\nsilence_start: 0\nsilence_end: 4.011\n' +
    '[Parsed_showinfo_1] n:   0 pts_time:2.5', 4000)).toEqual({ black: [{ startMs: 1000, endMs: 4000 }],
    quiet: [{ startMs: 0, endMs: 4000 }], timingGapsMs: [2500] });
});

it('compares selected cuts, publishes atomically, and protects an intervening edit or cancellation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'queue-review-'));
  const file = path.join(dir, 'master.mp4');
  const output = path.join(dir, 'cover.png');
  try {
    await writeFile(file, 'master');
    const identity = (await readDeliveryIdentity(file))!;
    const master = { identity, jobId: randomUUID(), media: deliveryMedia(probe)! };
    const work = { master, target: { kind: 'still', timeMs: 2500 } } as const;
    const controller = new AbortController();
    const start = vi.fn();
    const processor = (processDelivery: (work: ReviewWork, filename: string) => Promise<ReviewResult>) =>
      deliveryProcessor(new FileSystemService(dir, { inspectWindowsVolume: async () => ({ fileSystem: 'NTFS', driveType: 'Fixed' }) }), {
        processDelivery, probeVideo: vi.fn(),
      });
    const render = vi.fn(async (_: ReviewWork, filename: string) => {
      await writeFile(filename, 'new output', { flag: 'wx' });
      return { timeMs: 2500 };
    });
    const run = processor(render);
    await run(randomUUID(), work, output, controller.signal, start);
    expect(await readFile(output, 'utf8')).toBe('new output');
    await expect(run(randomUUID(), work, output, controller.signal, start)).rejects.toThrow();
    expect(render).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    const second = path.join(dir, 'second.png');
    await expect(processor(async (w, file) => {
      const result = await render(w, file);
      controller.abort();
      return result;
    })(randomUUID(), work, second, controller.signal, start)).rejects.toThrow();
    await expect(processor(async (w, staging) => {
      const result = await render(w, staging);
      await writeFile(file, 'master replaced');
      return result;
    })(randomUUID(), work, second, new AbortController().signal, start)).rejects.toThrow('SOURCE_FILE_CHANGED');
    expect(start).toHaveBeenCalledTimes(1);
    expect((await readdir(dir)).sort()).toEqual(['cover.png', 'master.mp4']);
    const compare = { master, previous: master, target: { kind: 'compare', previousJobId: master.jobId } } as const;
    const same = vi.fn(async () => ({ code: 0, signal: null, stdout: '',
      stderr: 'black_start:0 black_end:10\nsilence_start: 0\nsilence_end: 10.001' }));
    expect(await processDelivery(same, compare, output)).toMatchObject({ noChanges: true, excerpts: [] });
    expect(same).toHaveBeenCalledTimes(1);
    expect(same).toHaveBeenCalledWith(expect.arrayContaining([expect.stringContaining('[0:v]tpad=stop=1:stop_mode=clone')]));
    const lastOnly = vi.fn(async () => ({ code: 0, signal: null, stdout: '',
      stderr: 'black_start:0 black_end:9.95833\nsilence_start: 0\nsilence_end: 10.001' }));
    expect(await processDelivery(lastOnly, compare, output)).toMatchObject({
      visual: [{ startMs: 9958, endMs: 10000 }], excerpts: [{ startMs: 8417, endMs: 10000 }],
    });
    const audioEdit = { ...compare.target, contextMs: 0, ranges: [
      { startMs: 123, endMs: 464 }, { startMs: 466, endMs: 522 },
    ] };
    expect(await processDelivery(same, { ...compare, target: audioEdit }, output))
      .toMatchObject({ excerpts: [{ startMs: 83, endMs: 542 }] });
    const ranges = Array.from({ length: 220 }, (_, index) => ({ startMs: index * 200, endMs: index * 200 + 40 }));
    const long = { ...master, media: { ...master.media, durationMs: 50000 } };
    expect(await processDelivery(same, { master: long, previous: long, target: { ...compare.target, ranges, contextMs: 0 } }, output))
      .toMatchObject({ truncated: true, excerpts: [{ startMs: 0, endMs: 43875 }] });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
it('detects a replaced master even when the path still exists', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'delivery-'));
  const file = path.join(dir, randomUUID() + '.mp4');
  try {
    await writeFile(file, 'one');
    const identity = await readDeliveryIdentity(file);
    expect(identity).not.toBeNull();
    expect(sameTargetIdentity(identity, await readDeliveryIdentity(file))).toBe(true);
    await writeFile(file, 'replacement');
    expect(sameTargetIdentity(identity, await readDeliveryIdentity(file))).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
