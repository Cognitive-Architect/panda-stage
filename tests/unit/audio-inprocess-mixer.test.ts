import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  encodeStereoPcm16Wav,
  mixWavAudioPlanToStereoFloat32,
  probeWavBytes,
} from '../../src/main/services/audio-inprocess-mixer';
import { buildFaststartAudioM4a, parseMp4AudioFile } from '../../src/main/services/mp4-muxer';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';

const execFileAsync = promisify(execFile);
const FFMPEG = process.platform === 'win32'
  ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe')
  : 'ffmpeg';
const FFPROBE = process.platform === 'win32'
  ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe')
  : 'ffprobe';

describe('Phase 1C: In-process WAV probe, Float32 audio mixer, and M4A container builder', () => {
  it('preserves centre-only speech by using the stereo downmix for surround WAV input', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-centre-channel-'));
    try {
      const sourcePath = path.join(root, 'dialogue.wav');
      await execFileAsync(FFMPEG, [
        '-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=0|0|0.4*sin(2*PI*660*t)|0|0|0:s=48000:d=0.1:c=5.1',
        '-c:a', 'pcm_s16le', sourcePath,
      ]);
      const plan = { durationMs: 100, clips: [{
        sourcePath, clipId: '10000000-0000-4000-8000-000000000001', assetId: '20000000-0000-4000-8000-000000000001',
        role: 'dialogue' as const, startMs: 0, endMs: 100, sourceOffsetMs: 0, volume: 1,
      }] };
      const output = path.join(root, 'stereo.wav');
      const adapter = new FFmpegAdapter({ ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
      await adapter.renderAlignedSoundtrack(plan, output, new AbortController().signal);
      const bytes = await readFile(output);
      const info = probeWavBytes(bytes);
      expect(info).toMatchObject({ channels: 2, frameCount: 4800 });
      const stereo = new Int16Array(bytes.buffer, bytes.byteOffset + info.dataOffset, info.frameCount * 2);
      expect(Math.max(...stereo)).toBeGreaterThan(1000);
      expect(await mixWavAudioPlanToStereoFloat32(plan)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('probes PCM16 WAV metadata in microseconds and rejects non-WAV bytes', () => {
    const pcm = new Float32Array(48_000 * 2); // 1.0s stereo 48kHz
    for (let i = 0; i < 48_000; i++) {
      const s = Math.sin((2 * Math.PI * 440 * i) / 48_000) * 0.5;
      pcm[i * 2] = s;
      pcm[i * 2 + 1] = -s;
    }
    const wav = encodeStereoPcm16Wav(pcm, 48_000);
    const info = probeWavBytes(wav);
    expect(info).toMatchObject({
      codecName: 'pcm_s16le',
      sampleRate: 48_000,
      channels: 2,
      bitsPerSample: 16,
    });
    expect(info.durationSeconds).toBeCloseTo(1.0, 5);
    expect(() => probeWavBytes(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toThrow();
  });

  it('matches FFmpeg renderAlignedSoundtrack sample count and waveform accuracy (SNR >= 55 dB)', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-audio-mix-parity-'));
    try {
      const clip1Path = path.join(root, 'clip1.wav');
      const clip2Path = path.join(root, 'clip2.wav');
      await execFileAsync(FFMPEG, [
        '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.0',
        '-ac', '1', '-c:a', 'pcm_s16le', clip1Path,
      ], { timeout: 10_000 });
      await execFileAsync(FFMPEG, [
        '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=0.8',
        '-ac', '2', '-c:a', 'pcm_s16le', clip2Path,
      ], { timeout: 10_000 });

      const plan = {
        durationMs: 1500,
        preserveSilentTail: true,
        clips: [
          {
            clipId: '10000000-0000-4000-8000-000000000001',
            assetId: '20000000-0000-4000-8000-000000000001',
            role: 'dialogue' as const,
            sourcePath: clip1Path,
            startMs: 100,
            endMs: 900,
            sourceOffsetMs: 50,
            volume: 0.75,
          },
          {
            clipId: '10000000-0000-4000-8000-000000000002',
            assetId: '20000000-0000-4000-8000-000000000002',
            role: 'bgm' as const,
            sourcePath: clip2Path,
            startMs: 400,
            endMs: 1100,
            sourceOffsetMs: 0,
            volume: 0.4,
            gainEnvelope: [
              { timeMs: 0, gain: 0 },
              { timeMs: 350, gain: 1 },
              { timeMs: 700, gain: 0.2 },
            ],
          },
        ],
      };

      const started = performance.now();
      const mixed = await mixWavAudioPlanToStereoFloat32(plan);
      const mixMs = performance.now() - started;
      expect(mixed).not.toBeNull();
      expect(mixed!.sampleRate).toBe(48_000);
      expect(mixed!.channels).toBe(2);
      expect(mixed!.interleaved.length).toBe(1500 * 48 * 2);
      expect(mixMs).toBeLessThan(200);

      // Compare against genuine FFmpeg renderAlignedSoundtrack (in-process path explicitly disabled)!
      const ffOut = path.join(root, 'ffmpeg-ref.wav');
      const adapter = new FFmpegAdapter({ ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
      const prevEnv = process.env.PANDA_STAGE_EXPORT_INPROCESS_AUDIO;
      process.env.PANDA_STAGE_EXPORT_INPROCESS_AUDIO = '0';
      try {
        await adapter.renderAlignedSoundtrack(plan, ffOut, new AbortController().signal);
      } finally {
        if (prevEnv === undefined) delete process.env.PANDA_STAGE_EXPORT_INPROCESS_AUDIO;
        else process.env.PANDA_STAGE_EXPORT_INPROCESS_AUDIO = prevEnv;
      }
      const ffBytes = Uint8Array.from(await readFile(ffOut));
      const ffWav = probeWavBytes(ffBytes);
      expect(ffWav.sampleRate).toBe(48_000);
      expect(ffWav.channels).toBe(2);
      const ffSamples = new Int16Array(ffBytes.buffer, ffBytes.byteOffset + ffWav.dataOffset, ffWav.dataBytes / 2);
      expect(ffSamples.length).toBe(mixed!.interleaved.length);

      let signalPower = 0;
      let noisePower = 0;
      let staticSignalPower = 0;
      let staticNoisePower = 0;
      const staticStart = 100 * 48 * 2;
      const staticEnd = 400 * 48 * 2;
      for (let i = 0; i < ffSamples.length; i++) {
        const ref = ffSamples[i]! / 32768;
        const got = Math.max(-1, Math.min(1, mixed!.interleaved[i]!));
        signalPower += ref * ref;
        const diff = got - ref;
        noisePower += diff * diff;
        if (i >= staticStart && i < staticEnd) {
          staticSignalPower += ref * ref;
          staticNoisePower += diff * diff;
        }
      }
      // Static 48 kHz region (mono upmix + trim + volume) matches real FFmpeg at ~74.7 dB (near dithered 16-bit floor).
      const staticSnrDb = staticNoisePower === 0 ? 120 : 10 * Math.log10(staticSignalPower / staticNoisePower);
      expect(staticSnrDb).toBeGreaterThanOrEqual(70);
      // Full mix including gainEnvelope matches real FFmpeg at ~62.7 dB (FFmpeg steps envelopes every 48 samples / 1 ms).
      const snrDb = noisePower === 0 ? 120 : 10 * Math.log10(signalPower / noisePower);
      expect(snrDb).toBeGreaterThanOrEqual(60);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('falls back cleanly to FFmpeg for non-48 kHz or playbackRate != 1 WAV clips', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-audio-fallback-'));
    try {
      const wav44k = path.join(root, 'clip44k.wav');
      await execFileAsync(FFMPEG, [
        '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=0.2',
        '-ac', '2', '-c:a', 'pcm_s16le', wav44k,
      ], { timeout: 10_000 });
      expect(
        await mixWavAudioPlanToStereoFloat32({
          durationMs: 200,
          clips: [{
            clipId: '10000000-0000-4000-8000-000000000009',
            assetId: '20000000-0000-4000-8000-000000000009',
            role: 'dialogue',
            sourcePath: wav44k,
            startMs: 0,
            endMs: 200,
            sourceOffsetMs: 0,
            volume: 1,
          }],
        }),
      ).toBeNull();

      const wav48k = path.join(root, 'clip48k.wav');
      await writeFile(wav48k, encodeStereoPcm16Wav(new Float32Array(48_000 * 2 * 0.2), 48_000));
      expect(
        await mixWavAudioPlanToStereoFloat32({
          durationMs: 200,
          clips: [{
            clipId: '10000000-0000-4000-8000-000000000010',
            assetId: '20000000-0000-4000-8000-000000000010',
            role: 'dialogue',
            sourcePath: wav48k,
            startMs: 0,
            endMs: 200,
            sourceOffsetMs: 0,
            volume: 1,
            playbackRate: 1.25,
          }],
        }),
      ).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('builds a valid standalone +faststart M4A from raw AAC frames', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-m4a-build-'));
    try {
      const refM4a = path.join(root, 'ref.m4a');
      await execFileAsync(FFMPEG, [
        '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=520:sample_rate=48000:duration=0.5',
        '-c:a', 'aac', '-b:a', '192k', '-ac', '2', refM4a,
      ], { timeout: 10_000 });
      const refBytes = Uint8Array.from(await readFile(refM4a));
      const parsed = parseMp4AudioFile(refBytes);
      const built = buildFaststartAudioM4a({
        sampleRate: parsed.sampleRate,
        channels: parsed.channels,
        audioSpecificConfig: parsed.audioSpecificConfig,
        samples: parsed.samples.map((s) => ({
          data: refBytes.subarray(s.offset, s.offset + s.size),
          duration: s.duration,
        })),
      });
      const builtPath = path.join(root, 'built.m4a');
      await writeFile(builtPath, built);

      const { stderr } = await execFileAsync(FFMPEG, [
        '-v', 'error', '-xerror', '-err_detect', 'explode',
        '-i', builtPath, '-f', 'null', '-',
      ], { timeout: 10_000 });
      expect(stderr.trim()).toBe('');

      const { stdout } = await execFileAsync(FFPROBE, [
        '-v', 'error', '-show_streams', '-of', 'json', builtPath,
      ], { timeout: 10_000 });
      const streams = (JSON.parse(stdout) as { streams: Array<Record<string, unknown>> }).streams;
      expect(streams).toHaveLength(1);
      expect(streams[0]).toMatchObject({ codec_name: 'aac', sample_rate: '48000', channels: 2 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
