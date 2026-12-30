import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { AudioClipService, LayerMotionService, ProjectSchema } from '../../src/domain';
import { editShotApproval } from '../../src/domain/services/ShotFinalService';
import { IdleRenderService } from '../../src/main/services/IdleRenderService';
import { ExportService, type FrameRenderer, type IdlePredictionEvent } from '../../src/main/services/ExportService';
import * as encoder from '../../src/main/services/export-encoder-write';
import { EncodedExportCheckpoint } from '../../src/main/services/export-encoded-checkpoint';
import { readSegmentSlots } from '../../src/main/services/export-cache-budget';
import { prepareRepeatFrame } from '../../src/main/services/export-repeat-frame';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { decodeRgbaPng, encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { ExportJobUpdateSchema, type ExportJobUpdate, type ExportLoadFormalRequest } from '../../src/shared/export-types';
import { ExportResourceResponseSchema } from '../../src/shared/export-resources';
import { deliveryPicture } from '../../src/shared/export-delivery';
import { buildProject, IDS } from '../unit/domain/testProject';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';

const run = promisify(execFile);
const onWindows = process.platform === 'win32';

it.each([undefined, 6500, 'tail'] as const)('joins independent GOPs, reuses valid pictures and safely recovers (target kbps: %s)', async (target) => {
  const videoBitrateKbps = target === 'tail' ? undefined : target;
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
    const probeVideo = vi.spyOn(adapter, 'probeVideo');
    const mediaRoot = path.join(root, 'owned-cache');
    const fs = new FileSystemService(path.join(root, 'work'), {
      inspectWindowsVolume: async () => ({ driveType: 'Fixed', fileSystem: 'NTFS' }),
    });
    const saved = buildProject();
    const { shots: [original] } = saved;
    const audioId = randomUUID();
    // Exact 1009 ms WAV. Converting the probe's 1.009 seconds back to
    // milliseconds in floating point falls just short of the final sample.
    const toneMs = target === 6500 ? 1009 : 200;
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
      durationMs: toneMs, metadata: { status: 'ready', warnings: [] },
    }] });
    const project = new AudioClipService().create(common, { shotId: shots[1]!.id, assetId: audioId, role: 'sfx', startMs: 70 });
    // A shot rename is metadata. Move a visible layer to exercise a real
    // mid-shot change, even when a complete prior delivery is available.
    const edited = structuredClone(project);
    const changedX = edited.shots[1]!.layers[1]!.x + 10;
    edited.shots[1]!.layers[1]!.x = changedX;
    const audioPath = path.join(root, 'tone.wav');
    await run(ffmpegPath, ['-v', 'error', '-y', '-f', 'lavfi', '-i',
      `sine=frequency=520:sample_rate=48000:duration=${toneMs / 1000}`,
      ...(target === 6500 ? ['-fflags', '+bitexact'] : []), audioPath], { timeout: 5000 });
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
    const prepareJob = vi.fn(async () => {});
    const renderer: FrameRenderer = {
      prepareJob,
      loadProbe: async () => { throw new Error('Expected formal renderer.'); },
      loadFormal: async request => { loaded = request; return { jobId: request.jobId, acknowledged: true }; },
      renderFrame: async request => {
        captures.push(request.frameIndex);
        const shot = loaded.project.shots.find(shot => shot.id === request.shotId);
        const changedTexture = shot?.id === shots[1]!.id && loaded.media.some(item => item.assetId === exclusiveId &&
          !Buffer.from(item.bytes).equals(Buffer.from(keyImage)));
        return { ...request, width, height, pngBytes: pixelFrame(target === 'tail' ? shots.findIndex(row => row.id === shot?.id) * 48 : request.frameIndex,
          Boolean((shot?.id === shots[1]!.id && shot.layers[1]!.x === changedX && !changedTexture) ||
          (shot?.id === shots[2]!.id && (shot.layers[1]!.x !== shots[2]!.layers[1]!.x || shot.dialogues.some(line => !line.subtitleHidden)))) !== Boolean(shot?.camera?.keys.length)) };
      },
      cancelJob: () => true,
    };
    const startSession = () => new ExportService(renderer, fs, adapter, new ExportVisualIntermediate(mediaRoot, 'raster-a'));
    const firstSession = startSession();
    const deliver = async (name: string, doc: typeof project, replaceTexture = false, target: number | undefined = videoBitrateKbps,
      service = startSession()) => {
      const outputPath = path.join(root, name + '.mp4');
      captures = [];
      const frozen = replaceTexture ? media.map(item => item.assetId === exclusiveId
        ? { ...item, bytes: pixelFrame(1, true) } : item) : media;
      const mediaManifest = frozen.map(item => ({ assetId: item.assetId, kind: item.kind, mimeType: item.mimeType,
        sha256: createHash('sha256').update(item.bytes!).digest('hex') }));
      // Workbench audio is a verified reader. Preserve a direct-byte case too.
      const inputs = frozen.map(item => target === 6500 && item.kind === 'audio'
        ? { ...item, bytes: undefined, readBytes: async () => item.bytes!.slice() } : item);
      const result = await service.startFormalExport({ media: inputs, candidate: {
        project: doc, projectId: doc.id, openInstanceId: 1, projectRoot: root, dirtyAtCapture: false,
        cameraMode: 'static', mediaManifest, outputIntent: { targetPath: outputPath, overwriteApproved: false },
        renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height, fps, videoBitrateKbps: target }, 'mp4'),
      } } as unknown as FrozenExportInput, async () => {}).completion;
      return { result, outputPath, captures: [...captures] };
    };
    const initial = await deliver('first', project, false, videoBitrateKbps, firstSession);
    expect(initial.result.deliveryWarnings ?? [], initial.result.diagnostics?.join('；')).toEqual([]);
    expect(initial.result.render).toMatchObject({ encodedSegmentsReused: 0, encodedFramesReused: 0 });
    expect(initial.captures).toHaveLength(108);
    expect(prepareJob).toHaveBeenCalledTimes(1);
    expect(probeVideo).toHaveBeenCalledTimes(1);
    expect(probeVideo.mock.calls[0]?.[3]).toBe(true);
    expect(segmentEncoder).toHaveBeenCalledTimes(3);
    expect(segmentEncoder.mock.calls.map(([request]) => request.videoBitrateKbps)).toEqual(
      Array.from({ length: 3 }, () => videoBitrateKbps),
    );
    expect(probeVideo.mock.calls.at(-1)?.[2]).toBeUndefined();
    if (target === 'tail') {
      const baseline = await deliver('edited-baseline', edited);
      const decoded = async (file: string) =>
        (await run(ffmpegPath, ['-v', 'error', '-i', file, '-map', '0:v:0', '-map', '0:a:0', '-f', 'framemd5', '-'], { timeout: 6000 })).stdout;
      const baselinePixels = await decoded(baseline.outputPath);
      const captioned = ProjectSchema.parse({ ...edited, shots: edited.shots.map((shot, i) => i !== 2 ? shot : {
        ...shot, dialogues: [{ id: randomUUID(), characterId: IDS.character, voiceProfileId: IDS.voiceProfile,
          text: '片尾字幕', startMs: 0, endMs: 500, subtitleStyleId: IDS.subtitle }],
      }) });
      const captionedOutput = await deliver('captioned-tail', captioned);
      const clean = await deliver('clean-tail', deliveryPicture(captioned, { hideSubtitles: true }));
      expect(clean.result.render).toMatchObject({ encodedSegmentsReused: 2, encodedFramesReused: 96 });
      expect(clean.captures.length).toBeGreaterThan(0);
      expect(clean.captures.every(frame => frame >= 96 && frame < 108)).toBe(true);
      const cleanPixels = await decoded(clean.outputPath);
      const cleanBytes = await readFile(clean.outputPath);
      expect(cleanPixels).toEqual(baselinePixels);
      expect(await decoded(captionedOutput.outputPath)).not.toEqual(baselinePixels);
      const newTail = structuredClone(deliveryPicture(captioned, { hideSubtitles: true }));
      newTail.shots[2]!.layers[1]!.x += 40;
      const ending = await deliver('edited-tail', newTail);
      expect(ending.result.render).toMatchObject({ encodedSegmentsReused: 2, encodedFramesReused: 96 });
      expect(ending.captures.length).toBeGreaterThan(0);
      expect(ending.captures.every(frame => frame >= 96 && frame < 108)).toBe(true);
      const outputFrames = async (file: string) => (await run(ffmpegPath, ['-v', 'error', '-i', file, '-map', '0:v:0',
        '-f', 'framemd5', '-'], { timeout: 6000 })).stdout.split(/\r?\n/u).filter(row => row && !row.startsWith('#'));
      // The immutable clean delivery was decoded above with video mapped as
      // stream 0 and audio as stream 1. Reuse its actual video framemd5 rows,
      // not a second decode or a path-keyed cache that could survive overwrite.
      expect(await readFile(clean.outputPath)).toEqual(cleanBytes);
      const old = cleanPixels.split(/\r?\n/u).filter(row => /^0\s*,/u.test(row));
      const changed = await outputFrames(ending.outputPath);
      expect(old).toHaveLength(108);
      expect(changed).toHaveLength(108);
      expect(changed.slice(0, 96)).toEqual(old.slice(0, 96));
      expect(changed.slice(96)).not.toEqual(old.slice(96));
      expect(ending.result.probe).toMatchObject({ frameCount: 108, hasAudio: true });
      return;
    }
    if (target === 6500) {
      // Reuse the freshly encoded GOPs, including the short tail. Make the
      // very same cut with a single concat and four contiguous groups.
      const assemble = async (joinGroups: number) => {
        const directory = await mkdtemp(path.join(root, 'join-'));
        const slots = [0, 1, 2, 0, 2, 1, 1, 2, 0];
        const names = slots.map((_, i) => 'segment-00' + i + '.mp4');
        for (const [i, slot] of slots.entries()) {
          await cp(path.join(mediaRoot, 'segments', String(slot), 'silent.track'), path.join(directory, names[i]!));
        }
        const outputPath = path.join(directory, 'result.mp4');
        await join({ directory, names, outputPath, frameCounts: slots.map(i => i === 2 ? 12 : 48), fps: 24,
          joinGroups }, new AbortController().signal);
        if (joinGroups > 1) await expect(readFile(path.join(directory, 'segments.ffconcat'))).rejects.toMatchObject({ code: 'ENOENT' });
        return readFile(outputPath);
      };
      expect(await assemble(4)).toEqual(await assemble(1));
    }
    probeVideo.mockClear();
    // The current copy still needs its actual byte digest. The previous
    // session result is never owned by the caller or by the disk marker.
    initial.result.probe!.width = 1;
    const stage = vi.spyOn(fs, 'createJobDirectory');
    const writeAudio = vi.spyOn(fs, 'writeFrozenAudio');
    const duplicate = await deliver('same-edition', project, false, videoBitrateKbps, firstSession);
    expect(duplicate.result.exportStats?.route).toBe('edition');
    if (target === 6500) {
      expect(stage).not.toHaveBeenCalled();
      expect(writeAudio).not.toHaveBeenCalled();
    }
    stage.mockRestore();
    expect(duplicate.result.probe).toMatchObject({ width, height, hasAudio: true, frameCount: 108 });
    expect(probeVideo).not.toHaveBeenCalled();
    const changedTool = vi.spyOn(adapter, 'getProbeIdentity').mockResolvedValue('other-binary');
    try {
      const rechecked = await deliver('rechecked', project, false, videoBitrateKbps, firstSession);
      expect(rechecked.result.exportStats?.route).toBe('edition');
      expect(probeVideo).toHaveBeenCalledTimes(1);
      expect(probeVideo.mock.calls[0]?.[2]).toBeUndefined();
    } finally { changedTool.mockRestore(); }
    probeVideo.mockClear();
    const sameSession = videoBitrateKbps !== undefined;
    const revised = await deliver('revised', edited, false, videoBitrateKbps, sameSession ? firstSession : startSession());
    if (target === 6500) {
      expect(revised.result.exportStats?.soundtrack).toBe('reused');
      expect(writeAudio).not.toHaveBeenCalled();
    }
    writeAudio.mockRestore();
    // A complete packet walk plus the changed closed interval replaces only
    // the second full decode. The decoded pixels are still checked below.
    expect(probeVideo.mock.calls.at(-1)?.[2]).toBe(sameSession ? 108 : undefined);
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
    const audioRows = (pixels: string) => pixels.split(/\r?\n/u).filter(row => /^1\s*,/u.test(row));
    expect(audioRows(firstPixels).length).toBeGreaterThan(0);
    expect(audioRows(revisedPixels)).toEqual(audioRows(firstPixels));
    if (sameSession) {
      // Switching A → B → A must preserve the checked bytes without a
      // second mix, segment join, or a read from the user's old output.
      await writeFile(initial.outputPath, 'user replaced this file');
      const returned = await deliver('back-to-first', project, false, videoBitrateKbps, firstSession);
      expect(returned.result.exportStats).toMatchObject({
        route: 'edition', renderedFrames: 0, avMux: 'unchanged-edition',
      });
      expect(await readFile(returned.outputPath)).toEqual(await readFile(duplicate.outputPath));
    }
    // Partial retry accepts intact first and replaced segment but redraws a
    // damaged 12-frame tail, preserving the exact decoded audio and video.
    const corrupt = path.join(mediaRoot, 'segments', '2', 'silent.track');
    const invalid = await readFile(corrupt);
    invalid[invalid.length >> 1] = invalid[invalid.length >> 1]! ^ 0xff;
    await writeFile(corrupt, invalid);
    const reopened = startSession();
    // If the probe changes during a decode, even the new tool must check
    // the next restore itself before we can reuse its result.
    const changing = vi.spyOn(adapter, 'getProbeIdentity').mockResolvedValueOnce('before-update');
    try {
      const unstable = await deliver('probe-updated', edited, false, videoBitrateKbps, reopened);
      expect(unstable.result.exportStats?.route).toBe('edition');
    } finally { changing.mockRestore(); }
    probeVideo.mockClear();
    const intact = await deliver('intact-edition', edited, false, videoBitrateKbps, reopened);
    expect(intact.result.exportStats).toMatchObject({ route: 'edition', renderedFrames: 0, encodedReuseFrames: 108 });
    expect(await decoded(intact.outputPath)).toEqual(revisedPixels);
    // A disk marker cannot vouch for a decode across a restart. Only the
    // stable decode of this published edition can serve the next copy.
    expect(probeVideo.mock.calls.map(args => args[2])).toEqual([undefined]);
    probeVideo.mockClear();
    intact.result.probe!.width = 1;
    const again = await deliver('reopened-again', edited, false, videoBitrateKbps, reopened);
    expect(again.result.exportStats?.route).toBe('edition');
    expect(again.result.probe).toMatchObject({ width, height, frameCount: 108, hasAudio: true });
    expect(probeVideo).not.toHaveBeenCalled();
    expect(await readFile(again.outputPath)).toEqual(await readFile(intact.outputPath));
    // Even a matching disk marker for a replacement cannot certify its bytes.
    const broken = Buffer.from('invalid mixed copy');
    const marker = path.join(mediaRoot, 'edition', 'silent.json');
    await writeFile(path.join(mediaRoot, 'edition', 'silent.track'), broken);
    await writeFile(marker, JSON.stringify({ ...JSON.parse(await readFile(marker, 'utf8')),
      size: broken.length, digest: createHash('sha256').update(broken).digest('hex') }));
    const repaired = await deliver('repaired', edited, false, videoBitrateKbps, firstSession);
    expect(repaired.result.exportStats?.fallbacks).toContain('edition-verification');
    expect(repaired.captures).toEqual(Array.from({ length: 12 }, (_, index) => index + 96));
    expect(repaired.result.render).toMatchObject({ encodedSegmentsReused: 2, encodedFramesReused: 96 });
    expect(await decoded(repaired.outputPath)).toEqual(revisedPixels);

    // The middle Shot's exclusive frozen image changes without editing the
    // original Project snapshot. Outer plain bitmap scopes remain provably valid.
    // Replacing one picture keeps the previous mix eligible. If its attach
    // fails, stage the original PCM exactly once and render the same sound.
    const retryWrites = vi.spyOn(fs, 'writeFrozenAudio');
    let writesAtAttach: number | undefined;
    const attach = target === 6500 ? vi.spyOn(adapter, 'attachVerifiedSoundtrack').mockImplementationOnce(async () => {
      writesAtAttach = retryWrites.mock.calls.length;
      throw new Error('Cannot attach restored soundtrack');
    }) : undefined;
    const relinked = await deliver('relinked-mid-shot', edited, true);
    if (attach) {
      expect(relinked.result.exportStats?.fallbacks).toContain('soundtrack');
      expect(writesAtAttach).toBe(0);
      expect(retryWrites).toHaveBeenCalledTimes(1);
      attach.mockRestore();
    }
    retryWrites.mockRestore();
    expect(relinked.result.render).toMatchObject({ encodedSegmentsReused: 2, encodedFramesReused: 60 });
    expect(relinked.captures).toEqual(Array.from({ length: 48 }, (_, index) => index + 48));
    expect(await decoded(relinked.outputPath)).toEqual(firstPixels);

    prepareJob.mockClear();
    const undo = await deliver('undo-relink', edited, false, videoBitrateKbps, firstSession);
    expect(prepareJob).not.toHaveBeenCalled();
    expect(undo.captures).toEqual([]);
    expect(await decoded(undo.outputPath)).toEqual(revisedPixels);

    rejectedJoin = true;
    const moved = structuredClone(edited);
    moved.shots[1]!.layers[1]!.x += 20;
    const fallback = await deliver('safe-fallback', moved, false, videoBitrateKbps, firstSession);
    expect(prepareJob).toHaveBeenCalledTimes(1);
    expect(fallback.result.render).not.toHaveProperty('encodedSegmentsReused');
    expect(fallback.result.exportStats).toMatchObject({ fallbacks: ['segments'], discardedCaptures: 48,
      encodedReuseFrames: 0, encoderInputFrames: 108 });
    expect(fallback.result.deliveryWarnings?.join(' ')).toContain('按原方式导出');
    expect(fallback.result.diagnostics).toContain('独立 MP4：片段拼接失败。');
    expect(fallback.result.probe).toMatchObject({ hasAudio: true, frameCount: 108, fps });
    rejectedJoin = false;
    if (videoBitrateKbps !== undefined) {
      const otherRate = await deliver('different-bitrate', edited, false, 5000, firstSession);
      expect(otherRate.result.render).toMatchObject({ encodedSegmentsReused: 0, encodedFramesReused: 0 });
      expect(otherRate.captures).toHaveLength(108);
      expect(segmentEncoder.mock.calls.slice(-3).map(([request]) => request.videoBitrateKbps)).toEqual([5000, 5000, 5000]);
      expect(otherRate.result.exportStats?.segmentEvidence?.segments).toHaveLength(3);
      for (const row of otherRate.result.exportStats!.segmentEvidence!.segments) expect(row.history).toMatchObject({
        previousTargetVideoBitrateKbps: 6500, differences: expect.arrayContaining(['output-specification']),
      });
      const camera = ProjectSchema.parse({ ...edited, shots: edited.shots.map((shot, i) => i === 1 ? {
        ...shot, camera: { mode: 'manual', keys: [{ timeMs: 0, centerX: 500, centerY: 250, zoom: 1.3,
          rotationDeg: 0, interpolationToNext: 'linear' }] },
      } : shot) });
      const changedCamera = await deliver('different-camera', camera, false, 5000, firstSession);
      expect(changedCamera.captures).toEqual(Array.from({ length: 48 }, (_, i) => i + 48));
      expect(changedCamera.result.exportStats?.segmentEvidence?.segments.filter(row => row.outcome === 'encoded')).toMatchObject([
        { comparisonBasis: { shotId: shots[1]!.id }, history: { differences: expect.arrayContaining(['camera-declaration']) } },
      ]);
      expect(await decoded(changedCamera.outputPath)).not.toEqual(await decoded(otherRate.outputPath));

      const tooLong = structuredClone(project);
      tooLong.shots[1]!.audioClips[0]!.endMs += 1;
      await expect(deliver('audio-past-end', tooLong)).rejects.toThrow('exceeds the frozen source duration');

    }

  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 70_000);

it.each(['value-only', 'moved-cut', 'held-pose', 'retime-with-audio', 'idle-reopen-with-audio', 'idle-reopen-damaged', 'idle-reopen-twice', 'idle-rgb-fallback', 'idle-retain-route-flip', 'idle-prediction', 'idle-prediction-fallback'] as const)(
  'keeps fractional cuts and reuses unaffected RGBA segments around an interpolated character key (%s)', async mode => {
  const held = mode === 'held-pose';
  const retime = !held && mode !== 'value-only' && mode !== 'moved-cut';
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
    const firstImage = { ...base.assets[0]!, id: randomUUID(), relativePath: 'assets/opening.png' };
    const firstFrames = 25;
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
        assets: [...base.assets, firstImage, ...(retime ? [{ id: audioAssetId, kind: 'audio', name: '固定落脚声',
          relativePath: 'assets/tail.wav', mimeType: 'audio/wav', durationMs: 200, sha256: audioHash }] : [])],
        shots: [{ ...first, layers: movingMarker(held ? 958 : 1000).map(layer => layer.id === first.backgroundLayerId
          ? { ...layer, source: { kind: 'asset', assetId: firstImage.id } } : layer) }, {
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
          // The uninterrupted, retimed and resumed routes must all paint
          // a distinct tail. Give its moving marker an actual scene-space
          // origin instead of depending on the global output-slot number.
          layers: movingMarker(458).map(layer => layer.zIndex === 1 ? { ...layer, y: layer.y + 150 } : layer) }] : [])] });
      if (retime) {
        const images = Object.fromEntries(project.assets.filter(asset => asset.kind === 'image').map(asset => [asset.id, asset.id]));
        const candidate = { project, cameraMode: 'static' as const };
        const middleStart = prepareRepeatFrame(candidate, project.shots[1]!, images)?.(0);
        const tailStart = prepareRepeatFrame(candidate, project.shots[2]!, images)?.(0);
        // Prove the fixture's intended distinct tail is represented in
        // formal draw instructions, not an accidental cache eviction.
        expect(middleStart).toBeDefined();
        expect(tailStart).toBeDefined();
        expect(tailStart).not.toBe(middleStart);
      }
      // At 24 fps these are native author frames 98 and 101; the only
      // edited key is the return pose. The same audio clip remains absolute.
      return retime && value ? new LayerMotionService().retimeKey(project, {
        shotId: secondId, layerId: character.id, fromTimeMs: 4083, toTimeMs: 4208,
      }) : project;
    };
    const width = 16, height = 16, fps = 24;
    const png = encodeRgbaPng({ width, height, data: new Uint8Array(width * height * 4) });
    const media = [
      ...[...base.assets, firstImage].map(asset => ({ assetId: asset.id, kind: 'image' as const, mimeType: 'image/png' as const, bytes: png })),
      ...(audioBytes ? [{ assetId: audioAssetId, kind: 'audio' as const, mimeType: 'audio/wav' as const, bytes: audioBytes }] : []),
    ];
    const fixture = (name: string, value: number, cache: string, options?: { abort?: AbortController; interrupt?: () => void; route?: () => string; abortBefore?: string; rgb24?: true; relinkOpening?: true; instance?: number; prediction?: (event: IdlePredictionEvent) => void }) => {
      const alternate = options?.relinkOpening ? encodeRgbaPng({ width, height, data: new Uint8Array(width * height * 4).fill(180) }) : undefined;
      const frozen = alternate ? media.map(asset => asset.assetId === firstImage.id ? { ...asset, bytes: alternate } : asset) : media;
      const mediaManifest = frozen.map(({ bytes, ...entry }) =>
        ({ ...entry, sha256: createHash('sha256').update(bytes).digest('hex') }));
      const ordinary = make(value);
      const source = mode.startsWith('idle-prediction') ? [ordinary.shots[0]!.id, tailId].reduce((project, id) => editShotApproval(project, id, 'finalize'), ordinary) : ordinary;
      const project = alternate ? ProjectSchema.parse({ ...source, assets: source.assets.map(asset => asset.id === firstImage.id
        ? { ...asset, sha256: mediaManifest.find(row => row.assetId === firstImage.id)!.sha256 } : asset) }) : source;
      const captures: number[] = [];
      let openingColour = 0;
      const renderer: FrameRenderer = {
        get visualCacheIdentity() { return options?.route?.(); },
        supportsRawRgba: true,
        supportsRgb24: options?.rgb24 ?? (mode === 'moved-cut' && name !== 'fresh'),
        loadProbe: async () => { throw new Error('Expected formal renderer.'); },
        loadFormal: async request => {
          const opening = request.media.find(asset => asset.assetId === firstImage.id);
          if (!opening) throw new Error('Expected the authorized opening image.');
          openingColour = decodeRgbaPng(opening.bytes).data[0]!;
          return { jobId: request.jobId, acknowledged: true };
        },
        renderFrame: async request => {
          if ((options?.abort || options?.interrupt) && request.shotId === (options.abortBefore ?? secondId)) {
            options.abort?.abort();
            options.interrupt?.();
            throw options.abort?.signal.reason ?? Error('Interrupted by foreground activity');
          }
          captures.push(request.frameIndex);
          const shot = project.shots.find(item => item.id === request.shotId)!;
          const pose = evaluateExportShotAtTime(project, shot, request.shotLocalTimeMs!);
          const x = pose.layers.find(layer => layer.id === character.id)!.x;
          // Encode the actual evaluated moving marker for retime/reopen cases.
          // A cached formally equal pose must also yield equal fixture pixels.
          const markerGreen = retime ? Math.round(pose.layers.find(layer => layer.id === IDS.layerAsset)!.y - 600)
            : mode === 'moved-cut' ? request.shotLocalTimeMs! % 256 : held && request.frameIndex === 24 ? 23 : request.frameIndex;
          const color = [Math.round(x) % 256, markerGreen, shot.id === first.id ? openingColour : 127, 255];
          const pixels = (channels: number) => Uint8Array.from({ length: width * height * channels }, (_, i) => color[i % channels]!);
          const frame = { ...request, rgbaAttemptId: request.rgbaAttemptId!, width, height };
          return request.readCanvas === 'rgb24' ? { ...frame, rgbBytes: pixels(3) } : { ...frame, rgbaBytes: pixels(4) };
        },
        cancelJob: () => true,
      };
      const secondary = { ...renderer, releaseJob: vi.fn(), renderFrame: vi.fn(renderer.renderFrame) };
      const third = { ...renderer, releaseJob: vi.fn(), renderFrame: vi.fn(renderer.renderFrame) };
      const service = new ExportService(renderer, fs, adapter, new ExportVisualIntermediate(path.join(root, cache), 'gpu'),
        undefined, undefined, held ? (_, slot) => slot === 1 ? secondary : third
          : mode === 'value-only' || (mode === 'moved-cut' && name !== 'fresh') ? () => secondary : undefined, options?.prediction);
      const targetPath = path.join(root, name + '.mp4');
      const input = { media: frozen, candidate: {
        project, projectId: project.id, openInstanceId: options?.instance ?? 1, projectRoot: root, revision: 0, dirtyAtCapture: false,
        cameraMode: 'static', mediaManifest, outputIntent: { targetPath, overwriteApproved: false },
        renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height, fps,
          audio: retime, quality: 'high', videoBitrateKbps: 6500 }, 'mp4'),
      } } as unknown as FrozenExportInput;
      return { captures, input, project, service, targetPath, renderer, secondary, third };
    };
    const warmUp = async (prepared: ReturnType<typeof fixture>, reused: number, signal = new AbortController().signal) => {
      const { input, service, targetPath } = prepared;
      const events = vi.fn();
      const unsubscribe = service.subscribe(events);
      const progress = vi.fn();
      try {
        const warm = await service.renderIdle({ ...input, candidate: { ...input.candidate, dirtyAtCapture: true } }, signal, progress);
        expect(warm).toMatchObject({ status: 'ready', totalFrames, encodedReuseFrames: reused,
          encoderInputFrames: totalFrames - reused, renderedFrames: totalFrames - reused });
        expect(progress).toHaveBeenCalledWith(totalFrames, totalFrames);
        return warm;
      } finally {
        unsubscribe();
        expect(events).not.toHaveBeenCalled();
        expect(service.getActiveJobId()).toBeNull();
        await expect(readFile(targetPath)).rejects.toMatchObject({ code: 'ENOENT' });
      }
    };
    const deliver = async (name: string, value: number, cache: string, idle?: { reuse: number }) => {
      const prepared = fixture(name, value, cache);
      const { captures, input, project, service, targetPath } = prepared;
      if (idle) {
        await warmUp(prepared, idle.reuse);
        expect(captures).toEqual(Array.from({ length: totalFrames - idle.reuse }, (_, index) => index + idle.reuse));
        captures.length = 0;
      }
      const estimate = await service.estimateReuse(input.candidate);
      expect(captures).toEqual([]);
      const hold = mode === 'retime-with-audio' && name === 'cold';
      const write = encoder.writeEncoderFrame;
      let duringWrite: number[] = [];
      const blocked = hold ? vi.spyOn(encoder, 'writeEncoderFrame').mockImplementationOnce(async (...args) => {
        await new Promise<void>(resolve => setImmediate(resolve));
        duringWrite = captures.slice();
        return write(...args);
      }) : undefined;
      const result = await service.startFormalExport(input, async () => {}).completion.finally(() => blocked?.mockRestore());
      if (hold) {
        expect(duringWrite).toEqual([0, 1]);
        expect(result.render.peakPendingWrites).toBe(1);
      }
      if (mode === 'value-only' && captures.length > 24) {
        expect(prepared.secondary.renderFrame).toHaveBeenCalled();
        expect(prepared.secondary.renderFrame.mock.calls.every(([r]) => r.readCanvas)).toBe(true);
        expect(prepared.secondary.releaseJob).toHaveBeenCalledTimes(1);
      }
      const decoded = (await run(ffmpegPath, ['-v', 'error', '-i', targetPath, '-map', '0:v:0', '-f', 'framemd5', '-'])).stdout;
      const audio = retime ? (await run(ffmpegPath, ['-v', 'error', '-i', targetPath, '-map', '0:a:0', '-f', 'framemd5', '-'])).stdout : undefined;
      return { captures, result, decoded, estimate, audio, project };
    };
    vi.stubEnv('PANDA_STAGE_EXPORT_H264_ENCODER', '');
    if (mode === 'moved-cut') {
      const initial = fixture('original', 0, 'cuts');
      const cut = async (name: string, startMs: number, service = initial.service) => {
        const { input, targetPath } = fixture(name, 0, name);
        const result = await service.startFormalExport({ ...input, candidate: { ...input.candidate,
          scope: { kind: 'range', startMs, endMs: startMs + 5000 },
        } }, async () => {}).completion;
        return { stats: result.exportStats!, bytes: await readFile(targetPath) };
      };
      await cut('first-cut', 0);
      const startup: string[] = [];
      initial.renderer.prepareJob = async () => {
        startup.push('primary');
        await Promise.resolve();
        startup.push('ready');
      };
      initial.secondary.prepareJob = async () => { startup.push('helper'); };
      const shifted = await cut('moved', 42);
      expect(startup).toEqual(['primary', 'helper', 'ready']);
      startup.length = 0;
      const unchanged = await cut('same', 42);
      expect(unchanged.bytes.equals(shifted.bytes)).toBe(true);
      expect(startup).toEqual([]);
      const fresh = await cut('reference', 42, fixture('fresh', 0, 'empty').service);
      expect(shifted.bytes.equals(fresh.bytes)).toBe(true);
      expect(shifted.stats.visualReuseFrames).toBeGreaterThan(0);
      expect(shifted.stats.renderedFrames).toBeLessThan(fresh.stats.renderedFrames);
      expect(shifted.stats.encoderInputFrames).toBe(120);
      expect(shifted.stats.encoderInputBytes).toBe(120 * width * height * 3);
      expect(fresh.stats.encoderInputBytes).toBe(120 * width * height * 4);
      return;
    }
    if (held) {
      // The last two opening frames share a pose. No window should draw it
      // twice or retire just because the ordered writer reused the first.
      vi.stubEnv('PANDA_STAGE_EXPORT_FRAME_WORKERS', '3');
      const { service, input, captures, secondary, third } = fixture('held', 0, 'reuse');
      const result = await service.startFormalExport(input, async () => {}).completion;
      expect(result.exportStats).toMatchObject({ visualReuseFrames: 1, encoderInputFrames: totalFrames });
      expect(captures).not.toContain(24);
      for (const helper of [secondary, third]) {
        expect(helper.renderFrame.mock.calls.some(([r]) => r.frameIndex > 60)).toBe(true);
      }
      return;
    }
    if (mode === 'idle-rgb-fallback') {
      const prepared = fixture('short-rgb', 0, 'fallback-cache', { rgb24: true });
      const capture = vi.spyOn(prepared.renderer, 'renderFrame').mockImplementationOnce(async request => ({
        ...request, rgbaAttemptId: request.rgbaAttemptId!, width, height, rgbBytes: new Uint8Array(3),
      }));
      await warmUp(prepared, 0);
      expect(capture.mock.calls[0]![0].readCanvas).toBe('rgb24');
      const retry = capture.mock.calls[1]![0];
      expect(retry).toMatchObject({ frameIndex: 0, rgbaAttemptId: expect.any(String) });
      expect(retry.readCanvas).toBeUndefined();
      const recovered = await deliver('recovered', 0, 'fallback-cache');
      expect(recovered.captures).toEqual([]);
      vi.stubEnv('PANDA_STAGE_EXPORT_INDEPENDENT_MP4', '0');
      const cold = await deliver('cold', 0, 'cold-cache');
      expect(recovered.decoded).toEqual(cold.decoded);
      expect(recovered.audio).toEqual(cold.audio);
      return;
    }
    if (mode === 'idle-retain-route-flip') {
      let route = 'original-raster';
      const prepared = fixture('route-flip-private', 0, 'route-flip-cache', { route: () => route });
      const nativeRetain = EncodedExportCheckpoint.prototype.retain;
      let flipped = false;
      const hook = vi.spyOn(EncodedExportCheckpoint.prototype, 'retain').mockImplementationOnce(async function (this: EncodedExportCheckpoint, ...args) {
        const retained = await nativeRetain.apply(this, args);
        expect(retained).toBe(true);
        route = 'changed-raster';
        flipped = true;
        return retained;
      });
      const reports = vi.fn<import('../../src/main/services/ExportService').IdleProgress>();
      try {
        // The first slot marker truly commits, but the renderer identity
        // changes before its awaited retain can publish status.
        await prepared.service.renderIdle({ ...prepared.input, candidate: { ...prepared.input.candidate, dirtyAtCapture: true } },
          new AbortController().signal, reports);
        expect(flipped).toBe(true);
        expect((await readSegmentSlots(path.join(root, 'route-flip-cache'))).filter(Boolean)).toHaveLength(1);
        expect(reports.mock.calls.some(call => Boolean(call[4]?.length))).toBe(false);
        await expect(readFile(prepared.targetPath)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally { hook.mockRestore(); }
      return;
    }
    if (mode.startsWith('idle-prediction')) {
      const target = { root, projectId: base.id, instanceId: 1, revision: 0 };
      const events: IdlePredictionEvent[] = [];
      let drained = false;
      const prepared = fixture('prediction-private', 0, 'prediction-cache', {
        prediction: event => {
          events.push(event);
          idle.predictionSlot(event);
          if (events.filter(row => row.kind === 'predicted-write').length === 2)
            idle.setForeground(target, true);
        },
      });
      const idle = new IdleRenderService(async (work, signal, progress) => {
        try { return await prepared.service.renderIdle(prepared.input, signal, progress, work.plan.hints, work.predictionLimit); }
        finally { drained = true; }
      }, () => true);
      const status = () => idle.command(target, { kind: 'status' });
      try {
        idle.command(target, { kind: 'schedule', scope: { kind: 'project' }, mode: 'full',
          hints: { followEditor: true, focus: { shotId: secondId, timeMs: 0 } } });
        await vi.waitFor(() => expect(drained).toBe(true), { timeout: 15000 });
        expect(status()).toMatchObject({ phase: 'waiting', interruptions: 1,
          prediction: { limit: 2, hitFrames: 0, unusedFrames: 0, pendingSlots: 2 } });
        expect(events.filter(row => row.kind === 'predicted-write').map(row => row.shotId)).toEqual([tailId, first.id]);
        await expect(readFile(prepared.targetPath)).rejects.toMatchObject({ code: 'ENOENT' });
        // Focus moved to the next shot. Only that pending prediction remains
        // eligible for feedback. Other native slots are still reusable.
        idle.command(target, { kind: 'focus', focus: { shotId: tailId, timeMs: 0 } });
        expect(status()).toMatchObject({ prediction: { unusedFrames: 25, pendingSlots: 1, limit: 1 } });
        const foreground = fixture('prediction-foreground', 0, 'prediction-cache', { prediction: event => idle.predictionSlot(event) });
        const fallback = mode === 'idle-prediction-fallback';
        const join = fallback ? vi.spyOn(adapter, 'joinIndependentMp4Segments').mockRejectedValueOnce(new Error('Reject final segment join')) : undefined;
        const result = await foreground.service.startFormalExport(foreground.input, async () => {}).completion.finally(() => join?.mockRestore());
        if (fallback) {
          expect(result.exportStats?.route).not.toBe('segments');
          expect(status()).toMatchObject({ prediction: { hitSlots: 0, hitFrames: 0, unusedSlots: 1, pendingSlots: 1 } });
          return;
        }
        expect(result.exportStats?.encodedReuseFrames).toBeGreaterThanOrEqual(37);
        expect(status()).toMatchObject({ prediction: { hitSlots: 1, hitFrames: 12, unusedSlots: 1, unusedFrames: 25, pendingSlots: 0, limit: 2 } });
        expect(ExportResourceResponseSchema.parse({ kind: 'idle', data: status() })).toMatchObject({ data: {
          prediction: { hitFrames: 12, unusedFrames: 25 },
        } });
        const cold = await deliver('prediction-cold', 0, 'prediction-cold-cache');
        const warm = (await run(ffmpegPath, ['-v', 'error', '-i', foreground.targetPath, '-map', '0:v:0', '-f', 'framemd5', '-'])).stdout;
        expect(warm).toBe(cold.decoded);
      } finally { idle.stop(); }
      return;
    }
    if (mode === 'idle-reopen-twice') {
      const target = { root, projectId: base.id, instanceId: 1, revision: 0 };
      const attempts: ReturnType<typeof fixture>[] = [];
      let drained = 0;
      const cacheName = 'twice-resumed';
      const cache = path.join(root, cacheName);
      const idle = new IdleRenderService(async (work, signal, progress) => {
        const attempt = attempts.length;
        const prepared = fixture('private-' + attempt, work.revision === 1 ? 90 : 0, cacheName, {
          ...(attempt < 2 && { abortBefore: attempt === 0 ? secondId : tailId,
            interrupt: () => { idle.command(target, { kind: 'pause' }); } }),
        });
        attempts.push(prepared);
        return prepared.service.renderIdle({ ...prepared.input, candidate: { ...prepared.input.candidate, dirtyAtCapture: true } },
          signal, progress).finally(() => { drained++; });
      }, () => true);
      const status = () => idle.command(target, { kind: 'status' });
      const waitForPause = (expected: number) => vi.waitFor(() => {
        expect(drained).toBe(expected);
        expect(status()).toMatchObject({ phase: 'paused', timing: { lastInterruptDrainMs: expect.any(Number) } });
      }, { timeout: 15000 });
      try {
        idle.command(target, { kind: 'schedule', mode: 'full', scope: { kind: 'project' } });
        await waitForPause(1);
        expect(status()).toMatchObject({ interruptions: 1, completedFrames: firstFrames, totalFrames,
          sealedSegmentProgress: { revision: 0, basis: 'last-native-cache-verification', verifiedFrames: firstFrames,
            ranges: [{ shotId: first.id, fromFrame: 0, endFrameExclusive: firstFrames, source: 'retained' }] } });
        expect(ExportResourceResponseSchema.parse({ kind: 'idle', data: status() })).toMatchObject({
          kind: 'idle', data: { sealedSegmentProgress: { verifiedFrames: firstFrames } },
        });
        expect(attempts[0]!.captures).toEqual(Array.from({ length: firstFrames }, (_, i) => i));
        const firstSlots = (await readSegmentSlots(cache)).flatMap((entry, slot) => entry ? [slot] : []);
        expect(firstSlots).toHaveLength(1);
        expect(await adapter.probeVideo(path.join(cache, 'segments', String(firstSlots[0]), 'silent.track')))
          .toMatchObject({ frameCount: firstFrames, hasAudio: false });

        // Revision changes invalidate reported credit; the native matcher
        // must independently recheck the still-valid original opening.
        target.revision = 1;
        idle.changed(root, base.id, target.instanceId, target.revision);
        expect(status()).toMatchObject({ phase: 'paused', completedFrames: 0 });
        expect(status()).not.toHaveProperty('sealedSegmentProgress');
        idle.command(target, { kind: 'resume' });
        await waitForPause(2);
        expect(status()).toMatchObject({ interruptions: 2, completedFrames: 127, totalFrames,
          sealedSegmentProgress: { revision: 1, verifiedFrames: 127, ranges: [
            { shotId: first.id, fromFrame: 0, endFrameExclusive: firstFrames, source: 'restored' },
            expect.objectContaining({ shotId: secondId, source: 'retained' }),
            expect.objectContaining({ shotId: secondId, source: 'retained' }),
            expect.objectContaining({ shotId: secondId, source: 'retained' }),
          ] } });
        expect(attempts[1]!.captures).toEqual(Array.from({ length: 127 - firstFrames }, (_, i) => i + firstFrames));
        const secondSlots = (await readSegmentSlots(cache)).filter(Boolean);
        expect(secondSlots).toHaveLength(4);

        idle.command(target, { kind: 'resume' });
        await vi.waitFor(() => expect(status()).toMatchObject({ phase: 'ready', completedFrames: totalFrames,
          result: { status: 'ready', encodedReuseFrames: 127, renderedFrames: totalFrames - 127 } }), { timeout: 15000 });
        expect(attempts[2]!.captures).toEqual(Array.from({ length: totalFrames - 127 }, (_, i) => i + 127));
        for (const attempt of attempts) await expect(readFile(attempt.targetPath)).rejects.toMatchObject({ code: 'ENOENT' });
        const final = await deliver('after-two-interruptions', 90, cacheName);
        const cold = await deliver('after-two-interruptions-cold', 90, 'cold-twice');
        expect(final.result.exportStats).toMatchObject({ renderedFrames: 0, encodedReuseFrames: totalFrames });
        expect(final.result.probe).toMatchObject({ frameCount: totalFrames, hasAudio: true });
        expect(final.decoded).toEqual(cold.decoded);
        expect(final.audio).toEqual(cold.audio);
      } finally { idle.stop(); }
      return;
    }
    if (mode === 'idle-reopen-damaged') {
      const previous = await deliver('last-delivered', 0, 'old-delivery-cache');
      const previousBytes = await readFile(previous.result.outputPath);
      const abort = new AbortController();
      const interrupted = fixture('interrupted-before-tail', 0, 'damaged-resume', { abort, abortBefore: tailId });
      await expect(warmUp(interrupted, 0, abort.signal)).rejects.toThrow();
      expect(abort.signal.aborted).toBe(true);
      expect(interrupted.captures).toEqual(Array.from({ length: 127 }, (_, index) => index));
      const cache = path.join(root, 'damaged-resume');
      const slots = (await readSegmentSlots(cache)).flatMap((entry, slot) => entry ? [slot] : []);
      expect(slots).toHaveLength(4);
      const firstSlot = path.join(cache, 'segments', String(slots[0]), 'silent.track');
      expect(await adapter.probeVideo(firstSlot)).toMatchObject({ frameCount: firstFrames, hasAudio: false });
      const invalid = await readFile(firstSlot);
      invalid[invalid.length >> 1] = invalid[invalid.length >> 1]! ^ 0xff;
      await writeFile(firstSlot, invalid);

      // New exporter and project instance, only the later action key is
      // edited. The same-size damaged first track still has an index hint;
      // actual recovery must validate its bytes, not claim an estimated hit.
      const reopened = fixture('reopened-after-damage', 90, 'damaged-resume', { instance: 2 });
      expect(await reopened.service.estimateReuse(reopened.input.candidate)).toMatchObject({
        status: 'estimated', encodedReuseFrames: 121, encoderInputFrames: 18,
        ranges: [
          { shotId: secondId, shotName: reopened.project.shots[1]!.name, fromFrame: 121, endFrameExclusive: 127 },
          { shotId: tailId, shotName: reopened.project.shots[2]!.name, fromFrame: 127, endFrameExclusive: 139 },
        ],
      });
      const updates = vi.fn<(update: ExportJobUpdate) => void>();
      const unsubscribe = reopened.service.subscribe(updates);
      const result = await reopened.service.startFormalExport(reopened.input, async () => {}).completion.finally(unsubscribe);
      const actual = [
        { shotId: reopened.project.shots[0]!.id, shotName: reopened.project.shots[0]!.name, fromFrame: 0, endFrameExclusive: 25,
          outcome: 'encoded', reason: 'checkpoint-unavailable' },
        { shotId: secondId, shotName: reopened.project.shots[1]!.name, fromFrame: 25, endFrameExclusive: 121,
          outcome: 'reused', source: 'retained' },
        { shotId: secondId, shotName: reopened.project.shots[1]!.name, fromFrame: 121, endFrameExclusive: 127,
          outcome: 'encoded', reason: 'no-indexed-match' },
        { shotId: tailId, shotName: reopened.project.shots[2]!.name, fromFrame: 127, endFrameExclusive: 139,
          outcome: 'encoded', reason: 'no-indexed-match' },
      ];
      expect(result.exportStats?.segmentRecoveryRanges).toEqual(actual);
      expect(ExportJobUpdateSchema.parse(updates.mock.calls.find(([update]) => update.status === 'completed')![0])
        .segmentRecoveryRanges).toEqual(actual);
      expect(reopened.captures).toEqual([
        ...Array.from({ length: 25 }, (_, i) => i), ...Array.from({ length: 18 }, (_, i) => i + 121),
      ]);
      expect(result.exportStats).toMatchObject({ route: 'segments', encodedReuseFrames: 96, encoderInputFrames: 43,
        segmentRedrawReasons: { 'checkpoint-unavailable': 25, 'no-indexed-match': 18 },
      });
      expect(result.probe).toMatchObject({ frameCount: totalFrames, hasAudio: true });
      const reference = await deliver('damage-cold-reference', 90, 'damage-cold-reference-cache');
      const frameMd5 = async (map: string) => (await run(ffmpegPath,
        ['-v', 'error', '-i', result.outputPath, '-map', map, '-f', 'framemd5', '-'])).stdout;
      expect(await frameMd5('0:v:0')).toEqual(reference.decoded);
      expect(await frameMd5('0:a:0')).toEqual(reference.audio);
      expect(await readFile(previous.result.outputPath)).toEqual(previousBytes);
      return;
    }
    if (mode === 'idle-reopen-with-audio') {
      const abort = new AbortController();
      const interrupted = fixture('interrupted-private', 0, 'resume-cache', { abort, rgb24: true });
      const capture = vi.spyOn(interrupted.renderer, 'renderFrame');
      // The runner owns at most one pending segment frame. At the first
      // capture call for shot 2, the opening GOP has already been sealed.
      await expect(warmUp(interrupted, 0, abort.signal)).rejects.toThrow();
      expect(abort.signal.aborted).toBe(true);
      expect(interrupted.captures).toEqual(Array.from({ length: firstFrames }, (_, index) => index));
      expect(capture.mock.calls[0]![0].readCanvas).toBe('rgb24');
      const cache = path.join(root, 'resume-cache');
      const slots = (await readSegmentSlots(cache)).flatMap((entry, slot) => entry ? [slot] : []);
      expect(slots).toHaveLength(1);
      expect(await adapter.probeVideo(path.join(cache, 'segments', String(slots[0]), 'silent.track')))
        .toMatchObject({ frameCount: firstFrames, hasAudio: false });
      await cp(cache, path.join(root, 'relinked-cache'), { recursive: true });

      // New service, same first-shot input, later authored retime. Only the
      // sealed opening is eligible; remaining edits are rendered from scratch.
      const resumed = await deliver('resumed-delivery', 90, 'resume-cache', { reuse: firstFrames });
      const coldReference = await deliver('cold-reference', 90, 'cold-resume');
      expect(resumed.estimate).toMatchObject({ status: 'estimated', encodedReuseFrames: totalFrames, encoderInputFrames: 0 });
      expect(resumed.captures).toEqual([]);
      expect(resumed.result.probe).toMatchObject({ frameCount: totalFrames, hasAudio: true, audioCodecName: 'aac' });
      expect(resumed.decoded).toEqual(coldReference.decoded);
      expect(resumed.audio).toEqual(coldReference.audio);

      // Same path and asset ID, but changed frozen opening image: the retained
      // old segment in the independent copy cannot count as a hit.
      const relinked = fixture('relinked-private', 90, 'relinked-cache', { relinkOpening: true });
      await warmUp(relinked, 0);
      expect(relinked.captures).toEqual(Array.from({ length: totalFrames }, (_, index) => index));
      return;
    }
    const cold = await deliver('cold', 0, 'reuse');
    expect(cold.estimate).toMatchObject({ status: 'estimated', totalFrames, encoderInputFrames: totalFrames, encodedReuseFrames: 0 });
    expect(cold.result.exportStats, cold.result.diagnostics?.join(' ')).toMatchObject({ route: 'segments', renderedFrames: totalFrames });
    const initialEvidence = cold.result.exportStats?.segmentEvidence;
    expect(initialEvidence).toMatchObject({ targetVideoBitrateKbps: 6500,
      outputAverageVideoBitrateKbps: expect.any(Number), segmentByteLimit: 2097152 });
    const beforeSlots = (await readSegmentSlots(path.join(root, 'reuse'))).filter(Boolean);
    for (const row of initialEvidence!.segments) {
      expect(row.history).toBeUndefined();
      expect(row).toMatchObject({ outcome: 'encoded', estimated: 'no-indexed-match',
        retention: 'retained-written', averageVideoBitrateKbps: expect.any(Number) });
      expect(row.bytes).toBeGreaterThan(0);
      expect(beforeSlots.find(slot => slot?.key === row.cacheIdentity)?.size).toBe(row.bytes);
    }
    const changed = await deliver('changed', 90, 'reuse');
    const changedEvidence = changed.result.exportStats?.segmentEvidence;
    expect(changedEvidence).toMatchObject({ targetVideoBitrateKbps: 6500, outputAverageVideoBitrateKbps: expect.any(Number) });
    expect(changedEvidence!.segments.filter(row => row.outcome === 'encoded')).toMatchObject([
      { fromFrame: 121, endFrameExclusive: 127, estimated: 'no-indexed-match', redrawReason: 'no-indexed-match',
        retention: 'retained-written', averageVideoBitrateKbps: expect.any(Number) },
    ]);
    for (const row of changedEvidence!.segments.filter(row => row.outcome === 'retained')) {
      expect(row).toMatchObject({ estimated: 'retained', retention: 'retained-read' });
      expect(initialEvidence!.segments.find(prior => prior.cacheIdentity === row.cacheIdentity)?.bytes).toBe(row.bytes);
      expect(initialEvidence!.segments.find(prior => prior.cacheIdentity === row.cacheIdentity)?.averageVideoBitrateKbps).toBe(row.averageVideoBitrateKbps);
    }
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
      const warmed = await deliver('after-save', 90, 'idle', { reuse: 0 });
      expect(warmed.estimate).toMatchObject({ status: 'estimated', encoderInputFrames: 0 });
      expect(warmed.captures).toEqual([]);
      expect(warmed.decoded).toEqual(fresh.decoded);
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
