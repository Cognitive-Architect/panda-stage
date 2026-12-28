import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  decodeWavMouthPosePcm,
  detectWavSilences,
} from '../../src/main/services/wav-audio-analysis';
import { analyzeMouthPosePcm } from '../../src/main/services/analyze-mouth-pose-pcm';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';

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
  it('detects leading, middle, and EOF trailing silences matching FFmpeg -50dB / 0.05s thresholds', () => {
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

    const result = detectWavSilences(wav);
    expect(result.silenceStartsSeconds).toHaveLength(3);
    expect(result.silenceEndsSeconds).toHaveLength(2); // EOF silence has no end
    expect(result.silenceStartsSeconds[0]).toBeCloseTo(0, 2);
    expect(result.silenceEndsSeconds[0]).toBeCloseTo(0.15, 2);
    expect(result.leadingSilenceEndSeconds).toBeCloseTo(0.15, 2);
    expect(result.silenceStartsSeconds[1]).toBeCloseTo(0.55, 2);
    expect(result.silenceEndsSeconds[1]).toBeCloseTo(0.9, 2);
    expect(result.silenceStartsSeconds[2]).toBeCloseTo(1.15, 2);
  });

  it('decodes and downsamples multi-formant 48kHz stereo WAV to 8kHz mono PCM with anti-aliasing', () => {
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

    const pcm = decodeWavMouthPosePcm(wav, 0, 1_200);
    expect(pcm.byteLength).toBe(Math.round(1_200 * 8) * 2);
    const segments = analyzeMouthPosePcm(pcm, 1_200);
    expect(segments.map((s) => s.category)).toEqual(['rest', 'wide', 'round', 'open']);

    // Sliced range starting at 560ms for 320ms yields only the 'round' region
    const sliced = decodeWavMouthPosePcm(wav, 560, 320);
    const slicedSegments = analyzeMouthPosePcm(sliced, 320);
    expect(slicedSegments.every((s) => s.category === 'round')).toBe(true);
  });

  it.skipIf(process.platform !== 'win32')('matches real FFmpegAdapter analyzeAudioTiming without spawning ffmpeg for WAV', async () => {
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
      await inProcessAdapter.decodeMouthPosePcm(wavPath, pcmPath, 0, 1_000, new AbortController().signal);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
