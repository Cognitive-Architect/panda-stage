import { projectAffinePoint } from '../../shared/affine-matrix';
import type { Project, SharedSceneOverrideGroup } from '../models';
import { resolveLayerCameraTransform } from '../shot-camera';
import { frameTimeMs, lastValidFrameTime } from '../timeline/frame-grid';
import { LayerMotionService } from './LayerMotionService';
import { describeStageLayerTarget, resolveStagePickStack } from './StagePickService';
import { pushLocalOverrideToSharedScene, recordLocalOverrideOnLinkedShot } from './SharedSceneService';

const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export function sharedSceneChangedShots(before: Project, after: Project) {
  return after.shots.flatMap(shot => {
    const previous = before.shots.find(row => row.id === shot.id);
    if (!previous) return [];
    const layerIds = shot.layers.filter(layer => !equal(layer, previous.layers.find(row => row.id === layer.id))).map(row => row.id);
    const cameraChanged = !equal(shot.camera, previous.camera);
    return layerIds.length || cameraChanged ? [{ shotId: shot.id, name: shot.name, layerIds, cameraChanged }] : [];
  });
}

export function previewSharedScenePush(project: Project, shotId: string, memberId: string, groups: readonly SharedSceneOverrideGroup[]) {
  const source = project.shots.find(shot => shot.id === shotId);
  const link = source?.sharedSceneLink;
  if (!link || groups.length === 0 || groups.some(group => !link.memberOverrides[memberId]?.includes(group))) {
    throw new Error('请选择当前确实存在的局部覆盖。');
  }
  const candidate = pushLocalOverrideToSharedScene(project, shotId, memberId, groups);
  const affected = sharedSceneChangedShots(project, candidate.project);
  if (project.shotFinals?.some(final => final.shotId === shotId || affected.some(row => row.shotId === final.shotId))) {
    throw new Error('该共享回推会改变已定稿镜头，不能直接采纳。');
  }
  const linked = project.shots.filter(shot => shot.sharedSceneLink?.sharedSceneId === link.sharedSceneId).map(shot => ({
    shotId: shot.id, name: shot.name,
    protectedGroups: shot.id === shotId ? [] : groups.filter(group => shot.sharedSceneLink?.memberOverrides[memberId]?.includes(group)),
    affected: affected.some(row => row.shotId === shot.id),
  }));
  return { project: candidate.project, affected, linked };
}
export interface SharedSceneViewPair {
  readonly sourceShotId: string;
  readonly sourceFrame: number;
  readonly targetShotId: string;
  readonly targetFrame: number;
  readonly memberId: string;
}
function sample(project: Project, shotId: string, memberId: string, frame: number) {
  const shot = project.shots.find(row => row.id === shotId);
  const layerId = shot?.sharedSceneLink?.memberLayerIds[memberId];
  if (!shot || !layerId || !Number.isSafeInteger(frame) || frame < 0) throw new Error('请选择有效的共享成员和画格。');
  const timeMs = frameTimeMs(frame, project.fps);
  if (timeMs > lastValidFrameTime(shot.durationMs - 1, project.fps)) throw new Error('画格超出镜头可播放范围。');
  const target = describeStageLayerTarget({ project, shotId, layerId, timeMs });
  return { ...target, timeMs, frame };
}
function pair(project: Project, input: SharedSceneViewPair) {
  const a = sample(project, input.sourceShotId, input.memberId, input.sourceFrame);
  const b = sample(project, input.targetShotId, input.memberId, input.targetFrame);
  if (a.shot.id === b.shot.id || a.shot.sharedSceneLink?.sharedSceneId !== b.shot.sharedSceneLink?.sharedSceneId) {
    throw new Error('请选择同一共享布景的两个不同镜头。');
  }
  return [a, b] as const;
}
function evidence(project: Project, row: ReturnType<typeof sample>) {
  const { shot, layer, evaluated, camera, description, timeMs, frame } = row;
  const projected = !!resolveLayerCameraTransform(evaluated, camera, project.width, project.height);
  const visible = projected && evaluated.visible && evaluated.opacity > 0 && !evaluated.control &&
    !description.parentSpaceUnavailable && !description.missingAssetIds.length;
  const marks = layer.contactMarks?.map(mark => ({
    id: mark.id, name: mark.name, kind: mark.kind,
    world: projectAffinePoint(description.worldMatrix, mark.start),
    worldEnd: mark.end ? projectAffinePoint(description.worldMatrix, mark.end) : null,
    display: visible ? projectAffinePoint(description.displayMatrix, mark.start) : null,
    displayEnd: visible && mark.end ? projectAffinePoint(description.displayMatrix, mark.end) : null,
  })) ?? [];
  const origin = description.editablePivot.stage;
  const stack = visible ? resolveStagePickStack({ project, shotId: shot.id, timeMs, point: origin }).items
    .map(item => ({ layerId: item.layerId, name: item.name, zIndex: item.zIndex, depth: item.effectiveDepth })) : [];
  const distances = Object.entries(shot.sharedSceneLink!.memberLayerIds).flatMap(([memberId, otherId]) => {
    if (otherId === layer.id || otherId === shot.backgroundLayerId) return [];
    try {
      const other = sample(project, shot.id, memberId, frame);
      if (!other.evaluated.visible || other.evaluated.opacity <= 0 || other.description.parentSpaceUnavailable ||
        other.description.missingAssetIds.length || other.evaluated.control ||
        !resolveLayerCameraTransform(other.evaluated, other.camera, project.width, project.height)) return [];
      return [{ layerId: otherId, name: other.layer.name,
        displayPx: Math.hypot(origin.x - other.description.editablePivot.stage.x, origin.y - other.description.editablePivot.stage.y) }];
    } catch { return []; }
  });
  return { shotId: shot.id, shotName: shot.name, layerId: layer.id, layerName: layer.name, timeMs, frame,
    visible, world: description.editablePivot.world, display: visible ? origin : null,
    rotationDeg: evaluated.rotationDeg, flipX: description.flipX, marks, stack, distances: visible ? distances : [],
    basis: 'native-2d-geometry-not-pixel-occlusion' as const };
}
export function inspectSharedSceneViews(project: Project, input: SharedSceneViewPair) {
  return pair(project, input).map(row => evidence(project, row));
}

/** Explicit start pose only, never infer a door's state from its name or replace authored motion. */
export function previewSharedDoorContinuation(project: Project, input: SharedSceneViewPair, hingeMarkId: string) {
  const [source, target] = pair(project, input);
  const a = source.layer, b = target.layer;
  const anchor = a.contactMarks?.find(mark => mark.id === hingeMarkId && mark.kind === 'hinge');
  const targetAnchor = b.contactMarks?.find(mark => mark.id === hingeMarkId && mark.kind === 'hinge');
  const assetId = a.source.kind === 'asset' ? a.source.assetId : null;
  const sourceAsset = project.assets.find(asset => asset.id === assetId);
  const unsupported = (layer: typeof a) => layer.parentLayerId || layer.parentKeys?.length || layer.parentSpaceOffset ||
    layer.parentAttachment || layer.animationTimeLink || layer.doorGrip || layer.pinWarp || layer.contactPasses?.length;
  if (input.targetFrame !== 0 || !anchor || !equal(anchor, targetAnchor) || !sourceAsset || sourceAsset.kind !== 'image' ||
    !equal(a.source, b.source) || unsupported(a) || unsupported(b) || b.locked ||
    target.shot.backgroundLayerId === b.id || source.shot.backgroundLayerId === a.id ||
    target.shot.sharedSceneLink?.memberOverrides[input.memberId]?.some(group => group === 'transform' || group === 'source') ||
    project.shotFinals?.some(row => row.shotId === target.shot.id) ||
    b.shotMotion?.tracks.length || target.shot.timelineEvents.some(event => event.layerId === b.id) ||
    target.shot.layers.some(layer => layer.parentLayerId === b.id || layer.parentKeys?.some(key => key.parentLayerId === b.id)) ||
    source.description.flipX !== target.description.flipX || source.description.cameraSpace !== 'world' ||
    target.description.cameraSpace !== 'world' || source.description.missingAssetIds.length || target.description.missingAssetIds.length) {
    throw new Error('仅可延续同一无父级门素材、同一门轴标记、无既有目标动作的首帧；其余情况请保留原镜逐帧制作。');
  }
  const pose = source.evaluated;
  const moved = new LayerMotionService().applyTransform(project, { shotId: target.shot.id, layerId: b.id, timeMs: 0, autoKey: false },
    { x: pose.x, y: pose.y, scaleX: pose.scaleX, scaleY: pose.scaleY, rotationDeg: pose.rotationDeg });
  const candidate = recordLocalOverrideOnLinkedShot(moved, target.shot.id, b.id, ['transform']);
  const actual = sample(candidate, target.shot.id, input.memberId, 0);
  const sourceMatrix = source.description.worldMatrix, targetMatrix = actual.description.worldMatrix;
  if (Object.keys(sourceMatrix).some(key => {
    const k = key as keyof typeof sourceMatrix;
    return Math.abs(sourceMatrix[k] - targetMatrix[k]) > 1e-5;
  }) || !equal(project.sharedScenes, candidate.sharedScenes) ||
    candidate.shots.some(shot => shot.id !== target.shot.id && !equal(shot, project.shots.find(row => row.id === shot.id))) ||
    !equal(target.shot.layers.filter(layer => layer.id !== b.id), actual.shot.layers.filter(layer => layer.id !== b.id))) {
    throw new Error('不能无损延续门的原始空间姿态。');
  }
  return { project: candidate, before: evidence(project, target), after: evidence(candidate, actual) };
}
