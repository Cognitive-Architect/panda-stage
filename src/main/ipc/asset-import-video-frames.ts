import { lstat, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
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
  const { frames, mediaRange } = videoFrameIntervals(clip);
  const limits = FLA_FRAME_SEQUENCE_LIMITS;
  if (!frames.length) throw Error('选段里没有可见画面。');
  if (frames.length > limits.MAX_SEQUENCE_FRAMES || clip.width * clip.height * clip.frameCount > limits.MAX_SEQUENCE_TOTAL_PIXELS) {
    const max = Math.min(limits.MAX_SEQUENCE_FRAMES, Math.floor(limits.MAX_SEQUENCE_TOTAL_PIXELS / (clip.width * clip.height)));
    throw Error('这一段有 ' + frames.length + ' 帧，请缩短到 ' + max + ' 帧以内，或保留为视频参考。');
  }
  const outputDirectory = await mkdtemp(path.join(tmpdir(), 'panda-video-frames-'));
  try {
    const { framePaths } = await video.decodeFlaVideoFramesSequential({
      videoPath: source, outputDirectory, streamIndex: clip.streamIndex,
      maxFrames: clip.frameCount, expectedFrameCount: clip.frameCount,
      ...(clip.referenceRange ? { referenceWindow: {
        seekSeconds: clip.referenceRange.seekSeconds, firstTick: clip.presentationTicks[0]!, endTick: clip.endTick,
      } } : {}),
    });
    if (framePaths.length !== clip.frameCount) throw Error('视频解码不完整，请重新选择片段。');
    const { hex: sha256 } = await hashes.hashFile(source, undefined, version).catch(() => { throw changed(); });
    const basename = path.basename(source);
    const stem = path.parse(basename).name.slice(0, 85);
    const prefix = input.referenceRange ? stem + ' · ' + Math.round(mediaRange.startMs) + '–' + Math.round(mediaRange.endMs) + ' ms' : stem;
    const candidates: AssetImportCandidate[] = [];
    const imageHashes = new Set<string>();
    for (const { index, startMs } of frames) {
      const sourcePath = path.join(outputDirectory, stem + ' · ' + Math.round(mediaRange.startMs + startMs) + ' ms · ' + (index + 1) + '.png');
      await rename(framePaths[index]!, sourcePath);
      const metadata = selectedSourceVersion(await lstat(sourcePath, { bigint: true }));
      const { hex } = await hashes.hashFile(sourcePath);
      imageHashes.add(hex);
      candidates.push({ sourcePath, declaredMimeType: 'image/png', expectedSourceVersion: withSelectedSourceDigest(metadata, hex) });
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
