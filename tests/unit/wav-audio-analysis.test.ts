import path from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  analyzeWavDialogueEnergy,
  decodeWavMouthPosePcm,
  detectWavSilences,
} from '../../src/main/services/wav-audio-analysis';
import {
  analyzeMouthPosePcm,
  dialogueAnalysisCacheKey,
  dialogueEnergy,
} from '../../src/main/services/analyze-mouth-pose-pcm';
import { IncrementalAudioMixCache } from '../../src/main/services/audio-incremental-mix';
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

describe('#2746 native-sample-rate WAV dialogue energy analysis', () => {
  it.each([22_050, 44_100, 48_000])(
    'analyzes mono and anti-phase stereo identically at %i Hz without cancellation',
    async (sampleRate) => {
      const pattern = (sec: number) => {
        const ms = sec * 1000;
        if (ms < 80 || (ms >= 200 && ms < 280)) return 0; // silent pauses
        if (ms < 200) return 0.65 * Math.sin(2 * Math.PI * 440 * sec); // strong voiced
        return 0.25 * Math.sin(2 * Math.PI * 440 * sec); // mid voiced
      };
      const mono = buildPcm16Wav({ sampleRate, channels: 1, durationMs: 400, sampleAt: (sec) => pattern(sec) });
      const inPhase = buildPcm16Wav({ sampleRate, channels: 2, durationMs: 400, sampleAt: (sec) => pattern(sec) });
      const antiPhase = buildPcm16Wav({
        sampleRate,
        channels: 2,
        durationMs: 400,
        sampleAt: (sec, ch) => (ch === 0 ? pattern(sec) : -pattern(sec)),
      });

      const monoRes = await analyzeWavDialogueEnergy(mono);
      const inPhaseRes = await analyzeWavDialogueEnergy(inPhase);
      const antiPhaseRes = await analyzeWavDialogueEnergy(antiPhase);

      expect(monoRes.sampleRate).toBe(sampleRate);
      expect(antiPhaseRes.sampleRate).toBe(sampleRate);
      expect(antiPhaseRes.levels).toHaveLength(10);
      expect(antiPhaseRes.levels).toEqual(inPhaseRes.levels);
      for (let i = 0; i < monoRes.levels.length; i++) {
        expect(antiPhaseRes.levels[i]!.timeMs).toBe(i * 40);
        expect(antiPhaseRes.levels[i]!.level).toBeCloseTo(monoRes.levels[i]!.level, 4);
      }
      // Silence windows stay 0, voiced windows are non-zero (anti-phase speech never disappears)
      expect(antiPhaseRes.levels[0]!.level).toBe(0);
      expect(antiPhaseRes.levels[1]!.level).toBe(0);
      expect(antiPhaseRes.levels[2]!.level).toBeGreaterThan(0.8);
      expect(antiPhaseRes.levels[5]!.level).toBe(0);
      expect(antiPhaseRes.levels[7]!.level).toBeGreaterThan(0.2);

      // Mouth-pose PCM decode + acoustic analysis also preserves anti-phase stereo within <=1 frame
      const monoPcm = await decodeWavMouthPosePcm(mono, 0, 400);
      const antiPcm = await decodeWavMouthPosePcm(antiPhase, 0, 400);
      const monoPoses = await analyzeMouthPosePcm(monoPcm, 400, undefined, 'open-close');
      const antiPoses = await analyzeMouthPosePcm(antiPcm, 400, undefined, 'open-close');
      expect(antiPoses).toEqual(monoPoses);
    },
  );

  it('preserves <40ms short clips and weak partial tail frames in both native WAV analysis and PCM mouth pose', async () => {
    // 1. Short 20ms clip (<40ms) at 22.05 kHz
    const shortWav = buildPcm16Wav({
      sampleRate: 22_050,
      channels: 1,
      durationMs: 20,
      sampleAt: (sec) => 0.35 * Math.sin(2 * Math.PI * 350 * sec),
    });
    const shortAnalysis = await analyzeWavDialogueEnergy(shortWav);
    expect(shortAnalysis.analyzedDurationMs).toBeCloseTo(20, 1);
    expect(shortAnalysis.levels).toEqual([{ timeMs: 0, level: 1 }]);

    const shortPcm = await decodeWavMouthPosePcm(shortWav, 0, 20);
    const shortPoses = await analyzeMouthPosePcm(shortPcm, 20, undefined, 'open-close');
    expect(shortPoses).toEqual([{ startMs: 0, endMs: 20, category: 'open' }]);

    // 2. Weak 15ms tail after 120ms loud speech (total 135ms, tail at ~7.5% of peak > 4.5% threshold)
    // If diluted by full 40ms window, 0.075 * sqrt(15/40) = 0.0459 (barely above or below threshold depending on phase).
    // Use 10ms tail at 7% of peak: diluted would be 0.07 * sqrt(10/40) = 0.035 < 0.045 (DROPPED!),
    // whereas per-window actual sample count preserves 0.07 > 0.045!
    const weakTailWav = buildPcm16Wav({
      sampleRate: 44_100,
      channels: 1,
      durationMs: 130,
      sampleAt: (sec) => {
        const ms = sec * 1000;
        const amp = ms < 120 ? 0.8 : 0.056; // 7% of peak in the final 10ms tail [120..130ms]
        return amp * Math.sin(2 * Math.PI * 400 * sec);
      },
    });
    const tailAnalysis = await analyzeWavDialogueEnergy(weakTailWav);
    expect(tailAnalysis.levels).toHaveLength(4); // [0, 40, 80, 120]
    expect(tailAnalysis.levels[3]!.timeMs).toBe(120);
    expect(tailAnalysis.levels[3]!.level).toBeGreaterThan(0.05);

    const tailPcm = await decodeWavMouthPosePcm(weakTailWav, 0, 130);
    const tailPoses = await analyzeMouthPosePcm(tailPcm, 130, undefined, 'open-close');
    expect(tailPoses.at(-1)).toMatchObject({ endMs: 130, category: 'open' });
  });

  it('analyzes distinct trims, durations, and playback rates separately with zero cumulative window drift', async () => {
    // 4.8s WAV at 44.1 kHz: silent except a sharp 80ms pulse at [400..480ms] and another at [4400..4480ms]
    const wav = buildPcm16Wav({
      sampleRate: 44_100,
      channels: 1,
      durationMs: 4_800,
      sampleAt: (sec) => {
        const ms = sec * 1000;
        const inPulse = (ms >= 400 && ms < 480) || (ms >= 4_400 && ms < 4_480);
        return inPulse ? 0.6 * Math.sin(2 * Math.PI * 440 * sec) : 0;
      },
    });

    // Slice 1: [360..560ms] -> pulse is at local [40..120ms] (windows 1 and 2)
    const slice1 = await analyzeWavDialogueEnergy(wav, { sourceOffsetMs: 360, sourceDurationMs: 200 });
    expect(slice1.levels.map((l) => l.level > 0)).toEqual([false, true, true, false, false]);

    // Slice 2: [0..200ms] -> completely silent, must not cross-contaminate with Slice 1
    const slice2 = await analyzeWavDialogueEnergy(wav, { sourceOffsetMs: 0, sourceDurationMs: 200 });
    expect(slice2.levels.every((l) => l.level === 0)).toBe(true);

    // Rate-shifted 1.13x across 100+ windows: pulse at source 4400ms maps to 4400 / 1.13 = 3893.8ms -> window 97 (3880..3920ms)
    const fast = await analyzeWavDialogueEnergy(wav, { playbackRate: 1.13 });
    const pulseWindows = fast.levels.filter((l) => l.timeMs >= 3_600 && l.level > 0).map((l) => l.timeMs);
    expect(pulseWindows.length).toBeGreaterThanOrEqual(2);
    // Expected playback time 3893.8ms..3964.6ms -> within <=1 frame (40ms) of 3880..3960ms with zero cumulative drift
    expect(Math.abs(pulseWindows[0]! - 3_880)).toBeLessThanOrEqual(40);

    // Also verify dialogueEnergy() with non-integer rate matches audio-position windowing without drift
    const stereo = new Float32Array(Math.round(4.8 * 44_100) * 2);
    for (let f = 0; f < stereo.length / 2; f++) {
      const ms = (f / 44_100) * 1000;
      const v = (ms >= 4_400 && ms < 4_480) ? 0.6 * Math.sin(2 * Math.PI * 440 * (f / 44_100)) : 0;
      stereo[f * 2] = v;
      stereo[f * 2 + 1] = -v; // anti-phase
    }
    const energyFromClip = dialogueEnergy(
      { sampleRate: 44_100, frameCount: stereo.length / 2, stereo },
      Math.round(4_800 / 1.13),
      { playbackRate: 1.13 },
    );
    const clipPulseWindows = energyFromClip.filter((l) => l.timeMs >= 3_600 && l.level > 0).map((l) => l.timeMs);
    expect(clipPulseWindows[0]).toBe(pulseWindows[0]);

    // Cache keys strictly separate sha256, offset, duration, rate, and preservePitch
    const kBase = dialogueAnalysisCacheKey({ sha256: 'a'.repeat(64) });
    expect(dialogueAnalysisCacheKey({ sha256: 'a'.repeat(64), sourceOffsetMs: 40 })).not.toBe(kBase);
    expect(dialogueAnalysisCacheKey({ sha256: 'a'.repeat(64), sourceDurationMs: 200 })).not.toBe(kBase);
    expect(dialogueAnalysisCacheKey({ sha256: 'a'.repeat(64), playbackRate: 1.1 })).not.toBe(kBase);
    expect(dialogueAnalysisCacheKey({ sha256: 'a'.repeat(64), preservePitch: true })).not.toBe(kBase);
    expect(dialogueAnalysisCacheKey({ sha256: 'b'.repeat(64) })).not.toBe(kBase);
  });

  it('analyzes 50 supported WAVs (22.05/44.1/48 kHz) with 0 FFmpeg spawns while keeping 48kHz mix cache clean', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-w03a-50wav-'));
    try {
      const rates = [22_050, 44_100, 48_000] as const;
      const files: { path: string; sha256: string; rate: number }[] = [];
      for (let i = 0; i < 50; i++) {
        const rate = rates[i % rates.length]!;
        const channels = i % 3 === 0 ? 2 : 1;
        const wav = buildPcm16Wav({
          sampleRate: rate,
          channels,
          durationMs: 320,
          sampleAt: (sec, ch) => {
            const ms = sec * 1000;
            if (ms < 80) return 0;
            const v = 0.45 * Math.sin(2 * Math.PI * (300 + i * 5) * sec);
            return channels === 2 && ch === 1 ? -v : v; // anti-phase stereo
          },
        });
        const filePath = path.join(dir, `line-${i}.wav`);
        await writeFile(filePath, wav);
        files.push({ path: filePath, sha256: `sha-${String(i).padStart(60, '0')}`, rate });
      }

      // Nonexistent ffmpeg/ffprobe paths prove ZERO external process spawns!
      const adapter = new FFmpegAdapter({
        ffmpegPath: path.join(dir, 'nonexistent-ffmpeg.exe'),
        ffprobePath: path.join(dir, 'nonexistent-ffprobe.exe'),
      });

      const firstStart = performance.now();
      for (const item of files) {
        const res = await adapter.prepareDialogueAudio(item.path, item.sha256, () => {});
        expect(res).not.toBeNull();
        expect(res!.source).toBe('wav-native');
        expect(res!.sampleRate).toBe(item.rate);
        expect(res!.levels).toHaveLength(8);
        expect(res!.levels[0]!.level).toBe(0);
        expect(res!.levels[2]!.level).toBeGreaterThan(0.5);
      }
      const firstMs = performance.now() - firstStart;

      // Second pass hits cache (same version + params)
      const reuseStart = performance.now();
      for (const item of files) {
        const res = await adapter.prepareDialogueAudio(item.path, item.sha256, () => {});
        expect(res?.source).toBe('cache');
      }
      const reuseMs = performance.now() - reuseStart;
      expect(reuseMs).toBeLessThanOrEqual(firstMs + 5);
      expect(adapter.getProcessDiagnostics().totalStarted).toBe(0);

      // Verify formal 48kHz mix cache is NOT polluted by 22.05kHz WAV analysis:
      const decodeSpy = async () => null;
      const mixCache = new IncrementalAudioMixCache({ decodeNonWavToStereo48k: decodeSpy });
      const wav22 = files.find((f) => f.rate === 22_050)!;
      const nativeAnalysis = await mixCache.analyzeDialogueVoice(wav22.path, wav22.sha256, () => {});
      expect(nativeAnalysis?.source).toBe('wav-native');
      expect(mixCache.bytesUsed).toBe(0); // Formal 48kHz clip/window cache untouched!

      // Same source with different duration/offset/rate must NOT reuse cached analysis
      const trimmed = await mixCache.analyzeDialogueVoice(wav22.path, wav22.sha256, () => {}, {
        sourceOffsetMs: 80,
        sourceDurationMs: 120,
      });
      expect(trimmed?.source).toBe('wav-native');
      expect(trimmed?.levels).toHaveLength(3);
      expect(trimmed?.levels.every((l) => l.level > 0)).toBe(true);
      for (const durationMs of [40, 80]) {
        const capped = await mixCache.analyzeDialogueVoice(wav22.path, wav22.sha256, () => {}, {
          sourceOffsetMs: 80,
          sourceDurationMs: 120,
          durationMs,
        });
        expect(capped?.durationMs).toBe(durationMs);
        expect(capped?.levels).toHaveLength(durationMs / 40);
      }
      for (const [playbackRate, durationMs] of [[1.4, 120], [0.81, 40]] as const) {
        const adjusted = await mixCache.analyzeDialogueVoice(wav22.path, wav22.sha256, () => {}, {
          sourceDurationMs: 200,
          playbackRate,
          durationMs,
        });
        expect(adjusted?.levels).toHaveLength(durationMs / 40);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('delegates unsupported WAV encodings to compatible fallback and isolates corrupt input without affecting siblings', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-w03a-fallback-'));
    try {
      // Unsupported ADPCM WAV header (format code 2)
      const adpcm = buildPcm16Wav({ sampleRate: 22_050, channels: 1, durationMs: 160, sampleAt: () => 0.3 });
      adpcm.writeUInt16LE(2, 20);
      const adpcmPath = path.join(dir, 'adpcm.wav');
      await writeFile(adpcmPath, adpcm);

      const goodPath = path.join(dir, 'good.wav');
      await writeFile(
        goodPath,
        buildPcm16Wav({ sampleRate: 22_050, channels: 1, durationMs: 160, sampleAt: (t) => 0.5 * Math.sin(2 * Math.PI * 300 * t) }),
      );

      let fallbackCalls = 0;
      const fallbackCache = new IncrementalAudioMixCache({
        decodeNonWavToStereo48k: async (src) => {
          fallbackCalls += 1;
          if (src === adpcmPath) return null; // simulate corrupt/undecodable file
          return null;
        },
      });
      const badRes = await fallbackCache.analyzeDialogueVoice(adpcmPath, 'b'.repeat(64), () => {});
      expect(badRes).toBeNull();
      expect(fallbackCalls).toBe(1);

      // Sibling valid WAV still analyzes cleanly with 0 additional fallback calls
      const goodRes = await fallbackCache.analyzeDialogueVoice(goodPath, 'g'.repeat(64), () => {});
      expect(goodRes?.source).toBe('wav-native');
      expect(goodRes?.levels).toHaveLength(4);
      expect(fallbackCalls).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
