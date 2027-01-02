import { afterEach, describe, expect, it, vi } from 'vitest';
import { DirectBatchCoordinator } from '../../src/export-renderer/direct-batch-coordinator';
import type { DirectBatchWorkerEncoderConfig, DirectBatchWorkerInMessage } from '../../src/export-renderer/direct-batch.worker';
import { EncoderTrackPolicy } from '../../src/export-renderer/encoder-track-policy';
import type { ExportEncodeVideoBatchRequest } from '../../src/shared/export-types';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function fixture(failure?: string, failAt = 1) {
  const attempts: Array<[number, string]> = [];
  vi.stubGlobal('VideoFrame', class {});
  vi.stubGlobal('VideoEncoder', { isConfigSupported: async () => ({ supported: true }) });
  vi.stubGlobal('Worker', class {
    onmessage?: (ev: { data: unknown }) => void;
    onerror?: (ev: { message: string }) => void;
    config!: DirectBatchWorkerEncoderConfig;
    terminate() {}
    postMessage(msg: DirectBatchWorkerInMessage) {
      const emit = (data: object) => this.onmessage?.({ data: { jobId: msg.jobId, ...data } });
      if (msg.type === 'init') {
        this.config = msg.encoderConfig!;
        queueMicrotask(() => emit({ type: 'ready' }));
      }
      if (msg.type !== 'encode-segment') return;
      const { segmentIndex } = msg.segment;
      const { hardwareAcceleration, hardwareAccelerated, codec } = this.config;
      attempts.push([segmentIndex, hardwareAcceleration]);
      if (failure && hardwareAccelerated && segmentIndex === failAt) {
        if (failure === 'worker-error') {
          setTimeout(() => this.onerror?.({ message: 'worker lost' }), 0);
          return;
        }
        setTimeout(() => emit({ type: 'segment-failed', segmentIndex, fallbackReason: failure, error: failure }), 0);
      } else {
        queueMicrotask(() => emit({ type: 'segment-done', segmentIndex, hardwareAccelerated, codec,
          totalFrames: 24, paintedFrames: 2, uniqueFrames: 2, chunkSizes: [6, 6], paintMs: 1, encodeMs: 20,
          conversionMs: 2, backpressureMs: 8, flushMs: 4 }));
      }
    }
  });
  const request: ExportEncodeVideoBatchRequest = {
    jobId: 'job', requestId: 'first', project: { id: 'p' } as ExportEncodeVideoBatchRequest['project'],
    media: [], maxWorkers: 2, streamSegments: true, bitrateKbps: 4000, cameraMode: 'static',
    renderSettings: { width: 320, height: 180, fps: 24, fit: 'fit', format: 'mp4', quality: 'standard', audio: false, transparent: false },
    segments: [0, 1].map(segmentIndex => ({ segmentIndex, frames: [] })),
  };
  return { coordinator: new DirectBatchCoordinator(), attempts, request };
}

describe('direct encoder handoff', () => {
  it.each([true, false])('retries only the missing segment, pending acknowledgment %s', async pending => {
    const { coordinator, attempts, request } = fixture('encoder-failed');
    const received: number[] = [];
    const result = await coordinator.encodeBatch(request, async segment => {
      received.push(segment.segmentIndex);
      if (pending && !segment.segmentIndex) await new Promise(resolve => setTimeout(resolve, 10));
      return true;
    });
    expect(received).toEqual([0, 1]);
    expect(attempts).toEqual([[0, 'prefer-hardware'], [1, 'prefer-hardware'], [1, 'prefer-software']]);
    expect(result).toMatchObject({ ok: true, streamedCount: 2, paintMs: 2, encodeMs: 40 });
  });

  it.each([0, 1, 2])('repairs a lost hardware worker from GOP %i without redispatching accepted frames', async failAt => {
    const { coordinator, request, attempts } = fixture('worker-error', failAt);
    const result = await coordinator.encodeBatch({ ...request, maxWorkers: 1,
      segments: [0, 1, 2].map(segmentIndex => ({ segmentIndex, frames: [] })) });
    expect(result).toMatchObject({ ok: true, segments: [0, 1, 2].map(segmentIndex =>
      ({ segmentIndex, hardwareAccelerated: segmentIndex < failAt })) });
    expect(attempts).toEqual([...Array.from({ length: failAt + 1 }, (_, i) => [i, 'prefer-hardware']),
      ...[0, 1, 2].slice(failAt).map(i => [i, 'prefer-software'])]);
  });

  it('keeps buffered segments and the frozen media on a continuation retry', async () => {
    const { coordinator, request } = fixture('encoder-failed');
    await coordinator.encodeBatch({ ...request, segments: request.segments.slice(0, 1) });
    const result = await coordinator.encodeBatch({ ...request, requestId: 'next', previousRequestId: 'first',
      project: undefined, media: undefined });
    expect(result).toMatchObject({ ok: true, segments: [{ segmentIndex: 0, hardwareAccelerated: true },
      { segmentIndex: 1, hardwareAccelerated: false }] });
  });

  it('pins the selected track across pool expansion and attributes real worker samples', async () => {
    const { coordinator, request, attempts } = fixture();
    const prefer = vi.spyOn(EncoderTrackPolicy.prototype, 'shouldPreferSoftware');
    const stats = vi.spyOn(EncoderTrackPolicy.prototype, 'recordSegmentPerformance');
    await coordinator.encodeBatch({ ...request, segments: request.segments.slice(0, 1) });
    prefer.mockReturnValue(true);
    const result = await coordinator.encodeBatch({ ...request, requestId: 'next', previousRequestId: 'first',
      project: undefined, media: undefined });
    expect(result).toMatchObject({ ok: true, hardwareAccelerated: true });
    expect(attempts.map(a => a[1])).toEqual(Array(3).fill('prefer-hardware'));
    expect(stats.mock.calls).toHaveLength(3);
    for (const [sample] of stats.mock.calls) {
      expect(sample).toMatchObject({ hardwareAccelerated: true, frames: 2, encodeMs: 28 });
      expect(sample.pskipSupported).toBeUndefined();
    }
    expect(result).toMatchObject({ conversionMs: 4, backpressureMs: 16, flushMs: 8 });
  });

  it('keeps acknowledged segments and defers software repair when hardware fails during yield', async () => {
    const { coordinator, request, attempts } = fixture('encoder-failed');
    const result = await coordinator.encodeBatch(request, async () => false);
    expect(result).toMatchObject({ ok: true, streamedCount: 1 });
    expect(attempts).toHaveLength(2);
    const resumed = await coordinator.encodeBatch({ ...request, requestId: 'resume',
      previousRequestId: request.requestId, project: undefined, media: undefined,
      segments: request.segments.slice(1) }, async () => true);
    expect(resumed).toMatchObject({ ok: true, streamedCount: 1, hardwareAccelerated: false });
    expect(attempts.slice(2)).toEqual([[1, 'prefer-software']]);
  });

  it.each(['shot-map-mismatch', 'delivery', 'cancel'])('does not demote or resubmit on %s', async reason => {
    const { coordinator, request, attempts } = fixture(reason === 'shot-map-mismatch' ? reason : 'encoder-failed');
    const failures = vi.spyOn(EncoderTrackPolicy.prototype, 'recordHardwareFailure');
    await coordinator.encodeBatch(request, async () => {
      if (reason === 'delivery') throw new Error('rejected');
      if (reason === 'cancel') coordinator.cancel(request.jobId);
      return true;
    });
    expect(attempts).toHaveLength(2);
    expect(failures).not.toHaveBeenCalled();
  });
});

describe('DirectBatchCoordinator sha256 media diff & pool preservation (#2740)', () => {
  function mediaFixture() {
    const workerInits: Array<{ workerId: number; jobId: string; retainIds?: readonly string[]; mediaIds: string[] }> = [];
    let nextWorkerId = 0;
    vi.stubGlobal('VideoFrame', class {});
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('VideoEncoder', { isConfigSupported: async () => ({ supported: true }) });
    vi.stubGlobal('Worker', class {
      readonly id = nextWorkerId++;
      onmessage?: (ev: { data: unknown }) => void;
      config: DirectBatchWorkerEncoderConfig | null = null;
      terminate() {}
      postMessage(msg: DirectBatchWorkerInMessage) {
        const emit = (data: object) => this.onmessage?.({ data: { jobId: msg.jobId, ...data } });
        if (msg.type === 'init') {
          this.config = msg.encoderConfig;
          workerInits.push({
            workerId: this.id,
            jobId: msg.jobId,
            retainIds: msg.retainIds,
            mediaIds: msg.media.map(m => m.assetId),
          });
          queueMicrotask(() => emit({ type: 'ready' }));
          return;
        }
        if (msg.type === 'encode-segment') {
          const { segmentIndex } = msg.segment;
          const { hardwareAccelerated, codec } = this.config!;
          queueMicrotask(() => emit({
            type: 'segment-done',
            segmentIndex,
            hardwareAccelerated,
            codec,
            totalFrames: 24,
            paintedFrames: 2,
            uniqueFrames: 2,
            chunkSizes: [6, 6],
            paintMs: 1,
            encodeMs: 10,
            conversionMs: 1,
            backpressureMs: 0,
            flushMs: 1,
          }));
          return;
        }
        if (msg.type === 'encode-png-chunk') {
          queueMicrotask(() => emit({
            type: 'png-chunk-done',
            chunkId: msg.chunkId,
            paintedFrames: msg.frames.length,
            paintMs: 1,
            encodeMs: 1,
            frameIndices: msg.frames.map(f => f.frameIndex),
            frameUniqueMap: msg.frames.map(() => 0),
            uniquePngs: new Uint8Array([137, 80, 78, 71]),
            uniquePngSizes: [4],
          }));
        }
      }
    });
    const renderSettings = {
      width: 320,
      height: 180,
      fps: 24 as const,
      fit: 'fit' as const,
      format: 'mp4' as const,
      quality: 'standard' as const,
      audio: false,
      transparent: false,
    };
    const project = { id: 'proj-1', shots: [] } as unknown as NonNullable<ExportEncodeVideoBatchRequest['project']>;
    return { coordinator: new DirectBatchCoordinator(), workerInits, renderSettings, project };
  }

  it('detects in-place buffer mutations via sha256 instead of aliasing raw bytes and retains truly unchanged assets', async () => {
    const { coordinator, workerInits, renderSettings, project } = mediaFixture();
    const stableBytes = new Uint8Array([10, 20, 30, 40]);
    const mutableBytes = new Uint8Array([1, 2, 3, 4]);
    const res1 = await coordinator.encodeBatch({
      jobId: 'job-1',
      requestId: 'req-1',
      project,
      cameraMode: 'static',
      renderSettings,
      bitrateKbps: 4000,
      maxWorkers: 1,
      media: [
        { assetId: 'asset-stable', mimeType: 'image/png', bytes: stableBytes },
        { assetId: 'asset-mutable', mimeType: 'image/png', bytes: mutableBytes },
      ],
      segments: [{ segmentIndex: 0, frames: [] }],
    });
    expect(res1.ok).toBe(true);

    // Mutate mutableBytes in-place at identical length: sha256 digest must detect change!
    mutableBytes[0] = 99;
    const res2 = await coordinator.encodeBatch({
      jobId: 'job-2',
      requestId: 'req-2',
      project,
      cameraMode: 'static',
      renderSettings,
      bitrateKbps: 4000,
      maxWorkers: 1,
      media: [
        { assetId: 'asset-stable', mimeType: 'image/png', bytes: new Uint8Array([10, 20, 30, 40]) },
        { assetId: 'asset-mutable', mimeType: 'image/png', bytes: mutableBytes },
      ],
      segments: [{ segmentIndex: 0, frames: [] }],
    });
    expect(res2.ok).toBe(true);
    expect(workerInits).toHaveLength(2);
    expect(workerInits[1]).toEqual({
      workerId: 0,
      jobId: 'job-2',
      retainIds: ['asset-stable'],
      mediaIds: ['asset-mutable'],
    });
  });

  it('preserves untouched video pool workers across a 1-worker PNG observation and across cancelled PNG batches', async () => {
    const { coordinator, workerInits, renderSettings, project } = mediaFixture();
    const asset = { assetId: 'asset-a', mimeType: 'image/png' as const, bytes: new Uint8Array([7, 8, 9, 10]) };

    // Warm 2 video workers
    const v1 = await coordinator.encodeBatch({
      jobId: 'video-1',
      requestId: 'vreq-1',
      project,
      cameraMode: 'static',
      renderSettings,
      bitrateKbps: 4000,
      maxWorkers: 2,
      media: [asset],
      segments: [{ segmentIndex: 0, frames: [] }, { segmentIndex: 1, frames: [] }],
    });
    expect(v1.ok).toBe(true);

    // Cancelled PNG observation must not wipe the warm video pool at all
    coordinator.cancel('obs-cancelled');
    const cancelledObs = await coordinator.encodePngBatch({
      jobId: 'obs-cancelled',
      requestId: 'oreq-0',
      project,
      cameraMode: 'static',
      renderSettings,
      media: [asset],
      frames: [{ frameIndex: 0, shotId: 's1', timeMs: 0, shotLocalTimeMs: 0 }],
    });
    expect(cancelledObs.ok).toBe(false);

    // 1-frame PNG observation uses ONLY worker 0; worker 1 remains untouched in videoPool
    const obs = await coordinator.encodePngBatch({
      jobId: 'obs-1',
      requestId: 'oreq-1',
      project,
      cameraMode: 'static',
      renderSettings,
      media: [{ assetId: 'obs-asset', mimeType: 'image/png', bytes: new Uint8Array([5, 6]) }],
      frames: [{ frameIndex: 0, shotId: 's1', timeMs: 0, shotLocalTimeMs: 0 }],
    });
    expect(obs.ok).toBe(true);

    // Next video retake across 2 workers:
    // - worker 0 (used by PNG observation) MUST receive full media (no retainIds!)
    // - worker 1 (untouched by PNG observation) retains asset-a via retainIds!
    workerInits.length = 0;
    const v2 = await coordinator.encodeBatch({
      jobId: 'video-2',
      requestId: 'vreq-2',
      project,
      cameraMode: 'static',
      renderSettings,
      bitrateKbps: 4000,
      maxWorkers: 2,
      media: [{ assetId: 'asset-a', mimeType: 'image/png', bytes: new Uint8Array([7, 8, 9, 10]) }],
      segments: [{ segmentIndex: 0, frames: [] }, { segmentIndex: 1, frames: [] }],
    });
    expect(v2.ok).toBe(true);
    const byWorker = new Map(workerInits.map(entry => [entry.workerId, entry]));
    expect(byWorker.get(0)).toEqual({
      workerId: 0,
      jobId: 'video-2',
      retainIds: undefined,
      mediaIds: ['asset-a'],
    });
    expect(byWorker.get(1)).toEqual({
      workerId: 1,
      jobId: 'video-2',
      retainIds: ['asset-a'],
      mediaIds: [],
    });
  });
});
