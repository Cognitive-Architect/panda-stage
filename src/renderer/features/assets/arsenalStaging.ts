import { cameraWorldTransform, type CameraView } from '../../../domain/camera-projection';
import type { Point } from '../../../domain/geometry/viewportTransform';
import { fitLayerScale } from '../../../domain/services/LayerPlacementService';
import { konvaTransformToMatrix } from '../../../domain/services/StagePickService';
import { invertAffineMatrix, projectAffinePoint } from '../../../shared/affine-matrix';

export type StageSize = { width: number; height: number };
export type TrialBox = { position: Point; fit: StageSize };

export function fittedTrial(source: StageSize, box: StageSize, zoom = 1) {
  const scale = fitLayerScale(source, { width: box.width / zoom, height: box.height / zoom }) * zoom;
  return { width: source.width * scale, height: source.height * scale };
}

export function stagePoint(rect: StageSize & { left: number; top: number }, size: StageSize, point: Point) {
  return { x: (point.x - rect.left) * size.width / rect.width,
    y: (point.y - rect.top) * size.height / rect.height };
}

export function trialPlacement(size: StageSize, box: TrialBox, camera?: CameraView): TrialBox {
  if (!camera) return box;
  const projection = cameraWorldTransform(camera, size.width, size.height);
  const inverse = invertAffineMatrix(konvaTransformToMatrix(projection));
  if (!inverse) throw Error('无法换算镜头位置，请回到场景视图再试。');
  return { position: projectAffinePoint(inverse, box.position),
    fit: { width: box.fit.width / projection.scaleX, height: box.fit.height / projection.scaleY } };
}

export function playbackIndex(start: number, fps: number, count: number, elapsedMs: number) {
  return (start + Math.floor(elapsedMs * fps / 1000)) % count;
}

/** Keep an animated subject's travel relative to the same canvas used at commit. */
export function trialFrameBox(canvas: StageSize, frame: StageSize & Point, trial: TrialBox, cameraDegrees = 0, zoom = 1) {
  const scale = fittedTrial(canvas, trial.fit, zoom).width / canvas.width;
  const dx = (frame.x + (frame.width - canvas.width) / 2) * scale;
  const dy = (frame.y + (frame.height - canvas.height) / 2) * scale;
  const angle = -cameraDegrees * Math.PI / 180;
  return { width: frame.width * scale, height: frame.height * scale,
    position: { x: trial.position.x + Math.cos(angle) * dx - Math.sin(angle) * dy,
      y: trial.position.y + Math.sin(angle) * dx + Math.cos(angle) * dy } };
}
