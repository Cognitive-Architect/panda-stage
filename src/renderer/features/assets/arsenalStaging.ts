import { cameraWorldTransform, type CameraView } from '../../../domain/camera-projection';
import type { Point } from '../../../domain/geometry/viewportTransform';
import { konvaTransformToMatrix } from '../../../domain/services/StagePickService';
import { invertAffineMatrix, projectAffinePoint } from '../../../shared/affine-matrix';

export type StageSize = { width: number; height: number };
export type TrialBox = { position: Point; fit: StageSize };

export function fittedTrial(source: StageSize, box: StageSize) {
  const scale = Math.min(box.width / source.width, box.height / source.height);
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
