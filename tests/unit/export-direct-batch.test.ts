import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { freemem, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { EncodedExportCheckpoint } from '../../src/main/services/export-encoded-checkpoint';
import { ProductionCacheManager } from '../../src/main/services/ProductionCacheManager';
import type { Project } from '../../src/domain';
import {
  planMillisecondAlignedWebmGops,
  runDirectPngSequenceBatch,
  runDirectWebCodecsBatch,
  type DirectBatchSegmentPlan,
} from '../../src/main/services/export-direct-batch';
import { inspectIndependentMp4Bytes, parseMp4VideoFile } from '../../src/main/services/mp4-inspector';
import { resolveDirectBatchBitrateKbps, selectH264LevelHex } from '../../src/shared/export-types';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';

vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, freemem: vi.fn(actual.freemem) };
});

const execFileAsync = promisify(execFile);
const FFMPEG = process.platform === 'win32'
  ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe')
  : 'ffmpeg';

async function encodeBaselineUniqueFrames(outputPath: string, frames: number) {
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

describe('Phase 3B: Zero-copy Direct WebCodecs batch coordinator & P-Skip assembly', () => {
  it('selects proportional bitrates and compliant H.264 levels across 720p/1080p/4K', () => {
    expect(selectH264LevelHex(1280, 720, 24)).toBe('1F');
    expect(selectH264LevelHex(1920, 1080, 24)).toBe('28');
    expect(selectH264LevelHex(1920, 1080, 60)).toBe('2A');
    expect(selectH264LevelHex(3840, 2160, 30)).toBe('33');
    expect(resolveDirectBatchBitrateKbps({ width: 1920, height: 1080, fps: 24, quality: 'standard' })).toBe(6_000);
    expect(resolveDirectBatchBitrateKbps({ width: 1920, height: 1080, fps: 24, quality: 'compact' })).toBe(3_200);
    expect(resolveDirectBatchBitrateKbps({ width: 1280, height: 720, fps: 24, videoBitrateKbps: 3_000 })).toBe(3_000);
  });

  it('assembles multi-segment P-Skip expanded +faststart MP4, reuses cached segments on warm re-run, and passes strict FFmpeg decode', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-direct-batch-'));
    try {
      const samplePath = path.join(root, 'sample-unique.mp4');
      await encodeBaselineUniqueFrames(samplePath, 3);
      const sampleBytes = Uint8Array.from(await readFile(samplePath));
      const parsed = parseMp4VideoFile(sampleBytes);
      const packedChunks = Uint8Array.from(
        parsed.samples.flatMap((s) => Array.from(sampleBytes.subarray(s.offset, s.offset + s.size))),
      );
      const chunkSizes = parsed.samples.map((s) => s.size);
      const chunkFlags = parsed.samples.map((s) => (s.isSync ? 1 : 0));
      const chunkRepeatCounts = [10, 6, 8]; // 24 frames per segment from 3 unique frames!

      const shotId = '11111111-1111-4111-8111-111111111111';
      const project = {
        id: '00000000-0000-4000-8000-000000000099',
        name: 'Direct Batch Test',
        width: 320,
        height: 180,
        fps: 24,
        shots: [{ id: shotId, name: 'Shot 1', durationMs: 3000, layers: [], dialogues: [], timelineEvents: [], audioClips: [] }],
        assets: [],
        characters: [],
        subtitleStyles: [],
      } as unknown as Project;
      const segment = (segIdx: number): DirectBatchSegmentPlan => ({
        segmentIndex: segIdx,
        from: segIdx * 24,
        count: 24,
        shotId,
        name: `segment-${String(segIdx).padStart(3, '0')}.mp4`,
        cacheKey: `cache-key-seg-${segIdx}`,
        cacheable: true,
        priority: false,
        spec: {
          segmentIndex: segIdx,
          frames: Array.from({ length: 24 }, (_, k) => ({
            frameIndex: segIdx * 24 + k,
            timeMs: Math.round(((segIdx * 24 + k) * 1000) / 24),
            shotId,
            shotLocalTimeMs: Math.round(((segIdx * 24 + k) * 1000) / 24),
          })),
        },
      });
      const layout = [0, 1].map(segment);

      const fakeInput = {
        candidate: {
          project,
          cameraMode: 'static',
          renderSettings: { width: 320, height: 180, fps: 24, fit: 'fit', format: 'mp4', quality: 'standard', audio: false, transparent: false },
        },
        media: [],
      } as unknown as FrozenExportInput;

      const cacheRoot = path.join(root, 'cache');
      const dir1 = path.join(root, 'job1');
      const dir2 = path.join(root, 'job2');
      const out1 = path.join(root, 'out1.mp4');
      const out2 = path.join(root, 'out2.mp4');
      const { mkdir } = await import('node:fs/promises');
      await Promise.all([mkdir(dir1, { recursive: true }), mkdir(dir2, { recursive: true })]);

      let encodeCalls = 0;
      const mockEncode = async (req: Parameters<Parameters<typeof runDirectWebCodecsBatch>[0]['encodeDirectVideoBatch']>[0]) => {
        encodeCalls++;
        return {
          requestId: '00000000-0000-4000-8000-000000000001',
          jobId: req.jobId,
          ok: true as const,
          workerCount: 2,
          hardwareAccelerated: false,
          codec: 'avc1.42001F',
          paintMs: 4,
          encodeMs: 12,
          segments: req.segments.map((s) => ({
            segmentIndex: s.segmentIndex,
            avcC: Uint8Array.from(parsed.avcC),
            hardwareAccelerated: false,
            codec: 'avc1.42001F',
            totalFrames: 24,
            uniqueFrames: 3,
            paintedFrames: 3,
            chunks: packedChunks,
            chunkSizes,
            chunkFlags,
            chunkRepeatCounts,
          })),
        };
      };

      for (const streamSegments of [false, true]) {
        const repairJob = path.join(root, 'repair-' + streamSegments);
        await mkdir(repairJob);
        const repaired: number[] = [];
        const result = await runDirectWebCodecsBatch({
          jobId: 'repair', input: fakeInput, layout, directory: repairJob, outputPath: repairJob + '.mp4',
          bitrateKbps: 1500, solidClear: true, media: [], renderSettings: fakeInput.candidate.renderSettings,
          streamSegments, drawingMode: () => 'full',
          encodeDirectVideoBatch: async (req, _signal, accept) => {
            const batch = await mockEncode(req);
            const avcC = batch.segments[1]!.avcC;
            avcC[3] = avcC[3]! + 1;
            if (!accept) return batch;
            for (const seg of batch.segments) await accept(seg);
            return { ...batch, streamedCount: 2, segments: [] };
          },
          renderFallbackSegment: async spec => {
            repaired.push(spec.segmentIndex);
            return (await mockEncode({ jobId: 'repair', cameraMode: 'static', bitrateKbps: 1500,
              renderSettings: fakeInput.candidate.renderSettings, segments: [spec] })).segments[0]!;
          },
          fs: { cleanupFinalOutputStaging: async () => undefined },
          signal: new AbortController().signal, verifyRoute: () => true,
        });
        expect(result).toMatchObject({ status: 'completed', fallbackSegments: [
          { segmentIndex: 1, reason: 'segment-avcc-mismatch' }] });
        expect(repaired).toEqual([1]);
        expect(parseMp4VideoFile(await readFile(repairJob + '.mp4')).samples).toHaveLength(48);
      }
      encodeCalls = 0;
      const res1 = await runDirectWebCodecsBatch({
        jobId: '00000000-0000-4000-8000-000000000010',
        input: fakeInput,
        layout,
        directory: dir1,
        outputPath: out1,
        cacheRoot,
        cacheOwner: 'test-owner',
        bitrateKbps: 1500,
        solidClear: true,
        media: [],
        renderSettings: fakeInput.candidate.renderSettings,
        encodeDirectVideoBatch: mockEncode,
        fs: { cleanupFinalOutputStaging: async () => undefined },
        signal: new AbortController().signal,
        verifyRoute: () => true,
      });

      expect(res1.status).toBe('completed');
      if (res1.status !== 'completed') return;
      expect(encodeCalls).toBe(1);
      expect(res1.totalFrames).toBe(48);
      expect(res1.uniqueFrames).toBe(6);
      expect(res1.pskipFrames).toBe(42);
      expect(res1.closedStarts).toEqual([0, 24]);

      // Verify +faststart, strict inspector, and strict FFmpeg -xerror decode!
      const outBytes = Uint8Array.from(await readFile(out1));
      const parsedOut = parseMp4VideoFile(outBytes);
      expect(parsedOut.moovBeforeMdat).toBe(true);
      inspectIndependentMp4Bytes(outBytes, {
        fps: 24, width: 320, height: 180, frameCount: 48, keyFrames: [0, 24],
      });
      const { stderr } = await execFileAsync(FFMPEG, [
        '-v', 'error', '-xerror', '-err_detect', 'explode',
        '-i', out1, '-f', 'null', '-',
      ], { timeout: 15_000 });
      expect(stderr.trim()).toBe('');

      // Warm run with same cacheKeys must reuse BOTH cached segments with 0 encode calls!
      const res2 = await runDirectWebCodecsBatch({
        jobId: '00000000-0000-4000-8000-000000000011',
        input: fakeInput,
        layout,
        directory: dir2,
        outputPath: out2,
        cacheRoot,
        cacheOwner: 'test-owner',
        bitrateKbps: 1500,
        solidClear: true,
        media: [],
        renderSettings: fakeInput.candidate.renderSettings,
        encodeDirectVideoBatch: mockEncode,
        fs: { cleanupFinalOutputStaging: async () => undefined },
        signal: new AbortController().signal,
        verifyRoute: () => true,
      });
      expect(res2.status).toBe('completed');
      if (res2.status !== 'completed') return;
      expect(encodeCalls).toBe(1); // ZERO new worker batch calls!
      expect(res2.encodedSegmentsReused).toBe(2);
      expect(res2.encodedFramesReused).toBe(48);
      expect(res2.segmentEvidence.segments.map(row => row.outcome)).toEqual(['retained', 'retained']);
      expect(res1.renderedByShot.get(shotId)).toBe(6);
      expect(res2.renderedByShot.size).toBe(0);
      // A single silent segment can be the final movie. Its bytes must not
      // alias the retained track, even when both are on the same volume.
      const { readdir, stat, utimes, writeFile } = await import('node:fs/promises');
      const folders = path.join(cacheRoot, 'segments');
      const slots = await readdir(folders);
      const old = new Date('2020-01-01T00:00:00Z');
      for (const id of slots) await utimes(path.join(folders, id, 'silent.track'), old, old);
      const single = path.join(root, 'single.mp4');
      const singleJob = path.join(root, 'single-job');
      await mkdir(singleJob);
      const delivered = await runDirectWebCodecsBatch({
        jobId: '00000000-0000-4000-8000-000000000013', input: fakeInput, layout: layout.slice(0, 1),
        directory: singleJob, outputPath: single, cacheRoot, cacheOwner: 'test-owner', bitrateKbps: 1500,
        solidClear: true, media: [], renderSettings: fakeInput.candidate.renderSettings,
        encodeDirectVideoBatch: mockEncode, fs: { cleanupFinalOutputStaging: async () => undefined },
        signal: new AbortController().signal, verifyRoute: () => true,
      });
      expect(delivered).toMatchObject({ status: 'completed', encodedFramesReused: 24, paintedFrames: 0 });
      const deliveredBytes = await readFile(single);
      expect((await stat(single)).mtimeMs).toBeGreaterThan(old.getTime());
      // A bad byte must not invalidate its neighbor or alter the delivered movie.
      let damaged = false;
      for (const id of slots) {
        const folder = path.join(folders, id);
        const record = JSON.parse(await readFile(path.join(folder, 'silent.json'), 'utf8'));
        if (record.key !== layout[0]!.cacheKey) continue;
        const file = path.join(folder, 'silent.track');
        expect((await stat(file)).mtimeMs).toBe(old.getTime());
        const bytes = await readFile(file);
        bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
        await writeFile(file, bytes);
        damaged = true;
      }
      expect(damaged).toBe(true);
      expect(Buffer.compare(await readFile(single), deliveredBytes)).toBe(0);
      // An equal-duration edit can encode immediately while the previous
      // picture is verified. A damaged hit needs its own assets on retry.
      const edits = path.join(root, 'edits');
      await mkdir(edits);
      const order: string[] = [];
      const memory = vi.mocked(freemem).mockReturnValue(6 * 1024 ** 3);
      try {
        const retake = await runDirectWebCodecsBatch({
          jobId: '00000000-0000-4000-8000-000000000014', input: fakeInput, directory: edits,
          outputPath: path.join(root, 'retake.mp4'), cacheRoot, cachePlan: { slotLimit: 8, writes: 0 },
          layout: [
            { ...layout[0]!, imageIds: ['face'] }, { ...layout[1]!, imageIds: ['saved'] },
            { ...segment(2), cacheKey: 'edited', imageIds: ['mouth'] },
          ],
          bitrateKbps: 1500, solidClear: true, renderSettings: fakeInput.candidate.renderSettings,
          media: ['face', 'mouth', 'saved'].map(assetId => ({ assetId, mimeType: 'image/png', bytes: new Uint8Array([1]) })),
          drawingMode: () => 'balanced',
          verifiedSlot: () => { order.push('verified'); },
          encodeDirectVideoBatch: req => {
            order.push('encode ' + req.segments.map(s => s.segmentIndex).join());
            expect(req.segments[0]!.frames[0]!.frameIndex).toBe(order.length === 1 ? 48 : 0);
            expect(req.previousRequestId).toBeUndefined();
            expect(req.media?.map(m => m.assetId)).toContain(req.segments[0]!.segmentIndex === 2 ? 'mouth' : 'face');
            expect(req.media?.map(m => m.assetId)).not.toContain('saved');
            return mockEncode(req);
          },
          fs: { cleanupFinalOutputStaging: async () => undefined },
          signal: new AbortController().signal, verifyRoute: () => true,
        });
        expect(order).toEqual(['encode 2', 'verified', 'encode 0']);
        expect(retake).toMatchObject({
          status: 'completed', encodedFramesReused: 24, paintedFrames: 6, closedStarts: [0, 24, 48],
          segmentEvidence: { segments: [{ outcome: 'encoded' }, { outcome: 'retained' }, { outcome: 'encoded' }] },
        });
      } finally { memory.mockRestore(); }

      const dir3 = path.join(root, 'job3');
      const outputPath = path.join(root, 'repaired.mp4');
      await mkdir(dir3);
      const repaired = await runDirectWebCodecsBatch({
        jobId: '00000000-0000-4000-8000-000000000012', input: fakeInput,
        layout: layout.map((row, i) => ({ ...row, imageIds: i ? ['saved'] : ['face', 'mouth'] })),
        directory: dir3, outputPath, cacheRoot, cacheOwner: 'test-owner', bitrateKbps: 1500,
        solidClear: true, renderSettings: fakeInput.candidate.renderSettings,
        media: ['face', 'mouth', 'saved'].map(assetId => ({ assetId, mimeType: 'image/png', bytes: new Uint8Array([1]) })),
        encodeDirectVideoBatch: req => {
          expect(req.media?.map(row => row.assetId)).toEqual(['face', 'mouth']);
          return mockEncode(req);
        },
        fs: { cleanupFinalOutputStaging: async () => undefined },
        signal: new AbortController().signal, verifyRoute: () => true,
      });
      expect(repaired).toMatchObject({
        status: 'completed', paintedFrames: 3, uniqueFrames: 3, encodedFramesReused: 24,
        segmentRedrawReasons: { 'checkpoint-verification': 24 },
        segmentEvidence: { segments: [
          { fromFrame: 0, endFrameExclusive: 24, outcome: 'encoded', retention: 'retained-written' },
          { fromFrame: 24, endFrameExclusive: 48, outcome: 'retained', retention: 'retained-read' },
        ] },
      });
      expect(Buffer.compare(await readFile(outputPath), outBytes)).toBe(0);
      expect(Buffer.compare(await readFile(out1), outBytes)).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('plans exact millisecond-aligned WebM GOP cuts across standard framerates', () => {
    const gops24 = planMillisecondAlignedWebmGops(48, 24, 4);
    expect(gops24).toEqual([
      { from: 0, count: 12 },
      { from: 12, count: 12 },
      { from: 24, count: 12 },
      { from: 36, count: 12 },
    ]);
    for (const g of gops24) {
      expect(((g.from + g.count) * 1000) % 24).toBe(0);
    }
    const gops30 = planMillisecondAlignedWebmGops(90, 30, 4);
    expect(gops30.reduce((sum, g) => sum + g.count, 0)).toBe(90);
    for (const g of gops30) {
      expect(((g.from + g.count) * 1000) % 30).toBe(0);
      expect(g.count).toBeLessThanOrEqual(60);
    }
    // Long (>8s) timeline must strictly cap every WebM GOP at <= fps * 2 frames!
    const gopsLong24 = planMillisecondAlignedWebmGops(600, 24, 4);
    expect(gopsLong24.reduce((sum, g) => sum + g.count, 0)).toBe(600);
    for (const g of gopsLong24) {
      expect(g.count).toBeLessThanOrEqual(48);
      expect(((g.from + g.count) * 1000) % 24).toBe(0);
    }
  });

  it('cleans up partially written PNG frames when a later chunk triggers fallback', async () => {
    const written = new Set<string>();
    const pngA = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4, 5]);
    const shotId = '11111111-1111-4111-8111-111111111111';
    const frames = Array.from({ length: 132 }, (_, idx) => ({
      frameIndex: idx,
      timeMs: idx * 42,
      sourceTimeMs: 500 + idx * 42,
      shotId,
      shotIndex: 0,
      shotStartMs: 0,
      shotLocalTimeMs: idx * 42,
      fileName: `frame_${String(idx).padStart(6, '0')}.png`,
    }));
    let calls = 0;
    const res = await runDirectPngSequenceBatch({
      jobId: '00000000-0000-4000-8000-000000000025',
      project: { id: '00000000-0000-4000-8000-000000000099', shots: [] } as unknown as Project,
      cameraMode: 'static',
      renderSettings: { width: 128, height: 128, fps: 24, fit: 'fit', format: 'mp4', quality: 'standard', audio: false, transparent: false },
      solidClear: true,
      media: [],
      frames,
      encodeDirectPngBatch: async (req) => {
        calls++;
        // Verify sourceTimeMs is propagated for scoped exports!
        expect(req.frames[0]!.timeMs).toBe(500 + req.frames[0]!.frameIndex * 42);
        if (calls === 1) {
          return {
            requestId: '00000000-0000-4000-8000-000000000026',
            jobId: req.jobId,
            ok: true,
            workerCount: 2,
            paintedFrames: 1,
            paintMs: 1,
            encodeMs: 1,
            frameIndices: req.frames.map((f) => f.frameIndex),
            frameUniqueMap: req.frames.map(() => 0),
            uniquePngs: pngA,
            uniquePngSizes: [pngA.length],
          };
        }
        return {
          requestId: '00000000-0000-4000-8000-000000000027',
          jobId: req.jobId,
          ok: false,
          fallbackReason: 'effect-stack',
          error: 'Unsupported effect stack on chunk 2',
        };
      },
      writeFrame: async (fileName) => { written.add(fileName); },
      cleanupFrame: async (fileName) => { written.delete(fileName); },
      signal: new AbortController().signal,
    });
    expect(res).toEqual({ status: 'fallback', reason: 'effect-stack' });
    expect(written.size).toBe(0);
  });

  it('renders only missing observation indices and publishes the original file order', async () => {
    const frames = [0, 1, 2].map(frameIndex => ({
      frameIndex, timeMs: frameIndex * 42, shotId: '11111111-1111-4111-8111-111111111111',
      shotIndex: 0, shotStartMs: 0, shotLocalTimeMs: frameIndex * 42, fileName: String(frameIndex),
    }));
    const written = new Map<string, number>();
    const sent: number[] = [];
    const result = await runDirectPngSequenceBatch({
      jobId: '00000000-0000-4000-8000-000000000020',
      project: { shots: [] } as unknown as Project, cameraMode: 'static',
      renderSettings: { width: 128, height: 128, fps: 24, fit: 'fit', format: 'mp4', quality: 'standard', audio: false, transparent: false },
      solidClear: true, media: [], frames,
      observationPngs: new Map([[0, new Uint8Array([10])], [2, new Uint8Array([30])]]),
      encodeDirectPngBatch: async req => {
        sent.push(...req.frames.map(frame => frame.frameIndex));
        return { requestId: '00000000-0000-4000-8000-000000000021', jobId: req.jobId, ok: true,
          workerCount: 1, paintedFrames: 1, paintMs: 1, encodeMs: 1, frameIndices: [1], frameUniqueMap: [0],
          uniquePngs: new Uint8Array(16).fill(20), uniquePngSizes: [16] };
      },
      writeFrame: async (name, bytes) => { written.set(name, bytes[0]!); },
      signal: new AbortController().signal,
    });
    expect(sent).toEqual([1]);
    expect(result).toMatchObject({ status: 'completed', paintedFrames: 1, totalFrames: 3 });
    expect([...written.entries()]).toEqual([['0', 10], ['1', 20], ['2', 30]]);
  });

  it('runs deduplicated parallel PNG sequence batch and reuses bytes across identical frames', async () => {
    const written = new Map<string, Uint8Array>();
    const pngA = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4, 5]);
    const pngB = new Uint8Array([137, 80, 78, 71, 9, 8, 7, 6, 5, 4]);
    const packed = new Uint8Array(pngA.length + pngB.length);
    packed.set(pngA, 0);
    packed.set(pngB, pngA.length);
    const shotId = '11111111-1111-4111-8111-111111111111';
    const frames = [0, 1, 2, 3].map((idx) => ({
      frameIndex: idx,
      timeMs: idx * 42,
      sourceTimeMs: idx * 42,
      shotId,
      shotIndex: 0,
      shotStartMs: 0,
      shotLocalTimeMs: idx * 42,
      fileName: `frame_${String(idx).padStart(6, '0')}.png`,
    }));

    const res = await runDirectPngSequenceBatch({
      jobId: '00000000-0000-4000-8000-000000000020',
      project: { id: '00000000-0000-4000-8000-000000000099', shots: [] } as unknown as Project,
      cameraMode: 'static',
      renderSettings: { width: 128, height: 128, fps: 24, fit: 'fit', format: 'mp4', quality: 'standard', audio: false, transparent: false },
      solidClear: true,
      media: [],
      frames,
      encodeDirectPngBatch: async (req) => ({
        requestId: '00000000-0000-4000-8000-000000000021',
        jobId: req.jobId,
        ok: true,
        workerCount: 2,
        paintedFrames: 2,
        paintMs: 1,
        encodeMs: 2,
        frameIndices: [0, 1, 2, 3],
        frameUniqueMap: [0, 0, 1, 0],
        uniquePngs: packed,
        uniquePngSizes: [pngA.length, pngB.length],
      }),
      writeFrame: async (fileName, bytes) => { written.set(fileName, bytes); },
      signal: new AbortController().signal,
    });
    expect(res.status).toBe('completed');
    if (res.status !== 'completed') return;
    expect(res.paintedFrames).toBe(2);
    expect(written.size).toBe(4);
    expect(written.get('frame_000000.png')).toEqual(pngA);
    expect(written.get('frame_000001.png')).toEqual(pngA);
    expect(written.get('frame_000002.png')).toEqual(pngB);
    expect(written.get('frame_000003.png')).toEqual(pngA);
  });

  it('compiles speculative idle GOPs in bounded 2-segment batches with foreground yield and enables zero-encode foreground reuse', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-direct-idle-'));
    try {
      const samplePath = path.join(root, 'sample-unique.mp4');
      await encodeBaselineUniqueFrames(samplePath, 2);
      const sampleBytes = Uint8Array.from(await readFile(samplePath));
      const parsed = parseMp4VideoFile(sampleBytes);
      const packedChunks = Uint8Array.from(
        parsed.samples.flatMap((s) => Array.from(sampleBytes.subarray(s.offset, s.offset + s.size))),
      );
      const chunkSizes = parsed.samples.map((s) => s.size);
      const chunkFlags = parsed.samples.map((s) => (s.isSync ? 1 : 0));
      const chunkRepeatCounts = [12, 12];
      const shotId = '11111111-1111-4111-8111-111111111111';
      const project = {
        id: '00000000-0000-4000-8000-000000000099',
        name: 'Idle Batch Test',
        width: 320,
        height: 180,
        fps: 24,
        shots: [{ id: shotId, name: 'Shot 1', durationMs: 5000, layers: [], dialogues: [], timelineEvents: [], audioClips: [] }],
        assets: [],
        characters: [],
        subtitleStyles: [],
      } as unknown as Project;
      const layout: DirectBatchSegmentPlan[] = [0, 1, 2, 3, 4].map((segIdx) => ({
        segmentIndex: segIdx,
        from: segIdx * 24,
        count: 24,
        shotId,
        name: `segment-${String(segIdx).padStart(3, '0')}.mp4`,
        cacheKey: `idle-cache-key-${segIdx}`,
        cacheable: true,
        priority: false,
        spec: {
          segmentIndex: segIdx,
          frames: Array.from({ length: 24 }, (_, k) => ({
            frameIndex: segIdx * 24 + k,
            timeMs: Math.round(((segIdx * 24 + k) * 1000) / 24),
            shotId,
            shotLocalTimeMs: Math.round(((segIdx * 24 + k) * 1000) / 24),
          })),
        },
      }));
      const fakeInput = {
        candidate: {
          project,
          cameraMode: 'static',
          renderSettings: { width: 320, height: 180, fps: 24, fit: 'fit', format: 'mp4', quality: 'standard', audio: false, transparent: false },
        },
        media: [],
      } as unknown as FrozenExportInput;
      const { mkdir } = await import('node:fs/promises');
      const cacheRoot = path.join(root, 'cache');
      const idleDir = path.join(root, 'idle');
      const fgDir = path.join(root, 'fg');
      await Promise.all([mkdir(idleDir, { recursive: true }), mkdir(fgDir, { recursive: true })]);

      const batchSizes: number[] = [];
      const idleWorkers: (number | undefined)[] = [];
      const retainedIdle: Array<{ fromFrame: number; endFrameExclusive: number; source: string }> = [];
      let yieldChecks = 0;
      const mockEncode = async (req: Parameters<Parameters<typeof runDirectWebCodecsBatch>[0]['encodeDirectVideoBatch']>[0]) => {
        batchSizes.push(req.segments.length);
        idleWorkers.push(req.maxWorkers);
        return {
          requestId: '00000000-0000-4000-8000-000000000031',
          jobId: req.jobId,
          ok: true as const,
          workerCount: 2,
          hardwareAccelerated: false,
          codec: 'avc1.42001F',
          paintMs: 2,
          encodeMs: 6,
          segments: req.segments.map((s) => ({
            segmentIndex: s.segmentIndex,
            avcC: new Uint8Array(parsed.avcC),
            hardwareAccelerated: false,
            codec: 'avc1.42001F',
            totalFrames: 24,
            uniqueFrames: 2,
            paintedFrames: 2,
            chunks: packedChunks,
            chunkSizes,
            chunkFlags,
            chunkRepeatCounts,
          })),
        };
      };

      const idleRes = await runDirectWebCodecsBatch({
        jobId: '00000000-0000-4000-8000-000000000030',
        idle: true,
        maxWorkers: 2,
        beforeBatch: () => { yieldChecks++; return undefined; },
        onRetainedIdleSegment: (range) => retainedIdle.push(range),
        idleOrder: [layout[2]!, layout[0]!, layout[1]!, layout[3]!, layout[4]!],
        input: fakeInput,
        layout,
        directory: idleDir,
        outputPath: path.join(root, 'idle.mp4'),
        cacheRoot,
        cacheOwner: 'test-owner',
        bitrateKbps: 1500,
        solidClear: true,
        media: [],
        renderSettings: fakeInput.candidate.renderSettings,
        encodeDirectVideoBatch: mockEncode,
        fs: { cleanupFinalOutputStaging: async () => undefined },
        signal: new AbortController().signal,
        verifyRoute: () => true,
      });
      expect(idleRes.status).toBe('completed');
      expect(batchSizes).toEqual([2, 2, 1]); // Bounded 2-segment batches!
      expect(yieldChecks).toBe(3);
      expect(retainedIdle.map(slot => slot.fromFrame)).toEqual([48, 0, 24, 72, 96]);
      expect(idleWorkers).toEqual([2, 2, 2]);

      // Restoring a long cached cut never buffers more than four GOPs
      // for verification at once, even when every checkpoint matches.
      let fgEncodes = 0, reading = 0, peak = 0;
      const restore = EncodedExportCheckpoint.prototype.restore;
      const reader = vi.spyOn(EncodedExportCheckpoint.prototype, 'restore').mockImplementation(
        async function (this: EncodedExportCheckpoint, ...args) {
          peak = Math.max(peak, ++reading);
          try { return await restore.call(this, ...args); }
          finally { reading--; }
        },
      );
      const fgRes = await runDirectWebCodecsBatch({
        jobId: '00000000-0000-4000-8000-000000000032',
        input: fakeInput,
        layout,
        directory: fgDir,
        outputPath: path.join(root, 'fg.mp4'),
        cacheRoot,
        cacheOwner: 'test-owner',
        bitrateKbps: 1500,
        solidClear: true,
        media: [],
        renderSettings: fakeInput.candidate.renderSettings,
        encodeDirectVideoBatch: async (req) => { fgEncodes++; return mockEncode(req); },
        fs: { cleanupFinalOutputStaging: async () => undefined },
        signal: new AbortController().signal,
        verifyRoute: () => true,
      });
      reader.mockRestore();
      expect(peak).toBeGreaterThan(0);
      expect(peak).toBeLessThanOrEqual(4);
      expect(fgRes.status).toBe('completed');
      if (fgRes.status !== 'completed') return;
      expect(fgEncodes).toBe(0);
      expect(fgRes.encodedSegmentsReused).toBe(5);
      expect(fgRes.encodedFramesReused).toBe(120);
      // A live delivery can change speed without changing its snapshot or frame order.
      const batches: Array<{ count: number; cap?: number }> = [];
      const offeredAfter: number[] = [];
      let done = 0;
      const delivered = await runDirectWebCodecsBatch({
        jobId: '00000000-0000-4000-8000-000000000033', input: fakeInput, layout, directory: fgDir,
        outputPath: path.join(root, 'live.mp4'), bitrateKbps: 1500, solidClear: true, media: [],
        renderSettings: fakeInput.candidate.renderSettings,
        drawingMode: () => done ? 'full' : 'quiet',
        beforeBatch: () => { offeredAfter.push(done); return undefined; },
        onProgress: count => { done = count; },
        encodeDirectVideoBatch: req => {
          expect(req.project).toBe(project);
          batches.push({ count: req.segments.length, cap: req.maxWorkers });
          return mockEncode(req);
        },
        fs: { cleanupFinalOutputStaging: async () => undefined },
        signal: new AbortController().signal, verifyRoute: () => true,
      });
      expect(delivered.status).toBe('completed');
      expect(batches).toEqual([{ count: 1, cap: 1 }, { count: 4, cap: undefined }]);
      expect(offeredAfter).toEqual([0, 24]);
      expect(done).toBe(120);
      expect(await readFile(path.join(root, 'live.mp4'))).toEqual(await readFile(path.join(root, 'fg.mp4')));

      // Simulate pressure without allocating memory or needing a long episode.
      const limits: Array<number | undefined> = [];
      const memory = vi.mocked(freemem).mockReturnValueOnce(5 * 1024 ** 3)
        .mockReturnValueOnce(3 * 1024 ** 3).mockReturnValue(6 * 1024 ** 3);
      try {
        const underPressure = await runDirectWebCodecsBatch({
          jobId: '00000000-0000-4000-8000-000000000034', input: fakeInput, directory: fgDir,
          layout: Array.from({ length: 33 }, (_, i) => ({
            ...layout[0]!, segmentIndex: i, from: i * 24, name: 'pressure-' + i + '.mp4',
            cacheable: false, spec: { ...layout[0]!.spec, segmentIndex: i },
          })),
          outputPath: path.join(root, 'pressure.mp4'), bitrateKbps: 1500, solidClear: true, media: [],
          renderSettings: fakeInput.candidate.renderSettings, drawingMode: () => 'balanced',
          encodeDirectVideoBatch: req => { limits.push(req.maxWorkers); return mockEncode(req); },
          fs: { cleanupFinalOutputStaging: async () => undefined },
          signal: new AbortController().signal, verifyRoute: () => true,
        });
        expect(underPressure.status).toBe('completed');
        expect(limits).toEqual([4, 2, 2]);
      } finally {
        memory.mockRestore();
      }

    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reuses valid ProductionCacheManager segments after runtime window/worker teardown (#2740)', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'panda-prod-cache-survival-'));
    try {
      const samplePath = path.join(root, 'sample-unique.mp4');
      await encodeBaselineUniqueFrames(samplePath, 2);
      const sampleBytes = Uint8Array.from(await readFile(samplePath));
      const parsed = parseMp4VideoFile(sampleBytes);
      const packedChunks = Uint8Array.from(
        parsed.samples.flatMap((s) => Array.from(sampleBytes.subarray(s.offset, s.offset + s.size))),
      );
      const chunkSizes = parsed.samples.map((s) => s.size);
      const chunkFlags = parsed.samples.map((s) => (s.isSync ? 1 : 0));
      const chunkRepeatCounts = [12, 12];

      const shotId = '22222222-2222-4222-8222-222222222222';
      const project = {
        id: '00000000-0000-4000-8000-000000000098',
        name: 'Production Cache Survival Test',
        width: 320,
        height: 180,
        fps: 24,
        shots: [{ id: shotId, name: 'Shot 1', durationMs: 1000, layers: [], dialogues: [], timelineEvents: [], audioClips: [] }],
        assets: [],
        characters: [],
        subtitleStyles: [],
      } as unknown as Project;
      const layout: DirectBatchSegmentPlan[] = [{
        segmentIndex: 0,
        from: 0,
        count: 24,
        shotId,
        name: 'segment-000.mp4',
        cacheKey: 'survival-seg-0',
        cacheable: true,
        priority: false,
        spec: {
          segmentIndex: 0,
          frames: Array.from({ length: 24 }, (_, k) => ({
            frameIndex: k,
            timeMs: Math.round((k * 1000) / 24),
            shotId,
            shotLocalTimeMs: Math.round((k * 1000) / 24),
          })),
        },
      }];
      const fakeInput = {
        candidate: {
          project,
          cameraMode: 'static',
          renderSettings: { width: 320, height: 180, fps: 24, fit: 'fit', format: 'mp4', quality: 'standard', audio: false, transparent: false },
        },
        media: [],
      } as unknown as FrozenExportInput;

      const productionCache = new ProductionCacheManager({ rootDir: path.join(root, 'prod-cache'), allowTempDirForTests: true });
      const { mkdir } = await import('node:fs/promises');
      const dir1 = path.join(root, 'j1');
      const dir2 = path.join(root, 'j2');
      await Promise.all([mkdir(dir1, { recursive: true }), mkdir(dir2, { recursive: true })]);

      let encodeCalls = 0;
      const encodeDirectVideoBatch = async (req: Parameters<Parameters<typeof runDirectWebCodecsBatch>[0]['encodeDirectVideoBatch']>[0]) => {
        encodeCalls++;
        return {
          requestId: '00000000-0000-4000-8000-0000000000aa',
          jobId: req.jobId,
          ok: true as const,
          workerCount: 1,
          hardwareAccelerated: false,
          codec: 'avc1.42001F',
          paintMs: 2,
          encodeMs: 4,
          segments: req.segments.map((s) => ({
            segmentIndex: s.segmentIndex,
            avcC: Uint8Array.from(parsed.avcC),
            hardwareAccelerated: false,
            codec: 'avc1.42001F',
            totalFrames: 24,
            uniqueFrames: 2,
            paintedFrames: 2,
            chunks: packedChunks,
            chunkSizes,
            chunkFlags,
            chunkRepeatCounts,
          })),
        };
      };

      const first = await runDirectWebCodecsBatch({
        jobId: '00000000-0000-4000-8000-0000000000b1',
        input: fakeInput,
        layout,
        directory: dir1,
        outputPath: path.join(root, 'first.mp4'),
        cacheOwner: 'owner-survival',
        productionCache,
        bitrateKbps: 1500,
        solidClear: true,
        media: [],
        renderSettings: fakeInput.candidate.renderSettings,
        encodeDirectVideoBatch,
        fs: { cleanupFinalOutputStaging: async () => undefined },
        signal: new AbortController().signal,
        verifyRoute: () => true,
      });
      expect(first.status).toBe('completed');
      expect(encodeCalls).toBe(1);

      // Re-open production cache with a fresh manager (simulating runtime resource release / restart)
      const reopenedCache = new ProductionCacheManager({ rootDir: path.join(root, 'prod-cache'), allowTempDirForTests: true });
      const second = await runDirectWebCodecsBatch({
        jobId: '00000000-0000-4000-8000-0000000000b2',
        input: fakeInput,
        layout,
        directory: dir2,
        outputPath: path.join(root, 'second.mp4'),
        cacheOwner: 'owner-survival',
        productionCache: reopenedCache,
        bitrateKbps: 1500,
        solidClear: true,
        media: [],
        renderSettings: fakeInput.candidate.renderSettings,
        encodeDirectVideoBatch,
        fs: { cleanupFinalOutputStaging: async () => undefined },
        signal: new AbortController().signal,
        verifyRoute: () => true,
      });
      expect(second).toMatchObject({ status: 'completed', encodedSegmentsReused: 1, encodedFramesReused: 24, paintedFrames: 0 });
      expect(encodeCalls).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

it('drains late writes and repairs only missing and damaged frames on a second batch write failure', async () => {
  const { createHash } = await import('node:crypto');
  const files = new Map<string, Uint8Array>();
  let pending = 0, failed = false;
  const calls: number[][] = [];
  const frames = Array.from({ length: 132 }, (_, frameIndex) => ({
    frameIndex, timeMs: frameIndex * 42, shotId: '11111111-1111-4111-8111-111111111111',
    shotIndex: 0, shotStartMs: 0, shotLocalTimeMs: frameIndex * 42, fileName: String(frameIndex),
  }));
  const result = await runDirectPngSequenceBatch({
    jobId: crypto.randomUUID(), project: { shots: [] } as unknown as Project, cameraMode: 'static',
    renderSettings: { width: 128, height: 128, fps: 24, fit: 'fit', format: 'mp4', quality: 'standard', audio: false, transparent: false },
    solidClear: true, media: [], frames,
    encodeDirectPngBatch: async req => {
      const indices = req.frames.map(f => f.frameIndex);
      calls.push(indices);
      return { requestId: crypto.randomUUID(), jobId: req.jobId, ok: true, paintedFrames: 1,
        workerCount: 1, paintMs: 1, encodeMs: 1, frameIndices: indices,
        frameUniqueMap: indices.map(() => 0), uniquePngs: new Uint8Array(16).fill(7), uniquePngSizes: [16] };
    },
    writeFrame: async (name, bytes) => {
      if (!failed && name === '129') {
        failed = true;
        files.delete('2');
        files.set('3', new Uint8Array(16));
        throw Error('busy');
      }
      pending++;
      if (failed) await new Promise<void>(resolve => setImmediate(resolve));
      files.set(name, bytes);
      pending--;
    },
    verifyFrame: async (name, sha) => {
      expect(pending).toBe(0);
      return files.has(name) && createHash('sha256').update(files.get(name)!).digest('hex') === sha;
    },
    cleanupFrame: async name => { files.delete(name); },
    signal: new AbortController().signal,
  });
  expect(result.status).toBe('completed');
  expect(calls[2]).toEqual([2, 3, 129]);
  expect(files.size).toBe(132);
  expect(files.get('3')![0]).toBe(7);
});
