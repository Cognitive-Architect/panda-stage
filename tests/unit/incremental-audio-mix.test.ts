import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dialogueEnergy } from '../../src/main/services/analyze-mouth-pose-pcm';
import { describe, expect, it, vi } from 'vitest';
import type { ExportAudioMixPlan } from '../../src/shared/audio-mix-types';
import { encodeStereoPcm16Wav, mixWavAudioPlanToStereoFloat32 } from '../../src/main/services/audio-inprocess-mixer';
import {
  IncrementalAudioMixCache,
  analyzeAudioMixImpact,
} from '../../src/main/services/audio-incremental-mix';
import { coalesceChangedSegmentRanges } from '../../src/main/services/FFmpegAdapter';
import { shotVisualCommon, visualManifest } from '../../src/main/services/export-visual-inputs';
import { buildProject, IDS } from './domain/testProject';

const CLIP_ID_1 = '11111111-1111-4111-8111-111111111101';
const CLIP_ID_2 = '11111111-1111-4111-8111-111111111102';
const CLIP_ID_3 = '11111111-1111-4111-8111-111111111103';
const CLIP_ID_4 = '11111111-1111-4111-8111-111111111104';
const ASSET_A1 = '22222222-2222-4222-8222-222222222201';
const ASSET_A2 = '22222222-2222-4222-8222-222222222202';
const ASSET_A3 = '22222222-2222-4222-8222-222222222203';
const ASSET_A4 = '22222222-2222-4222-8222-222222222204';

function sineStereo(seconds: number, freqHz: number, amp = 0.25): Float32Array {
  const frames = Math.round(seconds * 48_000);
  const pcm = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const v = Math.sin((2 * Math.PI * freqHz * i) / 48_000) * amp;
    pcm[i * 2] = v;
    pcm[i * 2 + 1] = v * 0.8;
  }
  return pcm;
}

describe('#2705 incremental audio mix, revision range coalescing, and skin-aware shotVisualCommon', () => {
  it('reuses unchanged windows on 3-line equal-duration replacement and volume-only edits with sample-exact parity', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-inc-mix-'));
    try {
      const bgmPath = path.join(dir, 'bgm.wav');
      const lineAPath = path.join(dir, 'lineA.wav');
      const lineBPath = path.join(dir, 'lineB.wav');
      const lineBNewPath = path.join(dir, 'lineB_new.wav');
      const lineCPath = path.join(dir, 'lineC.wav');

      await Promise.all([
        writeFile(bgmPath, encodeStereoPcm16Wav(sineStereo(35, 110, 0.1))),
        writeFile(lineAPath, encodeStereoPcm16Wav(sineStereo(4, 330, 0.3))),
        writeFile(lineBPath, encodeStereoPcm16Wav(sineStereo(4, 440, 0.3))),
        writeFile(lineBNewPath, encodeStereoPcm16Wav(sineStereo(4, 660, 0.35))),
        writeFile(lineCPath, encodeStereoPcm16Wav(sineStereo(4, 550, 0.3))),
      ]);

      const basePlan: ExportAudioMixPlan = {
        durationMs: 35_000,
        preserveSilentTail: true,
        clips: [
          { clipId: CLIP_ID_1, assetId: ASSET_A1, sourcePath: bgmPath, startMs: 0, endMs: 35_000, sourceOffsetMs: 0, volume: 0.4, role: 'bgm' },
          { clipId: CLIP_ID_2, assetId: ASSET_A2, sourcePath: lineAPath, startMs: 1_000, endMs: 5_000, sourceOffsetMs: 0, volume: 1, role: 'dialogue' },
          { clipId: CLIP_ID_3, assetId: ASSET_A3, sourcePath: lineBPath, startMs: 12_000, endMs: 16_000, sourceOffsetMs: 0, volume: 1, role: 'dialogue' },
          { clipId: CLIP_ID_4, assetId: ASSET_A4, sourcePath: lineCPath, startMs: 25_000, endMs: 29_000, sourceOffsetMs: 0, volume: 1, role: 'dialogue' },
        ],
      };

      const cache = new IncrementalAudioMixCache({ windowMs: 10_000 });
      const first = await cache.mixPlan(basePlan);
      expect(first).not.toBeNull();
      expect(first!.stats.totalWindows).toBe(4);
      expect(first!.stats.recomputedWindows).toBe(4);
      expect(first!.stats.reusedWindows).toBe(0);

      // 1. Equal-duration replacement of line B (12s..16s, strictly inside window #1: 10s..20s)
      const replacedPlan: ExportAudioMixPlan = {
        ...basePlan,
        clips: [
          basePlan.clips[0]!,
          basePlan.clips[1]!,
          { clipId: CLIP_ID_3, assetId: ASSET_A3, sourcePath: lineBNewPath, startMs: 12_000, endMs: 16_000, sourceOffsetMs: 0, volume: 1, role: 'dialogue' },
          basePlan.clips[3]!,
        ],
      };
      const replaced = await cache.mixPlan(replacedPlan);
      expect(replaced).not.toBeNull();
      expect(replaced!.stats.reusedWindows).toBe(3); // Windows 0, 2, 3 reused!
      expect(replaced!.stats.recomputedWindows).toBe(1); // Only window 1 recomputed!
      expect(replaced!.stats.decodedCacheHits).toBeGreaterThanOrEqual(1);

      // Sample-exact parity vs full fresh reference mix
      const refReplaced = await mixWavAudioPlanToStereoFloat32(replacedPlan);
      expect(refReplaced).not.toBeNull();
      expect(replaced!.interleaved.length).toBe(refReplaced!.interleaved.length);
      let maxDiff = 0;
      for (let i = 0; i < replaced!.interleaved.length; i++) {
        const d = Math.abs(replaced!.interleaved[i]! - refReplaced!.interleaved[i]!);
        if (d > maxDiff) maxDiff = d;
      }
      expect(maxDiff).toBeLessThan(1e-5);

      // 2. Volume-only change on line C (25s..29s, window #2: 20s..30s) -> 0 new clip decodes, 3 windows reused!
      const volPlan: ExportAudioMixPlan = {
        ...replacedPlan,
        clips: replacedPlan.clips.map((c, idx) => idx === 3 ? { ...c, volume: 0.65 } : c),
      };
      const volMixed = await cache.mixPlan(volPlan);
      expect(volMixed).not.toBeNull();
      expect(volMixed!.stats.reusedWindows).toBe(3);
      expect(volMixed!.stats.recomputedWindows).toBe(1);
      expect(volMixed!.stats.decodedCacheMisses).toBe(0);

      // 3. Impact analysis on extended line reports exact downstream affected range
      const extendedPlan: ExportAudioMixPlan = {
        durationMs: 37_000,
        preserveSilentTail: true,
        clips: [
          { ...basePlan.clips[0]!, endMs: 37_000 },
          basePlan.clips[1]!,
          { clipId: CLIP_ID_3, assetId: ASSET_A3, sourcePath: lineBNewPath, startMs: 12_000, endMs: 18_000, sourceOffsetMs: 0, volume: 1, role: 'dialogue' },
          { clipId: CLIP_ID_4, assetId: ASSET_A4, sourcePath: lineCPath, startMs: 27_000, endMs: 31_000, sourceOffsetMs: 0, volume: 1, role: 'dialogue' },
        ],
      };
      const impact = analyzeAudioMixImpact(replacedPlan, extendedPlan, 10_000);
      expect(impact.kind).toBe('duration-extended');
      expect(impact.unchangedWindowCount).toBe(1); // Window 0 (0..10s) unaffected
      expect(impact.affectedStartMs).toBe(10_000);
      expect(impact.affectedEndMs).toBe(37_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('retains a recurring music bed across a retake when the cache fits only two sources', async () => {
    const pcm = sineStereo(1, 140);
    const decode = vi.fn(async () => ({ sampleRate: 48_000 as const, frameCount: 48_000, stereo: pcm }));
    const cache = new IncrementalAudioMixCache({
      maxClipCacheBytes: pcm.byteLength * 2, windowMs: 1000, decodeNonWavToStereo48k: decode,
    });
    const plan: ExportAudioMixPlan = {
      durationMs: 2000, preserveSilentTail: true,
      clips: [
        { clipId: CLIP_ID_1, assetId: ASSET_A1, sourcePath: 'bed.mp3', role: 'bgm', startMs: 0, endMs: 1000, sourceOffsetMs: 0, volume: 0.1 },
        { clipId: CLIP_ID_2, assetId: ASSET_A2, sourcePath: 'a.mp3', role: 'dialogue', startMs: 0, endMs: 1000, sourceOffsetMs: 0, volume: 1 },
        { clipId: CLIP_ID_3, assetId: ASSET_A1, sourcePath: 'bed.mp3', role: 'bgm', startMs: 1000, endMs: 2000, sourceOffsetMs: 0, volume: 0.1 },
        { clipId: CLIP_ID_4, assetId: ASSET_A3, sourcePath: 'b.mp3', role: 'dialogue', startMs: 1000, endMs: 2000, sourceOffsetMs: 0, volume: 1 },
      ],
    };
    // An incomplete batch must fall back to individual reads for the whole group.
    const batch = { accepts: () => true, decode: vi.fn(async () => []) };
    const first = await cache.mixPlan(plan, { batch });
    expect(batch.decode).toHaveBeenCalledOnce();
    expect(first?.stats.decodedCacheMisses).toBe(3);
    expect(decode).toHaveBeenCalledTimes(3);
    const retake = await cache.mixPlan(plan, { contentKeys: new Map([['a.mp3', 'new-take']]) });
    expect(retake?.stats).toMatchObject({ decodedCacheMisses: 1, decodedCacheHits: 1, reusedWindows: 1 });
    expect(decode).toHaveBeenCalledTimes(4);
  });

  it('decodes non-WAV/MP3 clips once via injected decoder and reuses decoded PCM across mixes', async () => {
    const decodeCalls = vi.fn(async () => ({
      sampleRate: 48_000 as const,
      frameCount: 48_000,
      stereo: sineStereo(1, 500, 0.2),
    }));
    const cache = new IncrementalAudioMixCache({
      windowMs: 10_000,
      decodeNonWavToStereo48k: decodeCalls,
    });
    const plan: ExportAudioMixPlan = {
      durationMs: 2_000,
      preserveSilentTail: true,
      clips: [
        { clipId: CLIP_ID_1, assetId: ASSET_A1, sourcePath: '/virtual/voice.mp3', startMs: 0, endMs: 1_000, sourceOffsetMs: 0, volume: 1, role: 'dialogue' },
      ],
    };
    const r1 = await cache.mixPlan(plan, { contentKeys: new Map([['/virtual/voice.mp3', 'sha-mp3-1']]) });
    const r2 = await cache.mixPlan(
      { ...plan, clips: [{ ...plan.clips[0]!, volume: 0.7 }] },
      { contentKeys: new Map([['/virtual/voice.mp3', 'sha-mp3-1']]) },
    );
    expect(r1).not.toBeNull();
    expect(r2).not.toBeNull();
    expect(decodeCalls).toHaveBeenCalledTimes(1);
    expect(r2!.stats.decodedCacheHits).toBe(1);
  });

  it('coalesces contiguous changed GOP segments into minimal ffprobe ranges (>8 segments supported)', () => {
    const ranges = coalesceChangedSegmentRanges([
      { from: 240, count: 24 },
      { from: 264, count: 24 },
      { from: 288, count: 24 },
      { from: 312, count: 24 },
      { from: 336, count: 24 },
      { from: 360, count: 24 },
      { from: 384, count: 24 },
      { from: 408, count: 24 },
      { from: 432, count: 24 },
      { from: 900, count: 24 },
      { from: 924, count: 24 },
    ]);
    expect(ranges).toEqual([
      { from: 240, count: 216 },
      { from: 900, count: 48 },
    ]);
  });

  it('computes shot-scoped visual common digest even when a character defines skins', () => {
    const project = buildProject();
    const hexSha = (seed: string) => seed.replace(/[^0-9a-f]/giu, 'a').padEnd(64, '0').slice(0, 64).toLowerCase();
    for (const asset of project.assets) {
      asset.sha256 = hexSha(asset.id);
    }
    const char = project.characters[0]!;
    (char as unknown as { skins?: unknown[] }).skins = [
      {
        id: 'skin-1',
        name: 'Winter',
        whole: { assetId: IDS.assetChar },
      },
    ];
    const shot = project.shots[0]!;
    const mediaManifest = project.assets
      .filter((a) => a.kind === 'image')
      .map((a) => ({
        assetId: a.id,
        kind: 'image' as const,
        sourceRelativePath: a.relativePath,
        contentHandleId: a.id,
        contentRelativePath: a.relativePath,
        mimeType: a.mimeType as 'image/png',
        sha256: hexSha(a.id),
        byteLength: 1024,
        usages: ['shot'],
      }));
    const candidate = {
      project,
      projectId: project.id,
      projectRoot: '/mock/project',
      dirtyAtCapture: false,
      cameraMode: 'static' as const,
      mediaManifest,
    } as unknown as Parameters<typeof visualManifest>[0];
    const visual = visualManifest(candidate, [shot], 'font-v1');
    expect('common' in visual).toBe(true);
    if (visual.common === undefined) throw Error('Expected a reusable visual manifest');
    const scoped = shotVisualCommon(candidate, visual, shot);
    expect(scoped).toBeDefined();
    expect(typeof scoped).toBe('string');
  });
});

it('feeds one verified voice decode to silence, emphasis and the first full mix; a stale read never warms it', async () => {
  const stereo = sineStereo(0.12, 300);
  stereo.fill(0, 0, 3840);
  for (let i = 3840; i < 7680; ++i) stereo[i] = stereo[i]! * .4;
  const decode = vi.fn(async () => ({ stereo, sampleRate: 48000 as const, frameCount: stereo.length / 2 }));
  const cache = new IncrementalAudioMixCache({ decodeNonWavToStereo48k: decode });
  const digest = 'a'.repeat(64);
  let checks = 0;
  await expect(cache.prepareVoice('voice.mp3', digest, () => {
    if (++checks === 2) throw Error('stale');
  })).rejects.toThrow('stale');
  const clip = await cache.prepareVoice('voice.mp3', digest, () => {});
  expect(decode).toHaveBeenCalledTimes(2);
  const samples = dialogueEnergy(clip!, 120);
  expect(samples[0]).toEqual({ timeMs: 0, level: 0 });
  expect(samples[1]!.level).toBeCloseTo(.4);
  expect(samples[2]).toEqual({ timeMs: 80, level: 1 });
  const mixed = await cache.mixPlan({ durationMs: 120, preserveSilentTail: true, clips: [{
    clipId: CLIP_ID_1, assetId: ASSET_A1, sourcePath: 'delivered.mp3', startMs: 0, endMs: 120, sourceOffsetMs: 0,
    volume: 1, role: 'dialogue',
  }] }, { contentKeys: new Map([['delivered.mp3', digest]]) });
  expect(mixed?.stats).toMatchObject({ decodedCacheHits: 1, decodedCacheMisses: 0 });
  expect(mixed?.interleaved).toEqual(stereo);
  expect(decode).toHaveBeenCalledTimes(2);
});

it('moves independent local mixes by one frame without moving the continuous music bed', async () => {
  const pcm = sineStereo(6, 154);
  const decode = vi.fn(async () => ({ sampleRate: 48_000 as const, frameCount: pcm.length / 2, stereo: pcm }));
  const cache = new IncrementalAudioMixCache({ decodeNonWavToStereo48k: decode });
  const base = { clipId: CLIP_ID_1, assetId: ASSET_A1, sourcePath: 'voice.mp3', role: 'dialogue' as const,
    startMs: 0, endMs: 500, sourceOffsetMs: 0, volume: 1 };
  const plan = (shift: number): ExportAudioMixPlan => ({
    durationMs: 5000, preserveSilentTail: true,
    clips: [base, { ...base, clipId: CLIP_ID_2, startMs: 1000 + shift, endMs: 1800 + shift },
      { ...base, role: 'sfx', clipId: CLIP_ID_3, startMs: 1100 + shift, endMs: 1500 + shift }],
  });
  const local = { localWindows: true };
  const before = await cache.mixPlan(plan(0), local);
  const shifted = plan(1000 / 24);
  const after = await cache.mixPlan(shifted, local);
  expect(after?.stats.reusedWindows).toBe(2);
  expect(after?.stats.decodedCacheMisses).toBe(0);
  expect(after?.interleaved[(48000 + 2000 + 1) * 2]).toBe(before?.interleaved[(48000 + 1) * 2]);
  shifted.clips.push({ ...base, role: 'bgm', clipId: CLIP_ID_4, endMs: 5000, volume: 0.5,
    gainEnvelope: [{ timeMs: 0, gain: 1 }, { timeMs: 1000, gain: 0.5 }, { timeMs: 2100, gain: 1 }] });
  const bed = await cache.mixPlan(shifted, local);
  const fresh = await new IncrementalAudioMixCache({ decodeNonWavToStereo48k: decode }).mixPlan(shifted);
  expect(bed?.stats.reusedWindows).toBe(0);
  expect(Buffer.from(bed!.interleaved.buffer as ArrayBuffer).equals(Buffer.from(fresh!.interleaved.buffer as ArrayBuffer))).toBe(true);
  expect((await cache.mixPlan(plan(0), local))?.stats.reusedWindows).toBe(2);
});
