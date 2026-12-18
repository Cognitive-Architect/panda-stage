import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { buildFormalExportAudioMixPlan } from '../../src/domain/export-audio-mix-plan';
const run = promisify(execFile);

it.skipIf(process.env.PANDA_STAGE_REAL_MIX !== '1')('renders ducking and recovery into the formal FFmpeg soundtrack', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-editorial-mix-'));
  try {
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg', probe = process.env.PANDA_STAGE_FFPROBE_PATH ?? 'ffprobe';
    const picture = path.join(directory, 'picture.mp4'), source = path.join(directory, 'bed.wav'), output = path.join(directory, 'mix.mp4');
    await run(executable, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=32x32:d=3:r=24', '-pix_fmt', 'yuv420p', picture]);
    await run(executable, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3:sample_rate=48000', source]);
    const audioMixPlan = buildFormalExportAudioMixPlan(3000, [{ clipId: randomUUID(), assetId: randomUUID(), role: 'bgm',
      sourcePath: source, startMs: 0, endMs: 3000, offsetMs: 0, volume: 1, gainEnvelope: [
        { timeMs: 0, gain: 1 }, { timeMs: 900, gain: 1 }, { timeMs: 1100, gain: 0.2 },
        { timeMs: 1800, gain: 0.2 }, { timeMs: 2100, gain: 1 }, { timeMs: 3000, gain: 1 },
      ],
    }]);
    const adapter = new FFmpegAdapter({ ffmpegPath: executable, ffprobePath: probe });
    await adapter.muxAudioMix({ videoPath: picture, outputPath: output, audioMixPlan });
    const audition = path.join(directory, 'rehearsal.wav');
    await adapter.renderObservationSoundtrack(audioMixPlan, audition, new AbortController().signal);
    async function decode(input: string) {
      return (await run(executable, ['-v', 'error', '-i', input, '-map', '0:a:0', '-f', 'f32le', '-ac', '1', '-ar', '48000', '-'],
        { encoding: 'buffer', maxBuffer: 800000 })).stdout as Buffer;
    }
    const rms = (pcm: Buffer, ms: number) => {
      let sum = 0;
      for (let n = 0; n < 4800; n++) { const v = pcm.readFloatLE((ms * 48 + n) * 4); sum += v * v; }
      return Math.sqrt(sum / 4800);
    };
    for (const pcm of await Promise.all([decode(output), decode(audition)])) {
      expect(rms(pcm, 1300)).toBeLessThan(rms(pcm, 350) * 0.32);
      expect(rms(pcm, 2400)).toBeGreaterThan(rms(pcm, 350) * 0.9);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 30000);
