import { afterEach, describe, expect, it, vi } from 'vitest';
import { DirectBatchCoordinator } from '../../src/export-renderer/direct-batch-coordinator';
import type { DirectBatchWorkerEncoderConfig, DirectBatchWorkerInMessage } from '../../src/export-renderer/direct-batch.worker';
import { EncoderTrackPolicy } from '../../src/export-renderer/encoder-track-policy';
import type { ExportEncodeVideoBatchRequest } from '../../src/shared/export-types';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function fixture(failure?: string) {
  const attempts: Array<[number, string]> = [];
  vi.stubGlobal('VideoFrame', class {});
  vi.stubGlobal('VideoEncoder', { isConfigSupported: async () => ({ supported: true }) });
  vi.stubGlobal('Worker', class {
    onmessage?: (ev: { data: unknown }) => void;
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
      if (failure && hardwareAccelerated && segmentIndex === 1) {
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
