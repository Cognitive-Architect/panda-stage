import { visibleExportSourceRectangle, type ExportOutputConfiguration } from '../shared/export-output-profile';
import { invertAffineMatrix, multiplyAffineMatrices, projectAffinePoint } from '../shared/affine-matrix';
import { layerPoseMatrix } from './layer-parent-space';
import type { Project, Shot } from './models';
import { konvaPoseAffineMatrix } from './selectors/coverageMaskGeometry';
import { evaluateExportShotAtTime } from './selectors/formalShotFrame';
import { resolveLayerVisualParts } from './selectors/visualParts';
import { prepareShotCamera, resolveLayerCameraTransform } from './shot-camera';
import { exportFrameTimeMs, resolveExportFrameAuthoringTime } from './timeline/frame-grid';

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
export function inspectCameraBackgroundCoverage(project: Project, shot: Shot, legacyMode: CameraMode = 'static',
  output?: Pick<ExportOutputConfiguration, 'width' | 'height' | 'fit' | 'cropPosition'> & { fps?: number }) {
  const fps = output?.fps ?? project.fps;
  const { viewport, inspect } = prepareBackgroundCheck(project, shot, legacyMode, output);
  const totalFrames = Math.ceil(shot.durationMs * fps / 1000);
  const frameLimit = Math.min(totalFrames, MAX_FRAMES);
  const base = { viewport, fps, shotId: shot.id, backgroundLayerId: shot.backgroundLayerId, legacyMode, totalFrames,
    pixelCoverage: 'not-inspected' as const, subjectProtection: 'not-inspected' as const };
  if (!shot.backgroundLayerId) return { ...base, status: 'no-background' as const, inspectedFrames: 0, gapFrames: 0, unknownFrames: 0 };
  const gapRanges: { startFrame: number; endFrameExclusive: number }[] = [];
  const unknownRanges: typeof gapRanges = [];
  const record = (ranges: typeof gapRanges, frame: number) => {
    const last = ranges.at(-1);
    if (last?.endFrameExclusive === frame) last.endFrameExclusive++;
    else ranges.push({ startFrame: frame, endFrameExclusive: frame + 1 });
  };
  let firstGap: Gap | undefined;
  let firstUnknown: Unknown | undefined;
  let gapFrames = 0;
  let unknownFrames = 0;
  let partialOpacityFrames = 0;
  const markUnknown = (sample: FrameEvidence, reason: Unknown['reason']) => {
    record(unknownRanges, sample.frameIndex);
    unknownFrames++;
    firstUnknown ??= { ...sample, reason };
  };
  for (let frameIndex = 0; frameIndex < frameLimit; frameIndex++) {
    const timeMs = exportFrameTimeMs(frameIndex, fps);
    const sample = { frameIndex, timeMs, authoringTimeMs: resolveExportFrameAuthoringTime(timeMs, shot.durationMs) };
    const evaluated = evaluateExportShotAtTime(project, shot, timeMs);
    const result = inspect(evaluated);
    if (result.translucent) partialOpacityFrames++;
    if (result.reason) { markUnknown(sample, result.reason); continue; }
    const outside = result.outside;
    if (outside.length) {
      record(gapRanges, frameIndex);
      gapFrames++;
      firstGap ??= { ...sample, corners: outside };
    }
  }
  return { ...base, status: gapFrames ? 'geometric-gap' as const
    : unknownFrames || frameLimit < totalFrames ? 'unknown' as const : 'rectangle-covered' as const,
    gapRanges, unknownRanges, inspectedFrames: frameLimit, gapFrames, unknownFrames, partialOpacityFrames, firstGap, firstUnknown,
    complete: frameLimit === totalFrames };
}

/** Reuse the same camera and inverse projection for the requested QA instants. */
export function prepareBackgroundCheck(project: Project, shot: Shot, legacyMode: CameraMode = 'static',
  output?: Pick<ExportOutputConfiguration, 'width' | 'height' | 'fit' | 'cropPosition'>) {
  const viewport = output ? visibleExportSourceRectangle(project.width, project.height, output.width, output.height,
    output.fit, output.cropPosition) : { left: 0, right: project.width, top: 0, bottom: project.height };
  const authored = shot.layers.find(layer => layer.id === shot.backgroundLayerId);
  const cameraAt = prepareShotCamera(project, shot, legacyMode);
  const { left, right, top, bottom } = viewport;
  const points = [{ x: left, y: top }, { x: right, y: top }, { x: right, y: bottom }, { x: left, y: bottom }];
  const inspect = (evaluated: ReturnType<typeof evaluateExportShotAtTime>) => {
    const timeMs = evaluated.timeMs;
    const layer = evaluated.layers.find(candidate => candidate.id === shot.backgroundLayerId);
    if (!layer || !layer.visible || layer.opacity <= 0) return { reason: 'hidden' as const };

    const translucent = layer.opacity < 1;
    if (authored?.source.kind !== 'asset' || layer.parentSpaceUnavailable || layer.parentAttachmentFallback ||
      layer.coverageMask || layer.pinWarp || layer.visualEffects || layer.effectStack?.length || layer.adjustments?.length) {
      return { translucent, reason: 'complex-visual' as const };
    }
    if (!project.assets.some(asset => asset.id === layer.assetId && asset.kind === 'image')) {
      return { translucent, reason: 'missing-asset' as const };
    }
    const visual = resolveLayerVisualParts(project, shot, layer, timeMs);
    const part = visual.parts[0];
    if (visual.kind !== 'ordinary-image' || visual.parts.length !== 1 || visual.history?.length || visual.adjustedEffects?.length || !part || part.imageTransform) {
      return { translucent, reason: 'complex-visual' as const };
    }
    const cameraTime = shot.camera?.mode === 'manual' || shot.camera?.mode === 'hybrid'
      ? resolveExportFrameAuthoringTime(evaluated.timeMs, shot.durationMs) : evaluated.timeMs;
    const projection = resolveLayerCameraTransform(layer, cameraAt(cameraTime), project.width, project.height);
    if (!projection) return { translucent, reason: 'invalid-transform' as const };
    let matrix = konvaPoseAffineMatrix(projection);
    if (layer.parentSpace) matrix = multiplyAffineMatrices(matrix, layer.parentSpace);
    matrix = multiplyAffineMatrices(matrix, layerPoseMatrix(visual.ownerTransform));
    const inverse = invertAffineMatrix(matrix);
    const rect = part.localRect;
    if (!inverse || rect.width <= 0 || rect.height <= 0) return { translucent, reason: 'invalid-transform' as const };
    const outside = corners.filter((_, index) => {
      const p = projectAffinePoint(inverse, points[index]!);
      const tolerance = 1e-7;
      return p.x < rect.x - tolerance || p.x > rect.x + rect.width + tolerance ||
        p.y < rect.y - tolerance || p.y > rect.y + rect.height + tolerance;
    });
    return { outside, translucent };
  };
  return { viewport, inspect };
}
