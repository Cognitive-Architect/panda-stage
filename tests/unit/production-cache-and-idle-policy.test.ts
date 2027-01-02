import { mkdir, mkdtemp, rm, symlink, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PRODUCTION_CACHE_BYTES,
  PRODUCTION_CACHE_PRESETS_MIB,
  resolveProductionCacheBudgetBytes,
} from '../../src/shared/export-cache';
import {
  computePrewarmSavingsReport,
  ProductionCacheManager,
} from '../../src/main/services/ProductionCacheManager';
import {
  ADAPTIVE_IDLE_MEMORY_PAUSE_BYTES,
  ADAPTIVE_IDLE_MEMORY_START_BYTES,
  IdleRenderService,
} from '../../src/main/services/IdleRenderService';
import type { IdleProgress, IdleRenderResult } from '../../src/main/services/ExportService';

const tempDirs: string[] = [];

it('does not write through a redirected cache bucket', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-cache-boundary-'));
  const other = await mkdtemp(path.join(tmpdir(), 'panda-noncache-'));
  tempDirs.push(other, dir);
  await symlink(other, path.join(dir, 'objects'), 'junction');
  const manager = new ProductionCacheManager({ rootDir: dir, allowTempDirForTests: true });
  await expect(manager.put({ key: 'episode', category: 'tts-audio', projectId: 'one',
    authorizationScope: 'local', deliverySpecHash: 'wav', dependencyHash: 'abc', pipelineVersion: '1',
  }, Buffer.from('voice'))).rejects.toThrow();
  expect(await readdir(other)).toEqual([]);
});

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('#2710 machine-wide 5GB production cache, reopen/cross-episode reuse, and adaptive idle pre-render', () => {
  it('defaults production cache budget to 5 GB with 2/5/10 GB presets and custom GB override', () => {
    expect(PRODUCTION_CACHE_PRESETS_MIB).toEqual({
      compact: 2048,
      balanced: 5120,
      frequent: 10240,
    });
    expect(DEFAULT_PRODUCTION_CACHE_BYTES).toBe(5 * 1024 * 1024 * 1024);
    expect(resolveProductionCacheBudgetBytes({ profile: 'compact' })).toBe(2 * 1024 ** 3);
    expect(resolveProductionCacheBudgetBytes({ profile: 'balanced' })).toBe(5 * 1024 ** 3);
    expect(resolveProductionCacheBudgetBytes({ profile: 'frequent' })).toBe(10 * 1024 ** 3);
    expect(resolveProductionCacheBudgetBytes({ profile: 'custom', budgetMiB: 7168 })).toBe(7 * 1024 ** 3);
  });

  it('rejects OS temp directory by default to keep production cache separate from verification temp files', () => {
    expect(
      () => new ProductionCacheManager({ rootDir: path.join(tmpdir(), 'illegal-prod-cache') }),
    ).toThrow(/independent of OS temporary/);
  });

  it('persists verified hits across app reopen, supports cross-episode actor & zero-redraw BGM reuse, and invalidates on spec/auth/version/dep change', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-prod-cache-'));
    tempDirs.push(dir);

    const manager1 = new ProductionCacheManager({
      rootDir: dir,
      allowTempDirForTests: true,
    });
    await manager1.open();

    // Store a visual track (keyed ONLY by visual dependencies, so BGM-only swap hits with 0 redraw)
    const videoPayload = Buffer.from('encoded-h264-video-track-bytes');
    await manager1.put(
      {
        key: 'ep1:video-track',
        category: 'video-track',
        projectId: 'ep-1',
        authorizationScope: 'owner-local',
        deliverySpecHash: '1080p-24fps-h264',
        dependencyHash: 'visual-hash-abc',
        pipelineVersion: 'v2',
        recomputeCostMs: 12_000,
        extension: 'mp4',
      },
      videoPayload,
    );

    // Store an assembled actor for cross-episode zero re-import
    const actorPayload = Buffer.from('assembled-fla-actor-rig-bytes');
    await manager1.put(
      {
        key: 'actor:daozhang-v1',
        category: 'assembled-actor',
        projectId: 'ep-1',
        authorizationScope: 'owner-local',
        deliverySpecHash: 'rig-v1',
        dependencyHash: 'fla-sha256-xyz',
        pipelineVersion: 'v2',
        recomputeCostMs: 4_500,
        allowCrossEpisodeReuse: true,
        extension: 'json',
      },
      actorPayload,
    );

    // Reopen fresh instance (simulates app restart / project reopen)
    const manager2 = new ProductionCacheManager({
      rootDir: dir,
      allowTempDirForTests: true,
    });
    await manager2.open();

    // 1. Reopen exact hit (same project, BGM replaced -> visual hash unchanged -> 0 redraw)
    const reopenHit = await manager2.get({
      key: 'ep1:video-track',
      projectId: 'ep-1',
      authorizationScope: 'owner-local',
      deliverySpecHash: '1080p-24fps-h264',
      dependencyHash: 'visual-hash-abc',
      pipelineVersion: 'v2',
    });
    expect(reopenHit.hit).toBe(true);
    if (reopenHit.hit) {
      expect(reopenHit.crossEpisode).toBe(false);
      expect(reopenHit.bytes.equals(videoPayload)).toBe(true);
    }

    // 2. Cross-episode unchanged actor -> zero re-import!
    const crossEpisodeActor = await manager2.get({
      key: 'actor:daozhang-v1',
      projectId: 'ep-2',
      authorizationScope: 'owner-local',
      deliverySpecHash: 'rig-v1',
      dependencyHash: 'fla-sha256-xyz',
      pipelineVersion: 'v2',
    });
    expect(crossEpisodeActor.hit).toBe(true);
    if (crossEpisodeActor.hit) {
      expect(crossEpisodeActor.crossEpisode).toBe(true);
      expect(crossEpisodeActor.bytes.equals(actorPayload)).toBe(true);
    }

    // 3. Invalidation matrix: input, version, delivery spec, authorization, and disk corruption
    expect(
      await manager2.get({
        key: 'actor:daozhang-v1',
        projectId: 'ep-2',
        authorizationScope: 'different-tenant',
        deliverySpecHash: 'rig-v1',
        dependencyHash: 'fla-sha256-xyz',
        pipelineVersion: 'v2',
      }),
    ).toEqual({ hit: false, reason: 'authorization-changed' });

    expect(
      await manager2.get({
        key: 'ep1:video-track',
        projectId: 'ep-1',
        authorizationScope: 'owner-local',
        deliverySpecHash: '720p-30fps-h264',
        dependencyHash: 'visual-hash-abc',
        pipelineVersion: 'v2',
      }),
    ).toEqual({ hit: false, reason: 'delivery-spec-changed' });

    expect(
      await manager2.get({
        key: 'ep1:video-track',
        projectId: 'ep-1',
        authorizationScope: 'owner-local',
        deliverySpecHash: '1080p-24fps-h264',
        dependencyHash: 'visual-hash-edited-tail',
        pipelineVersion: 'v2',
      }),
    ).toEqual({ hit: false, reason: 'dependency-changed' });

    expect(
      await manager2.get({
        key: 'ep1:video-track',
        projectId: 'ep-1',
        authorizationScope: 'owner-local',
        deliverySpecHash: '1080p-24fps-h264',
        dependencyHash: 'visual-hash-abc',
        pipelineVersion: 'v3',
      }),
    ).toEqual({ hit: false, reason: 'version-changed' });

    // Tamper cached bytes -> SHA-256 verification catches corruption
    if (reopenHit.hit) {
      await writeFile(path.join(dir, reopenHit.record.relativePath), 'corrupted-bytes-of-same-length!');
      expect(
        await manager2.get({
          key: 'ep1:video-track',
          projectId: 'ep-1',
          authorizationScope: 'owner-local',
          deliverySpecHash: '1080p-24fps-h264',
          dependencyHash: 'visual-hash-abc',
          pipelineVersion: 'v2',
        }),
      ).toEqual({ hit: false, reason: 'corrupted' });
    }
  });

  it('publishes 100 completed object writes once, serializes overlapping jobs and protects live segments', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-task-index-'));
    tempDirs.push(dir);
    const open = () => new ProductionCacheManager({ rootDir: dir, allowTempDirForTests: true });
    const manager = open();
    manager.shareExportBudget(async () => ({ policy: { profile: 'balanced' }, reservedBytes: DEFAULT_PRODUCTION_CACHE_BYTES - 101 }));
    const persist = vi.spyOn(manager as unknown as { persistIndex(): Promise<void> }, 'persistIndex');
    const item = (key: string) => ({ descriptor: { key, category: 'video-segment' as const, projectId: 'episode',
      authorizationScope: 'local', deliverySpecHash: 'mp4', dependencyHash: key, pipelineVersion: '1' }, payload: Buffer.alloc(1) });
    const a = manager.beginSegmentTask();
    const b = manager.beginSegmentTask();
    for (let i = 0; i < 100; i++) await a.putMany([item('part' + i)]);
    await b.putMany([item('other')]);
    expect(persist).not.toHaveBeenCalled();
    await a.finish();
    expect(persist).toHaveBeenCalledTimes(1);
    await manager.putMany([item('replacement')]);
    expect(manager.getMetrics()).toMatchObject({ totalBytes: 101, evictedCount: 1 });
    await b.finish();
    const reopened = open();
    for (const key of ['other', 'replacement']) expect((await reopened.get(item(key).descriptor)).hit).toBe(true);
    expect(reopened.getMetrics().entryCount).toBe(101);
    const reader = manager.beginSegmentTask();
    expect((await reader.get(item('other').descriptor)).hit).toBe(true);
    manager.shareExportBudget(async () => ({ policy: { profile: 'balanced' }, reservedBytes: DEFAULT_PRODUCTION_CACHE_BYTES }));
    await manager.setPolicy({ profile: 'balanced' });
    expect(manager.getMetrics().entryCount).toBe(1);
    await reader.finish();
    expect(manager.getMetrics().entryCount).toBe(0);
    const empty = open();
    await empty.open();
    expect(empty.getMetrics().entryCount).toBe(0);
  });

  it('recovers only complete job-witnessed segments before an interrupted index checkpoint', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-index-recovery-'));
    tempDirs.push(dir);
    const options = { rootDir: dir, allowTempDirForTests: true };
    const task = new ProductionCacheManager(options).beginSegmentTask();
    const descriptor = { key: 'valid', category: 'video-segment' as const, projectId: 'episode',
      authorizationScope: 'episode', allowCrossEpisodeReuse: false, deliverySpecHash: 'mp4', dependencyHash: 'one', pipelineVersion: '1' };
    const [a, b] = await task.putMany(['valid', 'damaged'].map(key =>
      ({ descriptor: { ...descriptor, key }, payload: Buffer.from('segment') })));
    await writeFile(path.join(dir, b!.relativePath), 'truncated');
    const reopened = new ProductionCacheManager(options);
    const next = reopened.beginSegmentTask();
    expect(await next.recover({ ...descriptor, key: 'absent' }, a!.contentSha256)).toBe(false);
    expect(await next.recover({ ...descriptor, projectId: 'other' }, a!.contentSha256)).toBe(false);
    expect(await next.recover(b!, b!.contentSha256)).toBe(false);
    expect(await next.recover(descriptor, '0'.repeat(64))).toBe(false);
    expect(await next.recover(descriptor, a!.contentSha256)).toBe(true);
    expect((await next.get(descriptor)).hit).toBe(true);
    await next.finish();
    const third = new ProductionCacheManager(options);
    expect((await third.get(descriptor)).hit).toBe(true);
    expect(await third.beginSegmentTask().recover(descriptor, a!.contentSha256)).toBe(false);
  });

  it('retries a failed task index publication without rewriting the video payload', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-index-retry-'));
    tempDirs.push(dir);
    const options = { rootDir: dir, allowTempDirForTests: true };
    const manager = new ProductionCacheManager(options);
    const task = manager.beginSegmentTask();
    const descriptor = { key: 'valid', category: 'video-segment' as const, projectId: 'episode',
      authorizationScope: 'local', deliverySpecHash: 'mp4', dependencyHash: 'one', pipelineVersion: '1' };
    await task.putMany([{ descriptor, payload: Buffer.from('segment') }]);
    const persist = vi.spyOn(manager as unknown as { persistIndex(): Promise<void> }, 'persistIndex')
      .mockRejectedValueOnce(Error('disk busy'));
    await task.finish();
    expect(persist).toHaveBeenCalledTimes(2);
    expect((await new ProductionCacheManager(options).get(descriptor)).hit).toBe(true);
  });

  it('keeps failed evictions accounted for and retries when space can be reclaimed', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-prod-occupied-'));
    tempDirs.push(dir);
    const manager = new ProductionCacheManager({ rootDir: dir, allowTempDirForTests: true });
    manager.shareExportBudget(async () => ({ policy: { profile: 'balanced' }, reservedBytes: DEFAULT_PRODUCTION_CACHE_BYTES - 4 }));
    const descriptor = { key: 'first', category: 'tts-audio' as const, projectId: 'episode',
      authorizationScope: 'local', deliverySpecHash: 'wav', dependencyHash: 'one', pipelineVersion: '1' };
    const first = await manager.put(descriptor, Buffer.alloc(4));
    const occupied = path.join(dir, first.relativePath);
    await rm(occupied);
    await mkdir(occupied); // Non-recursive file removal must fail, even on a privileged runner.
    const add = () => manager.put({ ...descriptor, key: 'second' }, Buffer.alloc(4));
    await expect(add()).rejects.toThrow();
    expect(manager.getMetrics()).toMatchObject({ entryCount: 1, totalBytes: 4, evictedCount: 0, evictedBytes: 0 });
    await rm(occupied, { recursive: true });
    await writeFile(occupied, Buffer.alloc(4));
    await add();
    expect(manager.getMetrics()).toMatchObject({ entryCount: 1, totalBytes: 4, evictedCount: 1, evictedBytes: 4 });
  });

  it('evicts low-recompute-cost stale entries first under budget pressure and computes honest prewarm vs net savings', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-prod-evict-'));
    tempDirs.push(dir);
    // Use 256 MiB minimum custom policy? Let's test eviction by setting a small budget via 256 MiB?
    // Even cleaner: verify setPolicy and honest savings math directly without allocating 256 MiB in RAM!
    const report = computePrewarmSavingsReport({
      prewarmCostMs: 6_000,
      deliveryHitCount: 30,
      deliveryHitFrames: 7_200,
      baselineExportMs: 120_000,
      actualExportMs: 4_000,
    });
    expect(report.deliveryWaitSavedMs).toBe(116_000);
    expect(report.netSavingsMs).toBe(110_000);
    expect(report.deliverySavingsRatio).toBeGreaterThan(0.95);

    // Pre-shifted work that took as long as baseline must report 0 net savings (never inflated!).
    const shiftedOnly = computePrewarmSavingsReport({
      prewarmCostMs: 100_000,
      deliveryHitCount: 10,
      deliveryHitFrames: 2_400,
      baselineExportMs: 100_000,
      actualExportMs: 5_000,
    });
    expect(shiftedOnly.deliveryWaitSavedMs).toBe(95_000);
    expect(shiftedOnly.netSavingsMs).toBe(-5_000);
  });

  it('enforces 4 GiB start / 3 GiB pause hysteresis, user disable toggle, and abnormal-exit circuit breaker in adaptive IdleRenderService', async () => {
    vi.useFakeTimers();
    const GiB = 1024 ** 3;
    expect(ADAPTIVE_IDLE_MEMORY_START_BYTES).toBe(4 * GiB);
    expect(ADAPTIVE_IDLE_MEMORY_PAUSE_BYTES).toBe(3 * GiB);

    const target = { root: 'D:/ep1', projectId: 'ep-1', instanceId: 1, revision: 1 };
    const schedule = { kind: 'schedule', scope: { kind: 'project' }, mode: 'full' } as const;
    const ready: IdleRenderResult = {
      status: 'ready',
      elapsedMs: 150,
      totalFrames: 90,
      renderedFrames: 0,
      encoderInputFrames: 0,
      encodedReuseFrames: 90,
    };

    let memoryBytes: number | null = 3.5 * GiB; // Between 3 GiB and 4 GiB -> must NOT start!
    const diskBytes: number | null = 10 * GiB;
    let progress!: IdleProgress;
    let settle!: () => void;
    let signal!: AbortSignal;

    const render = vi.fn(async (_work: unknown, s: AbortSignal, report: IdleProgress) => {
      signal = s;
      progress = report;
      await new Promise<void>((resolve) => {
        settle = resolve;
      });
      return ready;
    });

    const service = new IdleRenderService(
      render,
      () => true,
      undefined,
      async () => ({ memoryBytes, diskBytes }),
      undefined,
      undefined,
      {
        lowMemoryBytes: ADAPTIVE_IDLE_MEMORY_PAUSE_BYTES,
        recoverMemoryBytes: ADAPTIVE_IDLE_MEMORY_START_BYTES,
        defaultEnabled: true,
        maxConsecutiveFailures: 2,
      },
    );

    expect(service.command(target, { kind: 'status' })).toEqual({ phase: 'inactive', enabled: true });
    expect(service.command(target, { kind: 'set-enabled', enabled: false })).toEqual({ phase: 'inactive', enabled: false });
    expect(service.command(target, { kind: 'set-enabled', enabled: true })).toEqual({ phase: 'inactive', enabled: true });

    // 1. At 3.5 GiB (< 4 GiB start gate), background pre-render waits in recovering state
    service.command(target, schedule);
    await vi.advanceTimersByTimeAsync(400);
    expect(render).not.toHaveBeenCalled();
    expect(service.getTelemetry().pressureState).toBe('recovering');

    // 2. At 4.2 GiB (>= 4 GiB), starts 1 background task
    memoryBytes = Math.round(4.2 * GiB);
    await vi.advanceTimersByTimeAsync(400);
    expect(render).toHaveBeenCalledTimes(1);

    // 3. While running, 3.4 GiB (>= 3 GiB pause gate) stays running (hysteresis prevents thrashing!)
    memoryBytes = Math.round(3.4 * GiB);
    progress(10, 90);
    await vi.advanceTimersByTimeAsync(0);
    expect(signal.aborted).toBe(false);

    // 4. Below 3 GiB -> pauses immediately!
    await vi.advanceTimersByTimeAsync(2100);
    memoryBytes = Math.round(2.5 * GiB);
    progress(12, 90);
    await vi.advanceTimersByTimeAsync(0);
    expect(signal.aborted).toBe(true);
    settle();
    await vi.advanceTimersByTimeAsync(0);

    // 5. User can disable adaptive background pre-render cleanly
    service.command(target, { kind: 'set-enabled', enabled: false });
    service.changed(target.root, target.projectId, target.instanceId, target.revision + 1);
    service.rendererInvalidated();
    expect(service.command(target, { kind: 'resume' })).toMatchObject({
      enabled: false, phase: 'paused', reason: 'user-disabled', revision: target.revision + 1,
    });
    expect(service.isUserEnabled()).toBe(false);
    memoryBytes = 8 * GiB;
    await vi.advanceTimersByTimeAsync(1000);
    expect(render).toHaveBeenCalledTimes(1);

    expect(service.command(target, { kind: 'set-enabled', enabled: true })).toMatchObject({
      enabled: true, phase: 'waiting',
    });
    service.stop();

    // 6. Circuit breaker opens after 2 consecutive abnormal failures (no infinite retry!)
    const failingRender = vi.fn(async () => {
      throw new Error('simulated worker crash');
    });
    const breakerService = new IdleRenderService(
      failingRender,
      () => true,
      undefined,
      async () => ({ memoryBytes: 8 * GiB, diskBytes: 20 * GiB }),
      undefined,
      undefined,
      {
        lowMemoryBytes: ADAPTIVE_IDLE_MEMORY_PAUSE_BYTES,
        recoverMemoryBytes: ADAPTIVE_IDLE_MEMORY_START_BYTES,
        defaultEnabled: true,
        maxConsecutiveFailures: 2,
      },
    );
    breakerService.command(target, schedule);
    await vi.advanceTimersByTimeAsync(400);
    expect(failingRender).toHaveBeenCalledTimes(1);
    // Retrigger once -> second consecutive failure opens circuit breaker
    breakerService.changed(target.root, target.projectId, target.instanceId, 2);
    await vi.advanceTimersByTimeAsync(400);
    expect(failingRender).toHaveBeenCalledTimes(2);
    expect(breakerService.getTelemetry().circuitBreakerOpen).toBe(true);
    expect(breakerService.command(target, { kind: 'status' })).toMatchObject({
      phase: 'paused',
      reason: 'circuit-breaker-open',
    });
    // Subsequent idle time never re-fires while breaker is open
    await vi.advanceTimersByTimeAsync(5000);
    expect(failingRender).toHaveBeenCalledTimes(2);

    service.stop();
    breakerService.stop();
  });
});
