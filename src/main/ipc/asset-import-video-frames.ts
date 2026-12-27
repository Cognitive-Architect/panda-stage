import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { VideoExtractSource } from '../../domain/models/asset';
import type { Project } from '../../domain/models/project';
import { fitImportedLayer, placeLayerWithOptions } from '../../domain/services/LayerPlacementService';
import { safeUtf16Slice } from '../../shared/asset-name';
import type { AssetImportCompletion } from '../services/AssetImportService';
import { declaredMimeTypeForAssetPath, type AssetImportCandidate, type ReferenceMediaRange } from '../../shared/asset-import-api';
import { FLA_FRAME_SEQUENCE_LIMITS } from '../../shared/fla-frame-sequence-api';
import type { VideoFramesImport } from '../../shared/library-image-sequence-api';
import type { FlaNativeVideoProbe } from '../services/fla-native-video-probe';
import { HashService } from '../services/HashService';
import { MediaInspectionService } from '../services/MediaInspectionService';
import { matchesSelectedSource, selectedSourceVersion, withSelectedSourceDigest } from '../services/selected-source-version';
import { prepareFrameSequence } from './asset-import-image-sequence';
import type { LibraryVideoReader } from './desktop-automation-library';

// The first picture may begin before the cut. Clip its hold, and keep only
// the last decoded picture at a repeated display timestamp.
export function videoFrameIntervals(clip: FlaNativeVideoProbe) {
  const { numerator, denominator } = clip.timeBase;
  const relativeMs = (tick: number) => (tick - clip.streamStartTick) * numerator * 1000 / denominator;
  const startMs = Math.max(clip.referenceRange?.startMs ?? 0, relativeMs(clip.presentationTicks[0]!));
  const endMs = Math.min(clip.referenceRange?.endMs ?? Infinity, relativeMs(clip.endTick));
  const frames = clip.presentationTicks.flatMap((tick, index) => {
    const start = Math.max(startMs, relativeMs(tick));
    const end = Math.min(endMs, relativeMs(clip.presentationTicks[index + 1] ?? clip.endTick));
    return end > start ? [{ index, startMs: start - startMs, durationMs: end - start }] : [];
  });
  return { frames, mediaRange: { startMs, endMs } };
}

function stillCompletion(openInstanceId: number, source: VideoExtractSource,
  placement: VideoFramesImport['placement'], imageHashes: Set<string>): AssetImportCompletion {
  const operationId = randomUUID();
  let imageId: string | undefined;
  const hasCommitted = (project: Project) => placement
    ? project.shots.some(shot => shot.id === placement.shotId && shot.layers.some(layer => layer.id === operationId))
    : project.assets.some(asset => asset.id === imageId);
  return {
    openInstanceId, operationId, imageHashes, hasCommitted, settleRecoveredSave: hasCommitted,
    videoExtract: { source, assetOnly: !placement },
    apply(project, results) {
      const image = results[0]?.asset;
      if (image?.kind !== 'image' || !image.sha256 || !imageHashes.has(image.sha256)) throw Error('无法导入选中画面。');
      imageId = image.id;
      if (!placement) return project;
      return placeLayerWithOptions(project, placement.shotId, { kind: 'image', assetId: image.id },
        fitImportedLayer(project, image, placement), id => {
          if (id !== image.id) throw Error('画面引用已变化，请重新取图。');
        }, undefined, operationId).project;
    },
  };
}

export async function withVideoFrames<T>(
  video: LibraryVideoReader,
  input: { file: string; expectedSourceVersion?: string; referenceRange?: ReferenceMediaRange;
    videoFrames: VideoFramesImport; openInstanceId: number },
  commit: (sequence: ReturnType<typeof prepareFrameSequence>) => Promise<T>,
) {
  const source = await realpath(input.file);
  const version = input.expectedSourceVersion ?? selectedSourceVersion(await lstat(source, { bigint: true }));
  const changed = () => Error('选中的视频已变化，请重新预览后再导入。');
  if (!await matchesSelectedSource(source, version)) throw changed();
  const mime = declaredMimeTypeForAssetPath(source);
  if (!mime || (await new MediaInspectionService().inspect(source, mime)).kind !== 'video') {
    throw Error('请选择视频或动图。');
  }
  const hashes = new HashService();
  const clip = await video.probeReferenceVideo(source, input.referenceRange);
  const { frames: allFrames, mediaRange } = videoFrameIntervals(clip);
  const still = input.videoFrames.mode === 'still';
  const frames = still ? allFrames.slice(0, 1) : allFrames;
  const limits = FLA_FRAME_SEQUENCE_LIMITS;
  if (!frames.length) throw Error('选段里没有可见画面。');
  const decodeCount = still ? frames[0]!.index + 1 : clip.frameCount;
  if (frames.length > limits.MAX_SEQUENCE_FRAMES || clip.width * clip.height * decodeCount > limits.MAX_SEQUENCE_TOTAL_PIXELS) {
    const max = Math.min(limits.MAX_SEQUENCE_FRAMES, Math.floor(limits.MAX_SEQUENCE_TOTAL_PIXELS / (clip.width * clip.height)));
    throw Error('这一段有 ' + frames.length + ' 帧，请缩短到 ' + max + ' 帧以内，或保留为视频参考。');
  }
  const outputDirectory = await mkdtemp(path.join(tmpdir(), 'panda-video-frames-'));
  try {
    const { framePaths } = await video.decodeFlaVideoFramesSequential({
      videoPath: source, outputDirectory, streamIndex: clip.streamIndex,
      maxFrames: decodeCount, expectedFrameCount: decodeCount,
      ...(clip.referenceRange ? { referenceWindow: {
        seekSeconds: clip.referenceRange.seekSeconds, firstTick: clip.presentationTicks[0]!, endTick: clip.endTick,
      } } : {}),
    });
    if (framePaths.length !== decodeCount) throw Error('视频解码不完整，请重新选择片段。');
    const { hex: sha256 } = await hashes.hashFile(source, undefined, version).catch(() => { throw changed(); });
    const basename = path.basename(source);
    const stem = safeUtf16Slice(path.parse(basename).name, 85);
    const prefix = input.referenceRange ? stem + ' · ' + Math.round(mediaRange.startMs) + '–' + Math.round(mediaRange.endMs) + ' ms' : stem;
    const candidates: AssetImportCandidate[] = [];
    const imageHashes = new Set<string>();
    for (const { index, startMs } of frames) {
      const time = Math.round(mediaRange.startMs + startMs);
      const label = still ? time / 1000 + ' 秒' : time + ' ms · ' + (index + 1);
      const sourcePath = path.join(outputDirectory, stem + ' · ' + label + '.png');
      await rename(framePaths[index]!, sourcePath);
      const metadata = selectedSourceVersion(await lstat(sourcePath, { bigint: true }));
      const { hex } = await hashes.hashFile(sourcePath);
      imageHashes.add(hex);
      candidates.push({ sourcePath, declaredMimeType: 'image/png', expectedSourceVersion: withSelectedSourceDigest(metadata, hex) });
    }
    if (input.videoFrames.mode === 'still') {
      const source = { sourceBasename: basename, sourceSha256: sha256,
        startMs: mediaRange.startMs, endMs: mediaRange.startMs + frames[0]!.durationMs };
      return await commit({ candidates,
        completion: stillCompletion(input.openInstanceId, source, input.videoFrames.placement, imageHashes) });
    }
    return await commit(prepareFrameSequence(candidates, imageHashes, input.openInstanceId, {
      ...input.videoFrames, kind: 'video', prefix, basename, sha256, mediaRange,
      frames: frames.map(({ startMs, durationMs }) => ({ startMs, durationMs })),
    }));
  } finally {
    // A delayed temporary-file lock must not report a committed Project as failed.
    await rm(outputDirectory, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
  }
}
