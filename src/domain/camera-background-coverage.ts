import { invertAffineMatrix, multiplyAffineMatrices, projectAffinePoint } from '../shared/affine-matrix';
import { layerPoseMatrix } from './layer-parent-space';
import type { Project, Shot } from './models';
import { konvaPoseAffineMatrix } from './selectors/coverageMaskGeometry';
import { evaluateExportShotAtTime } from './selectors/formalShotFrame';
import { resolveLayerVisualParts } from './selectors/visualParts';
import { prepareShotCamera, resolveLayerCameraTransform } from './shot-camera';
import { exportFrameTimeMs, frameTimeMs, resolveExportFrameAuthoringTime } from './timeline/frame-grid';

const MAX_FRAMES = 2400;
const corners = ['top-left', 'top-right', 'bottom-right', 'bottom-left'] as const;
type FrameEvidence = { frameIndex: number; timeMs: number; authoringTimeMs: number };
type Gap = FrameEvidence & { corners: readonly (typeof corners[number])[] };
type Unknown = FrameEvidence & { reason: 'hidden' | 'complex-visual' | 'missing-asset' | 'invalid-transform' };
type CameraMode = 'static' | 'speaker-focus';

/**
 * Inspect the formal background's authored rectangle on the ordinary Shot
 * output clock. This is not a pixel-compositing or alpha test: other Layers
 * may cover the indicated corners, and even a covering rectangle may contain
 * transparent pixels. The check never edits camera keys or material.
 */
export function inspectCameraBackgroundCoverage(project: Project, shot: Shot, legacyMode: CameraMode = 'static') {
  const totalFrames = Math.ceil(shot.durationMs * project.fps / 1000);
  const frameLimit = Math.min(totalFrames, MAX_FRAMES);
  const base = { shotId: shot.id, backgroundLayerId: shot.backgroundLayerId, legacyMode, totalFrames,
    pixelCoverage: 'not-inspected' as const, subjectProtection: 'not-inspected' as const };
  if (!shot.backgroundLayerId) return { ...base, status: 'no-background' as const, inspectedFrames: 0, gapFrames: 0, unknownFrames: 0 };
  const authored = shot.layers.find(layer => layer.id === shot.backgroundLayerId);
  const cameraAt = prepareShotCamera(project, shot, legacyMode);
  const points = [{ x: 0, y: 0 }, { x: project.width, y: 0 },
    { x: project.width, y: project.height }, { x: 0, y: project.height }];
  let firstGap: Gap | undefined;
  let firstUnknown: Unknown | undefined;
  let gapFrames = 0;
  let unknownFrames = 0;
  let partialOpacityFrames = 0;
  const markUnknown = (sample: FrameEvidence, reason: Unknown['reason']) => {
    unknownFrames++;
    firstUnknown ??= { ...sample, reason };
  };
  for (let frameIndex = 0; frameIndex < frameLimit; frameIndex++) {
    const timeMs = exportFrameTimeMs(frameIndex, project.fps);
    const sample = { frameIndex, timeMs, authoringTimeMs: frameTimeMs(frameIndex, project.fps) };
    const evaluated = evaluateExportShotAtTime(project, shot, timeMs);
    const layer = evaluated.layers.find(candidate => candidate.id === shot.backgroundLayerId);
    if (!layer || !layer.visible || layer.opacity <= 0) { markUnknown(sample, 'hidden'); continue; }
    if (layer.opacity < 1) partialOpacityFrames++;
    if (authored?.source.kind !== 'asset' || layer.parentSpaceUnavailable || layer.parentAttachmentFallback ||
      layer.coverageMask || layer.pinWarp || layer.visualEffects || layer.effectStack?.length || layer.adjustments?.length) {
      markUnknown(sample, 'complex-visual'); continue;
    }
    if (!project.assets.some(asset => asset.id === layer.assetId && asset.kind === 'image')) {
      markUnknown(sample, 'missing-asset'); continue;
    }
    const visual = resolveLayerVisualParts(project, shot, layer, timeMs);
    const part = visual.parts[0];
    if (visual.kind !== 'ordinary-image' || visual.parts.length !== 1 || visual.history?.length || visual.adjustedEffects?.length || !part || part.imageTransform) {
      markUnknown(sample, 'complex-visual'); continue;
    }
    const cameraTime = shot.camera?.mode === 'manual' || shot.camera?.mode === 'hybrid'
      ? resolveExportFrameAuthoringTime(evaluated.timeMs, shot.durationMs) : evaluated.timeMs;
    const projection = resolveLayerCameraTransform(layer, cameraAt(cameraTime), project.width, project.height);
    if (!projection) { markUnknown(sample, 'invalid-transform'); continue; }
    let matrix = konvaPoseAffineMatrix(projection);
    if (layer.parentSpace) matrix = multiplyAffineMatrices(matrix, layer.parentSpace);
    matrix = multiplyAffineMatrices(matrix, layerPoseMatrix(visual.ownerTransform));
    const inverse = invertAffineMatrix(matrix);
    const rect = part.localRect;
    if (!inverse || rect.width <= 0 || rect.height <= 0) { markUnknown(sample, 'invalid-transform'); continue; }
    const outside = corners.filter((_, index) => {
      const p = projectAffinePoint(inverse, points[index]!);
      const tolerance = 1e-7;
      return p.x < rect.x - tolerance || p.x > rect.x + rect.width + tolerance ||
        p.y < rect.y - tolerance || p.y > rect.y + rect.height + tolerance;
    });
    if (outside.length) {
      gapFrames++;
      firstGap ??= { ...sample, corners: outside };
    }
  }
  return { ...base, status: gapFrames ? 'geometric-gap' as const
    : unknownFrames || frameLimit < totalFrames ? 'unknown' as const : 'rectangle-covered' as const,
    inspectedFrames: frameLimit, gapFrames, unknownFrames, partialOpacityFrames, firstGap, firstUnknown,
    complete: frameLimit === totalFrames };
}
