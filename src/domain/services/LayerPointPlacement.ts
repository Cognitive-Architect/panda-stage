import { invertAffineMatrix, type AffineMatrix2D } from '../../shared/affine-matrix';
import { evaluateLayerPreTrackState, evaluatePreparedShotAtTime } from '../evaluate-shot-at-time';
import { evaluateLayerRelativeMotionValues, layerPivotStageVector, layerRootMotionClip,
  rootMotionLocalPivot, solveLayerRelativeOffsetForStagePoint } from '../layer-animation';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type { Project } from '../models';
import { prepareShot } from '../prepared-shot';

type Point = { x: number; y: number };
type Placement = {
  timeMs: number; localPoint: Point; stagePoint: Point;
  rotationDeg?: number; scaleX?: number; scaleY?: number;
};

function projectPoint(m: AffineMatrix2D, p: Point): Point {
  return { x: m.a * p.x + m.c * p.y + m.tx, y: m.b * p.x + m.d * p.y + m.ty };
}

/** Move a layer or its direct controller so an authored local point lands on
 * a stage mark. Resolve every pose against the original animation, so adding
 * an earlier key cannot silently change the scale of a later contact. */
export function planLayerPointKeys(project: Project, shotId: string, layerId: string, anchorLayerId: string,
  keys: readonly Placement[]) {
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === layerId);
  const anchor = shot?.layers.find(row => row.id === anchorLayerId);
  if (!shot || !layer || !anchor) throw new Error('找不到动作图层或接触点图层。');
  const clip = layerRootMotionClip(layer);
  const pivot = clip ? rootMotionLocalPivot(clip) : { x: 0, y: 0 };
  const prepared = prepareShot(project, shot);
  return keys.map(key => {
    const { timeMs } = key;
    if (anchor !== layer && resolveLayerParentBindingAtTime(anchor, timeMs).parentLayerId !== layerId) {
      throw new Error(`${timeMs} ms 时，接触点图层没有绑定到所选动作图层。`);
    }
    const poses = evaluatePreparedShotAtTime(prepared, timeMs).layers;
    const root = poses.find(pose => pose.id === layerId);
    const source = poses.find(pose => pose.id === anchorLayerId);
    if (!root || !source || [root, source].some(pose => pose.parentSpaceUnavailable ||
      pose.parentAttachmentFallback || pose.effectiveCameraSpace === 'screen')) {
      throw new Error(`${timeMs} ms 时无法读取接触点的舞台位置。`);
    }
    const inverse = invertAffineMatrix(evaluatedLayerWorldMatrix(root));
    const parent = root.parentSpace && invertAffineMatrix(root.parentSpace);
    if (!inverse || parent === null) throw new Error('当前图层或父级变换不可逆。');
    const local = anchor === layer ? key.localPoint
      : projectPoint(inverse, projectPoint(evaluatedLayerWorldMatrix(source), key.localPoint));
    const target = parent ? projectPoint(parent, key.stagePoint) : key.stagePoint;
    const pre = evaluateLayerPreTrackState(shot, layer, timeMs, project);
    const base = { ...pre.motion.displayPosition, scaleX: pre.scaleX, scaleY: pre.scaleY, rotationDeg: pre.rotationDeg };
    const current = evaluateLayerRelativeMotionValues(clip, layerId, timeMs);
    const rotation = key.rotationDeg ?? current['transform.rotationDeg'];
    const sx = key.scaleX ?? current['transform.scaleX'];
    const sy = key.scaleY ?? current['transform.scaleY'];
    const arm = layerPivotStageVector(local, base.rotationDeg + rotation, base.scaleX * sx, base.scaleY * sy, pre.flipX);
    const offset = solveLayerRelativeOffsetForStagePoint(pivot, base, pre.flipX, rotation, sx, sy,
      { x: target.x - arm.x, y: target.y - arm.y });
    return { timeMs, values: { 'transform.offsetX': offset.offsetX!, 'transform.offsetY': offset.offsetY!,
      'transform.rotationDeg': rotation, 'transform.scaleX': sx, 'transform.scaleY': sy } };
  });
}
