import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { AudioClipService, LayerMotionService, ProjectSchema } from '../../src/domain';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { buildProject } from '../unit/domain/testProject';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';

const run = promisify(execFile);
const onWindows = process.platform === 'win32';

it.each([undefined, 6500])('joins independent GOPs, reuses valid pictures and safely recovers (target kbps: %s)', async (videoBitrateKbps) => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-closed-gop-'));
  vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', '1');
  try {
    const defaultFfmpeg = onWindows ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg';
    const locator = process.env.PANDA_STAGE_FFMPEG_PATH ?? defaultFfmpeg;
    const ffmpegPath = path.isAbsolute(locator) ? locator : (await run('which', [locator], { timeout: 5000 })).stdout.trim();
    const ffprobePath = process.env.PANDA_STAGE_FFPROBE_PATH ?? (onWindows
      ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe');
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath });
    const segmentEncoder = vi.spyOn(adapter, 'encodeIndependentMp4Segment');
    const mediaRoot = path.join(root, 'owned-cache');
    const fs = new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    });
    const saved = buildProject();
    const { shots: [original] } = saved;
    const audioId = randomUUID();
    const exclusiveId = randomUUID();
    const exclusive = saved.assets.find(asset => asset.kind === 'image')!;
    const shots = [2000, 2000, 500].map((durationMs, index) => ({
      ...original!, id: randomUUID(), name: 'Shot ' + index, durationMs,
      layers: original!.layers.filter(layer => layer.source.kind === 'asset').map((layer, layerIndex) =>
        index === 1 && layerIndex === 1 ? { ...layer, source: { kind: 'asset', assetId: exclusiveId } } : layer),
      dialogues: [], audioClips: [], timelineEvents: [],
    }));
    const common = ProjectSchema.parse({ ...saved, shots, assets: [...saved.assets,
      { ...exclusive, id: exclusiveId, name: 'Exclusive mid-shot still', relativePath: 'assets/exclusive.png' }, {
      id: audioId, kind: 'audio', name: 'Tone', relativePath: 'assets/tone.wav', mimeType: 'audio/wav',
      durationMs: 200, metadata: { status: 'ready', warnings: [] },
    }] });
    const project = new AudioClipService().create(common, { shotId: shots[1]!.id, assetId: audioId, role: 'sfx', startMs: 70 });
    // A shot rename is metadata. Move a visible layer to exercise a real
    // mid-shot change, even when a complete prior delivery is available.
    const edited = structuredClone(project);
    const changedX = edited.shots[1]!.layers[1]!.x + 10;
    edited.shots[1]!.layers[1]!.x = changedX;
    const audioPath = path.join(root, 'tone.wav');
    await run(ffmpegPath, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=520:duration=0.2', audioPath], { timeout: 5000 });
    const width = 16, height = 16, fps = 24;
    const pixelFrame = (frameIndex: number, alternate: boolean) => Uint8Array.from(encodeRgbaPng({
      width, height, data: Uint8Array.from({ length: width * height * 4 },
        (_, i) => [(frameIndex * 11 + i + (alternate ? 63 : 0)) % 255, 110, 44, 255][i % 4]!),
    }));
    const keyImage = pixelFrame(0, false);
    const media: FrozenExportInput['media'] = [
      ...shots[0]!.layers.flatMap(layer => layer.source.kind === 'asset' ? [{
        kind: 'image' as const, assetId: layer.source.assetId, mimeType: 'image/png' as const, bytes: keyImage,
      }] : []),
      { kind: 'image', assetId: exclusiveId, mimeType: 'image/png', bytes: keyImage },
      { kind: 'audio', assetId: audioId, mimeType: 'audio/wav', bytes: Uint8Array.from(await readFile(audioPath)) },
    ];
    let captures: number[] = [];
    let loaded: ExportLoadFormalRequest;
    let rejectedJoin = false;
    const join = adapter.joinIndependentMp4Segments.bind(adapter);
    adapter.joinIndependentMp4Segments = async (...args) => {
      if (rejectedJoin) throw new Error('Refused mock join');
      return join(...args);
    };
    const renderer: FrameRenderer = {
      loadProbe: async () => { throw new Error('Expected formal renderer.'); },
      loadFormal: async request => { loaded = request; return { jobId: request.jobId, acknowledged: true }; },
      renderFrame: async request => {
        captures.push(request.frameIndex);
        const shot = loaded.project.shots.find(shot => shot.id === request.shotId);
        const changedTexture = shot?.id === shots[1]!.id && loaded.media.some(item => item.assetId === exclusiveId &&
          !Buffer.from(item.bytes).equals(Buffer.from(keyImage)));
        return { ...request, width, height, pngBytes: pixelFrame(request.frameIndex,
          shot?.id === shots[1]!.id && shot.layers[1]!.x === changedX && !changedTexture) };
      },
      cancelJob: () => true,
    };
    const deliver = async (name: string, doc: typeof project, replaceTexture = false, target = videoBitrateKbps) => {
      const outputPath = path.join(root, name + '.mp4');
      const service = new ExportService(renderer, fs, adapter, new ExportVisualIntermediate(mediaRoot, 'raster-a'));
      captures = [];
      const frozen = replaceTexture ? media.map(item => item.assetId === exclusiveId
        ? { ...item, bytes: pixelFrame(1, true) } : item) : media;
      const mediaManifest = frozen.map(item => ({ assetId: item.assetId, kind: item.kind, mimeType: item.mimeType,
        sha256: createHash('sha256').update(item.bytes!).digest('hex') }));
      const result = await service.startFormalExport({ media: frozen, candidate: {
        project: doc, projectId: doc.id, openInstanceId: 1, projectRoot: root, dirtyAtCapture: false,
        cameraMode: 'static', mediaManifest, outputIntent: { targetPath: outputPath, overwriteApproved: false },
        renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height, fps, videoBitrateKbps: target }, 'mp4'),
      } } as unknown as FrozenExportInput, async () => {}).completion;
      return { result, outputPath, captures: [...captures] };
    };
    const initial = await deliver('first', project);
    expect(initial.result.deliveryWarnings ?? [], initial.result.diagnostics?.join('；')).toEqual([]);
    expect(initial.result.render).toMatchObject({ encodedSegmentsReused: 0, encodedFramesReused: 0 });
    expect(initial.captures).toHaveLength(108);
    expect(segmentEncoder).toHaveBeenCalledTimes(3);
    expect(segmentEncoder.mock.calls.map(([request]) => request.videoBitrateKbps)).toEqual(
      Array.from({ length: 3 }, () => videoBitrateKbps),
    );
    const revised = await deliver('revised', edited);
    expect(revised.result).toMatchObject({ render: { encodedSegmentsReused: 2, encodedFramesReused: 60 },
      probe: { hasAudio: true, frameCount: 108, fps } });
    expect(revised.captures).toEqual(Array.from({ length: 48 }, (_, index) => index + 48));
    expect(revised.result.exportStats).toMatchObject({ route: 'segments', renderedFrames: 48,
      encoderInputFrames: 48, encodedReuseFrames: 60, renderedByShot: { [shots[0]!.id]: 0, [shots[1]!.id]: 48 } });
    const decoded = async (file: string) =>
      (await run(ffmpegPath, ['-v', 'error', '-i', file, '-map', '0:v:0', '-map', '0:a:0', '-f', 'framemd5', '-'],
        { timeout: 6000 })).stdout;
    const revisedPixels = await decoded(revised.outputPath);
    const firstPixels = await decoded(initial.outputPath);
    expect(revisedPixels).not.toEqual(firstPixels);
    // Partial retry accepts intact first and replaced segment but redraws a
    // damaged 12-frame tail, preserving the exact decoded audio and video.
    const corrupt = path.join(mediaRoot, 'segments', '2', 'silent.track');
    const invalid = await readFile(corrupt);
    invalid[invalid.length >> 1] = invalid[invalid.length >> 1]! ^ 0xff;
    await writeFile(corrupt, invalid);
    const intact = await deliver('intact-edition', edited);
    expect(intact.result.exportStats).toMatchObject({ route: 'edition', renderedFrames: 0, encodedReuseFrames: 108 });
    expect(await decoded(intact.outputPath)).toEqual(revisedPixels);
    // Lose the higher-level copy as well to force verified segment recovery.
    await writeFile(path.join(mediaRoot, 'edition', 'silent.track'), 'invalid mixed copy');
    const repaired = await deliver('repaired', edited);
    expect(repaired.captures).toEqual(Array.from({ length: 12 }, (_, index) => index + 96));
    expect(repaired.result.render).toMatchObject({ encodedSegmentsReused: 2, encodedFramesReused: 96 });
    expect(await decoded(repaired.outputPath)).toEqual(revisedPixels);

    // The middle Shot's exclusive frozen image changes without editing the
    // original Project snapshot. Outer plain bitmap scopes remain provably valid.
    const relinked = await deliver('relinked-mid-shot', edited, true);
    expect(relinked.result.render).toMatchObject({ encodedSegmentsReused: 2, encodedFramesReused: 60 });
    expect(relinked.captures).toEqual(Array.from({ length: 48 }, (_, index) => index + 48));
    expect(await decoded(relinked.outputPath)).toEqual(firstPixels);

    const undo = await deliver('undo-relink', edited);
    expect(undo.captures).toEqual([]);
    expect(await decoded(undo.outputPath)).toEqual(revisedPixels);

    rejectedJoin = true;
    const moved = structuredClone(edited);
    moved.shots[1]!.layers[1]!.x += 20;
    const fallback = await deliver('safe-fallback', moved);
    expect(fallback.result.render).not.toHaveProperty('encodedSegmentsReused');
    expect(fallback.result.exportStats).toMatchObject({ fallbacks: ['segments'], discardedCaptures: 48,
      encodedReuseFrames: 0, encoderInputFrames: 108 });
    expect(fallback.result.deliveryWarnings?.join(' ')).toContain('按原方式导出');
    expect(fallback.result.diagnostics).toContain('独立 MP4：片段拼接失败。');
    expect(fallback.result.probe).toMatchObject({ hasAudio: true, frameCount: 108, fps });
    rejectedJoin = false;
    if (videoBitrateKbps !== undefined) {
      const otherRate = await deliver('different-bitrate', edited, false, 5000);
      expect(otherRate.result.render).toMatchObject({ encodedSegmentsReused: 0, encodedFramesReused: 0 });
      expect(otherRate.captures).toHaveLength(108);
      expect(segmentEncoder.mock.calls.slice(-3).map(([request]) => request.videoBitrateKbps)).toEqual([5000, 5000, 5000]);
    }

  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

it.each(['value-only', 'retime-with-audio'] as const)(
  'keeps fractional cuts and reuses unaffected RGBA segments around an interpolated character key (%s)', async mode => {
  const retime = mode === 'retime-with-audio';
  const root = await mkdtemp(path.join(tmpdir(), 'panda-shot-segments-'));
  try {
    const executable = process.env.PANDA_STAGE_FFMPEG_PATH ?? (onWindows
      ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
    const ffmpegPath = path.isAbsolute(executable) ? executable : (await run('which', [executable])).stdout.trim();
    const adapter = new FFmpegAdapter({
      ffmpegPath,
      ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? (onWindows
        ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe'),
    });
    const fs = new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    });
    const base = buildProject();
    const first = { ...base.shots[0]!, durationMs: 1041 };
    const secondId = randomUUID(), tailId = randomUUID();
    const totalFrames = retime ? 139 : 127;
    const audioAssetId = randomUUID(), clipId = randomUUID();
    const audioPath = path.join(root, 'tail.wav');
    if (retime) await run(ffmpegPath, ['-v', 'error', '-n', '-f', 'lavfi', '-i',
      'sine=frequency=615:duration=0.2', '-ac', '2', audioPath], { timeout: 5000 });
    const audioBytes = retime ? Uint8Array.from(await readFile(audioPath)) : undefined;
    const audioHash = audioBytes ? createHash('sha256').update(audioBytes).digest('hex') : undefined;
    const character = first.layers.find(layer => layer.source.kind === 'character')!;
    // The green channel below is a moving frame marker. Represent its motion
    // in the project too, so each frame genuinely needs a different drawing.
    const movingMarker = (lastKeyMs: number) => first.layers.map(layer => layer.zIndex !== 1 ? layer : {
      ...layer, shotMotion: { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetY',
        keys: [0, lastKeyMs].map(timeMs => ({ timeMs, value: timeMs / 40, interpolationToNext: 'linear' })) }] },
    });
    const make = (value: number) => {
      const project = ProjectSchema.parse({ ...base,
        assets: [...base.assets, ...(retime ? [{ id: audioAssetId, kind: 'audio', name: '固定落脚声',
          relativePath: 'assets/tail.wav', mimeType: 'audio/wav', durationMs: 200, sha256: audioHash }] : [])],
        shots: [{ ...first, layers: movingMarker(1000) }, {
          ...first, id: secondId, durationMs: 4250,
          audioClips: retime ? [{ id: clipId, name: '固定落脚声', assetId: audioAssetId, role: 'sfx',
            startMs: 4025, endMs: 4225, offsetMs: 0, volume: 1 }] : first.audioClips,
          layers: movingMarker(4208).map(layer => layer !== character ? layer : {
            ...layer, shotMotion: { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX',
              keys: (retime
                ? [{ timeMs: 0, value: 0 }, { timeMs: 4000, value: 90 }, { timeMs: 4083, value: 0 }]
                : [{ timeMs: 0, value: 0 }, { timeMs: 4000, value: 0 }, { timeMs: 4125, value }])
                .map(key => ({ ...key, interpolationToNext: 'linear' })) }] },
          }),
        }, ...(retime ? [{ ...first, id: tailId, name: '未改的片尾镜头', durationMs: 500,
          layers: movingMarker(458) }] : [])] });
      // At 24 fps these are native author frames 98 and 101; the only
      // edited key is the return pose. The same audio clip remains absolute.
      return retime && value ? new LayerMotionService().retimeKey(project, {
        shotId: secondId, layerId: character.id, fromTimeMs: 4083, toTimeMs: 4208,
      }) : project;
    };
    const width = 16, height = 16, fps = 24;
    const png = encodeRgbaPng({ width, height, data: new Uint8Array(width * height * 4) });
    const media = [
      ...base.assets.map(asset => ({ assetId: asset.id, kind: 'image' as const, mimeType: 'image/png' as const, bytes: png })),
      ...(audioBytes ? [{ assetId: audioAssetId, kind: 'audio' as const, mimeType: 'audio/wav' as const, bytes: audioBytes }] : []),
    ];
    const mediaManifest = media.map(({ bytes, ...entry }) =>
      ({ ...entry, sha256: createHash('sha256').update(bytes).digest('hex') }));
    const deliver = async (name: string, value: number, cache: string, idle = false) => {
      const project = make(value);
      const captures: number[] = [];
      const renderer: FrameRenderer = {
        supportsRawRgba: true,
        loadProbe: async () => { throw new Error('Expected formal renderer.'); },
        loadFormal: async request => ({ jobId: request.jobId, acknowledged: true }),
        renderFrame: async request => {
          captures.push(request.frameIndex);
          const shot = project.shots.find(item => item.id === request.shotId)!;
          const pose = evaluateExportShotAtTime(project, shot, request.shotLocalTimeMs!);
          const x = pose.layers.find(layer => layer.id === character.id)!.x;
          return { ...request, rgbaAttemptId: request.rgbaAttemptId!, width, height,
            rgbaBytes: Uint8Array.from({ length: width * height * 4 }, (_, i) =>
              [Math.round(x) % 256, request.frameIndex, 127, 255][i % 4]!) };
        },
        cancelJob: () => true,
      };
      const service = new ExportService(renderer, fs, adapter, new ExportVisualIntermediate(path.join(root, cache), 'gpu'));
      const targetPath = path.join(root, name + '.mp4');
      const input = { media, candidate: {
        project, projectId: project.id, openInstanceId: 1, projectRoot: root, dirtyAtCapture: false,
        cameraMode: 'static', mediaManifest, outputIntent: { targetPath, overwriteApproved: false },
        renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height, fps,
          audio: retime, quality: 'high', videoBitrateKbps: 6500 }, 'mp4'),
      } } as unknown as FrozenExportInput;
      if (idle) {
        const events = vi.fn();
        const unsubscribe = service.subscribe(events);
        const progress = vi.fn();
        const warm = await service.renderIdle({ ...input, candidate: { ...input.candidate, dirtyAtCapture: true } },
          new AbortController().signal, progress);
        unsubscribe();
        expect(warm).toMatchObject({ totalFrames: 127, encoderInputFrames: 127, renderedFrames: 127 });
        expect(progress).toHaveBeenCalledWith(127, 127);
        expect(events).not.toHaveBeenCalled();
        expect(service.getActiveJobId()).toBeNull();
        await expect(readFile(targetPath)).rejects.toMatchObject({ code: 'ENOENT' });
        captures.length = 0;
      }
      const estimate = await service.estimateReuse(input.candidate);
      expect(captures).toEqual([]);
      const result = await service.startFormalExport(input, async () => {}).completion;
      const decoded = (await run(ffmpegPath, ['-v', 'error', '-i', targetPath, '-map', '0:v:0', '-f', 'framemd5', '-'])).stdout;
      const audio = retime ? (await run(ffmpegPath, ['-v', 'error', '-i', targetPath, '-map', '0:a:0', '-f', 'framemd5', '-'])).stdout : undefined;
      return { captures, result, decoded, estimate, audio, project };
    };
    vi.stubEnv('PANDA_STAGE_EXPORT_H264_ENCODER', '');
    const cold = await deliver('cold', 0, 'reuse');
    expect(cold.estimate).toMatchObject({ status: 'estimated', totalFrames, encoderInputFrames: totalFrames, encodedReuseFrames: 0 });
    expect(cold.result.exportStats, cold.result.diagnostics?.join(' ')).toMatchObject({ route: 'segments', renderedFrames: totalFrames });
    const changed = await deliver('changed', 90, 'reuse');
    expect(changed.estimate).toMatchObject({ status: 'estimated', encoderInputFrames: 6, encodedReuseFrames: totalFrames - 6,
      ranges: [{ shotId: secondId, fromFrame: 121, endFrameExclusive: 127, reason: 'no-indexed-match' }] });
    expect(changed.captures).toEqual([121, 122, 123, 124, 125, 126]);
    expect(changed.result.exportStats).toMatchObject({ renderedByShot: { [first.id]: 0, [secondId]: 6 },
      encodedReuseFrames: totalFrames - 6, encoderInputFrames: 6, fallbacks: [] });
    const fresh = await deliver('fresh', 90, 'fresh');
    expect(fresh.captures).toHaveLength(totalFrames);
    expect(changed.decoded).toEqual(fresh.decoded);
    expect(changed.decoded).not.toEqual(cold.decoded);
    if (retime) {
      const videoRows = (data: string) => data.split('\n').filter(line => /^0,/u.test(line));
      const before = videoRows(cold.decoded), after = videoRows(changed.decoded);
      expect(after).toHaveLength(totalFrames);
      expect(after.slice(0, 121)).toEqual(before.slice(0, 121));
      expect(after.slice(121, 127)).not.toEqual(before.slice(121, 127));
      expect(after.slice(127)).toEqual(before.slice(127));
      expect(changed.result.exportStats?.renderedByShot?.[tailId]).toBe(0);
      const oldShot = cold.project.shots[1]!, retimedShot = changed.project.shots[1]!;
      expect(retimedShot.audioClips).toEqual(oldShot.audioClips);
      expect(retimedShot.layers.find(layer => layer.id === character.id)?.shotMotion?.tracks[0]?.keys.map(key => key.timeMs))
        .toEqual([0, 4000, 4208]);
      expect(changed.result.probe).toMatchObject({ frameCount: totalFrames, hasAudio: true, audioCodecName: 'aac', audioChannels: 2 });
      expect(changed.result.exportStats).toMatchObject({ publishedMs: expect.any(Number), elapsedMs: expect.any(Number) });
      const waveform = (await run(ffmpegPath, ['-v', 'error', '-i', changed.result.outputPath,
        '-map', '0:a:0', '-f', 's16le', '-'], { encoding: 'buffer', maxBuffer: 2 * 1024 * 1024, timeout: 5000 })).stdout;
      expect(waveform.some((byte: number) => byte !== 0)).toBe(true);
      expect(changed.audio).toEqual(cold.audio);
      expect(changed.audio).toEqual(fresh.audio);
    } else {
      const warmed = await deliver('after-save', 90, 'idle', true);
      expect(warmed.estimate).toMatchObject({ status: 'estimated', encoderInputFrames: 0 });
      expect(warmed.captures).toEqual([]);
      expect(warmed.decoded).toEqual(fresh.decoded);
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
