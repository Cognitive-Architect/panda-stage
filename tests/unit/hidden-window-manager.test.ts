import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../src/domain';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { buildProject } from './domain/testProject';

const { FakeBrowserWindow } = vi.hoisted(() => {
  class FakeBrowserWindow {
    static instances: FakeBrowserWindow[] = [];
    loadFileArguments: unknown[] | null = null;
    loadURLArgument: string | null = null;

    readonly webContents = {
      id: 42,
      send: vi.fn(),
    };

    private destroyed = false;
    deferCloseEvent = false;
    private readonly listeners = new Map<string, () => void>();

    constructor(readonly options: Electron.BrowserWindowConstructorOptions) {
      FakeBrowserWindow.instances.push(this);
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    async loadFile(filePath: string, options?: unknown): Promise<void> {
      this.loadFileArguments = [filePath, options];
    }

    async loadURL(url: string): Promise<void> {
      this.loadURLArgument = url;
    }

    once(event: string, listener: () => void): void {
      this.listeners.set(event, listener);
    }

    destroy(): void {
      this.destroyed = true;
      if (!this.deferCloseEvent) this.emitClosed();
    }

    emitClosed(): void {
      this.listeners.get('closed')?.();
    }
  }

  return { FakeBrowserWindow };
});

vi.mock('electron', () => ({ BrowserWindow: FakeBrowserWindow }));

import { HiddenWindowManager } from '../../src/main/windows/hidden-window-manager';

describe('HiddenWindowManager frame failure correlation', () => {
  beforeEach(() => {
    FakeBrowserWindow.instances = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps hidden frame capture on the foreground clock without exposing a window', async () => {
    const manager = new HiddenWindowManager();
    const ready = manager.prepareJob('formal');
    manager.markReady(42);
    await ready;
    expect(FakeBrowserWindow.instances[0]?.options).toMatchObject({
      show: false, skipTaskbar: true,
      webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    manager.releaseJob();
  });

  it('falls back only the next formal Job after an explicit-sync frame timeout', async () => {
    vi.useFakeTimers();
    const manager = new HiddenWindowManager({
      formalDrawMode: 'explicit-sync',
      formalPngMode: 'worker-png',
    });
    const startupWindow = manager.create();
    manager.markReady(42);
    await startupWindow;
    const firstCreate = manager.prepareJob('formal');
    manager.markReady(42);
    await firstCreate;
    const jobId = randomUUID();
    const loading = manager.loadFormal({
      jobId,
      project: {} as unknown as Project,
      cameraMode: 'static',
      media: [],
    });
    manager.markFormalLoaded(42, { jobId, acknowledged: true });
    await loading;
    const rendering = manager.renderFrame({ jobId, frameIndex: 0, timeMs: 0 });
    const rejected = expect(rendering).rejects.toThrow(/frame 0 render timed out/);
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    manager.releaseJob();

    const secondCreate = manager.prepareJob('formal');
    manager.markReady(42);
    await secondCreate;
    expect(FakeBrowserWindow.instances[0]?.loadFileArguments?.[1]).toEqual({
      query: {
        pandaStageDrawMode: 'legacy-raf',
        pandaStagePngMode: 'legacy-blob',
      },
    });
    expect(FakeBrowserWindow.instances[1]?.loadFileArguments?.[1]).toEqual({
      query: {
        pandaStageDrawMode: 'explicit-sync',
        pandaStagePngMode: 'worker-png',
      },
    });
    expect(FakeBrowserWindow.instances[2]?.loadFileArguments?.[1]).toEqual({
      query: {
        pandaStageDrawMode: 'legacy-raf',
        pandaStagePngMode: 'legacy-blob',
      },
    });
    manager.releaseJob();
    vi.useRealTimers();
  });

  it('lets a probe supersede an unfinished idle warmup and ignores late warmups during the probe', async () => {
    const manager = new HiddenWindowManager({ formalDrawMode: 'explicit-sync', formalPngMode: 'worker-png' });
    const warming = manager.prewarmFormal().catch(() => undefined);
    const probe = manager.prepareJob('probe');
    expect(FakeBrowserWindow.instances[0]?.isDestroyed()).toBe(true);
    manager.markReady(42);
    await Promise.all([warming, probe, manager.prewarmFormal()]);
    expect(manager.getDiagnostics()).toMatchObject({ windowOpen: true, drawMode: 'legacy-raf', pngMode: 'legacy-blob' });
    expect(FakeBrowserWindow.instances).toHaveLength(2);
    manager.releaseJob();
  });

  it('uses the startup renderer for review and keeps a short replay window after the batch', async () => {
    vi.useFakeTimers();
    const manager = new HiddenWindowManager();
    const startup = manager.prewarmFormal();
    manager.markReady(42);
    await startup;
    for (const jobId of [randomUUID(), randomUUID()]) {
      const finish = manager.beginBoundedFormalReuse();
      const ready = manager.prepareJob('formal');
      manager.markReady(42);
      await ready;
      const loading = manager.loadFormal({ jobId, cameraMode: 'static', project: {} as Project, media: [] });
      manager.markFormalLoaded(42, { jobId, acknowledged: true });
      await loading;
      manager.releaseJob();
      finish();
      await vi.advanceTimersByTimeAsync(500);
      expect(manager.getDiagnostics()).toMatchObject({ windowOpen: true, loadedJobId: null });
      await expect(manager.renderFrame({ jobId, frameIndex: 0, timeMs: 0 })).rejects.toThrow(/has not loaded/);
    }
    expect(FakeBrowserWindow.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1501);
    expect(manager.getDiagnostics().windowOpen).toBe(false);
  });

  it('keeps the renderer warm across a fully reused comparison without extending the previous frame lease', async () => {
    vi.useFakeTimers();
    const manager = new HiddenWindowManager();
    const finish = manager.beginBoundedFormalReuse();
    const ready = manager.prepareJob('formal');
    manager.markReady(42);
    await ready;
    const jobId = randomUUID();
    const load = manager.loadFormal({ jobId, cameraMode: 'static', project: {} as Project, media: [] });
    manager.markFormalLoaded(42, { jobId, acknowledged: true });
    await load;
    manager.releaseJob(jobId);
    finish();
    await vi.advanceTimersByTimeAsync(1200);
    const replay = manager.beginBoundedFormalReuse();
    await vi.advanceTimersByTimeAsync(1200);
    replay.touch();
    await vi.advanceTimersByTimeAsync(1200);
    replay();
    await vi.advanceTimersByTimeAsync(900);
    replay.touch(); // A finished comparison no longer counts as activity.
    await vi.advanceTimersByTimeAsync(100);
    expect(manager.getDiagnostics()).toMatchObject({ windowOpen: true, loadedJobId: null });
    await vi.advanceTimersByTimeAsync(1001);
    expect(manager.getDiagnostics().windowOpen).toBe(false);
  });

  it('retains one quiet formal Window between authorized batch turns but releases the previous frame owner', async () => {
    const manager = new HiddenWindowManager();
    const finishBatch = manager.beginBoundedFormalReuse();
    const first = manager.prepareJob('formal');
    manager.markReady(42);
    await first;
    const jobA = randomUUID();
    const loadA = manager.loadFormal({ jobId: jobA, cameraMode: 'static', project: {} as Project, media: [] });
    manager.markFormalLoaded(42, { jobId: jobA, acknowledged: true });
    await loadA;
    manager.releaseJob();
    expect(manager.getDiagnostics()).toMatchObject({ windowOpen: true, loadedJobId: null });
    await expect(manager.renderFrame({ jobId: jobA, frameIndex: 0, timeMs: 0 })).rejects.toThrow(/has not loaded/);

    await manager.prepareJob('formal');
    const jobB = randomUUID();
    const loadB = manager.loadFormal({ jobId: jobB, cameraMode: 'static', project: {} as Project, media: [] });
    expect(() => manager.markFormalLoaded(42, { jobId: jobA, acknowledged: true })).toThrow(/Unexpected formal-loaded response/);
    manager.markFormalLoaded(42, { jobId: jobB, acknowledged: true });
    await loadB;
    expect(FakeBrowserWindow.instances).toHaveLength(1);
    manager.releaseJob(jobA);
    expect(manager.getDiagnostics().loadedJobId).toBe(jobB);
    // Finishing the foreground batch while a formal background tab has
    // reacquired the Window must not close that new owner.
    finishBatch();
    finishBatch();
    expect(manager.getDiagnostics()).toMatchObject({ windowOpen: true, loadedJobId: jobB });
    manager.releaseJob();
    expect(manager.getDiagnostics().windowOpen).toBe(false);
  });

  it('sends only changed warm media, then retries one cold full load when the renderer has lost the lineage', async () => {
    const manager = new HiddenWindowManager();
    const finishBatch = manager.beginBoundedFormalReuse();
    const first = manager.prepareJob('formal');
    manager.markReady(42);
    await first;
    const project = { id: randomUUID() } as Project;
    const reused = { assetId: randomUUID(), mimeType: 'image/png' as const, bytes: Uint8Array.of(1, 2, 3, 4) };
    const changed = { ...reused, assetId: randomUUID(), bytes: Uint8Array.of(9, 10) };
    const request = { jobId: randomUUID(), cameraMode: 'static' as const, project, media: [reused, changed] };
    const loadFirst = manager.loadFormal(request);
    expect(FakeBrowserWindow.instances[0]?.webContents.send).toHaveBeenLastCalledWith('export:load-formal', request);
    manager.markFormalLoaded(42, { jobId: request.jobId, acknowledged: true });
    await loadFirst;
    manager.releaseJob(request.jobId);

    await manager.prepareJob('formal');
    const changedAtSameSize = { ...changed, bytes: Uint8Array.of(9, 0) };
    const step = { ...request, jobId: randomUUID(), media: [{ ...reused, bytes: Uint8Array.from(reused.bytes) }, changedAtSameSize] };
    const retrying = manager.loadFormal(step);
    expect(FakeBrowserWindow.instances[0]?.webContents.send).toHaveBeenLastCalledWith('export:load-formal', {
      ...step, media: [changedAtSameSize], retainedMedia: { fromJobId: request.jobId, projectId: project.id,
        assets: [{ assetId: reused.assetId, mimeType: reused.mimeType, byteLength: 4 }] },
    });
    manager.markFormalLoaded(42, { jobId: step.jobId, acknowledged: false, reason: 'INHERITED_MEDIA_UNAVAILABLE' });
    await Promise.resolve();
    expect(FakeBrowserWindow.instances).toHaveLength(2);
    expect(manager.getDiagnostics().loadedJobId).toBeNull();
    manager.markReady(42);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(FakeBrowserWindow.instances[1]?.webContents.send).toHaveBeenLastCalledWith('export:load-formal', step);
    manager.markFormalLoaded(42, { jobId: step.jobId, acknowledged: true });
    await expect(retrying).resolves.toEqual({ jobId: step.jobId, acknowledged: true });
    manager.releaseJob(step.jobId);
    finishBatch();
  });

  it('rotates webContents on same-ID fallback even during a warm batch', async () => {
    const manager = new HiddenWindowManager();
    const finishBatch = manager.beginBoundedFormalReuse();
    const first = manager.prepareJob('formal');
    manager.markReady(42);
    await first;
    const jobId = randomUUID();
    const request = { jobId, cameraMode: 'static' as const, project: {} as Project, media: [] };
    const loading = manager.loadFormal(request);
    manager.markFormalLoaded(42, { jobId, acknowledged: true });
    await loading;
    manager.releaseJob(jobId);
    await manager.prepareJob('formal');
    const retry = manager.loadFormal(request);
    manager.markReady(42);
    // loadFormal waits for the cold window handshake before it can send LOAD.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(FakeBrowserWindow.instances).toHaveLength(2);
    manager.markFormalLoaded(42, { jobId, acknowledged: true });
    await retry;
    manager.releaseJob(jobId);
    finishBatch();
  });

  it.each(['idle', 'generation', 'cancel'] as const)('uses a cold formal Window after a %s boundary', async boundary => {
    vi.useFakeTimers();
    const manager = new HiddenWindowManager();
    const finishBatch = manager.beginBoundedFormalReuse();
    const first = manager.prepareJob('formal');
    manager.markReady(42);
    await first;
    const job = randomUUID();
    const loading = manager.loadFormal({ jobId: job, cameraMode: 'static', project: {} as Project, media: [] });
    manager.markFormalLoaded(42, { jobId: job, acknowledged: true });
    await loading;
    if (boundary === 'cancel') expect(manager.cancelJob(job)).toBe(true);
    manager.releaseJob();
    if (boundary === 'idle') await vi.advanceTimersByTimeAsync(2_001);
    if (boundary === 'generation') manager.invalidateVisualCache();
    expect(manager.getDiagnostics().windowOpen).toBe(false);
    const next = manager.prepareJob('formal');
    manager.markReady(42);
    await next;
    expect(FakeBrowserWindow.instances).toHaveLength(2);
    manager.releaseJob();
    finishBatch();
  });

  it('does not reject the next observation handshake when an earlier window closes late', async () => {
    const manager = new HiddenWindowManager();
    const exporting = manager.prepareJob('formal');
    manager.markReady(42);
    await exporting;
    const oldWindow = FakeBrowserWindow.instances[0]!;
    oldWindow.deferCloseEvent = true;
    manager.releaseJob();

    const observing = manager.prepareJob('formal');
    oldWindow.emitClosed();
    manager.markReady(42);
    await expect(observing).resolves.toBeUndefined();
    manager.releaseJob();
  });

  it('does not treat ordinary cancellation as a draw or PNG timeout', async () => {
    vi.useFakeTimers();
    const manager = new HiddenWindowManager({
      formalDrawMode: 'explicit-sync',
      formalPngMode: 'worker-png',
    });
    const firstCreate = manager.prepareJob('formal');
    manager.markReady(42);
    await firstCreate;
    const jobId = randomUUID();
    const loading = manager.loadFormal({
      jobId,
      project: {} as unknown as Project,
      cameraMode: 'static',
      media: [],
    });
    manager.markFormalLoaded(42, { jobId, acknowledged: true });
    await loading;
    const rendering = manager.renderFrame({ jobId, frameIndex: 0, timeMs: 0 });
    const rejected = expect(rendering).rejects.toThrow(/hidden rendering cancelled/);
    manager.cancelJob(jobId);
    await rejected;
    await vi.advanceTimersByTimeAsync(15_000);
    manager.releaseJob();

    const secondCreate = manager.prepareJob('formal');
    manager.markReady(42);
    await secondCreate;
    expect(FakeBrowserWindow.instances[1]?.loadFileArguments?.[1]).toEqual({
      query: {
        pandaStageDrawMode: 'explicit-sync',
        pandaStagePngMode: 'worker-png',
      },
    });
    manager.releaseJob();
    vi.useRealTimers();
  });

  it('keeps legacy-raf selected after a legacy frame timeout', async () => {
    vi.useFakeTimers();
    const manager = new HiddenWindowManager({
      formalDrawMode: 'legacy-raf',
      formalPngMode: 'legacy-blob',
    });
    const firstCreate = manager.prepareJob('formal');
    manager.markReady(42);
    await firstCreate;
    const jobId = randomUUID();
    const loading = manager.loadFormal({
      jobId,
      project: {} as unknown as Project,
      cameraMode: 'static',
      media: [],
    });
    manager.markFormalLoaded(42, { jobId, acknowledged: true });
    await loading;
    const rendering = manager.renderFrame({ jobId, frameIndex: 0, timeMs: 0 });
    const rejected = expect(rendering).rejects.toThrow(/frame 0 render timed out/);
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    manager.releaseJob();

    const secondCreate = manager.prepareJob('formal');
    manager.markReady(42);
    await secondCreate;
    expect(FakeBrowserWindow.instances[1]?.loadFileArguments?.[1]).toEqual({
      query: {
        pandaStageDrawMode: 'legacy-raf',
        pandaStagePngMode: 'legacy-blob',
      },
    });
    manager.releaseJob();
    vi.useRealTimers();
  });

  it('keeps probe Jobs on the legacy drawing and PNG paths', async () => {
    const manager = new HiddenWindowManager({
      formalDrawMode: 'explicit-sync',
      formalPngMode: 'worker-png',
    });
    const creating = manager.prepareJob('probe');
    manager.markReady(42);
    await creating;
    expect(FakeBrowserWindow.instances[0]?.loadFileArguments?.[1]).toEqual({
      query: {
        pandaStageDrawMode: 'legacy-raf',
        pandaStagePngMode: 'legacy-blob',
      },
    });
    manager.releaseJob();
  });

  it('rejects frame-failed responses whose timeMs does not match the pending request', async () => {
    const manager = new HiddenWindowManager();
    const creating = manager.create();
    manager.markReady(42);
    await creating;

    const jobId = randomUUID();
    const loading = manager.loadProbe({ jobId, durationMs: 3_000, fps: 24 });
    manager.markProbeLoaded(42, { jobId, acknowledged: true });
    await loading;

    const rendering = manager.renderFrame({ jobId, frameIndex: 1, timeMs: 41 });
    const expectedRejection = expect(rendering).rejects.toThrow(
      `Job ${jobId} frame 1 failed: controlled failure`,
    );

    expect(() =>
      manager.markFrameFailed(42, {
        jobId,
        frameIndex: 1,
        timeMs: 42,
        error: 'wrong timestamp',
      }),
    ).toThrow(/Unexpected frame-failed response/);

    manager.markFrameFailed(42, {
      jobId,
      frameIndex: 1,
      timeMs: 41,
      error: 'controlled failure',
    });
    await expectedRejection;
    manager.close();
  });

  it('correlates formal frame responses with the requested Shot and local time', async () => {
    const manager = new HiddenWindowManager();
    const creating = manager.create();
    manager.markReady(42);
    await creating;
    const jobId = randomUUID();
    const loading = manager.loadProbe({ jobId, durationMs: 3_000, fps: 24 });
    manager.markProbeLoaded(42, { jobId, acknowledged: true });
    await loading;
    const request = {
      jobId,
      frameIndex: 25,
      timeMs: 1_041,
      shotId: randomUUID(),
      shotLocalTimeMs: 40,
    };
    const rendering = manager.renderFrame(request);

    expect(() =>
      manager.markFrameReady(42, {
        ...request,
        shotLocalTimeMs: 39,
        width: 1_920,
        height: 1_080,
        pngBytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]),
      }),
    ).toThrow(/Unexpected frame-ready response/);
    manager.markFrameReady(42, {
      ...request,
      width: 1_920,
      height: 1_080,
      pngBytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]),
    });
    await expect(rendering).resolves.toMatchObject(request);
    manager.close();
  });

  it('cancels only the matching Job, ignores its late frame, and releases the window', async () => {
    const manager = new HiddenWindowManager();
    const creating = manager.create();
    manager.markReady(42);
    await creating;
    const jobId = randomUUID();
    const loading = manager.loadProbe({ jobId, durationMs: 3_000, fps: 24 });
    manager.markProbeLoaded(42, { jobId, acknowledged: true });
    await loading;
    const rendering = manager.renderFrame({
      jobId,
      frameIndex: 3,
      timeMs: 125,
    });
    const rejected = expect(rendering).rejects.toThrow(
      `Export Job ${jobId}: hidden rendering cancelled`,
    );

    expect(manager.cancelJob(randomUUID())).toBe(false);
    expect(manager.cancelJob(jobId)).toBe(true);
    await rejected;
    expect(FakeBrowserWindow.instances[0]?.webContents.send).toHaveBeenCalledWith(
      'export:cancel-render',
      { jobId },
    );
    expect(() =>
      manager.markFrameReady(42, {
        jobId,
        frameIndex: 3,
        timeMs: 125,
        width: 1_920,
        height: 1_080,
        pngBytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]),
      }),
    ).not.toThrow();
    expect(manager.getDiagnostics()).toEqual({
      windowOpen: true,
      loadedJobId: null,
      pendingLoadJobId: null,
      pendingFrameJobId: null,
      drawMode: 'legacy-raf',
      pngMode: 'legacy-blob',
    });

    manager.releaseJob();
    expect(manager.getDiagnostics().windowOpen).toBe(false);
  });

  it('fixes the formal draw mode before a Job and falls back only for the next Job', async () => {
    const manager = new HiddenWindowManager({
      formalDrawMode: 'explicit-sync',
      formalPngMode: 'worker-png',
    });
    const firstCreate = manager.prepareJob('formal');
    manager.markReady(42);
    await firstCreate;

    const firstJobId = randomUUID();
    const formalLoad = manager.loadFormal({
      jobId: firstJobId,
      project: {} as unknown as Project,
      cameraMode: 'static',
      media: [],
    });
    manager.markFormalLoaded(42, {
      jobId: firstJobId,
      acknowledged: true,
    });
    await formalLoad;

    const frameRequest = { jobId: firstJobId, frameIndex: 0, timeMs: 0 };
    const rendering = manager.renderFrame(frameRequest);
    const rejected = expect(rendering).rejects.toThrow(/draw failed/);
    manager.markFrameFailed(42, { ...frameRequest, error: 'draw failed' });
    await rejected;
    manager.releaseJob();

    const secondCreate = manager.prepareJob('formal');
    manager.markReady(42);
    await secondCreate;
    expect(FakeBrowserWindow.instances[0]?.loadFileArguments?.[1]).toEqual({
      query: {
        pandaStageDrawMode: 'explicit-sync',
        pandaStagePngMode: 'worker-png',
      },
    });
    expect(FakeBrowserWindow.instances[1]?.loadFileArguments?.[1]).toEqual({
      query: {
        pandaStageDrawMode: 'legacy-raf',
        pandaStagePngMode: 'legacy-blob',
      },
    });
    expect(manager.getDiagnostics().drawMode).toBe('legacy-raf');
    manager.releaseJob();
  });

  it('replaces an idle startup window and keeps each Job mode locked until release', async () => {
    const manager = new HiddenWindowManager({
      formalDrawMode: 'explicit-sync',
      formalPngMode: 'worker-png',
    });
    const startupWindow = manager.create();
    manager.markReady(42);
    await startupWindow;

    const firstJob = manager.prepareJob('formal');
    manager.markReady(42);
    await firstJob;

    expect(FakeBrowserWindow.instances[0]?.isDestroyed()).toBe(true);
    expect(FakeBrowserWindow.instances[1]?.loadFileArguments?.[1]).toEqual({
      query: {
        pandaStageDrawMode: 'explicit-sync',
        pandaStagePngMode: 'worker-png',
      },
    });
    await expect(manager.create('legacy-raf', 'legacy-blob')).rejects.toThrow(
      /Hidden window export modes cannot change during a Job/,
    );

    const firstJobId = randomUUID();
    const formalLoad = manager.loadFormal({
      jobId: firstJobId,
      project: {} as unknown as Project,
      cameraMode: 'static',
      media: [],
    });
    manager.markFormalLoaded(42, {
      jobId: firstJobId,
      acknowledged: true,
    });
    await formalLoad;
    manager.releaseJob();

    const secondJob = manager.prepareJob('formal');
    manager.markReady(42);
    await secondJob;
    expect(FakeBrowserWindow.instances[1]?.isDestroyed()).toBe(true);
    expect(FakeBrowserWindow.instances[2]?.loadFileArguments?.[1]).toEqual({
      query: {
        pandaStageDrawMode: 'explicit-sync',
        pandaStagePngMode: 'worker-png',
      },
    });
    manager.releaseJob();
  });

  it('clears the mode reservation when hidden-window startup fails so retry can proceed', async () => {
    const manager = new HiddenWindowManager({
      formalDrawMode: 'explicit-sync',
      formalPngMode: 'worker-png',
    });
    const failedStartup = manager.prepareJob('formal');
    manager.close();
    await expect(failedStartup).rejects.toThrow(
      /Hidden window closed during cleanup/,
    );

    const retry = manager.prepareJob('formal');
    manager.markReady(42);
    await retry;
    expect(FakeBrowserWindow.instances).toHaveLength(2);
    expect(FakeBrowserWindow.instances[1]?.loadFileArguments?.[1]).toEqual({
      query: {
        pandaStageDrawMode: 'explicit-sync',
        pandaStagePngMode: 'worker-png',
      },
    });
    manager.releaseJob();
  });
});

it('offers only the accepted raw baseline, reconstructs bounded patches and retries a stale patch as a full read', async () => {
  vi.stubEnv('PANDA_STAGE_EXPORT_DIRTY_RECTS', '1');
  vi.stubEnv('PANDA_STAGE_EXPORT_DIRECT_TARGET', '0');
  const manager = new HiddenWindowManager({ formalDrawMode: 'explicit-sync', formalPngMode: 'legacy-blob' });
  try {
    const startup = manager.prepareJob('formal');
    manager.markReady(42);
    await startup;
    const jobId = randomUUID(), shotId = randomUUID(), rgbaAttemptId = randomUUID();
    const loading = manager.loadFormal({ jobId, project: {} as unknown as Project, cameraMode: 'static', media: [], rgbaAttemptId,
      renderSettings: { width: 4, height: 4, fps: 24, fit: 'fit', quality: 'standard', audio: false, transparent: false,
        format: 'mp4', videoCodec: 'h264', audioCodec: 'aac' } });
    manager.markFormalLoaded(42, { jobId, acknowledged: true });
    await loading;
    const request = (frameIndex: number) => ({ jobId, shotId, rgbaAttemptId, frameIndex, timeMs: frameIndex * 42, shotLocalTimeMs: frameIndex * 42 });
    const frame = (index: number) => ({ ...request(index), width: 4, height: 4 });
    const full = Uint8Array.from({ length: 64 }, (_, i) => i);
    const first = manager.renderFrame(request(0));
    manager.markFrameReady(42, { ...frame(0), rgbaBytes: full });
    await expect(first).resolves.toMatchObject({ rgbaBytes: full });

    const second = manager.renderFrame(request(1));
    expect(FakeBrowserWindow.instances.at(-1)!.webContents.send.mock.calls.at(-1)?.[1])
      .toMatchObject({ rgbaBaseFrameIndex: 0 });
    expect(() => manager.markFrameReady(42, { ...frame(1), rgbaBaseFrameIndex: 0, rgbaPatch: null,
      captureTiming: { pixelReadbackMs: -1 } })).toThrow();
    manager.markFrameReady(42, { ...frame(1), rgbaBaseFrameIndex: 0, captureTiming: { pixelReadbackMs: 3, primaryDrawMs: 8 },
      rgbaPatch: { x: 1, y: 1, width: 1, height: 2, bytes: Uint8Array.from([90, 91, 92, 93, 94, 95, 96, 97]) },
    });
    const next = await second;
    expect(next.captureTiming).toEqual({ pixelReadbackMs: 3, primaryDrawMs: 8 });
    expect('rgbaBytes' in next && [...next.rgbaBytes.subarray(20, 24)]).toEqual([90, 91, 92, 93]);
    expect('rgbaBytes' in next && [...next.rgbaBytes.subarray(36, 40)]).toEqual([94, 95, 96, 97]);
    expect([...full.subarray(20, 24)]).toEqual([20, 21, 22, 23]);

    const third = manager.renderFrame(request(2));
    // An invalid concurrent reverse request cannot evict the in-flight base.
    await expect(manager.renderFrame(request(0))).rejects.toThrow(/busy/u);
    manager.markFrameReady(42, { ...frame(2), rgbaBaseFrameIndex: 1, rgbaPatch: null });
    const reused = await third;
    expect('rgbaBytes' in reused && reused.rgbaBytes).toBe('rgbaBytes' in next && next.rgbaBytes);
    expect(reused).not.toHaveProperty('captureTiming');

    const fourth = manager.renderFrame(request(3));
    manager.markFrameReady(42, { ...frame(3), rgbaBaseFrameIndex: 0,
      rgbaPatch: { x: 1, y: 1, width: 1, height: 1, bytes: Uint8Array.from([1, 2, 3, 4]) } });
    expect(FakeBrowserWindow.instances.at(-1)!.webContents.send.mock.calls.at(-1)?.[1]).not.toHaveProperty('rgbaBaseFrameIndex');
    const coldFrame = Uint8Array.from({ length: 64 }, (_, i) => 255 - i);
    manager.markFrameReady(42, { ...frame(3), rgbaBytes: coldFrame });
    await expect(fourth).resolves.toMatchObject({ rgbaBytes: coldFrame,
      rasterCapture: { paint: 'unknown', composition: 'unknown', readback: 'full-raw', rejectedPatchBytes: 4 } });
    const crop = manager.renderFrame(request(4));
    manager.markFrameReady(42, { ...frame(4), rgbaBaseFrameIndex: 2, rgbaPatch: null });
    manager.markFrameReady(42, { ...frame(4), rgbaBytes: coldFrame,
      rasterCapture: { paint: 'unchanged', composition: 'observation-crop', readback: 'full-raw' } });
    await expect(crop).resolves.toMatchObject({ rasterCapture: {
      paint: 'unchanged', composition: 'observation-crop', readback: 'full-raw', rejectedPatchBytes: 0,
    } });
    const fifth = manager.renderFrame(request(5));
    manager.markFrameReady(42, { ...frame(5), rgbaBaseFrameIndex: 2, rgbaPatch: null });
    // A patch after the no-base request is never accepted or retried again.
    manager.markFrameReady(42, { ...frame(5), rgbaBaseFrameIndex: 4, rgbaPatch: null });
    await expect(fifth).rejects.toThrow(/accepted base frame/u);
    const six = manager.renderFrame(request(6));
    manager.markFrameReady(42, { ...frame(6), rgbaBytes: coldFrame });
    await six;
    const seven = manager.renderFrame(request(7));
    manager.invalidateVisualCache();
    manager.markFrameReady(42, { ...frame(7), rgbaBaseFrameIndex: 6, rgbaPatch: null });
    await expect(seven).rejects.toThrow(/accepted base frame/u);
    const eight = manager.renderFrame(request(8));
    manager.markFrameReady(42, { ...frame(8), rgbaBytes: coldFrame });
    await eight;
    const nine = manager.renderFrame(request(9));
    manager.markFrameReady(42, { ...frame(9), rgbaBaseFrameIndex: 6, rgbaPatch: null });
    manager.invalidateVisualCache();
    manager.markFrameReady(42, { ...frame(9), rgbaBytes: coldFrame });
    await expect(nine).rejects.toThrow(/visual environment changed/u);
    const ten = manager.renderFrame(request(10));
    expect(FakeBrowserWindow.instances.at(-1)!.webContents.send.mock.calls.at(-1)?.[1]).not.toHaveProperty('rgbaBaseFrameIndex');
    manager.markFrameReady(42, { ...frame(10), rgbaBytes: coldFrame });
    await ten;

    // Evict only pixels without changing the acknowledged visual generation.
    // The in-flight slot still has its accepted offer identity/size.
    const eleven = manager.renderFrame(request(11));
    Reflect.deleteProperty(manager, 'rawFrameBase');
    manager.markFrameReady(42, { ...frame(11), rgbaBaseFrameIndex: 10,
      rgbaPatch: { x:0, y:0, width:1, height:1, bytes:Uint8Array.of(99,98,97,96) } });
    expect(FakeBrowserWindow.instances.at(-1)!.webContents.send.mock.calls.at(-1)?.[1]).toEqual(request(11));
    const recovered = Uint8Array.from({ length:64 }, (_,i) => 3 * i);
    manager.markFrameReady(42, { ...frame(11), rgbaBytes: recovered });
    await expect(eleven).resolves.toMatchObject({rgbaBytes:recovered,rasterCapture:{readback:'full-raw',rejectedPatchBytes:4}});
    const twelve = manager.renderFrame(request(12));
    expect(FakeBrowserWindow.instances.at(-1)!.webContents.send.mock.calls.at(-1)?.[1]).toMatchObject({rgbaBaseFrameIndex:11});
    manager.markFrameReady(42, { ...frame(12), rgbaBaseFrameIndex:11, rgbaPatch:null });
    await expect(twelve).resolves.toMatchObject({rgbaBytes:recovered});
    // A reverse request cannot reuse a later frame, nor can a new RGBA attempt.
    const reverse = manager.renderFrame(request(2));
    expect(FakeBrowserWindow.instances.at(-1)!.webContents.send.mock.calls.at(-1)?.[1]).not.toHaveProperty('rgbaBaseFrameIndex');
    manager.markFrameReady(42, { ...frame(2), rgbaBytes:full });
    await reverse;
    const anotherAttempt = randomUUID();
    const b = manager.renderFrame({...request(13),rgbaAttemptId:anotherAttempt});
    expect(FakeBrowserWindow.instances.at(-1)!.webContents.send.mock.calls.at(-1)?.[1]).not.toHaveProperty('rgbaBaseFrameIndex');
    manager.markFrameReady(42, {...frame(13),rgbaAttemptId:anotherAttempt,rgbaBytes:full});
    await b;
    const wrong = manager.renderFrame({...request(14),rgbaAttemptId:anotherAttempt});
    Reflect.deleteProperty(manager, 'rawFrameBase');
    manager.markFrameReady(42, {...frame(14),rgbaAttemptId:anotherAttempt,rgbaBaseFrameIndex:13,rgbaPatch:null});
    manager.markFrameReady(42, {...frame(14),rgbaAttemptId:anotherAttempt,width:2,height:2,rgbaBytes:new Uint8Array(16)});
    await expect(wrong).rejects.toThrow(/matching the accepted base size/u);
    const afterWrong = manager.renderFrame({...request(15),rgbaAttemptId:anotherAttempt});
    expect(FakeBrowserWindow.instances.at(-1)!.webContents.send.mock.calls.at(-1)?.[1]).not.toHaveProperty('rgbaBaseFrameIndex');
    manager.markFrameReady(42, {...frame(15),rgbaAttemptId:anotherAttempt,rgbaBytes:recovered});
    await afterWrong;
    const staleFull = manager.renderFrame({...request(16),rgbaAttemptId:anotherAttempt});
    manager.invalidateVisualCache();
    manager.markFrameReady(42, {...frame(16),rgbaAttemptId:anotherAttempt,rgbaBytes:full});
    await expect(staleFull).rejects.toThrow(/visual environment changed/u);
    const clean = manager.renderFrame({...request(17),rgbaAttemptId:anotherAttempt});
    expect(FakeBrowserWindow.instances.at(-1)!.webContents.send.mock.calls.at(-1)?.[1]).not.toHaveProperty('rgbaBaseFrameIndex');
    manager.markFrameReady(42,{...frame(17),rgbaAttemptId:anotherAttempt,rgbaBytes:recovered});
    await clean;
  } finally {
    manager.close();
    vi.unstubAllEnvs();
  }
});

it.each([false, true])('assembles only ordered RGB parts and forgets cancelled or replaced parts (deferred %s)', async acceptRgbParts => {
  const manager = new HiddenWindowManager({ formalDrawMode: 'explicit-sync' });
  try {
    const startup = manager.prepareJob('formal');
    manager.markReady(42);
    await startup;
    const jobId = randomUUID(), shotId = randomUUID(), rgbaAttemptId = randomUUID();
    const loading = manager.loadFormal({ jobId, project: {} as unknown as Project, cameraMode: 'static', media: [], rgbaAttemptId,
      renderSettings: { width: 4, height: 2, fps: 24, fit: 'fit', quality: 'standard', audio: false, transparent: false,
        format: 'mp4', videoCodec: 'h264', audioCodec: 'aac' } });
    manager.markFormalLoaded(42, { jobId, acknowledged: true });
    await loading;
    const request = (frameIndex: number) => ({ jobId, shotId, rgbaAttemptId, frameIndex, timeMs: 0, shotLocalTimeMs: 0 });
    const render = (n: number) => manager.renderFrame({ ...request(n), readCanvas: 'rgb24' });
    const part = (n: number, rgbOffset: number) => ({ ...request(n), width: 4, height: 2, rgbOffset,
      rgbBytes: new Uint8Array(12).fill(rgbOffset + 1) });

    const result = manager.renderFrame({ ...request(0), readCanvas: 'rgb24', acceptRgbParts });
    const firstPart = part(0, 0);
    manager.markFrameReady(42, firstPart);
    await expect(render(1)).rejects.toThrow(/busy/u);
    manager.markFrameReady(42, part(0, 12));
    const complete = await result;
    expect(firstPart.rgbBytes.byteLength).toBe(acceptRgbParts ? 12 : 0);
    expect(complete).not.toHaveProperty('rgbOffset');
    if ('rgbBytes' in complete) expect(complete.rgbBytes).toBe(complete.rgbBytes);
    expect('rgbBytes' in complete && [...complete.rgbBytes]).toEqual([...part(0, 0).rgbBytes, ...part(0, 12).rgbBytes]);

    const fallback = render(1);
    manager.markFrameReady(42, part(1, 0));
    const full = { ...request(1), width: 4, height: 2, rgbBytes: new Uint8Array(24).fill(9) };
    manager.markFrameReady(42, full);
    expect(await fallback).toEqual(full);

    const gap = render(2);
    manager.markFrameReady(42, part(2, 12));
    await expect(gap).rejects.toThrow(/RGB/u);
    const cancelled = render(3);
    manager.markFrameReady(42, part(3, 0));
    manager.cancelJob(jobId);
    await expect(cancelled).rejects.toThrow(/cancel/u);
    manager.markFrameReady(42, part(3, 12));
  } finally {
    manager.close();
  }
});

it('keeps only a short direct retake window and gives it up under memory pressure', async () => {
  vi.useFakeTimers();
  let enough = true;
  const manager = new HiddenWindowManager({ formalReuseIdleMs: 600_000, canKeepRetake: () => enough });
  const project = buildProject();
  const frames = [{ frameIndex: 0, shotId: project.shots[0]!.id, timeMs: 0, shotLocalTimeMs: 0 }];
  const deliver = async (retain: boolean) => {
    const jobId = randomUUID();
    const ready = manager.prepareJob('formal');
    manager.markReady(42);
    await ready;
    const batch = manager.encodeDirectVideoBatch({ project, cameraMode: 'static', renderSettings: DEFAULT_EXPORT_OUTPUT_CONFIGURATION,
      media: [], jobId, bitrateKbps: 4800, segments: [{ segmentIndex: 0, frames }] });
    await Promise.resolve();
    const request = FakeBrowserWindow.instances.at(-1)!.webContents.send.mock.calls.at(-1)![1];
    expect(request).toMatchObject({ project, media: [], jobId });
    const codec = 'avc1.42001F';
    manager.markVideoBatchEncoded(42, {
      jobId, requestId: request.requestId, ok: true, workerCount: 1, hardwareAccelerated: false, codec,
      paintMs: 1, encodeMs: 1, segments: [{ segmentIndex: 0, avcC: new Uint8Array(11), hardwareAccelerated: false,
        codec, totalFrames: 1, uniqueFrames: 1, paintedFrames: 1, chunks: new Uint8Array(1),
        chunkSizes: [1], chunkFlags: [1], chunkRepeatCounts: [1] }],
    });
    await batch;
    manager.releaseJob(jobId, retain);
  };
  try {
    await deliver(true);
    await vi.advanceTimersByTimeAsync(8_000);
    const warm = manager.getWindow();
    expect(warm).not.toBeNull();
    await deliver(true);
    expect(manager.getWindow()).toBe(warm);
    enough = false;
    await vi.advanceTimersByTimeAsync(1_001);
    expect(manager.getWindow()).toBeNull();
    const queued = manager.beginBoundedFormalReuse();
    await deliver(true);
    queued();
    expect(manager.getWindow()).toBeNull();
    enough = true;
    await deliver(true);
    const borrowed = manager.beginBoundedFormalReuse();
    await manager.prepareJob('formal');
    const jobId = randomUUID();
    const load = manager.loadFormal({ jobId, cameraMode: 'static', project, media: [] });
    manager.markFormalLoaded(42, { jobId, acknowledged: true });
    await load;
    manager.releaseJob(jobId);
    borrowed();
    expect(manager.getWindow()).toBeNull();
    await deliver(true);
    await vi.advanceTimersByTimeAsync(14_000);
    const observation = manager.beginBoundedFormalReuse();
    observation.touch();
    observation();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(manager.getWindow()).toBeNull();
    await deliver(false);
    expect(manager.getWindow()).toBeNull();

    await deliver(true);
    await vi.advanceTimersByTimeAsync(14_000);
    const audio = manager.encodeAacAudio(new Uint8Array(8), 48_000, 2, 192_000);
    const { requestId } = FakeBrowserWindow.instances.at(-1)!.webContents.send.mock.calls.at(-1)![1];
    await vi.advanceTimersByTimeAsync(1_001);
    expect(manager.getWindow()).not.toBeNull();
    manager.markAacEncoded(42, { requestId, ok: true, sampleRate: 48_000, channels: 2,
      audioSpecificConfig: new Uint8Array([17, 144]), sampleDurations: [1024], sampleSizes: [1], payload: new Uint8Array(1) });
    expect(await audio).toMatchObject({ ok: true });
    expect(manager.getWindow()).toBeNull();

    await deliver(true);
    const cancellation = new AbortController();
    const aborted = manager.encodeAacAudio(new Uint8Array(8), 48_000, 2, 192_000, cancellation.signal);
    enough = false;
    await vi.advanceTimersByTimeAsync(1_001);
    cancellation.abort();
    expect(await aborted).toBeNull();
    expect(manager.getWindow()).toBeNull();
  } finally { manager.close(); vi.useRealTimers(); }
});

it('retains the warm formal window for a configured formalReuseIdleMs duration', async () => {
  vi.useFakeTimers();
  const manager = new HiddenWindowManager({ formalReuseIdleMs: 60_000 });
  try {
    const finish = manager.beginBoundedFormalReuse();
    const ready = manager.prepareJob('formal');
    manager.markReady(42);
    await ready;
    const jobId = randomUUID();
    const load = manager.loadFormal({ jobId, cameraMode: 'static', project: {} as Project, media: [] });
    manager.markFormalLoaded(42, { jobId, acknowledged: true });
    await load;
    manager.releaseJob(jobId);
    finish();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(manager.getDiagnostics().windowOpen).toBe(true);
    await vi.advanceTimersByTimeAsync(50_001);
    expect(manager.getDiagnostics().windowOpen).toBe(false);
  } finally {
    manager.close();
  }
});

it('reloads a PNG snapshot after the worker has been used for a delivery batch', async () => {
  const manager = new HiddenWindowManager({ formalReuseIdleMs: 60_000 });
  try {
    const ready = manager.prepareJob('formal');
    manager.markReady(42);
    await ready;
    const project = buildProject();
    const layer = project.shots[0]!.layers[1]!;
    layer.shotMotion = { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX',
      keys: [{ timeMs: 0, value: 580, interpolationToNext: 'linear' }] }] };
    const frames = [{ frameIndex: 0, shotId: project.shots[0]!.id, timeMs: 0, shotLocalTimeMs: 0 }];
    const base = { project, cameraMode: 'static' as const, renderSettings: DEFAULT_EXPORT_OUTPUT_CONFIGURATION, media: [] };
    const sent = () => FakeBrowserWindow.instances.at(-1)!.webContents.send.mock.calls.at(-1)?.[1] as { requestId: string };
    const capture = async () => {
      const jobId = randomUUID();
      const batch = manager.encodeDirectPngBatch({ ...base, jobId, frames }, undefined, true);
      await Promise.resolve();
      const request = sent();
      manager.markPngBatchEncoded(42, {
        requestId: request.requestId, jobId, ok: true, workerCount: 1, paintedFrames: 1, paintMs: 1, encodeMs: 1,
        frameIndices: [0], frameUniqueMap: [0], uniquePngs: new Uint8Array([137, 80, 78, 71]), uniquePngSizes: [4],
      });
      await batch;
      return request;
    };
    const first = await capture();
    expect(await capture()).toMatchObject({ previousRequestId: first.requestId });
    const jobId = randomUUID();
    const delivery = manager.encodeDirectVideoBatch({ ...base, jobId, bitrateKbps: 4800, segments: [{ segmentIndex: 0, frames }] });
    await Promise.resolve();
    manager.markVideoBatchEncoded(42, { requestId: sent().requestId, jobId, ok: false, error: 'unsupported' });
    await delivery;
    expect(await capture()).toMatchObject({ project });
  } finally { manager.close(); }
});

it('retains the warm formal window after a successful direct PNG batch without loadFormal', async () => {
  vi.useFakeTimers();
  const initialWindowCount = FakeBrowserWindow.instances.length;
  const manager = new HiddenWindowManager({ formalReuseIdleMs: 60_000 });
  try {
    const finish = manager.beginBoundedFormalReuse();
    const ready = manager.prepareJob('formal');
    manager.markReady(42);
    await ready;
    const jobId = randomUUID();
    const batch = manager.encodeDirectPngBatch({
      jobId,
      project: {} as Project,
      cameraMode: 'static',
      renderSettings: {
        width: 640,
        height: 360,
        fps: 24,
        fit: 'fit',
        quality: 'standard',
        audio: false,
        transparent: false,
        format: 'mp4',
        videoCodec: 'h264',
        audioCodec: 'aac',
      },
      media: [],
      frames: [{ frameIndex: 0, shotId: randomUUID(), timeMs: 0, shotLocalTimeMs: 0 }],
    });
    await Promise.resolve();
    const sent = FakeBrowserWindow.instances.at(-1)!.webContents.send.mock.calls.at(-1)?.[1] as { requestId: string };
    manager.markPngBatchEncoded(42, {
      requestId: sent.requestId,
      jobId,
      ok: true,
      workerCount: 1,
      paintedFrames: 1,
      paintMs: 1,
      encodeMs: 1,
      frameIndices: [0],
      frameUniqueMap: [0],
      uniquePngs: new Uint8Array([137, 80, 78, 71]),
      uniquePngSizes: [4],
    });
    await expect(batch).resolves.toMatchObject({ ok: true });
    manager.releaseJob(jobId);
    finish();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(manager.getDiagnostics().windowOpen).toBe(true);
    expect(FakeBrowserWindow.instances.length - initialWindowCount).toBe(1);
    await vi.advanceTimersByTimeAsync(50_001);
    expect(manager.getDiagnostics().windowOpen).toBe(false);
  } finally {
    manager.close();
  }
});

describe('HiddenWindowManager direct retake retention (#2740)', () => {
  const runDirectDelivery = async (
    manager: HiddenWindowManager,
    project: Project,
    allowRetake = true,
  ) => {
    const jobId = randomUUID();
    const ready = manager.prepareJob('formal');
    manager.markReady(42);
    await ready;
    const frames = [{ frameIndex: 0, shotId: project.shots[0]!.id, timeMs: 0, shotLocalTimeMs: 0 }];
    const batch = manager.encodeDirectVideoBatch({
      project,
      cameraMode: 'static',
      renderSettings: DEFAULT_EXPORT_OUTPUT_CONFIGURATION,
      media: [],
      jobId,
      bitrateKbps: 4800,
      segments: [{ segmentIndex: 0, frames }],
    });
    await Promise.resolve();
    const request = FakeBrowserWindow.instances.at(-1)!.webContents.send.mock.calls.at(-1)![1];
    const codec = 'avc1.42001F';
    manager.markVideoBatchEncoded(42, {
      jobId,
      requestId: request.requestId,
      ok: true,
      workerCount: 1,
      hardwareAccelerated: false,
      codec,
      paintMs: 1,
      encodeMs: 1,
      segments: [{
        segmentIndex: 0,
        avcC: new Uint8Array(11),
        hardwareAccelerated: false,
        codec,
        totalFrames: 1,
        uniqueFrames: 1,
        paintedFrames: 1,
        chunks: new Uint8Array(1),
        chunkSizes: [1],
        chunkFlags: [1],
        chunkRepeatCounts: [1],
      }],
    });
    await batch;
    manager.releaseJob(jobId, allowRetake);
    return jobId;
  };

  it('retains retake resources for 15s by default even when formalReuseIdleMs is the 2s default, and extends to 60s on continuous retakes of the same project', async () => {
    vi.useFakeTimers();
    const initialCount = FakeBrowserWindow.instances.length;
    const manager = new HiddenWindowManager({ canKeepRetake: () => true });
    const projectA = buildProject();
    const projectB = { ...buildProject(), id: randomUUID() };
    try {
      // First export: must survive 3s+ (not torn down at 2s) and expire at 15s.
      await runDirectDelivery(manager, projectA, true);
      const firstWin = manager.getWindow();
      expect(firstWin).not.toBeNull();
      await vi.advanceTimersByTimeAsync(3_500);
      expect(manager.getWindow()).toBe(firstWin);

      // Continuous retake #1 (same project): reuses same window and extends to 30s.
      await runDirectDelivery(manager, projectA, true);
      expect(manager.getWindow()).toBe(firstWin);
      expect(FakeBrowserWindow.instances.length - initialCount).toBe(1);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(manager.getWindow()).toBe(firstWin);

      // Continuous retake #2 (same project): reuses same window and extends to 60s max.
      await runDirectDelivery(manager, projectA, true);
      expect(manager.getWindow()).toBe(firstWin);
      await vi.advanceTimersByTimeAsync(45_000);
      expect(manager.getWindow()).toBe(firstWin);
      await vi.advanceTimersByTimeAsync(15_001);
      expect(manager.getWindow()).toBeNull();

      // After expiry (cold start) or switching to a different project, resets back to 15s.
      await runDirectDelivery(manager, projectA, true);
      const coldWin = manager.getWindow();
      expect(coldWin).not.toBeNull();
      expect(coldWin).not.toBe(firstWin);
      await vi.advanceTimersByTimeAsync(3_000);
      await runDirectDelivery(manager, projectB, true);
      expect(manager.getWindow()).toBe(coldWin);
      await vi.advanceTimersByTimeAsync(15_001);
      expect(manager.getWindow()).toBeNull();
    } finally {
      manager.close();
      vi.useRealTimers();
    }
  });

  it('releases immediately on explicit disable (env or 0ms), foreground busy, low memory, and close/quit', async () => {
    vi.useFakeTimers();
    const project = buildProject();

    // 1. Explicit disable via option directRetakeIdleMs: 0
    const disabledByOption = new HiddenWindowManager({ directRetakeIdleMs: 0, canKeepRetake: () => true });
    try {
      await runDirectDelivery(disabledByOption, project, true);
      expect(disabledByOption.getWindow()).toBeNull();
    } finally {
      disabledByOption.close();
    }

    // 2. Explicit disable via env PANDA_STAGE_EXPORT_RETAKE_REUSE=0
    vi.stubEnv('PANDA_STAGE_EXPORT_RETAKE_REUSE', '0');
    const disabledByEnv = new HiddenWindowManager({ canKeepRetake: () => true });
    try {
      await runDirectDelivery(disabledByEnv, project, true);
      expect(disabledByEnv.getWindow()).toBeNull();
    } finally {
      disabledByEnv.close();
      vi.unstubAllEnvs();
    }

    // 3. Foreground busy / low memory pressure releases active retake window within 1s
    let foregroundBusy = false;
    let lowMemory = false;
    const manager = new HiddenWindowManager({ canKeepRetake: () => !foregroundBusy && !lowMemory });
    try {
      await runDirectDelivery(manager, project, true);
      expect(manager.getWindow()).not.toBeNull();
      foregroundBusy = true;
      await vi.advanceTimersByTimeAsync(1_001);
      expect(manager.getWindow()).toBeNull();

      foregroundBusy = false;
      await runDirectDelivery(manager, project, true);
      expect(manager.getWindow()).not.toBeNull();
      lowMemory = true;
      await vi.advanceTimersByTimeAsync(1_001);
      expect(manager.getWindow()).toBeNull();

      // 4. Normal quit (close) releases immediately and resets streak
      lowMemory = false;
      await runDirectDelivery(manager, project, true);
      expect(manager.getWindow()).not.toBeNull();
      manager.close();
      expect(manager.getWindow()).toBeNull();
    } finally {
      manager.close();
      vi.useRealTimers();
    }
  });

  it('ignores stale releaseJob calls from another job while a direct PNG/video batch owns the window', async () => {
    const manager = new HiddenWindowManager({ canKeepRetake: () => true });
    const project = buildProject();
    const frames = [{ frameIndex: 0, shotId: project.shots[0]!.id, timeMs: 0, shotLocalTimeMs: 0 }];
    try {
      const ready = manager.prepareJob('formal');
      manager.markReady(42);
      await ready;
      const activeJobId = randomUUID();
      const staleJobId = randomUUID();
      const batch = manager.encodeDirectPngBatch({
        jobId: activeJobId,
        project,
        cameraMode: 'static',
        renderSettings: DEFAULT_EXPORT_OUTPUT_CONFIGURATION,
        media: [],
        frames,
      });
      await Promise.resolve();
      // Stale releaseJob from a different job must NOT steal the lock or close the window.
      manager.releaseJob(staleJobId);
      expect(manager.getWindow()).not.toBeNull();
      const sent = FakeBrowserWindow.instances.at(-1)!.webContents.send.mock.calls.at(-1)![1];
      manager.markPngBatchEncoded(42, {
        requestId: sent.requestId,
        jobId: activeJobId,
        ok: true,
        workerCount: 1,
        paintedFrames: 1,
        paintMs: 1,
        encodeMs: 1,
        frameIndices: [0],
        frameUniqueMap: [0],
        uniquePngs: new Uint8Array([137, 80, 78, 71]),
        uniquePngSizes: [4],
      });
      await expect(batch).resolves.toMatchObject({ ok: true });
      // Window must still be open until activeJobId releases it.
      expect(manager.getWindow()).not.toBeNull();
      manager.releaseJob(activeJobId);
      expect(manager.getWindow()).toBeNull();
    } finally {
      manager.close();
    }
  });

  it('keeps the warm window alive during a retake formal export handoff to observation without extending to observation idle timeout', async () => {
    vi.useFakeTimers();
    const manager = new HiddenWindowManager({ formalReuseIdleMs: 600_000, canKeepRetake: () => true });
    const project = buildProject();
    const frames = [{ frameIndex: 0, shotId: project.shots[0]!.id, timeMs: 0, shotLocalTimeMs: 0 }];
    try {
      // Export 1 establishes retake window
      await runDirectDelivery(manager, project, true);
      const warmWin = manager.getWindow();
      expect(warmWin).not.toBeNull();

      // Export 2 starts on warm retake window and encodes a batch, then yields to observation
      const export2Id = randomUUID();
      await manager.prepareJob('formal');
      expect(manager.getWindow()).toBe(warmWin);
      const batch = manager.encodeDirectVideoBatch({
        project,
        cameraMode: 'static',
        renderSettings: DEFAULT_EXPORT_OUTPUT_CONFIGURATION,
        media: [],
        jobId: export2Id,
        bitrateKbps: 4800,
        segments: [{ segmentIndex: 0, frames }],
      });
      await Promise.resolve();
      const sent = FakeBrowserWindow.instances.at(-1)!.webContents.send.mock.calls.at(-1)![1];
      manager.markVideoBatchEncoded(42, {
        jobId: export2Id,
        requestId: sent.requestId,
        ok: true,
        workerCount: 1,
        hardwareAccelerated: false,
        codec: 'avc1.42001F',
        paintMs: 1,
        encodeMs: 1,
        segments: [{
          segmentIndex: 0,
          avcC: new Uint8Array(11),
          hardwareAccelerated: false,
          codec: 'avc1.42001F',
          totalFrames: 1,
          uniqueFrames: 1,
          paintedFrames: 1,
          chunks: new Uint8Array(1),
          chunkSizes: [1],
          chunkFlags: [1],
          chunkRepeatCounts: [1],
        }],
      });
      await batch;

      // Formal export yields to observation via beginBoundedFormalReuse + releaseJob(export2Id)
      const finishWarmTurn = manager.beginBoundedFormalReuse();
      manager.releaseJob(export2Id);
      // Warm window must remain open for the observation handoff!
      expect(manager.getWindow()).toBe(warmWin);
      finishWarmTurn();
    } finally {
      manager.close();
      vi.useRealTimers();
    }
  });
});
