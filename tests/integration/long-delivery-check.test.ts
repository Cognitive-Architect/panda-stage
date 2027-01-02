import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { probeLongDelivery } from '../../src/main/services/ExportService';

it('checks a 31s staged movie with audio once and still decodes all 744 frames', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-long-delivery-'));
  try {
    const win = process.platform === 'win32';
    const adapter = new FFmpegAdapter({
      ffmpegPath: process.env.PANDA_STAGE_FFMPEG_PATH ?? (win ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg'),
      ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? (win ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe'),
    });
    const file = path.join(dir, 'stage.mp4');
    await promisify(execFile)(adapter.ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=64x64:r=24',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '31', '-c:v', 'libx264', '-bf', '0',
      '-video_track_timescale', '24000', '-c:a', 'aac', file]);
    const reads = vi.spyOn(adapter, 'mp4PictureTable');
    const signal = new AbortController().signal;
    const frames = 31 * 24;
    const revision = await adapter.checkMp4Revision(file, frames, 24, [0], undefined, signal, false);
    expect(revision.decoded).toBe(false);
    expect(revision.candidate?.rows).toHaveLength(frames + 1);
    let decoded = 0;
    const full = () => adapter.probeVideo(file, signal, undefined, false, count => { decoded += count; });
    const table = () => adapter.mp4PictureTable(file, frames, signal);
    const first = await probeLongDelivery(signal, frames, full, table, revision.candidate?.rows, async () => true);
    expect(first.packets).toEqual(revision.candidate!.rows);
    expect(decoded).toBe(frames);
    expect(reads).toHaveBeenCalledOnce();
    for (const rows of [undefined, ['bad'], revision.candidate!.rows]) {
      const checked = await probeLongDelivery(signal, frames, full, table, rows, async () => rows !== revision.candidate!.rows);
      expect(checked.packets).toEqual(first.packets);
    }
    expect(reads).toHaveBeenCalledTimes(4);
    expect(decoded).toBe(frames * 4);
    const replaced = first.packets!.map((row, i) => i ? row : row.replace(/SHA256:.+$/u, 'SHA256:12345678'));
    await expect(probeLongDelivery(signal, frames, full, async () => replaced, first.packets, async () => false))
      .rejects.toThrow('画面样本');
    const changing = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(probeLongDelivery(signal, frames, full, table, first.packets, changing)).rejects.toThrow('发生变化');
    const parallel = await adapter.checkMp4Revision(file, frames, 24, [0], undefined, signal, true);
    expect(parallel).toMatchObject({ decoded: true, candidate: { rows: first.packets } });
    expect(reads).toHaveBeenCalledTimes(5);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('drains the table reader before reporting a failed or cancelled full decode', async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    let drained = false;
    const checked = probeLongDelivery(controller.signal, 744, async () => { throw Error('decode failed'); }, async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      drained = true;
      return undefined;
    }, undefined, async () => true);
    if (cancel) controller.abort(Error('cancelled'));
    await expect(checked).rejects.toThrow(cancel ? 'cancelled' : 'decode failed');
    expect(drained).toBe(true);
  }
});
