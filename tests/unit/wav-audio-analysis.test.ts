import path from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  decodeWavMouthPosePcm,
  detectWavSilences,
} from '../../src/main/services/wav-audio-analysis';
import { analyzeMouthPosePcm } from '../../src/main/services/analyze-mouth-pose-pcm';
import { FFmpegAdapter, NodeProcessRunner } from '../../src/main/services/FFmpegAdapter';

function buildPcm16Wav(options: {
  sampleRate: number;
  channels: number;
  durationMs: number;
  sampleAt: (sec: number, channel: number) => number;
}): Buffer {
  const { sampleRate, channels, durationMs, sampleAt } = options;
  const frameCount = Math.round((sampleRate * durationMs) / 1000);
  const dataBytes = frameCount * channels * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  let pos = 44;
  for (let f = 0; f < frameCount; f++) {
    const sec = f / sampleRate;
    for (let ch = 0; ch < channels; ch++) {
      const clamped = Math.max(-1, Math.min(1, sampleAt(sec, ch)));
      buf.writeInt16LE(Math.round(clamped * 32767), pos);
      pos += 2;
    }
  }
  return buf;
}

describe('Phase D2 in-process WAV silence detection and 8kHz mouth-pose decoding', () => {
  it('can cancel a long mouth-pose classification after decoding', async () => {
    const controller = new AbortController();
    const pcm = Buffer.alloc(2 * 8_000 * 120, 0x20);
    setImmediate(() => controller.abort());
    await expect(analyzeMouthPosePcm(pcm, 120_000, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('honors cancellation on the next event-loop turn during in-memory WAV analysis', async () => {
    const wav = buildPcm16Wav({ sampleRate: 48_000, channels: 1, durationMs: 4_000, sampleAt: () => 0.2 });
    const adapter = new FFmpegAdapter();
    const controller = new AbortController();
    setImmediate(() => controller.abort());
    const decoding = adapter.decodeMouthPosePcmFromWavBytes(wav, 0, 4_000, controller.signal);
    const timing = adapter.analyzeAudioTiming('in-memory.wav', controller.signal, wav);
    await Promise.all([
      expect(decoding.then(pcm => pcm?.length)).rejects.toMatchObject({ name: 'AbortError' }),
      expect(timing).rejects.toMatchObject({ code: 'PROCESS_CANCELLED' }),
    ]);
  });

  // Adjacent sample values on either side of the bundled FFmpeg's -50 dB cutoff.
  it.each([
    ['u8', 1, 0, 1],
    ['s16', 2, 102, 103],
    ['s24', 3, 26_527, 26_528],
    ['s32', 4, 6_790_938, 6_790_939],
    ['f32', 4, 0.00316, 0.00317],
  ] as const)('matches the 50 ms boundary and 8 kHz duration for %s', async (format, stride, quiet, voiced) => {
    const wav = buildPcm16Wav({ sampleRate: 8_000, channels: 1, durationMs: 100 * stride, sampleAt: () => 0 });
    wav.writeUInt16LE(format === 'f32' ? 3 : 1, 20);
    wav.writeUInt32LE(8_000 * stride, 28);
    wav.writeUInt16LE(stride, 32);
    wav.writeUInt16LE(stride * 8, 34);
    for (let i = 0; i < 1_600; i++) {
      // 49 ms quiet (ignored), 51 ms voiced, 50 ms quiet, 50 ms voiced.
      const value = (i < 392 || (i >= 800 && i < 1_200) ? quiet : voiced) * (i % 2 ? 1 : -1);
      const pos = 44 + i * stride;
      if (format === 'u8') wav.writeUInt8(128 + value, pos);
      else if (format === 'f32') wav.writeFloatLE(value, pos);
      else wav.writeIntLE(value, pos, stride);
    }
    expect(await detectWavSilences(wav)).toMatchObject({ silenceStartsSeconds: [0.1], silenceEndsSeconds: [0.15] });
    expect(await decodeWavMouthPosePcm(wav, 100, 150)).toHaveLength(1_600); // Clipped at EOF.
  });

  it('detects leading, middle, and EOF trailing silences matching FFmpeg -50dB / 0.05s thresholds', async () => {
    const wav = buildPcm16Wav({
      sampleRate: 48_000,
      channels: 2,
      durationMs: 1_400,
      sampleAt: (sec) => {
        // [0..150ms] silent, [150..350ms] voiced, [350..380ms] 30ms gap (<50ms, ignored),
        // [380..550ms] voiced, [550..900ms] silent, [900..1150ms] voiced, [1150..1400ms] trailing silence
        const ms = sec * 1000;
        if (ms < 150) return 0;
        if (ms >= 350 && ms < 380) return 0;
        if (ms >= 550 && ms < 900) return 0;
        if (ms >= 1150) return 0;
        return 0.5 * Math.sin(2 * Math.PI * 440 * sec);
      },
    });

    const result = await detectWavSilences(wav);
    expect(result.silenceStartsSeconds).toHaveLength(3);
    expect(result.silenceEndsSeconds).toHaveLength(3);
    expect(result.silenceStartsSeconds[0]).toBeCloseTo(0, 2);
    expect(result.silenceEndsSeconds[0]).toBeCloseTo(0.15, 2);
    expect(result.leadingSilenceEndSeconds).toBeCloseTo(0.15, 2);
    expect(result.silenceStartsSeconds[1]).toBeCloseTo(0.55, 2);
    expect(result.silenceEndsSeconds[1]).toBeCloseTo(0.9, 2);
    expect(result.silenceStartsSeconds[2]).toBeCloseTo(1.15, 2);
    expect(result.silenceEndsSeconds[2]).toBe(1.4);
  });

  it('decodes and downsamples multi-formant 48kHz stereo WAV to 8kHz mono PCM with anti-aliasing', async () => {
    // 1.2s stereo WAV with 4 distinct vowels/rests + strong 6kHz sibilant noise that must not alias
    const wav = buildPcm16Wav({
      sampleRate: 48_000,
      channels: 2,
      durationMs: 1_200,
      sampleAt: (sec) => {
        const ms = sec * 1000;
        if (ms < 240) return 0; // rest
        if (ms < 560) {
          // wide: strong F2 @ 2100 Hz + 6kHz component (must be filtered out before 8kHz downsample)
          return 0.35 * Math.sin(2 * Math.PI * 340 * sec)
            + 0.45 * Math.sin(2 * Math.PI * 2100 * sec)
            + 0.2 * Math.sin(2 * Math.PI * 6000 * sec);
        }
        if (ms < 880) {
          // round: low F1 @ 420 Hz, low F2 @ 1100 Hz
          return 0.55 * Math.sin(2 * Math.PI * 420 * sec)
            + 0.15 * Math.sin(2 * Math.PI * 1100 * sec);
        }
        // open: higher F1 @ 740 Hz, mid F2 @ 1300 Hz
        return 0.55 * Math.sin(2 * Math.PI * 740 * sec)
          + 0.25 * Math.sin(2 * Math.PI * 1300 * sec);
      },
    });

    const pcm = await decodeWavMouthPosePcm(wav, 0, 1_200);
    expect(pcm.byteLength).toBe(Math.round(1_200 * 8) * 2);
    const segments = await analyzeMouthPosePcm(pcm, 1_200);
    expect(segments.map((s) => s.category)).toEqual(['rest', 'wide', 'round', 'open']);

    // Sliced range starting at 560ms for 320ms yields only the 'round' region
    const sliced = await decodeWavMouthPosePcm(wav, 560, 320);
    const slicedSegments = await analyzeMouthPosePcm(sliced, 320);
    expect(slicedSegments.every((s) => s.category === 'round')).toBe(true);
  });

  it.skipIf(process.platform !== 'win32')('matches a real FFmpeg runner in memory and reports damaged input on fallback', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-d2-wav-'));
    try {
      const wav = buildPcm16Wav({
        sampleRate: 16_000,
        channels: 1,
        durationMs: 1_000,
        sampleAt: (sec) => {
          const ms = sec * 1000;
          return ms >= 300 && ms < 650 ? 0 : 0.4 * Math.sin(2 * Math.PI * 300 * sec);
        },
      });
      const wavPath = path.join(dir, 'sample.wav');
      await writeFile(wavPath, wav);
      // Use a nonexistent ffmpegPath to PROVE FFmpeg is never spawned for valid WAV!
      const inProcessAdapter = new FFmpegAdapter({ ffmpegPath: path.join(dir, 'nonexistent-ffmpeg.exe') });
      const timing = await inProcessAdapter.analyzeAudioTiming(wavPath);
      expect(timing.silenceStartsSeconds).toHaveLength(1);
      expect(timing.silenceEndsSeconds).toHaveLength(1);
      expect(timing.silenceStartsSeconds[0]).toBeCloseTo(0.3, 2);
      expect(timing.silenceEndsSeconds[0]).toBeCloseTo(0.65, 2);

      const pcmPath = path.join(dir, 'out.s16le');
      const signal = new AbortController().signal;
      await inProcessAdapter.decodeMouthPosePcm(wavPath, pcmPath, 0, 1_000, signal);

      const ffmpegPath = path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe');
      const reference = new FFmpegAdapter({ ffmpegPath, runner: new NodeProcessRunner() });
      expect(await reference.decodeMouthPosePcmFromWavBytes(wav, 0, 1_000, signal)).toBeNull();
      const externalTiming = await reference.analyzeAudioTiming(wavPath);
      expect(externalTiming.stderr).toContain('silence_end');
      // FFmpeg rounds timestamps in its log. Compare the exact source sample positions.
      const sample = (seconds: number) => Math.round(seconds * 16_000);
      expect(externalTiming.silenceStartsSeconds.map(sample)).toEqual(timing.silenceStartsSeconds.map(sample));
      expect(externalTiming.silenceEndsSeconds.map(sample)).toEqual(timing.silenceEndsSeconds.map(sample));
      const referencePcm = path.join(dir, 'reference.s16le');
      await reference.decodeMouthPosePcm(wavPath, referencePcm, 0, 1_000, signal);
      const poses = await analyzeMouthPosePcm(await readFile(pcmPath), 1_000);
      expect(poses.map(pose => pose.category)).toEqual(['round', 'rest', 'round']);
      expect(poses).toEqual(await analyzeMouthPosePcm(await readFile(referencePcm), 1_000));

      const damaged = path.join(dir, 'damaged.wav');
      const truncated = wav.subarray(0, 24);
      await writeFile(damaged, truncated);
      const fallback = new FFmpegAdapter({ ffmpegPath });
      expect(await fallback.decodeMouthPosePcmFromWavBytes(truncated, 0, 1_000, signal)).toBeNull();
      await expect(fallback.analyzeAudioTiming(damaged)).rejects.toMatchObject({ code: 'PROBE_FAILED' });
      expect(await readFile(damaged)).toEqual(truncated);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

it('uses one local WAV decode for distinct open-close and strength drafts, keeping actual silent intervals', async () => {
  const wav = buildPcm16Wav({ sampleRate: 48_000, channels: 1, durationMs: 400,
    sampleAt: t => (t < .08 || t >= .32 ? 0 : t < .20 ? .08 : .65) * Math.sin(2 * Math.PI * 300 * t) });
  const pcm = await decodeWavMouthPosePcm(wav, 0, 400);
  expect(pcm).not.toBeNull();
  const binary = await analyzeMouthPosePcm(pcm!, 400, undefined, 'open-close');
  const energy = await analyzeMouthPosePcm(pcm!, 400, undefined, 'energy');
  expect(binary.map(segment => segment.category)).toEqual(['rest', 'open', 'rest']);
  expect(energy.map(segment => segment.category)).toEqual(['rest', 'closed', 'wide', 'rest']);
  expect(binary[0]?.endMs).toBe(80);
  expect(energy.at(-1)?.startMs).toBe(320);
});
