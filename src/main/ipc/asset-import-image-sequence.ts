import { hash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { AnimationDefinitionSchema } from '../../domain/models/animation';
import type { Project } from '../../domain/models/project';
import { fitImportedLayer, placeLayerWithOptions } from '../../domain/services/LayerPlacementService';
import type { AssetImportCandidate, AssetImportResult } from '../../shared/asset-import-api';
import type { ImageSequenceImport } from '../../shared/library-image-sequence-api';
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
  const id = randomUUID();
  const hasCommitted = (project: Project) => project.animations.some(animation => animation.id === id);
  const completion: AssetImportCompletion = {
    operationId: id, openInstanceId, imageHashes, hasCommitted, settleRecoveredSave: hasCommitted,
    apply: (project, results) => applySequence(id, project, results, request, family.prefix),
  };
  return { candidates, completion };
}

function applySequence(id: string, project: Project, results: readonly AssetImportResult[],
  { frames, fps, placement, name }: ImageSequenceImport, prefix: string) {
  if (results.length !== frames.length) throw Error('图片序列不完整。');
  const images = results.map(result => {
    if (!result.sha256 || result.asset?.kind !== 'image' || result.asset.sha256 !== result.sha256) {
      throw Error('“' + result.sourceName + '”未能导入，请检查图片或移除此帧。');
    }
    return { image: result.asset, sha256: result.sha256, createdBySequenceImport: result.status === 'imported' };
  });
  const canvas = { width: Math.max(...images.map(f => f.image.width)), height: Math.max(...images.map(f => f.image.height)) };
  const frameNames = frames.map(frame => path.posix.basename(frame.relativePath));
  const sha256 = hash('sha256', JSON.stringify([fps, frameNames, images.map(f => f.sha256)]));
  const title = allocateUniqueAnimationName(project, name ?? prefix.replace(/[\s._-]+$/u, ''), { fallback: '图片序列' });
  const durationMs = 1000 / fps;
  const animation = AnimationDefinitionSchema.parse({
    id, name: title, source: {
      basename: frameNames[0], sha256, renderTargetId: 'image-sequence:' + sha256, targetKind: 'image-sequence',
      targetName: title, frameNames, startFrameIndex: 0, endFrameIndex: frames.length - 1, sourceFps: fps,
      documentCanvas: canvas, canvas, anchor: { x: 0, y: 0 },
    },
    durationMs: frames.length * durationMs,
    frames: images.map(({ image, sha256, createdBySequenceImport }, ordinal) => {
      const { width, height } = image;
      const offset = { x: (canvas.width - width) / 2, y: (canvas.height - height) / 2 };
      return { ordinal, sourceFrameIndex: ordinal, assetId: image.id, sha256, sourceViewport: { ...offset, width, height },
        offset, startMs: ordinal * durationMs, durationMs, createdBySequenceImport };
    }),
  });
  const next = { ...project, animations: [...project.animations, animation] };
  if (!placement) return next;
  return placeLayerWithOptions(next, placement.shotId, { kind: 'animation', animationId: id, startTimeMs: placement.startTimeMs ?? 0 },
    fitImportedLayer(next, canvas, placement), () => { throw Error('Expected an animation.'); }).project;
}