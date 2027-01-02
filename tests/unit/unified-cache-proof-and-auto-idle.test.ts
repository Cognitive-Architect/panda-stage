import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EncodedExportCheckpoint, type PictureProtection } from '../../src/main/services/export-encoded-checkpoint';
import { openEditionCheckpoint, segmentReceipt } from '../../src/main/services/export-edition-checkpoint';
import { buildInProcessMp4PictureTable } from '../../src/main/services/mp4-inspector';
import { DEFAULT_PRODUCTION_CACHE_BYTES, ProductionCacheManager } from '../../src/main/services/ProductionCacheManager';
import { createProductionAudioStores } from '../../src/main/services/production-audio-stores';
import {
  ADAPTIVE_IDLE_MEMORY_PAUSE_BYTES,
  ADAPTIVE_IDLE_MEMORY_START_BYTES,
  BALANCED_IDLE_ACTIVITY_MS,
  IdleRenderService,
} from '../../src/main/services/IdleRenderService';
import type { IdleRenderResult } from '../../src/main/services/ExportService';

const execFileAsync = promisify(execFile);
const FFMPEG = process.platform === 'win32'
  ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe')
  : 'ffmpeg';
const FFPROBE = process.platform === 'win32'
  ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe')
  : 'ffprobe';

const tempDirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createFakeProtection(): PictureProtection {
  const store = new Map<string, string>();
  return {
    isEncryptionAvailable: () => true,
    encryptStringAsync: async (plain: string) => {
      const token = `tok:${store.size}:${plain.slice(0, 12)}`;
      store.set(token, plain);
      return Buffer.from(token, 'utf8');
    },
    decryptStringAsync: async (buf: Buffer) => {
      const result = store.get(buf.toString('utf8'));
      if (!result) throw new Error('Invalid proof token');
      return { result, shouldReEncrypt: false };
    },
  };
}

describe('#2722: unified production cache, persisted decode proofs & auto-idle scheduling', () => {
  it('supports batched putMany, protects high-value formal outputs from short previews, and keeps valid checkpoints beyond 24 hours', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-u-cache-'));
    tempDirs.push(dir);

    // 1. EncodedExportCheckpoint must NOT expire valid outputs after 24 hours!
    const slotDir = path.join(dir, 'slot-0');
    await mkdir(slotDir, { recursive: true });
    const cp = new EncodedExportCheckpoint(slotDir, 'cross-day-key', 1024 * 1024, 'a'.repeat(64), true);
    expect(await cp.retainBytes(new Uint8Array([10, 20, 30, 40]), new AbortController().signal)).toBe(true);
    const threeDaysAgo = new Date(Date.now() - 72 * 60 * 60_000);
    await utimes(path.join(slotDir, 'silent.json'), threeDaysAgo, threeDaysAgo);
    await utimes(path.join(slotDir, 'silent.track'), threeDaysAgo, threeDaysAgo);
    expect(await cp.available()).toBe(true);

    // 2. ProductionCacheManager.putMany writes batch cleanly & short previews never evict formal episode outputs!
    const cacheDir = path.join(dir, 'prod-cache');
    const manager = new ProductionCacheManager({
      rootDir: cacheDir,
      allowTempDirForTests: true,
    });
    manager.shareExportBudget(async () => ({
      policy: { profile: 'balanced' },
      reservedBytes: DEFAULT_PRODUCTION_CACHE_BYTES - 1024 * 1024, // 1 MiB effective ceiling
    }));
    await manager.open();

    const highValueVideo = Buffer.alloc(400 * 1024, 0x11);
    const highValueActor = Buffer.alloc(300 * 1024, 0x22);
    const previewChunk = Buffer.alloc(200 * 1024, 0x33);

    await manager.putMany([
      {
        descriptor: {
          key: 'ep1:video-track',
          category: 'video-track',
          projectId: 'ep-1',
          authorizationScope: 'local',
          deliverySpecHash: '1080p',
          dependencyHash: 'dep-v',
          pipelineVersion: 'v1',
          recomputeCostMs: 15_000,
        },
        payload: highValueVideo,
      },
      {
        descriptor: {
          key: 'ep1:actor',
          category: 'assembled-actor',
          projectId: 'ep-1',
          authorizationScope: 'local',
          deliverySpecHash: 'rig',
          dependencyHash: 'dep-a',
          pipelineVersion: 'v1',
          recomputeCostMs: 4_000,
        },
        payload: highValueActor,
      },
      {
        descriptor: {
          key: 'preview:short-1',
          category: 'fla-raster',
          projectId: 'ep-1',
          authorizationScope: 'local',
          deliverySpecHash: 'preview',
          dependencyHash: 'dep-p1',
          pipelineVersion: 'v1',
          recomputeCostMs: 30,
          isPreview: true,
        },
        payload: previewChunk,
      },
    ]);

    // Adding another 250 KiB preview must evict the older preview first, NOT the 400 KiB formal video-track or 300 KiB actor!
    await manager.put(
      {
        key: 'preview:short-2',
        category: 'fla-raster',
        projectId: 'ep-1',
        authorizationScope: 'local',
        deliverySpecHash: 'preview',
        dependencyHash: 'dep-p2',
        pipelineVersion: 'v1',
        recomputeCostMs: 30,
        isPreview: true,
      },
      Buffer.alloc(250 * 1024, 0x44),
    );

    const videoHit = await manager.get({
      key: 'ep1:video-track',
      projectId: 'ep-1',
      authorizationScope: 'local',
      deliverySpecHash: '1080p',
      dependencyHash: 'dep-v',
      pipelineVersion: 'v1',
    });
    const actorHit = await manager.get({
      key: 'ep1:actor',
      projectId: 'ep-1',
      authorizationScope: 'local',
      deliverySpecHash: 'rig',
      dependencyHash: 'dep-a',
      pipelineVersion: 'v1',
    });
    const evictedPreview = await manager.get({
      key: 'preview:short-1',
      projectId: 'ep-1',
      authorizationScope: 'local',
      deliverySpecHash: 'preview',
      dependencyHash: 'dep-p1',
      pipelineVersion: 'v1',
    });
    expect(videoHit.hit).toBe(true);
    expect(actorHit.hit).toBe(true);
    expect(evictedPreview.hit).toBe(false);
    const promoted = await manager.get({
      key: 'preview:short-2', projectId: 'ep-1', authorizationScope: 'local',
      deliverySpecHash: 'preview', dependencyHash: 'dep-p2', pipelineVersion: 'v1', isPreview: false,
    });
    expect(promoted).toMatchObject({ hit: true, record: { isPreview: false } });
    // No amount of evicting existing previews can accommodate this preview.
    await expect(manager.put({
      key: 'preview:large', category: 'fla-raster', projectId: 'ep-1', authorizationScope: 'local',
      deliverySpecHash: 'preview', dependencyHash: 'dep-p3', pipelineVersion: 'v1', isPreview: true,
    }, Buffer.alloc(400 * 1024))).rejects.toThrow(/space/);
    expect((await manager.get({
      key: 'ep1:video-track', projectId: 'ep-1', authorizationScope: 'local',
      deliverySpecHash: '1080p', dependencyHash: 'dep-v', pipelineVersion: 'v1',
    })).hit).toBe(true);
  });

  it('computes exact ffprobe-compatible in-process MP4 picture table and persists DPAPI edition proofs across reopen with tamper rejection', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-proof-'));
    tempDirs.push(dir);

    const mp4Path = path.join(dir, 'sample.mp4');
    await execFileAsync(FFMPEG, [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24:duration=0.25',
      '-frames:v', '6',
      '-c:v', 'libx264', '-profile:v', 'baseline', '-preset', 'ultrafast',
      '-x264-params', 'bframes=0:ref=1',
      '-pix_fmt', 'yuv420p', '-video_track_timescale', '24000',
      mp4Path,
    ], { timeout: 15_000 });

    const { stdout } = await execFileAsync(FFPROBE, [
      '-v', 'error', '-protocol_whitelist', 'file',
      '-enable_drefs', '0', '-f', 'mov', '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name,codec_tag_string,time_base,extradata_hash:packet=pts,dts,duration,size,flags,data_hash',
      '-show_data_hash', 'sha256', '-of', 'compact=p=1:nk=1', mp4Path,
    ], { timeout: 15_000 });
    const ffprobeRows = stdout.trim().split(/\r?\n/u);
    const bytes = Uint8Array.from(await readFile(mp4Path));
    const inProcessRows = buildInProcessMp4PictureTable(bytes, 6);
    expect(inProcessRows).toEqual(ffprobeRows);

    // Now test edition checkpoint DPAPI proof persistence + multi-edition preservation via ProductionCacheManager!
    const cacheRoot = path.join(dir, 'cache-root');
    const prodCacheDir = path.join(dir, 'prod-cache');
    await mkdir(cacheRoot, { recursive: true });
    const prodCache = new ProductionCacheManager({ rootDir: prodCacheDir, allowTempDirForTests: true });
    const owner = 'b'.repeat(64);
    const protection = createFakeProtection();
    const signal = new AbortController().signal;

    const ed1 = await openEditionCheckpoint(cacheRoot, 'pic-1', 'mix-1', owner, true, undefined, prodCache);
    expect(ed1).toBeDefined();
    await ed1!.retain(mp4Path, signal);
    await ed1!.rememberPublishedPicture(protection, 'ffprobe-v1', inProcessRows!);

    // Save a DIFFERENT edition (pic-2/mix-2) which overwrites the single legacy slot —
    // multi-slot ProductionCacheManager must STILL preserve ed1!
    const mp4Path2 = path.join(dir, 'sample2.mp4');
    await writeFile(mp4Path2, bytes);
    const ed2 = await openEditionCheckpoint(cacheRoot, 'pic-2', 'mix-2', owner, true, undefined, prodCache);
    await ed2!.retain(mp4Path2, signal);

    // Reopen ed1 after ed2 overwrote the legacy slot -> must restore from multi-slot cache AND pass DPAPI proof!
    const ed1Reopen = await openEditionCheckpoint(cacheRoot, 'pic-1', 'mix-1', owner, false, undefined, prodCache);
    const restoredOut = path.join(dir, 'restored-ed1.mp4');
    expect(await ed1Reopen!.restore(restoredOut, signal)).toBe(true);
    expect(
      await ed1Reopen!.matchesPublishedPicture(protection, 'ffprobe-v1', async () => {
        const rb = Uint8Array.from(await readFile(restoredOut));
        return buildInProcessMp4PictureTable(rb, 6);
      }),
    ).toBe(true);

    // Tampered tool or tampered packet table MUST fail proof verification!
    expect(
      await ed1Reopen!.matchesPublishedPicture(protection, 'ffprobe-v2', async () => inProcessRows!),
    ).toBe(false);
    expect(
      await ed1Reopen!.matchesPublishedPicture(protection, 'ffprobe-v1', async () => [
        inProcessRows![0]!.replace('SHA256:', 'SHA256:00000000'),
        ...inProcessRows!.slice(1),
      ]),
    ).toBe(false);
  });

  it('seals individual verified GOP keys across cache restart and refuses tool or owner drift', async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), 'panda-gop-'));
    tempDirs.push(rootDir);
    const open = () => new ProductionCacheManager({ rootDir, allowTempDirForTests: true });
    const protection = createFakeProtection();
    const keys = ['a'.repeat(64), 'b'.repeat(64), 'a'.repeat(64)];
    await segmentReceipt('ep', 'probe', protection, open()).save(keys);
    expect(await segmentReceipt('ep', 'probe', protection, open()).load()).toEqual(keys);
    expect(await segmentReceipt('ep', 'changed', protection, open()).load()).toBeUndefined();
    expect(await segmentReceipt('other', 'probe', protection, open()).load()).toBeUndefined();
    const forged = { ...protection, decryptStringAsync: async () => ({ result: keys[0]!, shouldReEncrypt: false }) };
    expect(await segmentReceipt('ep', 'probe', forged, open()).load()).toBeUndefined();
  });

  it('auto-schedules idle pre-render on project open, honors Q20 manual pause/cancel/persisted-disable, and reports foreground impact', async () => {
    vi.useFakeTimers();
    const ready: IdleRenderResult = {
      status: 'ready',
      elapsedMs: 120,
      totalFrames: 48,
      renderedFrames: 12,
      encoderInputFrames: 12,
      encodedReuseFrames: 36,
    };
    let persistedEnabled = true;
    const runs: number[] = [];
    let freeMemBytes = ADAPTIVE_IDLE_MEMORY_START_BYTES + 512 * 1024 ** 2; // 4.5 GiB

    const service = new IdleRenderService(
      async (work) => {
        runs.push(work.revision);
        return ready;
      },
      () => true,
      undefined,
      async () => ({ memoryBytes: freeMemBytes, diskBytes: 10 * 1024 ** 3 }),
      undefined,
      undefined,
      {
        lowMemoryBytes: ADAPTIVE_IDLE_MEMORY_PAUSE_BYTES,
        recoverMemoryBytes: ADAPTIVE_IDLE_MEMORY_START_BYTES,
        defaultEnabled: persistedEnabled,
        onUserEnabledChange: (enabled) => { persistedEnabled = enabled; },
      },
    );

    const open1 = { root: 'D:/proj', projectId: 'p1', instanceId: 1, revision: 1 };
    service.autoScheduleOnOpen(open1);

    // Must wait 4 s balanced idle delay before starting.
    await vi.advanceTimersByTimeAsync(BALANCED_IDLE_ACTIVITY_MS - 100);
    expect(runs).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(runs).toEqual([1]);

    // Manual pause stays paused across edits and autoScheduleOnOpen (Q20)!
    service.command(open1, { kind: 'pause' });
    service.autoScheduleOnOpen({ ...open1, revision: 2 });
    await vi.advanceTimersByTimeAsync(BALANCED_IDLE_ACTIVITY_MS + 500);
    expect(runs).toEqual([1]);

    // Only explicit user resume restarts it!
    service.command({ ...open1, revision: 2 }, { kind: 'resume' });
    await vi.advanceTimersByTimeAsync(BALANCED_IDLE_ACTIVITY_MS + 500);
    expect(runs).toEqual([1, 2]);

    // Cancel prevents auto-recreate for the remainder of the current open instanceId (Q20)!
    service.command({ ...open1, revision: 2 }, { kind: 'cancel' });
    service.autoScheduleOnOpen({ ...open1, revision: 3 });
    await vi.advanceTimersByTimeAsync(BALANCED_IDLE_ACTIVITY_MS + 500);
    expect(runs).toEqual([1, 2]);

    // Reopening the project with a NEW instanceId allows auto-schedule again!
    const open2 = { root: 'D:/proj', projectId: 'p1', instanceId: 2, revision: 3 };
    service.autoScheduleOnOpen(open2);
    await vi.advanceTimersByTimeAsync(BALANCED_IDLE_ACTIVITY_MS + 500);
    expect(runs).toEqual([1, 2, 3]);

    // Low memory (< 3 GiB) holds new background pre-render.
    freeMemBytes = ADAPTIVE_IDLE_MEMORY_PAUSE_BYTES - 128 * 1024 ** 2;
    service.autoScheduleOnOpen({ ...open2, revision: 4 });
    await vi.advanceTimersByTimeAsync(BALANCED_IDLE_ACTIVITY_MS + 500);
    expect(runs).toEqual([1, 2, 3]);

    // Disabling background pre-render persists across restarts!
    service.command(open2, { kind: 'set-enabled', enabled: false });
    expect(persistedEnabled).toBe(false);
    const telemetry = service.getTelemetry();
    expect(telemetry.foregroundInterruptions).toBeGreaterThanOrEqual(0);
    expect(telemetry.maxConcurrentTasks).toBe(1);
    expect(telemetry.maxWorkers).toBe(1);
    service.stop();
  });

  it('round-trips decoded PCM clips and AAC segments through createProductionAudioStores backed by ProductionCacheManager', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-audio-stores-'));
    tempDirs.push(dir);
    const cache = new ProductionCacheManager({ rootDir: dir, allowTempDirForTests: true });
    const stores = createProductionAudioStores(cache);

    expect(await stores.clips.get('missing-clip')).toBeNull();
    expect(await stores.aacSegments.get('missing-seg')).toBeUndefined();

    const stereo = new Float32Array([0.25, -0.25, 0.5, -0.5, 0.75, -0.75]);
    await stores.clips.set('clip-1', { sampleRate: 48_000, frameCount: 3, stereo });
    const restoredClip = await stores.clips.get('clip-1');
    expect(restoredClip).not.toBeNull();
    expect(restoredClip!.sampleRate).toBe(48_000);
    expect(restoredClip!.frameCount).toBe(3);
    expect(Array.from(restoredClip!.stereo)).toEqual(Array.from(stereo));

    const segBuf = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    await stores.aacSegments.set('seg-1', segBuf);
    cache.shareExportBudget(async () => ({
      policy: { profile: 'balanced' }, reservedBytes: DEFAULT_PRODUCTION_CACHE_BYTES - 64,
    }));
    await cache.setPolicy({ profile: 'balanced' });
    await stores.aacSegments.setMany!([{ key: 'preview', bytes: Buffer.alloc(60) }], true);
    expect(await stores.aacSegments.get('preview', true)).toBeUndefined();
    expect(await stores.clips.get('clip-1')).not.toBeNull();
    const restoredSeg = await stores.aacSegments.get('seg-1');
    expect(Buffer.isBuffer(restoredSeg)).toBe(true);
    expect(restoredSeg?.equals(segBuf)).toBe(true);
  });
});
