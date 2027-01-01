import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ExportAudioMixPlan } from '../../src/shared/audio-mix-types';
import {
  IncrementalAudioMixCache,
  type AudioDecodeOptions,
  type DecodedStereoClip,
} from '../../src/main/services/audio-incremental-mix';
import {
  trySegmentedSoundtrack,
  type FastAacSegmentEncoder,
} from '../../src/main/services/export-aac-segments';
import { buildFaststartAudioM4a, parseMp4AudioFile, type Mp4AudioTrackInput } from '../../src/main/services/mp4-muxer';

const AAC_LC_48K_STEREO_ASC = new Uint8Array([0x11, 0x90]);

function makeSyntheticAacTrack(
  frameCount: number,
  editMediaTime: number,
  markerByte = 0x5a,
): Mp4AudioTrackInput {
  const packet = 1024;
  const primingPackets = Math.round(editMediaTime / packet);
  const contentPackets = Math.ceil(frameCount / packet);
  const totalPackets = primingPackets + contentPackets;
  const samples: Array<{ data: Uint8Array; duration: number }> = [];
  for (let i = 0; i < totalPackets; i++) {
    const isLast = i === totalPackets - 1;
    const rem = frameCount % packet;
    samples.push({
      data: new Uint8Array([markerByte, i & 0xff, (i >> 8) & 0xff, 0xaa]),
      duration: isLast && rem > 0 ? rem : packet,
    });
  }
  return {
    sampleRate: 48_000,
    channels: 2,
    audioSpecificConfig: AAC_LC_48K_STEREO_ASC,
    samples,
    editMediaTime,
  };
}

function makeConstantClip(durationSec: number, left: number, right: number): DecodedStereoClip {
  const frameCount = Math.round(durationSec * 48_000);
  const stereo = new Float32Array(frameCount * 2);
  for (let i = 0; i < frameCount; i++) {
    stereo[i * 2] = left;
    stereo[i * 2 + 1] = right;
  }
  return { sampleRate: 48_000, frameCount, stereo };
}

describe('#2721 fast audio encoding and incremental rate-shift mix', () => {
  it('recomputes only affected windows on single-line 1.03x pitch-preserving rework with canonical trim-first order', async () => {
    const decodeCalls: Array<{ sourcePath: string; opts: AudioDecodeOptions }> = [];
    const cache = new IncrementalAudioMixCache({
      windowMs: 10_000,
      decodeNonWavToStereo48k: async (sourcePath, opts) => {
        decodeCalls.push({ sourcePath, opts });
        if (sourcePath === '/bgm.mp3') return makeConstantClip(30, 0.1, -0.1);
        if (sourcePath === '/line1.mp3') return makeConstantClip(3, 0.2, 0.2);
        if (sourcePath === '/line2.mp3') {
          const val = opts.preservePitch ? 0.35 : 0.45;
          return makeConstantClip(3, val, -val);
        }
        if (sourcePath === '/line3.mp3') return makeConstantClip(3, 0.15, 0.15);
        return null;
      },
    });

    const basePlan: ExportAudioMixPlan = {
      durationMs: 30_000,
      preserveSilentTail: true,
      clips: [
        { clipId: 'c-bgm', assetId: 'a-bgm', role: 'bgm', sourcePath: '/bgm.mp3', startMs: 0, endMs: 30_000, sourceOffsetMs: 0, volume: 1 },
        { clipId: 'c-l1', assetId: 'a-l1', role: 'dialogue', sourcePath: '/line1.mp3', startMs: 2_000, endMs: 5_000, sourceOffsetMs: 0, volume: 1 },
        { clipId: 'c-l2', assetId: 'a-l2', role: 'dialogue', sourcePath: '/line2.mp3', startMs: 12_000, endMs: 15_000, sourceOffsetMs: 0, volume: 1 },
        { clipId: 'c-l3', assetId: 'a-l3', role: 'dialogue', sourcePath: '/line3.mp3', startMs: 22_000, endMs: 25_000, sourceOffsetMs: 0, volume: 1 },
      ],
    };

    const contentKeys = new Map([
      ['/bgm.mp3', 'hash-bgm'],
      ['/line1.mp3', 'hash-l1'],
      ['/line2.mp3', 'hash-l2'],
      ['/line3.mp3', 'hash-l3'],
    ]);

    const initial = (await cache.mixPlan(basePlan, { contentKeys }))!;
    expect(initial).not.toBeNull();
    expect(initial.stats.totalWindows).toBe(3);
    expect(initial.stats.recomputedWindows).toBe(3);

    decodeCalls.length = 0;

    // Replace ONLY line 2 with a 1.03x pitch-preserving trimmed clip
    const rateShiftedPlan: ExportAudioMixPlan = {
      ...basePlan,
      clips: [
        basePlan.clips[0]!,
        basePlan.clips[1]!,
        {
          clipId: 'c-l2',
          assetId: 'a-l2',
          role: 'dialogue',
          sourcePath: '/line2.mp3',
          startMs: 12_000,
          endMs: 15_000,
          sourceOffsetMs: 200,
          sourceEndMs: 3_290,
          playbackRate: 1.03,
          preservePitch: true,
          volume: 1,
        },
        basePlan.clips[3]!,
      ],
    };

    const reworked = (await cache.mixPlan(rateShiftedPlan, { contentKeys }))!;
    expect(reworked).not.toBeNull();
    expect(reworked.stats.reusedWindows).toBe(2);
    expect(reworked.stats.recomputedWindows).toBe(1);

    // Must pass exact canonical trim-first parameters to decoder for the rate-shifted clip
    expect(decodeCalls).toEqual([
      {
        sourcePath: '/line2.mp3',
        opts: {
          playbackRate: 1.03,
          preservePitch: true,
          sourceOffsetMs: 200,
          sourceDurationMs: 3_090,
          reverse: false,
        },
      },
    ]);

    // Windows 0 (0..10s) and 2 (20..30s) stay bit-identical
    const win0Samples = 10 * 48_000 * 2;
    for (let i = 0; i < win0Samples; i += 4096) {
      expect(reworked.interleaved[i]).toBe(initial.interleaved[i]);
    }
    const win2Start = 20 * 48_000 * 2;
    for (let i = win2Start; i < reworked.interleaved.length; i += 4096) {
      expect(reworked.interleaved[i]).toBe(initial.interleaved[i]);
    }

    // Window 1 at 12.5s reflects BGM (0.1, -0.1) + pitch-preserved line2 (0.35, -0.35)
    const sample125 = Math.round(12.5 * 48_000) * 2;
    expect(reworked.interleaved[sample125]).toBeCloseTo(0.45, 5);
    expect(reworked.interleaved[sample125 + 1]).toBeCloseTo(-0.45, 5);

    // Toggling preservePitch invalidates ONLY window 1
    decodeCalls.length = 0;
    const varispeedPlan: ExportAudioMixPlan = {
      ...rateShiftedPlan,
      clips: [
        rateShiftedPlan.clips[0]!,
        rateShiftedPlan.clips[1]!,
        { ...rateShiftedPlan.clips[2]!, preservePitch: false },
        rateShiftedPlan.clips[3]!,
      ],
    };
    const varispeed = (await cache.mixPlan(varispeedPlan, { contentKeys }))!;
    expect(varispeed.stats.reusedWindows).toBe(2);
    expect(varispeed.stats.recomputedWindows).toBe(1);
    expect(varispeed.interleaved[sample125]).toBeCloseTo(0.55, 5);
  });

  it('uses fast in-memory WebCodecs AAC segment encoding with priming-zero AU splicing, cache reuse, and persistent hooks', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-fast-aac-'));
    try {
      const durationMs = 72_000;
      const frames = durationMs * 48;
      const pcm = new Float32Array(frames * 2);
      for (let i = 0; i < frames; i++) {
        // Distinct low-level content per segment so every segment has a unique cache key
        const v = 0.005 + 0.015 * (i / frames);
        pcm[i * 2] = v;
        pcm[i * 2 + 1] = -v;
      }
      const buffer = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      const memCache = new Map<string, Buffer>();
      const persistentStore = new Map<string, Buffer>();
      const encodeCalls: number[] = [];
      const ffmpegRun = vi.fn(async () => true);

      const fastEncode: FastAacSegmentEncoder = {
        encoderId: 'webcodecs-aac-mft:192000:2:48000',
        encode: async (segmentPcm) => {
          encodeCalls.push(segmentPcm.length / 2);
          return makeSyntheticAacTrack(segmentPcm.length / 2, 0, 0x33);
        },
      };

      const intervals1: Record<string, number> = {};
      let yielded = false;
      const takeTurn = vi.fn(async () => { yielded = true; });
      const joined1 = await trySegmentedSoundtrack(
        ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', path.join(root, 'out1.m4a')],
        durationMs,
        2,
        new AbortController().signal,
        intervals1,
        ffmpegRun,
        () => encodeCalls.length === 0 || yielded,
        undefined,
        buffer,
        {
          encoder: 'ffmpeg-4.1',
          segments: {
            get: (k) => memCache.get(k),
            set: (k, b) => { memCache.set(k, b); },
          },
          persistent: {
            get: async (k) => persistentStore.get(k),
            set: async (k, b) => { persistentStore.set(k, b); },
          },
          parallel: true,
        },
        fastEncode,
        takeTurn,
      );

      expect(takeTurn).toHaveBeenCalledOnce();
      expect(joined1).toBeDefined();
      // Zero FFmpeg subprocesses spawned when fast WebCodecs AAC succeeds!
      expect(ffmpegRun).not.toHaveBeenCalled();
      expect(encodeCalls.length).toBeGreaterThanOrEqual(3);
      expect(persistentStore.size).toBe(encodeCalls.length);

      const parsed = parseMp4AudioFile(joined1!);
      expect(parsed.sampleRate).toBe(48_000);
      expect(parsed.channels).toBe(2);
      expect(parsed.editMediaTime).toBe(0);
      const totalDuration = parsed.samples.reduce((sum, s) => sum + s.duration, 0);
      expect(totalDuration).toBe(frames);

      // Simulate restart: clear RAM cache, modify ONLY one segment's audio, re-run -> hits persistentStore for untouched segments!
      memCache.clear();
      encodeCalls.length = 0;
      const modifiedPcm = new Float32Array(pcm);
      modifiedPcm.fill(0.02, 5 * 48_000 * 2, 6 * 48_000 * 2);
      const modifiedBuf = Buffer.from(modifiedPcm.buffer, modifiedPcm.byteOffset, modifiedPcm.byteLength);

      const intervals2: Record<string, number> = {};
      const joined2 = await trySegmentedSoundtrack(
        ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', path.join(root, 'out2.m4a')],
        durationMs,
        2,
        new AbortController().signal,
        intervals2,
        ffmpegRun,
        () => true,
        undefined,
        modifiedBuf,
        {
          encoder: 'ffmpeg-4.1',
          segments: {
            get: (k) => memCache.get(k),
            set: (k, b) => { memCache.set(k, b); },
          },
          persistent: {
            get: async (k) => persistentStore.get(k),
            set: async (k, b) => { persistentStore.set(k, b); },
          },
          parallel: true,
        },
        fastEncode,
      );

      expect(joined2).toBeDefined();
      expect(ffmpegRun).not.toHaveBeenCalled();
      // Only the 1 modified segment was re-encoded; all other segments reused from persistent store!
      expect(encodeCalls).toHaveLength(1);
      expect(intervals2.audioReusedSegments).toBeGreaterThanOrEqual(2);
      expect(intervals2.audioEncodedSegments).toBe(1);
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('falls back cleanly to FFmpeg without +faststart on intermediate segments and pipes PCM via stdin when fast encoder fails', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-aac-fallback-'));
    try {
      const durationMs = 60_000;
      const frames = durationMs * 48;
      const pcm = new Float32Array(frames * 2).fill(0);
      const buffer = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      const seenArgs: string[][] = [];
      let sawStdinBytes = 0;

      let foreground = false;
      const failingFast: FastAacSegmentEncoder = {
        encoderId: 'webcodecs-aac-mft:192000:2:48000',
        encode: async () => { foreground = true; return null; },
      };

      const run = async (args: string[], stdin?: Buffer) => {
        expect(foreground).toBe(false);
        seenArgs.push(args);
        if (stdin) sawStdinBytes += stdin.byteLength;
        const outFile = args.at(-1)!;
        const atrimArg = args[args.indexOf('-af') + 1] ?? '';
        const match = atrimArg.match(/end_sample=(\d+)/);
        const segFrames = Number(match?.[1] ?? 0);
        const m4a = buildFaststartAudioM4a(makeSyntheticAacTrack(segFrames, 1024, 0x77));
        const { writeFile } = await import('node:fs/promises');
        await writeFile(outFile, m4a);
        return true;
      };

      const joined = await trySegmentedSoundtrack(
        ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', path.join(root, 'out.m4a')],
        durationMs,
        2,
        new AbortController().signal,
        {},
        run,
        () => !foreground,
        undefined,
        buffer,
        undefined,
        failingFast,
        async () => { foreground = false; },
      );

      expect(joined).toBeDefined();
      expect(seenArgs.length).toBe(4);
      // Intermediate segments must NEVER carry -movflags +faststart
      for (const args of seenArgs) {
        expect(args).not.toContain('-movflags');
        expect(args).not.toContain('+faststart');
        expect(args).toContain('pipe:0');
      }
      expect(sawStdinBytes).toBe(buffer.byteLength);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
