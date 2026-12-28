import { hash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { AnimationDefinitionSchema } from '../../domain/models/animation';
import type { Project } from '../../domain/models/project';
import { fitImportedLayer, placeLayerWithOptions } from '../../domain/services/LayerPlacementService';
import type { AssetImportCandidate, AssetImportResult } from '../../shared/asset-import-api';
import type { ImageSequenceImport, VideoFramesImport } from '../../shared/library-image-sequence-api';
import type { AssetImportCompletion } from '../services/AssetImportService';
import { allocateUniqueAnimationName } from '../services/fla-commit-primitives';
import { HashService } from '../services/HashService';
import { splitSelectedSourceVersion } from '../services/selected-source-version';
import { resolveLibrarySource } from './desktop-automation-library';
import { numberedPicture } from './library-image-sequences';

export async function prepareImageSequence(root: string, request: ImageSequenceImport, openInstanceId: number) {
  const signal = new AbortController().signal;
  const hashes = new HashService();
  const imageHashes = new Set<string>();
  const candidates: AssetImportCandidate[] = [];
  const first = request.frames[0]!;
  const directory = path.posix.dirname(first.relativePath);
  const family = numberedPicture(path.posix.basename(first.relativePath));
  if (!family) throw Error('请选择编号图片。');
  const cache = new Map<string, AssetImportCandidate>();
  for (const frame of request.frames) {
    const { relativePath, sourceVersion } = frame;
    const name = path.posix.basename(relativePath);
    const item = numberedPicture(name);
    if (family.key !== item?.key || directory !== path.posix.dirname(relativePath) || item.number !== frame.number) {
      throw Error('请选择同一目录中同一组的编号图片。');
    }
    let candidate = cache.get(relativePath);
    if (!candidate) {
      const selected = await resolveLibrarySource({ root, relativePath, expectedSource: sourceVersion }, true, hashes, signal)
        .catch(() => undefined);
      if (!selected || selected.reason || selected.kind !== 'image' || !selected.mime) {
        throw Error('“' + name + '”已变化或无法读取，请重新选择。');
      }
      candidate = { sourcePath: selected.source, expectedSourceVersion: selected.selectedVersion, declaredMimeType: selected.mime };
      cache.set(relativePath, candidate);
      imageHashes.add(splitSelectedSourceVersion(selected.selectedVersion).digest!);
    }
    if (splitSelectedSourceVersion(candidate.expectedSourceVersion!).metadata !== sourceVersion) {
      throw Error('同一帧的来源版本不一致，请重新选择。');
    }
    candidates.push(candidate);
  }
  return prepareFrameSequence(candidates, imageHashes, openInstanceId,
    { ...request, kind: 'images', prefix: family.prefix.replace(/[\s._-]+$/u, '') });
}

type Sequence = (ImageSequenceImport & { kind: 'images'; prefix: string }) | (Exclude<VideoFramesImport, { mode: 'still' }> & {
  kind: 'video'; prefix: string; basename: string; sha256: string; playCount?: number;
  mediaRange: { startMs: number; endMs: number };
  frames: { startMs: number; durationMs: number }[];
});

export function prepareFrameSequence(candidates: AssetImportCandidate[], imageHashes: Set<string>,
  openInstanceId: number, sequence: Sequence) {
  const id = randomUUID();
  const hasCommitted = (project: Project) => project.animations.some(animation => animation.id === id);
  const completion: AssetImportCompletion = {
    operationId: id, openInstanceId, imageHashes, hasCommitted, settleRecoveredSave: hasCommitted,
    apply: (project, results) => applySequence(id, project, results, sequence),
  };
  return { candidates, completion };
}

function applySequence(id: string, project: Project, results: readonly AssetImportResult[],
  sequence: Sequence) {
  const { frames, placement, name, prefix } = sequence;
  if (results.length !== frames.length) throw Error('图片序列不完整。');
  const images = results.map(result => {
    if (!result.sha256 || result.asset?.kind !== 'image' || result.asset.sha256 !== result.sha256) {
      throw Error('“' + result.sourceName + '”未能导入，请检查图片或移除此帧。');
    }
    return { image: result.asset, sha256: result.sha256, createdBySequenceImport: result.status === 'imported' };
  });
  const canvas = { width: Math.max(...images.map(f => f.image.width)), height: Math.max(...images.map(f => f.image.height)) };
  const title = allocateUniqueAnimationName(project, name ?? prefix, { fallback: '图片序列' });
  const durationMs = sequence.kind === 'video' ? sequence.mediaRange.endMs - sequence.mediaRange.startMs
    : frames.length * 1000 / sequence.fps;
  const source = (() => {
    if (sequence.kind === 'video') {
      const { mediaRange, basename, sha256, playCount } = sequence;
      return { targetKind: 'video-frames', basename, sha256, mediaRange, ...(playCount != null && { playCount }),
        sourceFps: frames.length * 1000 / durationMs,
        renderTargetId: ['video-frames', sha256, mediaRange.startMs, mediaRange.endMs].join(':') };
    }
    const frameNames = sequence.frames.map(frame => path.posix.basename(frame.relativePath));
    const sha256 = hash('sha256', JSON.stringify([sequence.fps, frameNames, images.map(f => f.sha256)]));
    return { targetKind: 'image-sequence', basename: frameNames[0], sha256, sourceFps: sequence.fps,
      frameNames, renderTargetId: 'image-sequence:' + sha256 };
  })();
  const animation = AnimationDefinitionSchema.parse({
    id, name: title, source: {
      ...source, targetName: title, startFrameIndex: 0, endFrameIndex: frames.length - 1,
      documentCanvas: canvas, canvas, anchor: { x: 0, y: 0 },
    },
    durationMs,
    frames: images.map(({ image, sha256, createdBySequenceImport }, ordinal) => {
      const { width, height } = image;
      const offset = { x: (canvas.width - width) / 2, y: (canvas.height - height) / 2 };
      return { ordinal, sourceFrameIndex: ordinal, assetId: image.id, sha256, sourceViewport: { ...offset, width, height },
        offset, createdBySequenceImport, ...(sequence.kind === 'video' ? sequence.frames[ordinal]!
          : { startMs: ordinal * 1000 / sequence.fps, durationMs: 1000 / sequence.fps }) };
    }),
  });
  const next = { ...project, animations: [...project.animations, animation] };
  if (!placement) return next;
  return placeLayerWithOptions(next, placement.shotId, { kind: 'animation', animationId: id, startTimeMs: placement.startTimeMs ?? 0 },
    fitImportedLayer(next, canvas, placement), () => { throw Error('Expected an animation.'); }).project;
}