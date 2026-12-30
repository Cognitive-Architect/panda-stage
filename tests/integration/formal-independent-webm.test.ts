import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { IdleRenderService } from '../../src/main/services/IdleRenderService';
import { ExportService, type FrameRenderer, type IdlePredictionEvent } from '../../src/main/services/ExportService';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';
import { readSegmentSlots } from '../../src/main/services/export-cache-budget';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { assertFrozenOutputUnchanged, readDeliveryIdentity, type FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { buildProject } from '../unit/domain/testProject';

const run = promisify(execFile);
const onWindows = process.platform === 'win32';

it('retains closed transparent WebM frames across exact retry, tail edit, damaged segment and cancellation', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-closed-alpha-'));
  try {
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? (onWindows
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
    const ffmpegPath = path.isAbsolute(executable) ? executable : (await run('which', [executable], { timeout: 5000 })).stdout.trim();
    const ffprobePath = process.env.PANDA_STAGE_FFPROBE_PATH ?? (onWindows
      ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe');
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const fs = new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    });
    const base = buildProject(), original = base.shots[0]!;
    const assetLayers = original.layers.filter(layer => layer.source.kind === 'asset');
    const animatedLayer = assetLayers.at(-1)!;
    const audioId = randomUUID();
    const wav = path.join(root, 'tone.wav');
    await run(ffmpegPath, ['-v', 'error', '-n', '-f', 'lavfi', '-i', 'sine=frequency=530:duration=0.25', wav]);
    const make = (tail: number) => ProjectSchema.parse({ ...base, assets: [...base.assets, {
      id: audioId, kind: 'audio', name: '落脚', relativePath: 'assets/tone.wav', mimeType: 'audio/wav', durationMs: 250,
    }], shots: [{ ...original, durationMs: 3000, dialogues: [], timelineEvents: [],
      audioClips: [{ id: randomUUID(), name: '落脚', assetId: audioId, role: 'sfx', startMs: 250, endMs: 500, offsetMs: 0, volume: 1 }],
      layers: assetLayers.map(layer => layer.id === animatedLayer.id ? {
        ...layer, shotMotion: { tracks: [
          { target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetY', keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 2958, value: 71, interpolationToNext: 'linear' },
          ] },
          { target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX', keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 2000, value: 0, interpolationToNext: 'linear' },
            { timeMs: 2958, value: tail, interpolationToNext: 'linear' },
          ] },
        ] },
      } : layer),
    }] });
    const initial = make(0), edited = make(13);
    // Keep exactly the same source clip, not a new authored audio identity.
    edited.shots[0]!.audioClips = initial.shots[0]!.audioClips;
    const width = 16, height = 16, fps = 24, frameCount = 72;
    const png = encodeRgbaPng({ width, height, data: new Uint8Array(width * height * 4).fill(255) });
    const media: FrozenExportInput['media'] = [
      ...[...new Set(assetLayers.flatMap(layer => layer.source.kind === 'asset' ? [layer.source.assetId] : []))].map(assetId => ({
        assetId, kind: 'image' as const, mimeType: 'image/png' as const, bytes: Uint8Array.from(png),
      })),
      { assetId: audioId, kind: 'audio', mimeType: 'audio/wav', bytes: Uint8Array.from(await readFile(wav)) },
    ];
    const settings = configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION,
      width, height, fps, audio: true, transparent: true }, 'webm');
    const manifest = media.map(asset => ({ assetId: asset.assetId, kind: asset.kind, mimeType: asset.mimeType,
      sha256: createHash('sha256').update(asset.bytes!).digest('hex') }));
    const create = (cache?: string, beforeCapture?: (frame: number, service: ExportService) => Promise<void>, prediction?: (event: IdlePredictionEvent) => void) => {
      let loaded: ExportLoadFormalRequest;
      let captures: number[] = [];
      const renderer: FrameRenderer = {
        loadProbe: async () => { throw Error('formal only'); },
        loadFormal: async request => { loaded = request; return { jobId: request.jobId, acknowledged: true }; },
        renderFrame: async request => {
          await beforeCapture?.(request.frameIndex, service);
          captures.push(request.frameIndex);
          const shot = loaded.project.shots.find(row => row.id === request.shotId)!;
          const pose = evaluateExportShotAtTime(loaded.project, shot, request.shotLocalTimeMs!);
          const moving = pose.layers.find(layer => layer.id === animatedLayer.id)!;
          const x = Math.round(moving.x), y = Math.round(moving.y);
          const data = Uint8Array.from({ length: width * height * 4 }, (_, i) =>
            [(x + y + 64) % 256, 80, 120, (i >> 2) % width < 5 + x % 5 ? 0 : 255][i % 4]!);
          return { ...request, width, height, pngBytes: Uint8Array.from(encodeRgbaPng({ width, height, data })) };
        },
        cancelJob: () => true,
      };
      const service = new ExportService(renderer, fs, adapter, cache ? new ExportVisualIntermediate(cache, 'webm-alpha-proof') : undefined,
        undefined, undefined, undefined, prediction);
      return { service, deliver: async (name: string, project: Project, overwriteApproved = false, format: 'mp4' | 'webm' = 'webm') => {
        const outputPath = path.join(root, name + '.' + format);
        const targetIdentity = overwriteApproved ? await readDeliveryIdentity(outputPath) : null;
        if (overwriteApproved) expect(targetIdentity).not.toBeNull();
        captures = [];
        const input = { media, candidate: {
          project, projectId: project.id, projectRoot: root, openInstanceId: 1, revision: 0, dirtyAtCapture: false,
          cameraMode: 'static', mediaManifest: manifest, outputIntent: { targetPath: targetIdentity?.canonicalPath ?? outputPath,
            fileName: path.basename(outputPath), selectionId: randomUUID(), overwriteApproved, targetIdentity },
          renderSettings: format === 'webm' ? settings : configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION,
            width, height, fps, audio: false, transparent: false }, 'mp4'),
        } } as unknown as FrozenExportInput;
        const result = await service.startFormalExport(input,
          overwriteApproved ? () => assertFrozenOutputUnchanged(input.candidate) : async () => {}).completion;
        const decoded = format === 'webm' ? await adapter.readIndependentWebmFrames(outputPath, { width, height, frameCount }, new AbortController().signal) : [];
        return { result, outputPath, decoded, captures: [...captures] };
      } };
    };
    const cache = path.join(root, 'cache');
    const cold = await create(cache).deliver('cold', initial);
    expect(cold.result.exportStats, cold.result.deliveryWarnings?.join('；')).toMatchObject({ route: 'segments', encodedReuseFrames: 0, encoderInputFrames: 72 });
    expect(cold.captures).toEqual(Array.from({ length: frameCount }, (_, i) => i));
    expect(cold.result.probe).toMatchObject({ codecName: 'vp9', audioCodecName: 'opus', hasAudio: true, frameCount });
    const oldBytes = await readFile(cold.outputPath);
    const initialSlots = await readSegmentSlots(cache);
    const headSlot = initialSlots.findIndex(Boolean);
    expect(initialSlots.filter(Boolean)).toHaveLength(2);
    const repeat = await create(cache).deliver('repeat', initial);
    expect(repeat.result.exportStats).toMatchObject({ route: 'segments', encodedReuseFrames: 72, encoderInputFrames: 0 });
    expect(repeat.captures).toEqual([]);
    expect(repeat.decoded).toEqual(cold.decoded);

    const changed = await create(cache).deliver('changed', edited);
    expect(changed.result.exportStats).toMatchObject({ route: 'segments', encodedReuseFrames: 48, encoderInputFrames: 24 });
    expect(changed.captures).toEqual(Array.from({ length: 24 }, (_, i) => i + 48));
    const fresh = await create(path.join(root, 'fresh')).deliver('fresh', edited);
    expect(changed.decoded).toEqual(fresh.decoded);
    expect(changed.decoded.slice(0, 48)).toEqual(cold.decoded.slice(0, 48));
    expect(changed.decoded.slice(48)).not.toEqual(cold.decoded.slice(48));
    const whole = await create().deliver('whole', edited);
    expect(whole.captures).toHaveLength(72);
    expect(whole.decoded.map(row => row.split(':')[1])).toEqual(changed.decoded.map(row => row.split(':')[1]));
    const sound = async (file: string) => {
      const pcm = (await run(ffmpegPath, ['-v', 'error', '-i', file, '-map', '0:a:0', '-vn',
        '-c:a', 'pcm_s16le', '-f', 's16le', '-'], { encoding: 'buffer', maxBuffer: 1024 * 1024 })).stdout;
      const packets = JSON.parse((await run(ffprobePath, ['-v', 'error', '-select_streams', 'a:0',
        '-show_entries', 'packet=pts,dts,duration,size,data_hash', '-show_data_hash', 'sha256', '-of', 'json', file])).stdout).packets;
      return { pcm, packets };
    };
    const [segmentedSound, wholeSound] = await Promise.all([sound(changed.outputPath), sound(whole.outputPath)]);
    expect(segmentedSound.packets).toEqual(wholeSound.packets);
    expect(segmentedSound.pcm.equals(wholeSound.pcm)).toBe(true);
    const channels = changed.result.probe!.audioChannels!;
    expect(segmentedSound.pcm.length).toBe(3 * 48000 * channels * 2);
    const peak = (startMs: number, endMs: number) => {
      let value = 0;
      for (let offset = startMs * 48 * channels * 2; offset < endMs * 48 * channels * 2; offset += 2)
        value = Math.max(value, Math.abs(segmentedSound.pcm.readInt16LE(offset)));
      return value;
    };
    expect(peak(300, 450)).toBeGreaterThan(200);
    expect(peak(50, 150)).toBeLessThan(64);
    expect(peak(1000, 1500)).toBeLessThan(64);
    const rgba = async (file: string) => (await run(ffmpegPath, ['-v', 'error', '-c:v', 'libvpx-vp9', '-i', file,
      '-map', '0:v:0', '-vsync', '0', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-'], { encoding: 'buffer', maxBuffer: 1024 * 1024 })).stdout;
    const [partPixels, wholePixels] = await Promise.all([rgba(changed.outputPath), rgba(whole.outputPath)]);
    expect(partPixels.length).toBe(frameCount * width * height * 4);
    expect(wholePixels.length).toBe(partPixels.length);
    let difference = 0;
    for (let i = 0; i < partPixels.length; i++) difference += Math.abs(partPixels[i]! - wholePixels[i]!);
    // VP9 independent groups can differ in lossy color decisions. Compare
    // native decoded images, not an assumed bit-identical full encoder run.
    expect(difference / partPixels.length).toBeLessThan(4);
    expect(cold.result.exportStats?.publishedMs).toBeGreaterThan(0);
    expect(repeat.result.exportStats?.publishedMs).toBeGreaterThan(0);


    const head = path.join(cache, 'segments', String(headSlot), 'silent.track');
    const damaged = await readFile(head);
    damaged[damaged.length >> 1] = damaged[damaged.length >> 1]! ^ 0xff;
    await writeFile(head, damaged);
    const repaired = await create(cache).deliver('repaired', edited);
    expect(repaired.result.exportStats).toMatchObject({ route: 'segments', encodedReuseFrames: 24, encoderInputFrames: 48 });
    expect(repaired.captures).toEqual(Array.from({ length: 48 }, (_, i) => i));
    expect(repaired.decoded).toEqual(fresh.decoded);

    const cancelCache = path.join(root, 'cancel-cache');
    const interrupted = create(cancelCache, async (frame, service) => {
      if (frame !== 48) return;
      for (let attempt = 0; attempt < 200; attempt++) {
        if ((await readSegmentSlots(cancelCache)).some(Boolean)) break;
        await delay(25);
      }
      expect((await readSegmentSlots(cancelCache)).filter(Boolean)).toHaveLength(1);
      expect(service.cancelJob(service.getActiveJobId()!)).toBe(true);
      throw Error('cancelled after a sealed WebM segment');
    });
    await expect(interrupted.deliver('interrupted', edited)).rejects.toThrow();
    await expect(readFile(path.join(root, 'interrupted.webm'))).rejects.toMatchObject({ code: 'ENOENT' });
    const resumed = await create(cancelCache).deliver('resumed', edited);
    expect(resumed.result.exportStats).toMatchObject({ route: 'segments', encodedReuseFrames: 48, encoderInputFrames: 24 });
    expect(resumed.captures).toEqual(Array.from({ length: 24 }, (_, i) => i + 48));
    expect(resumed.decoded).toEqual(fresh.decoded);
    const resumedSound = await sound(resumed.outputPath);
    expect(resumedSound.packets).toEqual(wholeSound.packets);
    expect(resumedSound.pcm.equals(wholeSound.pcm)).toBe(true);

    // The actual old target is explicitly approved for replacement. A
    // controlled mismatch after the real native mux/probe must leave it alone.
    const oldIdentity = await readDeliveryIdentity(cold.outputPath);
    const inspect = adapter.inspectIndependentWebm.bind(adapter);
    const replace = vi.spyOn(fs, 'commitFormalOutputReplacement');
    let rejectedAfterMux = false;
    adapter.inspectIndependentWebm = async (...args) => {
      const proof = await inspect(...args);
      if (!args[1].mixed) return proof;
      rejectedAfterMux = true;
      return { ...proof, frames: ['different-decoded-picture', ...proof.frames.slice(1)] };
    };
    try {
      await expect(create(cache).deliver('cold', edited, true)).rejects.toThrow('透明 WebM 混音封装后画面或透明序列不一致，未发布');
      expect(rejectedAfterMux).toBe(true);
      expect(replace).not.toHaveBeenCalled();
      expect(await readFile(cold.outputPath)).toEqual(oldBytes);
      expect(await readDeliveryIdentity(cold.outputPath)).toEqual(oldIdentity);
    } finally { adapter.inspectIndependentWebm = inspect; replace.mockRestore(); }
    const join = adapter.joinIndependentWebmSegments.bind(adapter);
    adapter.joinIndependentWebmSegments = async () => { throw Error('simulated closed WebM join failure'); };
    try {
      const fallback = await create(cache).deliver('fallback', edited);
      expect(fallback.result.exportStats?.route).not.toBe('segments');
      expect(fallback.result.exportStats?.fallbacks).toContain('segments');
      expect(fallback.result.deliveryWarnings?.join('；')).toContain('按原方式导出');
      expect(fallback.decoded).toEqual(whole.decoded);
    } finally { adapter.joinIndependentWebmSegments = join; }
    const offGrid = ProjectSchema.parse({ ...initial, shots: [
      { ...initial.shots[0]!, durationMs: 1041, layers: assetLayers },
      { ...initial.shots[0]!, id: randomUUID(), durationMs: 1959, layers: assetLayers, audioClips: [] },
    ] });
    const unsupported = await create(path.join(root, 'off-grid-cache')).deliver('off-grid', offGrid);
    expect(unsupported.result.exportStats?.route).not.toBe('segments');
    expect(unsupported.result.deliveryWarnings?.join('；')).toContain('独立片段未通过适用范围');
    expect(unsupported.result.probe).toMatchObject({ frameCount, audioCodecName: 'opus' });
    expect(await readFile(cold.outputPath)).toEqual(oldBytes);
    // The actual MP4 and transparent WebM allocators share physical cache slots.
    // Limit this separate cache to two slots, then write two MP4 GOPs and replace
    // them with WebM. A real native write must retire any pending MP4 prediction.
    const crossCache = path.join(root, 'cross-format-cache');
    const target = { root, projectId: initial.id, instanceId: 1, revision: 0 };
    const anchor = randomUUID();
    const mp4Writes: IdlePredictionEvent[] = [];
    const webmEvents: IdlePredictionEvent[] = [];
    let started!: () => void;
    let release!: () => void;
    const entering = new Promise<void>(resolve => { started = resolve; });
    const idle = new IdleRenderService(async (_work, _signal, progress) => {
      progress(1, 72);
      started();
      await new Promise<void>(resolve => { release = resolve; });
      return { status: 'partial', totalFrames: 72, renderedFrames: 0, encoderInputFrames: 0, encodedReuseFrames: 0, elapsedMs: 0 };
    }, () => true);
    try {
      const seed = create(crossCache, undefined, event => mp4Writes.push(event));
      await seed.service.manageExportCache({ kind: 'configure', policy: { profile: 'custom', segmentMiB: 4, memoryMiB: 8 } }, root, initial.id);
      vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', '1');
      const mp4 = await seed.deliver('mp4-slot-seed', initial, false, 'mp4');
      expect(mp4.result.exportStats?.route).toBe('segments');
      const writes = mp4Writes.filter(event => event.kind === 'slot-write');
      expect(writes).toHaveLength(2);
      idle.command(target, { kind: 'schedule', scope: { kind: 'project' }, mode: 'full',
        hints: { followEditor: true, focus: { shotId: anchor, timeMs: 0 } } });
      await entering;
      // Prime the policy with the main seam's actual written key, digest and slot.
      idle.predictionSlot({ ...writes[0]!, shotId: original.id, kind: 'predicted-write', anchorShotId: anchor });
      expect(idle.command(target, { kind: 'status' })).toMatchObject({ prediction: { pendingSlots: 1, unusedSlots: 0 } });
      const webm = create(crossCache, undefined, event => { webmEvents.push(event); idle.predictionSlot(event); });
      await webm.deliver('webm-slot-overwrite', initial);
      const overwritten = webmEvents.find(event => event.slot === writes[0]!.slot && event.kind === 'slot-write');
      expect(overwritten).toBeDefined();
      expect(overwritten!.key).not.toBe(writes[0]!.key);
      expect(webmEvents.every(event => event.kind === 'slot-write')).toBe(true);
      expect(idle.command(target, { kind: 'status' })).toMatchObject({ prediction: {
        pendingSlots: 0, hitSlots: 0, unusedSlots: 1, unusedFrames: writes[0]!.frames,
      } });
    } finally { idle.stop(); release?.(); vi.unstubAllEnvs(); }
  } finally { await rm(root, { recursive: true, force: true }); }
}, 120_000);

it('publishes the real parallel transparent WebM drawing total without inventing per-shot measurements', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-parallel-alpha-counts-'));
  try {
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? (onWindows
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
    const ffmpegPath = path.isAbsolute(executable) ? executable : (await run('which', [executable], { timeout: 5000 })).stdout.trim();
    const ffprobePath = process.env.PANDA_STAGE_FFPROBE_PATH ?? (onWindows
      ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe');
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const fs = new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    });
    const base = buildProject();
    const project = ProjectSchema.parse({ ...base, shots: [0, 1].map(index => ({
      ...base.shots[0]!, id: randomUUID(), name: '镜头' + index, durationMs: 1500,
      layers: [], backgroundLayerId: null, dialogues: [], timelineEvents: [], audioClips: [],
    })) });
    const width = 16, height = 16, fps = 24, frameCount = 72;
    const settings = configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION,
      width, height, fps, audio: false, transparent: true }, 'webm');
    const acceptedFrames: number[] = [];
    const renderer: FrameRenderer = {
      loadProbe: async () => { throw Error('formal only'); },
      loadFormal: async request => ({ jobId: request.jobId, acknowledged: true }),
      renderFrame: async () => { throw Error('parallel route did not run'); },
      // Same PNG-worker response contract: only a total drawing count and
      // transported deduplicated PNGs, not per-shot drawing telemetry.
      encodeDirectPngBatch: async request => {
        const pngs = request.frames.map(frame => {
          acceptedFrames.push(frame.frameIndex);
          const data = Uint8Array.from({ length: width * height * 4 }, (_, i) =>
            [frame.frameIndex, 80, 120, i < width * 4 ? 0 : 255][i % 4]!);
          return encodeRgbaPng({ width, height, data });
        });
        return { requestId: randomUUID(), jobId: request.jobId, ok: true, workerCount: 1,
          paintedFrames: pngs.length, paintMs: 1, encodeMs: 1,
          frameIndices: request.frames.map(frame => frame.frameIndex),
          frameUniqueMap: pngs.map((_, index) => index),
          uniquePngs: Uint8Array.from(Buffer.concat(pngs)), uniquePngSizes: pngs.map(png => png.byteLength) };
      },
      cancelJob: () => true,
    };
    const service = new ExportService(renderer, fs, adapter);
    const outputPath = path.join(root, 'parallel.webm');
    const input = { media: [], candidate: {
      project, projectId: project.id, projectRoot: root, openInstanceId: 1, revision: 0, dirtyAtCapture: false,
      cameraMode: 'static', mediaManifest: [], outputIntent: { targetPath: outputPath,
        fileName: path.basename(outputPath), selectionId: randomUUID(), overwriteApproved: false },
      renderSettings: settings,
    } } as unknown as FrozenExportInput;
    const job = service.startFormalExport(input, async () => {});
    const result = await job.completion;
    expect(result.probe).toMatchObject({ codecName: 'vp9', frameCount, hasAudio: false });
    expect(service.getJob(job.jobId)?.diagnostics?.join('；')).toContain('透明 WebM 并行 GOP 编码');
    expect(acceptedFrames).toEqual(Array.from({ length: frameCount }, (_, i) => i));
    expect(result.exportStats).toMatchObject({ renderedFrames: frameCount, encoderInputFrames: frameCount });
    expect(result.exportStats).not.toHaveProperty('renderedByShot');
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);
