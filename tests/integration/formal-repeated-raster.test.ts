import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { parseMp4VideoFile } from '../../src/main/services/mp4-inspector';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { ExportEncodeVideoBatchResultSchema, type ExportLoadFormalRequest } from '../../src/shared/export-types';
import { buildProject, IDS } from '../unit/domain/testProject';

const run = promisify(execFile);
const onWindows = process.platform === 'win32';
const ffmpegPath = process.env.PANDA_STAGE_FFMPEG_PATH ?? (onWindows
  ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
const ffprobePath = process.env.PANDA_STAGE_FFPROBE_PATH ?? (onWindows
  ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe');

it.each([false, true])('writes all three ordered CFR slots with real decoded pictures for a repeated bitmap (non-adjacent %s)', async recurring => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-repeat-video-'));
  try {
    const project = buildProject(), shot = project.shots[0]!;
    shot.layers = shot.layers.filter(layer => layer.id === IDS.layerAsset);
    shot.backgroundLayerId = null;
    shot.durationMs = 125;
    shot.timelineEvents = [
      { id: randomUUID(), layerId: IDS.layerAsset, type: 'visibility', startMs: recurring ? 1 : 42,
        endMs: recurring ? 1 : 42, visible: false },
      ...(recurring ? [{ id: randomUUID(), layerId: IDS.layerAsset, type: 'visibility' as const,
        startMs: 42, endMs: 42, visible: true }] : []),
    ];
    const png = (value: number) => Uint8Array.from(encodeRgbaPng({ width: 16, height: 16,
      data: Uint8Array.from({ length: 16 * 16 * 4 }, (_, i) => i % 4 === 3 ? 255 : value) }));
    let loaded: ExportLoadFormalRequest;
    const draws: number[] = [];
    const renderer: FrameRenderer = {
      visualCacheIdentity: 'repeated-raster-fixture',
      loadProbe: async () => { throw Error('formal only'); },
      loadFormal: async request => { loaded = request; return { jobId: request.jobId, acknowledged: true }; },
      renderFrame: async request => {
        draws.push(request.frameIndex);
        // Only the hidden-renderer rasterization is a deterministic fixture:
        // formal scheduling, evaluation, frame reuse, encoder and disk are real.
        const { evaluatedShot } = evaluateFormalExportFrame(loaded.project, loaded.project.shots[0]!,
          request.shotLocalTimeMs!, []);
        const visible = evaluatedShot.layers.some(layer => layer.id === IDS.layerAsset && layer.visible);
        return { ...request, width: 16, height: 16, pngBytes: png(visible ? 230 : 25) };
      },
      cancelJob: () => false,
    };
    const targetPath = path.join(root, 'three.mp4');
    const service = new ExportService(renderer, new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    }), new FFmpegAdapter({ ffmpegPath, ffprobePath }));
    const delivery = await service.startFormalExport({
      media: [{ assetId: IDS.assetBg, kind: 'image', mimeType: 'image/png', bytes: png(230) }],
      candidate: { project, projectRoot: root, projectId: project.id, cameraMode: 'static',
        renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 16,
          height: 16, fps: 24, audio: false }, 'mp4'),
        outputIntent: { targetPath, overwriteApproved: false } },
    } as unknown as FrozenExportInput, async () => {}).completion;
    expect(draws).toEqual(recurring ? [0, 1] : [0, 2]);
    expect(delivery.probe.frameCount).toBe(3);
    expect(delivery.exportStats).toMatchObject({ renderedFrames: 2, visualReuseFrames: 1, encodedReuseFrames: 0, encoderInputFrames: 3 });
    const { stdout } = await run(ffmpegPath, ['-v', 'error', '-i', targetPath, '-f', 'rawvideo',
      '-pix_fmt', 'gray', '-'], { encoding: 'buffer' });
    expect(stdout.byteLength).toBe(16 * 16 * 3);
    expect([stdout[0]! > 128, stdout[256]! > 128, stdout[512]! > 128])
      .toEqual(recurring ? [true, false, true] : [true, true, false]);
    const repeatSlot = recurring ? 2 : 1;
    expect(stdout.subarray(repeatSlot * 256, (repeatSlot + 1) * 256)).toEqual(stdout.subarray(0, 256));
    const clock = await run(ffprobePath, ['-v', 'error', '-select_streams', 'v:0',
      '-show_frames', '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'json', targetPath]);
    const times = (JSON.parse(clock.stdout).frames as { best_effort_timestamp_time: string }[])
      .map(frame => Number(frame.best_effort_timestamp_time));
    expect(times).toHaveLength(3);
    times.forEach((time, index) => expect(time).toBeCloseTo(index / 24, 5));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


it('reports failed P-Skip work separately from the three accepted CFR slots in a formal delivery', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-repeat-retry-'));
  try {
    const sample = path.join(root, 'worker-output.mp4');
    // Generate actual compatible, ordered A,A,B H.264 samples for the
    // worker boundary. The worker's rejected-pass behavior is verified in
    // the separate deterministic WebCodecs test; do not simulate it here.
    await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=32x32:r=24:d=0.125',
      '-vf', "drawbox=x=0:y=0:w=iw:h=ih:c=black:t=fill:enable='gte(n,2)'", '-frames:v', '3',
      '-c:v', 'libx264', '-profile:v', 'main', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-x264-params', 'bframes=0:ref=1:open-gop=0:scenecut=0:cabac=1', '-video_track_timescale', '24000', sample]);
    const bytes = new Uint8Array(await readFile(sample));
    const parsed = parseMp4VideoFile(bytes);
    expect(parsed.samples).toHaveLength(3);
    const project = buildProject(), shot = project.shots[0]!;
    shot.layers = [];
    shot.backgroundLayerId = null;
    shot.durationMs = 125;
    let ready = false, route = 'initial';
    const renderer: FrameRenderer = {
      supportsRawRgba: true,
      get visualCacheIdentity() { return route; },
      async prepareJob() {
        await new Promise<void>(resolve => setImmediate(resolve));
        ready = true;
      },
      releaseJob() { ready = false; },
      loadProbe: async () => { throw Error('formal only'); },
      loadFormal: async request => ({ jobId: request.jobId, acknowledged: true }),
      renderFrame: async () => { throw Error('unexpected ordinary renderer fallback'); },
      cancelJob: () => false,
      encodeDirectVideoBatch: async request => {
        expect(ready).toBe(true);
        expect(request.segments).toHaveLength(1);
        expect(request.segments[0]!.frames).toHaveLength(3);
        return ExportEncodeVideoBatchResultSchema.parse({
          requestId: randomUUID(), jobId: request.jobId, ok: true,
          workerCount: 1, hardwareAccelerated: false, codec: 'avc1.4D001F', paintMs: 8, encodeMs: 25,
          segments: [{ segmentIndex: request.segments[0]!.segmentIndex,
            avcC: new Uint8Array(parsed.avcC), hardwareAccelerated: false, codec: 'avc1.4D001F',
            totalFrames: 3, uniqueFrames: 2, paintedFrames: 2,
            discardedPass: { paintedFrames: 2, paintMs: 4, encodeMs: 11 },
            chunks: Uint8Array.from(parsed.samples.flatMap(s => [...bytes.subarray(s.offset, s.offset + s.size)])),
            chunkSizes: parsed.samples.map(s => s.size), chunkFlags: parsed.samples.map(s => s.isSync ? 1 : 0),
            chunkRepeatCounts: [1, 1, 1],
          }],
        });
      },
    };
    const service = new ExportService(renderer, new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    }), new FFmpegAdapter({ ffmpegPath, ffprobePath }), new ExportVisualIntermediate(path.join(root, 'cache'), 'packaged'));
    const render = (targetPath: string) => service.startFormalExport({
      media: [],
      candidate: { project, projectRoot: root, projectId: project.id, cameraMode: 'static', dirtyAtCapture: false, mediaManifest: [],
        renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 32,
          height: 32, fps: 24, audio: false }, 'mp4'),
        outputIntent: { targetPath, overwriteApproved: false } },
    } as unknown as FrozenExportInput, async () => {}).completion;
    const result = await render(path.join(root, 'final.mp4'));
    expect(result.probe.frameCount).toBe(3);
    expect(result.exportStats).toMatchObject({ renderedFrames: 2, discardedCaptures: 2, visualReuseFrames: 1,
      encodedReuseFrames: 0, repeatedSegmentFrames: 0, encoderInputFrames: 3,
      intervals: { directWorkerPaintSumMs: 8, directWorkerEncodeSumMs: 25,
        directDiscardedPaintSumMs: 4, directDiscardedEncodeSumMs: 11 },
    });
    // Reuse the prior decode proof but force a fresh drawing route.
    route = 'retake';
    const retake = await render(path.join(root, 'retake.mp4'));
    expect(retake.exportStats?.intervals?.directOpenMs).toBeGreaterThanOrEqual(0);
    expect(retake.exportStats?.renderedFrames).toBe(2);
    expect(ready).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
