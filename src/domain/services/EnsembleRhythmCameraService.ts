import { solveCameraCenterForWorldPoint } from '../camera-projection';
import { measureShotLayerWorldBounds } from '../layout/layerAlignDistribute';
import { assertShotEditable } from '../models/shotFinal';
import type { Project } from '../models/project';
import { prepareShotCamera, resolveLayerCameraTransform, setShotCameraKey } from '../shot-camera';
import { resolveTimelineFrameTime } from '../timeline/frame-grid';
import { projectAffinePoint } from '../../shared/affine-matrix';
import { konvaTransformToMatrix } from './StagePickService';

export type EnsembleRhythmCameraSelection = { layerId: string; keyTimeMs: number };

/** A selected local key, never a source-camera transfer or an inferred cut. */
export function assertEnsembleRhythmCameraKey(project: Project, shotId: string, input: EnsembleRhythmCameraSelection) {
  assertShotEditable(project, shotId);
  const shot = project.shots.find(row => row.id === shotId);
  const camera = shot?.camera;
  const key = camera?.keys.find(row => row.timeMs === input.keyTimeMs);
  if (!shot || camera?.mode !== 'manual' || camera.overrides?.length || shot.sharedSceneLink ||
      !key || key.dialogueAnchorId || key.timeMs >= shot.durationMs ||
      resolveTimelineFrameTime(key.timeMs, shot.durationMs) !== key.timeMs ||
      shot.effectCues?.some(cue => cue.cameraKeyTimes?.includes(key.timeMs)) ||
      !shot.layers.some(layer => layer.id === input.layerId && layer.source.kind === 'character'))
    throw Error('请选择当前镜头不含对白/接戏关联的已有手动机位键和明确演员，不新建或复制机位。');
  return { shot, key };
}

export function reframeEnsembleRhythmCamera(project: Project, shotId: string, actorEventId: string, input: EnsembleRhythmCameraSelection) {
  const { shot, key } = assertEnsembleRhythmCameraKey(project, shotId, input);
  const event = shot.timelineEvents.find(row => row.id === actorEventId && row.type === 'character-action');
  if (!event || key.timeMs < event.startMs || key.timeMs >= event.endMs)
    throw Error('本版动作不覆盖选定机位帧，无法按新演法重算构图。');
  const sample = (value: Project) => {
    const local = value.shots.find(row => row.id === shotId)!;
    const measurement = measureShotLayerWorldBounds(value, local, key.timeMs, [input.layerId]).measurements.get(input.layerId);
    if (!measurement || measurement.cameraSpace !== 'world' || measurement.evaluated.parentSpaceUnavailable ||
        measurement.evaluated.opacity <= 0)
      throw Error('选定演员在本版机位帧没有可核对的世界空间画面范围。');
    return { local, measurement, center: { x: measurement.worldBounds.centerX, y: measurement.worldBounds.centerY } };
  };
  const before = sample(project);
  const center = solveCameraCenterForWorldPoint(before.center.x, before.center.y, project.width, project.height,
    key.zoom, before.measurement.evaluated.effectiveDepth ?? 0, before.measurement.cameraSpace);
  if (!center) throw Error('此机位倍率下无法构图选定演员。');
  const draft = setShotCameraKey(project, shotId, key.timeMs, center);
  const after = sample(draft);
  const actualCamera = prepareShotCamera(draft, after.local, 'static')(key.timeMs);
  const transform = resolveLayerCameraTransform(after.measurement.evaluated, actualCamera, draft.width, draft.height);
  const actual = transform && projectAffinePoint(konvaTransformToMatrix(transform), after.center);
  const tolerance = 1e-5;
  if (!actual || Math.hypot(actual.x - draft.width / 2, actual.y - draft.height / 2) > tolerance ||
      Math.hypot(before.center.x - after.center.x, before.center.y - after.center.y) > tolerance)
    throw Error('本版正式机位不能保持所选演员的世界空间中心，保留原版。');
  return { project: draft, keyTimeMs: key.timeMs, layerId: input.layerId,
    worldCenter: before.center, projectedCenter: actual, coverage: 'authored-geometry-center' as const };
}
