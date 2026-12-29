import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { planSilentAacCuts, trySegmentedSoundtrack } from '../../src/main/services/export-aac-segments';

describe('formal AAC packet boundaries', () => {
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