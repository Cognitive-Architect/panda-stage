import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import type { Project, Shot } from '../../src/domain';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import {
  runDirectWebCodecsBatch,
  type DirectBatchSegmentPlan,
} from '../../src/main/services/export-direct-batch';
import { ProductionCacheManager } from '../../src/main/services/ProductionCacheManager';
import { EncodedExportCheckpoint } from '../../src/main/services/export-encoded-checkpoint';
import { inspectIndependentMp4Bytes, parseMp4VideoFile } from '../../src/main/services/mp4-inspector';
import { ProjectSnapshotValidatorCache } from '../../src/preload/project-snapshot-cache';
import { DirectBatchCoordinator } from '../../src/export-renderer/direct-batch-coordinator';
import type { DirectBatchWorkerInMessage } from '../../src/export-renderer/direct-batch.worker';

const execFileAsync = promisify(execFile);
const FFMPEG = process.platform === 'win32'
  ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe')
  : 'ffmpeg';

async function encodeBaselineSample(outputPath: string, frames: number) {
  await execFileAsync(FFMPEG, [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=24:duration=${(frames / 24).toFixed(6)}`,
    '-frames:v', String(frames),
    '-c:v', 'libx264', '-profile:v', 'baseline', '-preset', 'ultrafast', '-crf', '20',
    '-x264-params', 'bframes=0:ref=1:slices=2:cabac=0:open-gop=0:scenecut=0',
    '-pix_fmt', 'yuv420p', '-video_track_timescale', '24000',
    outputPath,
  ], { timeout: 15_000 });
}

describe('#2720: streaming export pipeline, LPT scheduling & in-memory segment retention', () => {
  it('retains segment bytes directly from RAM without requiring a source file on disk and enforces limits/approval', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-retain-bytes-'));
    try {
      const slotDir = path.join(root, 'slot-0');
      await mkdir(slotDir, { recursive: true });
      const payload = new Uint8Array(4096);
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;

      const cp = new EncodedExportCheckpoint(slotDir, 'seg-key-a', 16_384, '0'.repeat(64), true);
      const ok = await cp.retainBytes(payload, new AbortController().signal);
      expect(ok).toBe(true);
      expect(cp.verifiedDigest).toMatch(/^[0-9a-f]{64}$/u);

      const restoredPath = path.join(root, 'restored.mp4');
      let restoredBytes: Uint8Array | undefined;
      const restored = await cp.restore(restoredPath, new AbortController().signal, false, (bytes) => {
        restoredBytes = Uint8Array.from(bytes);
      });
      expect(restored).toBe(true);
      expect(restoredBytes).toEqual(payload);

      // Rejecting approval must not overwrite the existing valid entry.
      const cp2 = new EncodedExportCheckpoint(slotDir, 'seg-key-b', 16_384, '0'.repeat(64), false);
      const rejected = await cp2.retainBytes(
        new Uint8Array([1, 2, 3, 4]),
        new AbortController().signal,
        16_384,
        Promise.resolve(false),
      );
      expect(rejected).toBe(false);
      expect(await cp.available()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('schedules longer/heavier segments first (LPT), overlaps batch retention with next batch encode under a memory budget, and preserves exact frame order', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-stream-pipe-'));
    try {
      const samplePath = path.join(root, 'sample.mp4');
      await encodeBaselineSample(samplePath, 2);
      const sampleBytes = Uint8Array.from(await readFile(samplePath));
      const parsed = parseMp4VideoFile(sampleBytes);
      const packedChunks = Uint8Array.from(
        parsed.samples.flatMap((s) => Array.from(sampleBytes.subarray(s.offset, s.offset + s.size))),
      );
      const chunkSizes = parsed.samples.map((s) => s.size);
      const chunkFlags = parsed.samples.map((s) => (s.isSync ? 1 : 0));

      const staticShotId = '11111111-1111-4111-8111-111111111111';
      const heavyShotId = '22222222-2222-4222-8222-222222222222';
      const makeShot = (id: string, layerCount: number, hasCameraMotion: boolean): Shot => ({
        id,
        name: id,
        durationMs: 4000,
        layers: Array.from({ length: layerCount }, (_, idx) => ({
          id: `${id}-layer-${idx}`,
          name: `L${idx}`,
          kind: 'image',
          source: { kind: 'asset', assetId: `asset-${idx}` },
          shotMotion: hasCameraMotion ? { tracks: [{ id: 't1', target: { kind: 'layer' }, property: 'transform.x', keys: [{ timeMs: 0, value: 0 }, { timeMs: 1000, value: 200 }] }] } : undefined,
        })),
        camera: hasCameraMotion ? { mode: 'manual', tracks: [] } : { mode: 'static' },
        dialogues: [],
        timelineEvents: [],
        audioClips: [],
      } as unknown as Shot);

      const project = {
        id: '00000000-0000-4000-8000-000000000077',
        name: 'Streaming Pipeline Test',
        width: 320,
        height: 180,
        fps: 24,
        shots: [makeShot(staticShotId, 1, false), makeShot(heavyShotId, 6, true)],
        assets: [],
        characters: [],
        subtitleStyles: [],
      } as unknown as Project;

      const segmentDefs = [
        { segIdx: 0, shotId: staticShotId, count: 12 },
        { segIdx: 1, shotId: staticShotId, count: 12 },
        { segIdx: 2, shotId: staticShotId, count: 24 },
        { segIdx: 3, shotId: heavyShotId, count: 48 },
        { segIdx: 4, shotId: heavyShotId, count: 24 },
      ];
      let frameCursor = 0;
      const layout: DirectBatchSegmentPlan[] = segmentDefs.map(({ segIdx, shotId, count }) => {
        const from = frameCursor;
        frameCursor += count;
        return {
          segmentIndex: segIdx,
          from,
          count,
          shotId,
          name: `segment-${String(segIdx).padStart(3, '0')}.mp4`,
          cacheKey: `stream-key-${segIdx}`,
          cacheable: true,
          priority: false,
          spec: {
            segmentIndex: segIdx,
            frames: Array.from({ length: count }, (_, k) => ({
              frameIndex: from + k,
              timeMs: Math.round(((from + k) * 1000) / 24),
              shotId,
              shotLocalTimeMs: Math.round((k * 1000) / 24),
            })),
          },
        };
      });

      const fakeInput = {
        candidate: {
          project,
          cameraMode: 'static',
          renderSettings: { width: 320, height: 180, fps: 24, fit: 'fit', format: 'mp4', quality: 'standard', audio: false, transparent: false },
        },
        media: [],
      } as unknown as FrozenExportInput;

      const cacheRoot = path.join(root, 'cache');
      const jobDir = path.join(root, 'job');
      const outputPath = path.join(root, 'out.mp4');
      await mkdir(jobDir, { recursive: true });

      let batchCallIndex = 0;
      let encodeInFlightBatch = 0;
      let retainOverlappedWithBatch2 = false;

      const origRetainBytes = EncodedExportCheckpoint.prototype.retainBytes;
      const retainSpy = vi.spyOn(EncodedExportCheckpoint.prototype, 'retainBytes').mockImplementation(
        async function (this: EncodedExportCheckpoint, ...args) {
          if (encodeInFlightBatch === 2) retainOverlappedWithBatch2 = true;
          await new Promise((r) => setTimeout(r, 35));
          if (encodeInFlightBatch === 2) retainOverlappedWithBatch2 = true;
          return origRetainBytes.apply(this, args);
        },
      );

      const dispatchedOrder: number[][] = [];
      try {
        const res = await runDirectWebCodecsBatch({
          jobId: '00000000-0000-4000-8000-000000000080',
          input: fakeInput,
          layout,
          directory: jobDir,
          outputPath,
          cacheRoot,
          cacheOwner: '0'.repeat(64),
          bitrateKbps: 1500,
          solidClear: true,
          media: [],
          renderSettings: fakeInput.candidate.renderSettings,
          drawingMode: () => 'playback', // stride = 4 -> 2 batches: [4 segments, 1 segment]
          encodeDirectVideoBatch: async (req) => {
            batchCallIndex++;
            encodeInFlightBatch = batchCallIndex;
            dispatchedOrder.push(req.segments.map((s) => s.segmentIndex));
            await new Promise((r) => setTimeout(r, 40));
            encodeInFlightBatch = 0;
            return {
              requestId: `00000000-0000-4000-8000-00000000008${batchCallIndex}`,
              jobId: req.jobId,
              ok: true as const,
              workerCount: 2,
              hardwareAccelerated: false,
              codec: 'avc1.42001F',
              paintMs: 8,
              encodeMs: 16,
              queueWaitMs: 3,
              tailWaitMs: 5,
              segments: req.segments.map((s) => ({
                segmentIndex: s.segmentIndex,
                avcC: Uint8Array.from(parsed.avcC),
                hardwareAccelerated: false,
                codec: 'avc1.42001F',
                totalFrames: s.frames.length,
                uniqueFrames: 2,
                paintedFrames: 2,
                chunks: packedChunks,
                chunkSizes,
                chunkFlags,
                chunkRepeatCounts: [Math.floor(s.frames.length / 2), s.frames.length - Math.floor(s.frames.length / 2)],
              })),
            };
          },
          fs: { cleanupFinalOutputStaging: async () => undefined },
          signal: new AbortController().signal,
          verifyRoute: () => true,
        });

        expect(res.status).toBe('completed');
        if (res.status !== 'completed') return;

        // 1. Longest/heaviest segment (seg 3: 48 frames heavy, seg 4: 24 frames heavy) must be dispatched FIRST!
        expect(dispatchedOrder.length).toBe(2);
        expect(dispatchedOrder[0]![0]).toBe(3);
        expect(dispatchedOrder[0]![1]).toBe(4);

        // 2. Batch 1 retention MUST overlap temporally with batch 2 encode!
        expect(retainOverlappedWithBatch2).toBe(true);

        // 3. Final output MUST preserve exact original timeline order & closed GOP starts!
        expect(res.totalFrames).toBe(120);
        expect(res.closedStarts).toEqual([0, 12, 24, 48, 96]);
        const outBytes = Uint8Array.from(await readFile(outputPath));
        inspectIndependentMp4Bytes(outBytes, {
          fps: 24,
          width: 320,
          height: 180,
          frameCount: 120,
          keyFrames: [0, 12, 24, 48, 96],
        });

        // 4. Phase timing breakdown must report dispatch, save/retain, overlap, queueWait, tailWait.
        expect(res.intervals.directDispatchWaitMs).toBeGreaterThanOrEqual(0);
        expect(res.intervals.directSaveAndRetainMs).toBeGreaterThan(0);
        expect(res.intervals.directSaveOverlapMs).toBeGreaterThan(0);
        expect(res.intervals.directQueueWaitMs).toBe(6);
        expect(res.intervals.directBatchTailWaitMs).toBe(10);

        // 5. Tight memory budget (maxPendingSaveBytes: 1) MUST apply backpressure and wait for retention before batch 2!
        const jobDirTight = path.join(root, 'job-tight');
        await mkdir(jobDirTight, { recursive: true });
        batchCallIndex = 0;
        encodeInFlightBatch = 0;
        retainOverlappedWithBatch2 = false;
        const tightOptions: Parameters<typeof runDirectWebCodecsBatch>[0] = {
          jobId: '00000000-0000-4000-8000-000000000089',
          input: fakeInput,
          layout: layout.map((l) => ({ ...l, cacheKey: `tight-${l.cacheKey}` })),
          directory: jobDirTight,
          outputPath: path.join(root, 'out-tight.mp4'),
          cacheRoot: path.join(root, 'cache-tight'),
          cacheOwner: '0'.repeat(64),
          maxPendingSaveBytes: 1,
          bitrateKbps: 1500,
          solidClear: true,
          media: [],
          renderSettings: fakeInput.candidate.renderSettings,
          drawingMode: () => 'playback',
          encodeDirectVideoBatch: async (req) => {
            batchCallIndex++;
            encodeInFlightBatch = batchCallIndex;
            await new Promise((r) => setTimeout(r, 15));
            encodeInFlightBatch = 0;
            return {
              requestId: `00000000-0000-4000-8000-00000000009${batchCallIndex}`,
              jobId: req.jobId,
              ok: true as const,
              workerCount: 2,
              hardwareAccelerated: false,
              codec: 'avc1.42001F',
              paintMs: 4,
              encodeMs: 8,
              segments: req.segments.map((s) => ({
                segmentIndex: s.segmentIndex,
                avcC: Uint8Array.from(parsed.avcC),
                hardwareAccelerated: false,
                codec: 'avc1.42001F',
                totalFrames: s.frames.length,
                uniqueFrames: 2,
                paintedFrames: 2,
                chunks: packedChunks,
                chunkSizes,
                chunkFlags,
                chunkRepeatCounts: [Math.floor(s.frames.length / 2), s.frames.length - Math.floor(s.frames.length / 2)],
              })),
            };
          },
          fs: { cleanupFinalOutputStaging: async () => undefined },
          signal: new AbortController().signal,
          verifyRoute: () => true,
        };
        const tightRes = await runDirectWebCodecsBatch(tightOptions);
        expect(tightRes.status).toBe('completed');
        expect(retainOverlappedWithBatch2).toBe(false);

        // Worker 0 fails during yield. Keep later deliveries and retry only the gaps.
        const streamedDir = path.join(root, 'streamed');
        await mkdir(streamedDir);
        const dispatched: number[][] = [];
        const pausedCache = { rootDir: path.join(root, 'pause-cache'), allowTempDirForTests: true };
        let checkedPause = false;
        const streamed = await runDirectWebCodecsBatch({
          productionCache: new ProductionCacheManager(pausedCache),
          beforeBatch: async () => {
            if (dispatched.length !== 1) return;
            const duringPause = new ProductionCacheManager(pausedCache);
            await duringPause.open();
            expect(duringPause.getMetrics().entryCount).toBe(2);
            checkedPause = true;
          },
          ...tightOptions, directory: streamedDir, cacheRoot: undefined,
          outputPath: path.join(root, 'out-streamed.mp4'), streamSegments: true,
          drawingMode: () => 'balanced', shouldYield: () => dispatched.length === 1,
          encodeDirectVideoBatch: async (req, signal, accept) => {
            expect(req.streamSegments).toBe(true);
            const encoded = await tightOptions.encodeDirectVideoBatch(req, signal);
            if (!encoded.ok) return encoded;
            const sent = dispatched.length ? encoded.segments.reverse() : encoded.segments.slice(1, 3).reverse();
            dispatched.push(sent.map(segment => segment.segmentIndex));
            for (const seg of sent) expect(await accept!(seg)).toBe(dispatched.length > 1);
            return { ...encoded, segments: [], streamedCount: sent.length };
          },
        });
        expect(checkedPause).toBe(true);
        expect(dispatched).toHaveLength(2);
        expect(dispatched.flat().sort()).toEqual([0, 1, 2, 3, 4]);
        expect(streamed).toMatchObject({ status: 'completed', totalFrames: 120, closedStarts: [0, 12, 24, 48, 96] });
        expect(await readFile(path.join(root, 'out-streamed.mp4'))).toEqual(Buffer.from(outBytes));

        // No private slots: reopen the machine cache and serve the actual MP4 segments.
        const sharedDir = path.join(root, 'shared');
        const sharedOptions = {
          ...tightOptions, cacheRoot: undefined, cachePlan: { slotLimit: 0, writes: 8 },
          directory: jobDir, outputPath: path.join(root, 'shared-1.mp4'),
          productionCache: new ProductionCacheManager({ rootDir: sharedDir, allowTempDirForTests: true }),
        };
        const commits = vi.spyOn(sharedOptions.productionCache as unknown as { persistIndex(): Promise<void> }, 'persistIndex');
        await runDirectWebCodecsBatch(sharedOptions);
        expect(commits).toHaveBeenCalledOnce();
        const reopened = await runDirectWebCodecsBatch({
          ...sharedOptions, outputPath: path.join(root, 'shared-2.mp4'),
          productionCache: new ProductionCacheManager({ rootDir: sharedDir, allowTempDirForTests: true }),
          encodeDirectVideoBatch: async () => { throw Error('Unexpected redraw'); },
        });
        expect(reopened).toMatchObject({ status: 'completed', encodedFramesReused: 120 });
        expect(await readFile(path.join(root, 'shared-2.mp4'))).toEqual(Buffer.from(outBytes));

        const cache = sharedOptions.productionCache;
        const hit = await cache.get({
          key: 'direct-segment:' + sharedOptions.cacheOwner + ':' + sharedOptions.layout[0]!.cacheKey,
          projectId: sharedOptions.cacheOwner!, authorizationScope: sharedOptions.cacheOwner!,
          dependencyHash: sharedOptions.layout[0]!.cacheKey, pipelineVersion: 'direct-segment-v1',
          deliverySpecHash: '320/180/24/1500/true',
        });
        expect(hit.hit).toBe(true);
        if (!hit.hit) throw Error('Missing verified segment');
        await writeFile(path.join(sharedDir, hit.record.relativePath), Buffer.alloc(hit.bytes.length));
        const repaired = await runDirectWebCodecsBatch({
          ...sharedOptions, outputPath: path.join(root, 'shared-repair.mp4'),
          encodeDirectVideoBatch: async (req, signal) => {
            expect(req.segments.map(s => s.segmentIndex)).toEqual([0]);
            return tightOptions.encodeDirectVideoBatch(req, signal);
          },
        });
        expect(repaired).toMatchObject({ status: 'completed', encodedFramesReused: 108 });

        const controller = new AbortController();
        const cancelCache = new ProductionCacheManager({
          rootDir: path.join(root, 'cancelled-cache'), allowTempDirForTests: true,
        });
        await expect(runDirectWebCodecsBatch({
          ...sharedOptions, outputPath: path.join(root, 'cancelled.mp4'), productionCache: cancelCache, signal: controller.signal,
          onProgress: completed => { if (completed > 0) controller.abort(new Error('cancelled by editor')); },
        })).rejects.toThrow('cancelled by editor');
        expect(cancelCache.getMetrics().entryCount).toBe(1);
        await expect(readFile(path.join(root, 'cancelled.mp4'))).rejects.toMatchObject({ code: 'ENOENT' });
        const resumed = await runDirectWebCodecsBatch({
          ...sharedOptions, outputPath: path.join(root, 'resumed.mp4'),
          productionCache: new ProductionCacheManager({ rootDir: path.join(root, 'cancelled-cache'), allowTempDirForTests: true }),
        });
        expect(resumed.status).toBe('completed');
        if (resumed.status === 'completed') expect(resumed.encodedFramesReused).toBeGreaterThan(0);
        expect(await readFile(path.join(root, 'resumed.mp4'))).toEqual(Buffer.from(outBytes));

        const failedIndex = new ProductionCacheManager({ rootDir: path.join(root, 'bad-index'), allowTempDirForTests: true });
        vi.spyOn(failedIndex as unknown as { persistIndex(): Promise<void> }, 'persistIndex').mockRejectedValue(Error('disk full'));
        const stillExported = await runDirectWebCodecsBatch({
          ...sharedOptions, productionCache: failedIndex, outputPath: path.join(root, 'no-index.mp4'),
        });
        expect(stillExported.status).toBe('completed');
        if (stillExported.status === 'completed')
          expect(stillExported.segmentEvidence?.segments.every(row => row.retention === 'write-failed')).toBe(true);

        // Fail the first staging write with other segments already queued.
        const broken = path.join(root, 'write-error');
        await mkdir(path.join(broken, layout[3]!.name), { recursive: true });
        await expect(runDirectWebCodecsBatch({
          ...tightOptions, directory: broken, cacheRoot: undefined, maxInMemorySegmentBytes: 0,
          maxPendingSaveBytes: 1024 * 1024, layout: layout.map(p => ({ ...p, cacheable: false })),
        })).rejects.toMatchObject({ code: expect.stringMatching(/^(EISDIR|EACCES|EPERM)$/) });
      } finally {
        retainSpy.mockRestore();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reuses validated Project snapshots across identical IPC payloads while strictly rejecting any mutation', () => {
    const parseSpy = vi.fn((raw: unknown) => {
      const obj = raw as { id?: string; width?: number };
      if (typeof obj?.id !== 'string' || typeof obj?.width !== 'number' || obj.width <= 0) {
        throw new Error('Invalid project payload');
      }
      return { id: obj.id, width: obj.width, normalized: true };
    });
    const cache = new ProjectSnapshotValidatorCache(parseSpy);

    const first = cache.parse({ id: 'p1', width: 1920 });
    expect(first).toEqual({ id: 'p1', width: 1920, normalized: true });
    expect(parseSpy).toHaveBeenCalledTimes(1);

    // Caller mutation must NOT poison cached validated copy.
    first.width = 999;

    // Identical payload reuses validated copy without re-invoking schema parser.
    const second = cache.parse({ id: 'p1', width: 1920 });
    expect(second).toEqual({ id: 'p1', width: 1920, normalized: true });
    expect(parseSpy).toHaveBeenCalledTimes(1);

    // Any change misses cache and invokes parser (and rejects invalid payload).
    expect(() => cache.parse({ id: 'p1', width: -1 })).toThrow('Invalid project payload');
    expect(parseSpy).toHaveBeenCalledTimes(2);
  });

  it('reuses unchanged worker media via retainIds across different jobIds and reports queueWaitMs/tailWaitMs', async () => {
    const initMessages: Array<{ workerIdx: number; retainIds?: readonly string[]; mediaIds: string[] }> = [];
    const origWorker = globalThis.Worker;
    const origVideoEncoder = globalThis.VideoEncoder;
    const origVideoFrame = globalThis.VideoFrame;

    let workerCounter = 0;
    class FakeWorker {
      readonly idx = workerCounter++;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      postMessage(msg: DirectBatchWorkerInMessage) {
        if (msg.type === 'init') {
          initMessages.push({
            workerIdx: this.idx,
            retainIds: msg.retainIds,
            mediaIds: msg.media.map((m) => m.assetId),
          });
          setTimeout(() => {
            this.onmessage?.({ data: { type: 'ready', jobId: msg.jobId } } as MessageEvent);
          }, 2);
        } else if (msg.type === 'encode-segment') {
          // Make worker 0 slower than worker 1 so tailWaitMs > 0 when 2 workers run.
          const delay = this.idx === 0 ? 25 : 5;
          setTimeout(() => {
            this.onmessage?.({
              data: {
                type: 'segment-done',
                jobId: msg.jobId,
                segmentIndex: msg.segment.segmentIndex,
                avcC: new Uint8Array([1, 66, 0, 31]),
                hardwareAccelerated: false,
                codec: 'avc1.42001F',
                totalFrames: msg.segment.frames.length,
                uniqueFrames: 1,
                paintedFrames: 1,
                paintMs: 3,
                encodeMs: 4,
                chunks: new Uint8Array([0, 0, 0, 2, 0x65, 0x88]),
                chunkSizes: [6],
                chunkFlags: [1],
                chunkRepeatCounts: [msg.segment.frames.length],
              },
            } as MessageEvent);
          }, delay);
        }
      }
      terminate() { /* noop */ }
    }

    (globalThis as unknown as Record<string, unknown>).Worker = FakeWorker;
    (globalThis as unknown as Record<string, unknown>).VideoFrame = class {};
    (globalThis as unknown as Record<string, unknown>).VideoEncoder = {
      isConfigSupported: async () => ({ supported: true }),
    };

    try {
      const coordinator = new DirectBatchCoordinator();
      const baseProject = { id: 'p-1', width: 320, height: 180, fps: 24, shots: [] } as unknown as Project;
      const renderSettings = { width: 320, height: 180, fps: 24, fit: 'fit', format: 'mp4', quality: 'standard', audio: false, transparent: false } as const;
      const segs = [0, 1].map((segmentIndex) => ({
        segmentIndex,
        frames: [{ frameIndex: segmentIndex, timeMs: segmentIndex * 42, shotId: 's1', shotLocalTimeMs: 0 }],
      }));

      const res1 = await coordinator.encodeBatch({
        requestId: '00000000-0000-4000-8000-000000000101',
        jobId: '00000000-0000-4000-8000-000000000201',
        project: baseProject,
        cameraMode: 'static',
        renderSettings,
        bitrateKbps: 1500,
        maxWorkers: 2,
        media: [
          { assetId: 'bg', mimeType: 'image/png', bytes: new Uint8Array([1, 2, 3]) },
          { assetId: 'head', mimeType: 'image/png', bytes: new Uint8Array([4, 5, 6]) },
        ],
        segments: segs,
      });
      expect(res1.ok).toBe(true);
      if (res1.ok) {
        expect(res1.queueWaitMs).toBeGreaterThanOrEqual(0);
        expect(res1.tailWaitMs).toBeGreaterThan(0);
      }

      // Second job (different jobId!): 'bg' is byte-identical, 'head' changed, 'mouth' is new.
      initMessages.length = 0;
      const res2 = await coordinator.encodeBatch({
        requestId: '00000000-0000-4000-8000-000000000102',
        jobId: '00000000-0000-4000-8000-000000000202',
        project: baseProject,
        cameraMode: 'static',
        renderSettings,
        bitrateKbps: 1500,
        maxWorkers: 2,
        media: [
          { assetId: 'bg', mimeType: 'image/png', bytes: new Uint8Array([1, 2, 3]) },
          { assetId: 'head', mimeType: 'image/png', bytes: new Uint8Array([9, 9, 9]) },
          { assetId: 'mouth', mimeType: 'image/png', bytes: new Uint8Array([7, 8]) },
        ],
        segments: segs,
      });
      expect(res2.ok).toBe(true);
      expect(initMessages.length).toBe(2);
      for (const init of initMessages) {
        expect(init.retainIds).toEqual(['bg']);
        expect(init.mediaIds).toEqual(['head', 'mouth']);
      }

      // A slow acknowledgement must not park the other worker at segment 16.
      const received: number[] = [];
      let release!: () => void;
      const blocked = new Promise<void>(resolve => { release = resolve; });
      const streaming = await coordinator.encodeBatch({
        requestId: '00000000-0000-4000-8000-000000000103',
        jobId: '00000000-0000-4000-8000-000000000203',
        project: baseProject, cameraMode: 'static', renderSettings, bitrateKbps: 1500,
        maxWorkers: 2, media: [], streamSegments: true,
        segments: Array.from({ length: 17 }, (_, segmentIndex) => ({ ...segs[0]!, segmentIndex })),
      }, async segment => {
        if (!segment.segmentIndex) await blocked;
        received.push(segment.segmentIndex);
        if (segment.segmentIndex === 16) release();
        return true;
      });
      expect(received).toEqual([...Array.from({ length: 16 }, (_, i) => i + 1), 0]);
      expect(streaming).toMatchObject({ ok: true, streamedCount: 17, segments: [] });
    } finally {
      (globalThis as unknown as Record<string, unknown>).Worker = origWorker;
      (globalThis as unknown as Record<string, unknown>).VideoEncoder = origVideoEncoder;
      (globalThis as unknown as Record<string, unknown>).VideoFrame = origVideoFrame;
    }
  });
});
