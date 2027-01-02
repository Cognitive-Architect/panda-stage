import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildIncrementalVoiceCacheKey,
  MAX_DEFAULT_AUTO_SPEEDUP_RATE,
  planAutoSpeedupForLine,
} from '../../src/domain/services/incrementalVoicePolicy';
import { DialogueSchema } from '../../src/domain/models/dialogue';
import { AudioClipSchema } from '../../src/domain/models/audio';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { probeMp3Bytes } from '../../src/main/services/mp3-header';
import {
  IncrementalTtsService,
  type TtsProviderAdapter,
  type TtsSynthesisRequest,
} from '../../src/main/services/IncrementalTtsService';

const tempDirs: string[] = [];

it('classifies empty audio identically for a shared synthesis and its waiter', async () => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'panda-invalid-voice-'));
  tempDirs.push(cacheDir);
  const tts = new IncrementalTtsService({ cacheDir, providers: [{
    providerId: 'sample', version: '1', isAvailable: () => true,
    async synthesize() { return { audioBytes: new Uint8Array(), format: 'wav' }; },
  }] });
  const req = { roleKey: 'hero', spokenText: '你好', voiceId: 'test', provider: 'sample', authorizationScope: 'local' };
  const { results } = await tts.synthesizeBatch(['1', '2'].map(lineId => ({ ...req, lineId })), { authorizedProviders: ['sample'] });
  for (const result of results) expect(result).toMatchObject({ status: 'failed', code: 'INVALID_AUDIO' });
});

it('retains unknown tasks across restart and never re-submits a line without a lookup capability', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-unknown-'));
  tempDirs.push(dir);
  let calls = 0;
  const service = () => new IncrementalTtsService({ cacheDir: dir, providers: [{
    providerId: 'sample', version: '1', isAvailable: () => true,
    async synthesize() { calls++; throw Object.assign(new Error('timeout'), { unknownTaskId: 'task-A' }); },
  }] });
  const req = { lineId: '1', roleKey: 'hero', spokenText: '你好', voiceId: 'test',
    provider: 'sample', authorizationScope: 'local' };
  const opts = { authorizedProviders: ['sample'] };
  const first = await service().synthesizeBatch([req, { ...req, lineId: '2' }], opts);
  expect(first.unknownCount).toBe(2);
  expect(calls).toBe(1);
  const retry = await service().synthesizeBatch([req], opts);
  expect(retry.results[0]).toMatchObject({ status: 'unknown', taskId: 'task-A' });
  const changed = { ...req, spokenText: '新的一句' };
  const duplicated = await service().synthesizeBatch([changed, { ...changed, lineId: '3', previousTaskId: 'task-B' }], opts);
  expect(duplicated.results.map(item => item.status === 'unknown' && item.taskId)).toEqual(['task-B', 'task-B']);
  expect(calls).toBe(1);
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Build a syntactically valid MPEG-2 Layer III 24 kHz 48 kbps mono MP3 buffer
 * (matching Edge TTS output format: 576 samples/frame -> 24 ms/frame, 144 bytes/frame).
 */
function buildSyntheticMpeg2Mp3(frameCount: number): Uint8Array {
  // Header bytes:
  // byte 0: 0xFF (sync)
  // byte 1: 0xF3 -> sync(111) + version=2 (MPEG-2: 10) + layer=1 (Layer III: 01) + protection=1 -> 1111_0011 = 0xF3
  // byte 2: bitrateIndex=6 (48 kbps for MPEG-2 L3: 0110) + rateIndex=1 (24000 Hz: 01) + padding=0 + private=0 -> 0110_0100 = 0x64
  // byte 3: channelMode=3 (mono: 11) + rest=0 -> 0xC0
  // Frame length = floor(72000 * 48 / 24000) + 0 = 144 bytes.
  const frameLen = 144;
  const out = new Uint8Array(frameCount * frameLen);
  for (let i = 0; i < frameCount; i += 1) {
    const off = i * frameLen;
    out[off] = 0xff;
    out[off + 1] = 0xf3;
    out[off + 2] = 0x64;
    out[off + 3] = 0xc0;
  }
  return out;
}

describe('#2709 incremental TTS, fast MP3 probe, and <=5% pitch-preserving speedup', () => {
  it('probes 50 MPEG-2 Layer III MP3 files in-process without spawning ffprobe', async () => {
    // 100 frames * 576 samples / 24000 Hz = 2.400 seconds exact.
    const mp3Bytes = buildSyntheticMpeg2Mp3(100);
    const info = probeMp3Bytes(mp3Bytes);
    expect(info).toBeDefined();
    expect(info?.codecName).toBe('mp3');
    expect(info?.sampleRate).toBe(24_000);
    expect(info?.channels).toBe(1);
    expect(info?.frameCount).toBe(100);
    expect(info?.durationSeconds).toBeCloseTo(2.4, 6);

    const dir = await mkdtemp(path.join(tmpdir(), 'panda-mp3-probe-'));
    tempDirs.push(dir);
    const files: string[] = [];
    for (let i = 0; i < 50; i += 1) {
      const file = path.join(dir, `line_${i}.mp3`);
      await writeFile(file, mp3Bytes);
      files.push(file);
    }

    // Use a non-existent ffprobe path to prove in-process probing never spawns ffprobe!
    const adapter = new FFmpegAdapter({
      ffmpegPath: 'nonexistent-ffmpeg',
      ffprobePath: 'nonexistent-ffprobe',
    });

    const start = performance.now();
    const probes = await Promise.all(files.map((file) => adapter.probeAudioFile(file)));
    const elapsedMs = performance.now() - start;

    expect(probes).toHaveLength(50);
    for (const probe of probes) {
      expect(probe.codecName).toBe('mp3');
      expect(probe.sampleRate).toBe(24_000);
      expect(probe.channels).toBe(1);
      expect(probe.durationSeconds).toBeCloseTo(2.4, 6);
    }
    expect(elapsedMs).toBeLessThan(2000);
  });

  it('decouples spokenText from subtitle text so subtitle-only edits keep the exact cache key', () => {
    const base = {
      roleKey: 'protagonist',
      spokenText: '这把飞剑怎么自己跑了',
      displayText: '这把飞剑怎么自己跑了？',
      voiceId: 'zh-CN-YunxiNeural',
      style: 'cheerful',
      rate: 1.0,
      pitch: '+0Hz',
      provider: 'edge-tts',
      providerVersion: '1',
      authorizationScope: 'owner-local',
    } as const;

    const subtitleEdited = {
      ...base,
      displayText: '这把飞剑\n怎么自己跑了？！',
    };
    const spokenEdited = {
      ...base,
      spokenText: '这把飞剑居然自己跑了',
    };
    const differentAuth = {
      ...base,
      authorizationScope: 'other-tenant',
    };
    const differentProvider = {
      ...base,
      provider: 'azure-tts',
    };

    expect(buildIncrementalVoiceCacheKey(base)).toBe(buildIncrementalVoiceCacheKey(subtitleEdited));
    expect(buildIncrementalVoiceCacheKey(base)).not.toBe(buildIncrementalVoiceCacheKey(spokenEdited));
    expect(buildIncrementalVoiceCacheKey(base)).not.toBe(buildIncrementalVoiceCacheKey(differentAuth));
    expect(buildIncrementalVoiceCacheKey(base)).not.toBe(buildIncrementalVoiceCacheKey(differentProvider));
  });

  it('enforces <=5% pitch-preserving auto-speedup, slack-first fitting, protection guards, and no rate stacking', () => {
    expect(MAX_DEFAULT_AUTO_SPEEDUP_RATE).toBe(1.05);

    // 1. Fits naturally
    expect(planAutoSpeedupForLine({ naturalDurationMs: 1800, slotBudgetMs: 2000 }).kind).toBe('fits');

    // 2. Legal slack consumed before speedup
    const slack = planAutoSpeedupForLine({
      naturalDurationMs: 2200,
      slotBudgetMs: 2000,
      availableSlackMs: 300,
    });
    expect(slack.kind).toBe('borrow-slack');
    expect(slack.playbackRate).toBe(1);
    expect(slack.usedSlackMs).toBe(200);

    // 3. Within <=5% after slack -> pitch-preserving auto-speedup preserving original asset
    const speedup = planAutoSpeedupForLine({
      naturalDurationMs: 2380,
      slotBudgetMs: 2000,
      availableSlackMs: 300,
    });
    expect(speedup.kind).toBe('auto-speedup');
    expect(speedup.preservePitch).toBe(true);
    expect(speedup.preservesOriginalAsset).toBe(true);
    expect(speedup.playbackRate).toBeGreaterThan(1);
    expect(speedup.playbackRate).toBeLessThanOrEqual(1.05);

    // 4. Exceeds 5% cap -> never silently speeds beyond 1.05x
    const overCap = planAutoSpeedupForLine({
      naturalDurationMs: 2600,
      slotBudgetMs: 2000,
      availableSlackMs: 200,
    });
    expect(overCap.kind).toBe('exceeds-cap');
    expect(overCap.playbackRate).toBe(1);

    // 5. Protects thought voice, punchline, locked, manual-edited, disabled, and synthesis+post rate stacking
    expect(
      planAutoSpeedupForLine({ naturalDurationMs: 2080, slotBudgetMs: 2000, isThought: true }),
    ).toMatchObject({ kind: 'protected', reason: 'thought-voice', playbackRate: 1 });
    expect(
      planAutoSpeedupForLine({ naturalDurationMs: 2080, slotBudgetMs: 2000, isPunchline: true }),
    ).toMatchObject({ kind: 'protected', reason: 'punchline', playbackRate: 1 });
    expect(
      planAutoSpeedupForLine({ naturalDurationMs: 2080, slotBudgetMs: 2000, isLocked: true }),
    ).toMatchObject({ kind: 'protected', reason: 'locked-line', playbackRate: 1 });
    expect(
      planAutoSpeedupForLine({ naturalDurationMs: 2080, slotBudgetMs: 2000, isManualEdited: true }),
    ).toMatchObject({ kind: 'protected', reason: 'manual-edited', playbackRate: 1 });
    expect(
      planAutoSpeedupForLine({ naturalDurationMs: 2080, slotBudgetMs: 2000, autoSpeedupDisabled: true }),
    ).toMatchObject({ kind: 'protected', reason: 'auto-speedup-disabled', playbackRate: 1 });
    expect(
      planAutoSpeedupForLine({ naturalDurationMs: 2080, slotBudgetMs: 2000, synthesisRate: 1.05 }),
    ).toMatchObject({ kind: 'protected', reason: 'rate-stack-prohibited', playbackRate: 1 });
  });

  it('validates optional spokenText/isPunchline/preservePitch schema fields cleanly', () => {
    const dialogue = DialogueSchema.parse({
      id: '11111111-1111-4111-8111-111111111111',
      speakerType: 'narrator',
      subtitleStyleId: '22222222-2222-4222-8222-222222222222',
      startMs: 0,
      endMs: 2000,
      text: '字幕显示文本',
      spokenText: '口播朗读文本',
      isPunchline: true,
      autoSpeedupDisabled: true,
    });
    expect(dialogue.spokenText).toBe('口播朗读文本');
    expect(dialogue.isPunchline).toBe(true);

    const clip = AudioClipSchema.parse({
      id: '33333333-3333-4333-8333-333333333333',
      name: 'Line 1',
      assetId: '44444444-4444-4444-8444-444444444444',
      startMs: 0,
      endMs: 1905,
      offsetMs: 0,
      volume: 1,
      role: 'dialogue',
      playbackRate: 1.05,
      preservePitch: true,
      autoSpeedupDisabled: false,
    });
    expect(clip.playbackRate).toBe(1.05);
    expect(clip.preservePitch).toBe(true);
  });

  it('synthesizes 50 lines concurrently, deduplicates identical calls, retries only failures, reconciles unknown tasks, and reuses old drafts', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-inc-tts-'));
    tempDirs.push(dir);
    const mp3Bytes = buildSyntheticMpeg2Mp3(80); // 1920 ms

    let failLine7 = true;
    let totalProviderCalls = 0;
    const reconciledTaskIds: string[] = [];

    const mockProvider: TtsProviderAdapter = {
      providerId: 'edge-tts',
      version: '1',
      isAvailable: () => true,
      async synthesize(req) {
        totalProviderCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        if (failLine7 && req.spokenText === '第7句台词') {
          throw new Error('transient network timeout');
        }
        return {
          audioBytes: mp3Bytes,
          format: 'mp3',
        };
      },
      async reconcileTask(taskId) {
        reconciledTaskIds.push(taskId);
        return {
          state: 'completed',
          result: { audioBytes: mp3Bytes, format: 'mp3' },
        };
      },
    };

    const service = new IncrementalTtsService({
      cacheDir: dir,
      providers: [mockProvider],
      concurrency: 6,
    });

    // 50 requests where lines 48 and 49 share the exact same spoken text as line 0 (dedup check).
    const makeRequests = (): TtsSynthesisRequest[] =>
      Array.from({ length: 50 }, (_, idx) => ({
        lineId: `L${idx}`,
        roleKey: 'hero',
        spokenText: idx >= 48 ? '第0句台词' : `第${idx}句台词`,
        displayText: `字幕第${idx}句`,
        voiceId: 'zh-CN-YunxiNeural',
        provider: 'edge-tts',
        authorizationScope: 'owner-scope',
      }));

    // Run 1: 48 unique lines, line 7 fails transiently, lines 48 & 49 deduplicate or reuse line 0.
    const run1 = await service.synthesizeBatch(makeRequests(), {
      authorizedProviders: ['edge-tts'],
    });
    expect(run1.failedCount).toBe(1);
    expect(run1.synthesizedCount).toBe(47);
    expect(run1.reusedCount + run1.deduplicatedCount).toBe(2);
    expect(run1.externalCallCount).toBe(48);
    expect(totalProviderCalls).toBe(48);
    expect(run1.elapsedMs).toBeLessThan(8000);

    // Run 2: retry after line 7 recovers -> ONLY 1 new external call!
    failLine7 = false;
    const run2 = await service.synthesizeBatch(makeRequests(), {
      authorizedProviders: ['edge-tts'],
    });
    expect(run2.failedCount).toBe(0);
    expect(run2.synthesizedCount).toBe(1);
    expect(run2.reusedCount).toBe(49);
    expect(run2.externalCallCount).toBe(1);

    // Run 3: edit 3 lines -> 3 new synth calls; then revert back to old draft -> 0 synth calls!
    const edited = makeRequests().map((req, idx) =>
      idx < 3 ? { ...req, spokenText: `改词后的第${idx}句` } : req,
    );
    const run3 = await service.synthesizeBatch(edited, {
      authorizedProviders: ['edge-tts'],
    });
    expect(run3.synthesizedCount).toBe(3);
    expect(run3.reusedCount).toBe(47);

    const reverted = await service.synthesizeBatch(makeRequests(), {
      authorizedProviders: ['edge-tts'],
    });
    expect(reverted.synthesizedCount).toBe(0);
    expect(reverted.reusedCount).toBe(50);

    // Run 4: unauthorized provider is strictly rejected (never silently switches providers).
    const unauth = await service.synthesizeBatch(
      [
        {
          lineId: 'U1',
          roleKey: 'hero',
          spokenText: '未授权测试句',
          voiceId: 'v1',
          provider: 'paid-cloud-tts',
          authorizationScope: 'owner-scope',
        },
      ],
      { authorizedProviders: ['edge-tts'] },
    );
    expect(unauth.failedCount).toBe(1);
    expect(unauth.results[0]).toMatchObject({
      status: 'failed',
      code: 'UNAUTHORIZED_PROVIDER',
    });

    // Run 5: unknown prior task reconciles BEFORE issuing a fresh synthesis call.
    const unknownCallsBefore = totalProviderCalls;
    const reconciled = await service.synthesizeBatch(
      [
        {
          lineId: 'R1',
          roleKey: 'hero',
          spokenText: '待核对原任务的句子',
          voiceId: 'zh-CN-YunxiNeural',
          provider: 'edge-tts',
          authorizationScope: 'owner-scope',
          previousTaskId: 'ext-task-999',
        },
      ],
      { authorizedProviders: ['edge-tts'] },
    );
    expect(reconciled.reconciledCount).toBe(1);
    expect(reconciledTaskIds).toEqual(['ext-task-999']);
    expect(totalProviderCalls).toBe(unknownCallsBefore);
  });
});

describe('#2750 incremental TTS scope guard, separated timings, analysis-only retry, and dev-tool exclusion', () => {
  it('blocks unauthorized authorizationScope even when a valid cached recording exists for that scope', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-w03e-scope-'));
    tempDirs.push(dir);
    const mp3Bytes = buildSyntheticMpeg2Mp3(50);
    let synthCalls = 0;
    const service = new IncrementalTtsService({
      cacheDir: dir,
      providers: [{
        providerId: 'edge-tts',
        version: '1',
        isAvailable: () => true,
        async synthesize() {
          synthCalls += 1;
          return { audioBytes: mp3Bytes, format: 'mp3' };
        },
      }],
    });
    const req: TtsSynthesisRequest = {
      lineId: 'S1',
      roleKey: 'hero',
      spokenText: '商用授权检查',
      voiceId: 'zh-CN-YunxiNeural',
      provider: 'edge-tts',
      authorizationScope: 'personal-draft',
    };
    // Seed cache under 'personal-draft'
    const seeded = await service.synthesizeBatch([req], {
      authorizedProviders: ['edge-tts'],
      authorizedScopes: ['personal-draft'],
    });
    expect(seeded.synthesizedCount).toBe(1);
    expect(synthCalls).toBe(1);

    // Now current run only authorizes 'commercial-release' -> MUST NOT reuse cached 'personal-draft' entry!
    const denied = await service.synthesizeBatch([req], {
      authorizedProviders: ['edge-tts'],
      authorizedScopes: ['commercial-release'],
    });
    expect(denied.reusedCount).toBe(0);
    expect(denied.failedCount).toBe(1);
    expect(denied.externalCallCount).toBe(0);
    expect(denied.results[0]).toMatchObject({ status: 'failed', code: 'UNAUTHORIZED_SCOPE' });
    expect(synthCalls).toBe(1);
  });

  it('keeps playable audio when analysis fails and retries analysis alone with zero extra synthesis or provider switch', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-w03e-analysis-retry-'));
    tempDirs.push(dir);
    const mp3Bytes = buildSyntheticMpeg2Mp3(60);
    let synthCalls = 0;
    let analyzeCalls = 0;
    let failLine2Analysis = true;

    const service = new IncrementalTtsService({
      cacheDir: dir,
      providers: [{
        providerId: 'edge-tts',
        version: '1',
        isAvailable: () => true,
        async synthesize() {
          synthCalls += 1;
          return { audioBytes: mp3Bytes, format: 'mp3' };
        },
      }],
    });

    const batch: TtsSynthesisRequest[] = [
      { lineId: 'L1', roleKey: 'hero', spokenText: '第一句', voiceId: 'v1', rate: 1, provider: 'edge-tts', authorizationScope: 'local' },
      { lineId: 'L2', roleKey: 'hero', spokenText: '第二句', voiceId: 'v1', rate: 1, provider: 'edge-tts', authorizationScope: 'local' },
      { lineId: 'L3', roleKey: 'hero', spokenText: '第三句', voiceId: 'v1', rate: 1, provider: 'edge-tts', authorizationScope: 'local' },
    ];

    const run1 = await service.synthesizeBatch(batch, {
      authorizedProviders: ['edge-tts'],
      analysisVersion: 'mouth-1',
      analyzeEntry: async (entry, req) => {
        analyzeCalls += 1;
        if (failLine2Analysis && req.lineId === 'L2') {
          throw new Error('simulated mouth analysis failure');
        }
        return { windows: Math.ceil(entry.durationMs / 40) };
      },
    });
    expect(run1.synthesizedCount).toBe(3);
    expect(run1.externalCallCount).toBe(3);
    expect(run1.analysisFailedCount).toBe(1);
    expect(run1.timing.synthesisWaitMs).toBeGreaterThanOrEqual(0);
    expect(run1.timing.analysisMs).toBeGreaterThanOrEqual(0);
    expect(run1.timing.auditionReadyMs).toBeGreaterThanOrEqual(0);
    // Line 2 STILL retains its playable audio entry even though analysis failed!
    expect(run1.results[1]).toMatchObject({
      lineId: 'L2',
      status: 'synthesized',
      analysisStatus: 'failed',
    });

    // Retry after fixing analysis: ZERO synthesis calls, all 3 reuse cached playable audio, analysis runs cleanly!
    failLine2Analysis = false;
    analyzeCalls = 0;
    const run2 = await service.synthesizeBatch(batch, {
      authorizedProviders: ['edge-tts'],
      analysisVersion: 'mouth-1',
      analyzeEntry: async (entry) => {
        analyzeCalls += 1;
        return { windows: Math.ceil(entry.durationMs / 40) };
      },
    });
    expect(synthCalls).toBe(3); // Zero additional synthesis calls!
    expect(run2.externalCallCount).toBe(0);
    expect(run2.reusedCount).toBe(3);
    expect(run2.analysisFailedCount).toBe(0);
    expect(analyzeCalls).toBe(1);
    expect(run2.results[1]).toMatchObject({
      lineId: 'L2',
      status: 'reused',
      analysisStatus: 'analyzed',
    });

    // Changing ONLY one voice parameter (pitch) on L2 re-synthesizes ONLY L2!
    const pitchEdited = batch.map((r) => (r.lineId === 'L2' ? { ...r, pitch: '+5Hz' } : r));
    const run3 = await service.synthesizeBatch(pitchEdited, { authorizedProviders: ['edge-tts'] });
    expect(run3.synthesizedCount).toBe(1);
    expect(run3.reusedCount).toBe(2);
    expect(run3.externalCallCount).toBe(1);
  });

  it('never treats dev-only edge-tts-single-line.cjs as a packaged synthesis provider', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-w03e-devtool-'));
    tempDirs.push(dir);
    const service = new IncrementalTtsService({ cacheDir: dir });

    expect(() =>
      service.registerProvider({
        providerId: 'edge-tts-single-line.cjs',
        version: 'dev',
        isAvailable: () => true,
        async synthesize() {
          return { audioBytes: buildSyntheticMpeg2Mp3(10), format: 'mp3' };
        },
      }),
    ).toThrow(/dev-only|packaged/i);

    const res = await service.synthesizeBatch(
      [{
        lineId: 'D1',
        roleKey: 'hero',
        spokenText: '开发脚本禁入发行版',
        voiceId: 'v1',
        provider: 'edge-tts-single-line',
        authorizationScope: 'local',
      }],
      { authorizedProviders: ['edge-tts-single-line'] },
    );
    expect(res.failedCount).toBe(1);
    expect(res.externalCallCount).toBe(0);
    expect(res.results[0]).toMatchObject({ status: 'failed', code: 'UNAUTHORIZED_PROVIDER' });
  });
});
