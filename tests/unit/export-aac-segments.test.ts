import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { planMixWindows, planQuietAacCuts, planSilentAacCuts, trySegmentedSoundtrack } from '../../src/main/services/export-aac-segments';

describe('formal AAC packet boundaries', () => {
  it('never splits overlapping clips or their resampler tails into independent mixes', () => {
    const clips = Array.from({ length: 48 }, (_, i) => ({ clip: { startMs: i * 1200, endMs: i * 1200 + 1000 } }));
    expect(planMixWindows(clips, 60_000)).toEqual([0, 14_400, 28_800, 43_200, 60_000]);
    expect(planMixWindows([...clips, { clip: { startMs: 0, endMs: 59_000 } }], 60_000)).toBeUndefined();
    expect(planMixWindows(clips.map(({ clip }) => ({ clip: { ...clip, endMs: clip.startMs + 1199 } })), 60_000)).toBeUndefined();
  });

  it('requires digital silence on every channel and aligns the cut to access units', () => {
    const frames = 1024 * 240;
    const pcm = new Float32Array(frames * 2).fill(0.125);
    for (let i = 108 * 1024; i < 128 * 1024; i++) pcm[i * 2] = 0;
    expect(planSilentAacCuts(pcm, 2, 2)).toBeUndefined();
    pcm.fill(0, 127 * 1024 * 2, 136 * 1024 * 2);
    const cut = planSilentAacCuts(pcm, 2, 2)!;
    expect(cut).toHaveLength(3);
    expect(cut[0]).toBe(0);
    expect(cut[1]! % 1024).toBe(0);
    expect(cut[1]).toBeGreaterThanOrEqual(130 * 1024);
    expect(cut[2]).toBe(frames);
  });

  it('keeps the whole encoder for continuous audio or brief pauses and preserves an odd tail', () => {
    const pcm = new Float32Array(1024 * 360 + 896).fill(0.0000001);
    pcm.fill(0, 178 * 1024, 182 * 1024);
    expect(planSilentAacCuts(pcm, 1, 2)).toBeUndefined();
    pcm.fill(0, 175 * 1024, 185 * 1024);
    expect(planSilentAacCuts(pcm, 1, 2)).toEqual([0, 180 * 1024, pcm.length]);
  });

  it('keeps earlier quiet AAC boundaries fixed when a long episode gains a tail', () => {
    const pcm = new Float32Array(145 * 48_000).fill(0.01);
    const before = planQuietAacCuts(pcm.subarray(0, 138 * 48_000), 1)!;
    const after = planQuietAacCuts(pcm, 1)!;
    expect(before.length).toBeGreaterThan(5);
    expect(before.slice(0, -1)).toEqual(after.slice(0, -1));
    expect(after.slice(1, -1).every(t => t % 1024 === 0)).toBe(true);
    // Only join neighbours of an unsafe cut. All later cuts stay reusable.
    pcm.fill(0.6, 17 * 48_000, 31 * 48_000);
    expect(planQuietAacCuts(pcm, 1)).toEqual([0, ...after.slice(2)]);
  });

  it('can surround a quiet continuous bed but avoids transients on either channel', () => {
    const frames = 1024 * 800 + 347;
    const pcm = new Float32Array(frames * 2).fill(0.015);
    pcm[200 * 1024 * 2 + 1] = 0.8;
    const cuts = planQuietAacCuts(pcm, 2)!;
    expect(cuts).toHaveLength(5);
    expect(cuts[1]! % 1024).toBe(0);
    expect(Math.abs(cuts[1]! - 200 * 1024)).toBeGreaterThanOrEqual(3 * 1024);
    expect(cuts.at(-1)).toBe(frames);
    pcm.fill(0.3);
    expect(planQuietAacCuts(pcm, 2)).toBeUndefined();
  });

  it('drains a partially failed PCM pass without publishing fragments or starting AAC', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-pcm-failure-'));
    try {
      const args = ['-n', '-filter_complex', 'unused', '-c:a', 'aac', path.join(root, 'out.m4a')];
      const windows = Array.from({ length: 4 }, (_, i) => ({ startMs: i * 15_000, endMs: (i + 1) * 15_000, args }));
      let pending = 0, launched = 0;
      const run = async (cmd: string[]) => {
        const i = launched++;
        if (!i) throw Error('Failed to decode one group');
        pending++;
        await new Promise<void>(resolve => setImmediate(resolve));
        await writeFile(cmd.at(-1)!, Buffer.from([1, 2]));
        pending--;
        return true;
      };
      await expect(trySegmentedSoundtrack(args, 60_000, 1, new AbortController().signal, {}, run,
        () => true, () => windows)).resolves.toBeUndefined();
      expect(launched).toBe(4);
      expect(pending).toBe(0);
      expect(await readdir(root)).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each([false, true])('drains all AAC readers before removing a failed mix (cancel=%s)', async cancel => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-drain-aac-'));
    try {
      const args = ['-n', '-c:a', 'aac', path.join(root, 'out.m4a')];
      const controller = new AbortController();
      let lanes = 0, finished = 0;
      const run = async (cmd: string[]) => {
        if (cmd.at(-1)!.endsWith('.f32')) {
          await writeFile(cmd.at(-1)!, Buffer.alloc(60_000 * 48 * 4));
          return true;
        }
        const index = lanes++;
        await new Promise<void>(resolve => setImmediate(resolve));
        if (index === 0) {
          if (cancel) controller.abort();
          throw Error('encoder unavailable');
        }
        await new Promise<void>(resolve => setImmediate(resolve));
        finished++;
        return false;
      };
      const result = trySegmentedSoundtrack(args, 60_000, 1, controller.signal, {}, run);
      if (cancel) await expect(result).rejects.toMatchObject({ name: 'AbortError' });
      else await expect(result).resolves.toBeUndefined();
      expect(lanes).toBe(4);
      expect(finished).toBe(3);
      expect(await readdir(root)).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

it('keeps short-form boundaries packet-aligned across 2,000 samples and absorbs only a loud seam', () => {
  const pcm = new Float32Array(60 * 48_000 + 2000);
  const old = planQuietAacCuts(pcm.subarray(0, -2000), 1)!;
  const current = planQuietAacCuts(pcm, 1)!;
  expect(current).toEqual([...old.slice(0, -1), pcm.length]);
  expect(current.length).toBe(5);
  pcm.fill(0.7, 25 * 48_000, 35 * 48_000);
  expect(planQuietAacCuts(pcm, 1)).toEqual(current.filter((_, i) => i !== 2));
});
