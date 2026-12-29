import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { VideoExtractSource } from '../../domain/models/asset';
import type { Project } from '../../domain/models/project';
import { AudioClipService } from '../../domain/services/AudioClipService';
import { fitImportedLayer, placeLayerWithOptions } from '../../domain/services/LayerPlacementService';
import { safeUtf16Slice } from '../../shared/asset-name';
import type { AssetImportCompletion } from '../services/AssetImportService';
import { declaredMimeTypeForAssetPath, type AssetImportCandidate, type ReferenceMediaRange } from '../../shared/asset-import-api';
import { FLA_FRAME_SEQUENCE_LIMITS } from '../../shared/fla-frame-sequence-api';
import { readVideoPicture } from '../../shared/video-picture';
import { decodeRgbaPng, encodeRgbaPng } from '../services/sprite-sheet-atlas';
import type { VideoAudioImport, VideoFramesImport } from '../../shared/library-image-sequence-api';
import { animatedImageKind, readGifPlayCount, type AnimatedImageKind } from '../services/animated-image-header';
import { videoFrameIntervals } from '../services/fla-native-video-probe';
import { HashService } from '../services/HashService';
import { MediaInspectionService } from '../services/MediaInspectionService';
import { matchesSelectedSource, selectedSourceVersion, splitSelectedSourceVersion, withSelectedSourceDigest } from '../services/selected-source-version';
import { prepareFrameSequence } from './asset-import-image-sequence';
import type { LibraryVideoReader } from './desktop-automation-library';

type Extract = VideoFramesImport | (VideoAudioImport & { mode: 'audio' });
type SingleExtract = Exclude<Extract, { mode?: 'animation' }>;

function extractCompletion(openInstanceId: number, source: VideoExtractSource,
  extract: SingleExtract, hashes: Set<string>): AssetImportCompletion {
  const operationId = randomUUID();
  const { placement } = extract;
  let assetId: string | undefined;
  const hasCommitted = (project: Project) => {
    if (!placement) return project.assets.some(asset => asset.id === assetId);
    const shot = project.shots.find(row => row.id === placement.shotId);
    return (extract.mode === 'audio' ? shot?.audioClips : shot?.layers)?.some(item => item.id === operationId) ?? false;
  };
  return {
    openInstanceId, operationId, imageHashes: hashes, hasCommitted, settleRecoveredSave: hasCommitted,
    videoExtract: { source, assetOnly: !placement },
    apply(project, results) {
      const asset = results[0]?.asset;
      if (!asset?.sha256 || !hashes.has(asset.sha256)) throw Error('无法保存选段素材。');
      assetId = asset.id;
      if (extract.mode === 'audio') {
        if (asset.kind !== 'audio' || !asset.durationMs) throw Error('这段画面内没有可用的声音。');
        if (!extract.placement) return project;
        const { shotId, startTimeMs = 0 } = extract.placement;
        const shot = project.shots.find(row => row.id === shotId);
        if (shot && startTimeMs >= shot.durationMs) throw Error('播放头已在镜头末尾，请往前移。');
        return new AudioClipService({ createId: () => operationId }).create(project, {
          shotId, assetId: asset.id, role: 'sfx', startMs: startTimeMs,
        });
      }
      if (asset.kind !== 'image') throw Error('无法导入选中画面。');
      if (!extract.placement) return project;
      return placeLayerWithOptions(project, extract.placement.shotId, { kind: 'image', assetId: asset.id },
        fitImportedLayer(project, asset, extract.placement), id => {
          if (id !== asset.id) throw Error('画面引用已变化，请重新取图。');
        }, undefined, operationId).project;
    },
  };
}

export async function withVideoFrames<T>(
  video: LibraryVideoReader,
  input: { file: string; expectedSourceVersion?: string; referenceRange?: ReferenceMediaRange;
    extract: Extract; openInstanceId: number },
  commit: (sequence: ReturnType<typeof prepareFrameSequence>) => Promise<T>,
): Promise<T> {
  const source = await realpath(input.file);
  const version = input.expectedSourceVersion ?? selectedSourceVersion(await lstat(source, { bigint: true }));
  const changed = () => Error('选中的视频已变化，请重新预览后再导入。');
  if (!await matchesSelectedSource(source, version)) throw changed();
  const mime = declaredMimeTypeForAssetPath(source);
  const format = await animatedImageKind(source, path.extname(source).slice(1).toLowerCase(), splitSelectedSourceVersion(version).metadata);
  if (!format && (!mime || (await new MediaInspectionService().inspect(source, mime)).kind !== 'video')) {
    throw Error('请选择视频或动图。');
  }
  const hashes = new HashService();
  const basename = path.basename(source);
  const stem = safeUtf16Slice(path.parse(basename).name, 85);
  const title = ({ startMs, endMs }: { startMs: number; endMs: number }) => input.referenceRange
    ? stem + ' · ' + Math.round(startMs) + '–' + Math.round(endMs) + ' ms' : stem;
  // Windows may give us an 8.3 spelling for TEMP. The formal importer
  // expects the actual path, including for our own selected temporary files.
  const tempRoot = await realpath(tmpdir());
  const verify = () => hashes.hashFile(source, undefined, version).catch(() => { throw changed(); });
  if (input.extract.mode === 'audio') {
    if (format) throw Error('这张动图没有声音。');
    const clip = await video.probeReferenceVideo(source, input.referenceRange);
    const { mediaRange } = videoFrameIntervals(clip);
    if (!clip.hasAudio || !video.extractFlaVideoAudioTrack) throw Error('这段视频没有可提取的声音。');
    const output = await mkdtemp(path.join(tempRoot, 'panda-video-audio-'));
    try {
      const sourcePath = path.join(output, title(mediaRange) + ' · 原声.wav');
      const origin = clip.streamStartTick * clip.timeBase.numerator / clip.timeBase.denominator;
      await video.extractFlaVideoAudioTrack({
        videoPath: source, audioStreamIndex: clip.audioStreamIndex, outputWavPath: sourcePath,
        window: { startSeconds: origin + mediaRange.startMs / 1000, durationMs: mediaRange.endMs - mediaRange.startMs },
      }, AbortSignal.timeout(30_000));
      const { hex: sourceSha256 } = await verify();
      const { hex } = await hashes.hashFile(sourcePath);
      const metadata = selectedSourceVersion(await lstat(sourcePath, { bigint: true }));
      return await commit({
        candidates: [{ sourcePath, declaredMimeType: 'audio/wav', expectedSourceVersion: withSelectedSourceDigest(metadata, hex) }],
        completion: extractCompletion(input.openInstanceId, { sourceBasename: basename, sourceSha256, ...mediaRange },
          input.extract, new Set([hex])),
      });
    } finally {
      await rm(output, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
    }
  }
  const still = input.extract.mode === 'still';
  const outputDirectory = await mkdtemp(path.join(tempRoot, 'panda-video-frames-'));
  try {
    const { mediaRange, frames, framePaths, playCount } = await decodePictures(video, {
      source, format, version, range: input.referenceRange, still, outputDirectory,
    });
    const { hex: sha256 } = await verify();
    const candidates: AssetImportCandidate[] = [];
    const imageHashes = new Set<string>();
    for (const { index, startMs } of frames) {
      const time = Math.round(mediaRange.startMs + startMs);
      const label = still ? time / 1000 + ' 秒' : time + ' ms · ' + (index + 1);
      const sourcePath = path.join(outputDirectory, stem + ' · ' + label + '.png');
      if (input.extract.picture) {
        const original = decodeRgbaPng(await readFile(framePaths[index]!));
        const pixels = readVideoPicture(original, input.extract.picture);
        await writeFile(sourcePath, encodeRgbaPng(pixels), { flag: 'wx' });
      } else await rename(framePaths[index]!, sourcePath);
      const metadata = selectedSourceVersion(await lstat(sourcePath, { bigint: true }));
      const { hex } = await hashes.hashFile(sourcePath);
      imageHashes.add(hex);
      candidates.push({ sourcePath, declaredMimeType: 'image/png', expectedSourceVersion: withSelectedSourceDigest(metadata, hex) });
    }
    if (input.extract.mode === 'still') {
      const source = { sourceBasename: basename, sourceSha256: sha256,
        startMs: mediaRange.startMs, endMs: mediaRange.startMs + frames[0]!.durationMs };
      return await commit({ candidates,
        completion: extractCompletion(input.openInstanceId, source, input.extract, imageHashes) });
    }
    const sequence = prepareFrameSequence(candidates, imageHashes, input.openInstanceId, {
      ...input.extract, kind: 'video', prefix: title(mediaRange), basename, sha256, mediaRange, playCount,
      frames: frames.map(({ startMs, durationMs }) => ({ startMs, durationMs })),
    });
    if (!input.extract.withAudio) return await commit(sequence);
    // Reuse the exact audio extraction and its late-start handling. Prepare
    // both temporary sets before the single project save / undo entry.
    const place = input.extract.placement;
    return await withVideoFrames<T>(video, { ...input,
      expectedSourceVersion: withSelectedSourceDigest(splitSelectedSourceVersion(version).metadata, sha256),
      extract: { mode: 'audio', placement: place && { shotId: place.shotId, startTimeMs: place.startTimeMs } },
    }, async sound => {
      const source = sound.completion.videoExtract?.source;
      if (source?.startMs !== mediaRange.startMs || source.endMs !== mediaRange.endMs || source.sourceSha256 !== sha256)
        throw changed();
      return commit({ candidates: [...sequence.candidates, ...sound.candidates], completion: {
        ...sequence.completion, videoExtract: sound.completion.videoExtract,
        imageHashes: new Set([...imageHashes, ...sound.completion.imageHashes]),
        async apply(project, results) {
          const next = await sequence.completion.apply(project, results.slice(0, candidates.length));
          return sound.completion.apply(next, results.slice(candidates.length));
        },
      } });
    });
  } finally {
    // A delayed temporary-file lock must not report a committed Project as failed.
    await rm(outputDirectory, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
  }
}

async function decodePictures(video: LibraryVideoReader, options: {
  source: string; format: AnimatedImageKind | null; version: string; range?: ReferenceMediaRange;
  still: boolean; outputDirectory: string;
}) {
  const { source, format, version, range, still, outputDirectory } = options;
  if (format) {
    if (!video.readAnimatedImage) throw Error('动图解码暂时不可用。');
    const framePaths: string[] = [];
    const frames: { index: number; startMs: number; durationMs: number }[] = [];
    const info = await video.readAnimatedImage({ file: source, format, version, range, mode: still ? 'still' : 'frames' },
      async ({ index, startMs, durationMs, png }) => {
        const file = path.join(outputDirectory, 'frame-' + index + '.png');
        await writeFile(file, png, { flag: 'wx' });
        framePaths[index] = file;
        frames.push({ index, startMs, durationMs });
      });
    if (!frames.length || frames.length !== info.frameCount) throw Error('动图解码不完整，请重新选择片段。');
    const { startMs, endMs, playCount } = info;
    return { frames, framePaths, mediaRange: { startMs, endMs }, playCount };
  }
  const clip = await video.probeReferenceVideo(source, range);
  const { frames: allFrames, mediaRange } = videoFrameIntervals(clip);
  const frames = still ? allFrames.slice(0, 1) : allFrames;
  const limits = FLA_FRAME_SEQUENCE_LIMITS;
  if (!frames.length) throw Error('选段里没有可见画面。');
  const decodeCount = still ? frames[0]!.index + 1 : clip.frameCount;
  if (frames.length > limits.MAX_SEQUENCE_FRAMES || clip.width * clip.height * decodeCount > limits.MAX_SEQUENCE_TOTAL_PIXELS) {
    const max = Math.min(limits.MAX_SEQUENCE_FRAMES, Math.floor(limits.MAX_SEQUENCE_TOTAL_PIXELS / (clip.width * clip.height)));
    throw Error('这一段有 ' + frames.length + ' 帧，请缩短到 ' + max + ' 帧以内，或保留为视频参考。');
  }
  const { framePaths } = await video.decodeFlaVideoFramesSequential({
    videoPath: source, outputDirectory, streamIndex: clip.streamIndex,
    ...(clip.alphaMode && (clip.codec === 'vp8' || clip.codec === 'vp9') && { alphaDecoder: clip.codec }),
    maxFrames: decodeCount, expectedFrameCount: decodeCount,
    ...(clip.referenceRange ? { referenceWindow: {
      seekSeconds: clip.referenceRange.seekSeconds, firstTick: clip.presentationTicks[0]!, endTick: clip.endTick,
    } } : {}),
  });
  if (framePaths.length !== decodeCount) throw Error('视频解码不完整，请重新选择片段。');
  const playCount = clip.codec === 'gif' ? await readGifPlayCount(source).catch(() => undefined) : undefined;
  return { frames, framePaths, mediaRange, playCount };
}
