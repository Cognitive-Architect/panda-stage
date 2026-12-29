import { CrowdReactionEditSchema, type CrowdReactionEdit, type CrowdLane } from '../models/crowdReaction';
import type { Project, Shot } from '../models';
import { assertShotEditable } from '../models/shotFinal';
import { measureShotLayerWorldBounds } from '../layout/layerAlignDistribute';
import { planStandingPlacement } from '../layout/standingPlacement';
import { resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { upsertCharacterActionEvent } from '../services/CharacterActionEventService';
import { LayerService } from '../services/LayerService';
import { AudioClipService } from '../services/AudioClipService';
import { planCrowdGuest } from './crowd-guest';
import { planCrowdCast } from './crowd-cast';
import { preserveShotTakes } from '../services/ShotTakeService';
import { frameTimeMs } from '../timeline/frame-grid';

let layers: LayerService | undefined;
const layerService = () => (layers ??= new LayerService());
const shotIn = (project: Project, id: string) => {
  const shot = project.shots.find(row => row.id === id);
  if (!shot) throw Error('找不到群演所在镜头。');
  return shot;
};
function atFrame(project: Project, shot: Shot, frame: number) {
  const timeMs = frameTimeMs(frame, project.fps);
  if (timeMs >= shot.durationMs) throw Error('所选帧超出镜头范围。');
  return timeMs;
}
/** Membership is native parenting, not an extra group list or action scheduler. */
export function crowdMembers(shot: Shot, controllerId: string, timeMs: number) {
  if (!shot.layers.some(row => row.id === controllerId && row.source.kind === 'control')) return [];
  return shot.layers.filter(row => row.source.kind === 'character' && resolveLayerParentBindingAtTime(row, timeMs).parentLayerId === controllerId);
}
function orderedMembers(project: Project, shot: Shot, ids: readonly string[], timeMs: number, reverse: boolean) {
  const { measurements, skipped } = measureShotLayerWorldBounds(project, shot, timeMs, ids);
  if (skipped.length || measurements.size !== ids.length || [...measurements.values()].some(row => row.cameraSpace !== 'world')) {
    throw Error('请选当前帧可见、可独立编辑的世界空间角色。');
  }
  const rows = ids.map(id => measurements.get(id)!).sort((a, b) => a.worldBounds.centerX - b.worldBounds.centerX || a.layerId.localeCompare(b.layerId));
  return (reverse ? rows.reverse() : rows).map(row => row.layerId);
}
function groupImpact(shot: Shot, ids: string[]) {
  const selected = new Set(ids);
  const layers = new Map(shot.layers.map(row => [row.id, row]));
  const affectedByGroup = (id: string, visited = new Set<string>()): boolean => {
    if (selected.has(id)) return true;
    if (visited.has(id)) return false;
    visited.add(id);
    const layer = layers.get(id);
    const possibleParents = [layer?.parentLayerId, ...(layer?.parentKeys ?? []).map(key => key.parentLayerId)];
    return possibleParents.some(parent => parent && affectedByGroup(parent, visited));
  };
  return affectedByGroup;
}
function form(project: Project, shot: Shot, ids: string[], timeMs: number, lane: CrowdLane, autoKey: boolean) {
  const affectedByGroup = groupImpact(shot, ids);
  if (lane.protectedLayerIds.some(id => affectedByGroup(id))) throw Error('主角留白对象不能是群演或受群演父级带动的后代。');
  const plan = planStandingPlacement(project, { shotId: shot.id, layerIds: ids, timeMs, autoKey,
    leftXRatio: lane.left, rightXRatio: lane.right, groundYRatio: lane.ground, canvasWidth: project.width, canvasHeight: project.height });
  if (!plan.ok || !plan.candidateProject || plan.skipped.length) throw Error(plan.error ?? '部分群演不能安全排位；未写入。');
  if (lane.protectedLayerIds.length) {
    const protectedBounds = measureShotLayerWorldBounds(project, shot, timeMs, lane.protectedLayerIds);
    if (protectedBounds.skipped.length || protectedBounds.measurements.size !== lane.protectedLayerIds.length ||
      [...protectedBounds.measurements.values()].some(row => row.cameraSpace !== 'world')) throw Error('主角留白对象须有可用的同一世界空间范围；不能直接比较屏幕固定对象。');
    const afterProtected = measureShotLayerWorldBounds(plan.candidateProject, shotIn(plan.candidateProject, shot.id), timeMs, lane.protectedLayerIds);
    if (afterProtected.skipped.length || afterProtected.measurements.size !== protectedBounds.measurements.size ||
      [...protectedBounds.measurements.values()].some(row => {
        const after = afterProtected.measurements.get(row.layerId);
        return !after || after.cameraSpace !== row.cameraSpace || Object.entries(row.worldMatrix).some(([key, value]) =>
          Math.abs(after.worldMatrix[key as keyof typeof row.worldMatrix] - value) > 1e-6);
      })) throw Error('候选站位会移动留白主角，未写入。');
    for (const item of plan.items) for (const actor of protectedBounds.measurements.values()) {
      const a = item.targetBounds, b = actor.worldBounds;
      if (a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY) throw Error('群演站位占用留白主角的画面区域，请调整范围。');
    }
  }
  return plan.candidateProject;
}

/** All generated reaction segments are normal actor-local events. Grouping, formation,
 * release and sound use the existing native paths; no new persisted scheduler. */
export function planCrowdReaction(project: Project, shotId: string, raw: CrowdReactionEdit) {
  const edit = CrowdReactionEditSchema.parse(raw);
  const shot = shotIn(project, shotId);
  assertShotEditable(project, shot.id);
  if (edit.kind === 'cast') {
    const timeMs = atFrame(project, shot, edit.frame);
    return planCrowdCast(project, shot, edit, timeMs, layerService());
  }
  if (edit.kind === 'guest') {
    if (shot.sharedSceneLink) throw Error('请先选独立镜头。');
    const timeMs = atFrame(project, shot, edit.frame);
    let next = project;
    if (edit.controllerId) {
      const member = crowdMembers(shot, edit.controllerId, timeMs).find(row => row.id === edit.layerId);
      if (!member || member.locked || member.parentKeys?.some(key => key.timeMs >= timeMs) ||
        !shot.layers.some(row => row.id === edit.controllerId && row.source.kind === 'control' && !row.locked))
        throw Error('找不到可单独调整的群演，请核对挂接与锁定。');
      next = layerService().setParentKey(project, shotId, member.id, timeMs, null, { depthMode: 'preserve' });
    }
    const result = planCrowdGuest(next, shotId, timeMs, edit);
    return { ...result, project: preserveShotTakes(project, result.project) };
  }
  if (shot.sharedSceneLink) throw Error('请在独立镜头内调度群演。');
  if (edit.kind === 'sound') {
    const clip = shot.audioClips.find(row => row.id === edit.clipId && row.role === 'sfx');
    if (!clip) throw Error('请选择已独立编排的群声或环境音片段，不能关闭对白。');
    return { project: preserveShotTakes(project, new AudioClipService().setMuted(project, { shotId, clipId: clip.id, muted: edit.muted })),
      receipt: { kind: edit.kind, clipId: clip.id, muted: edit.muted } };
  }
  if (edit.kind === 'extract' || edit.kind === 'reform') {
    const timeMs = atFrame(project, shot, edit.frame);
    const controller = shot.layers.find(row => row.id === edit.controllerId && row.source.kind === 'control');
    if (!controller || controller.locked) throw Error('请选择未锁定的群演控制层。');
    const members = crowdMembers(shot, controller.id, timeMs);
    if (edit.kind === 'extract') {
      const chosen = members.find(row => row.id === edit.layerId);
      if (!chosen || chosen.locked || chosen.parentKeys?.some(key => key.timeMs >= timeMs)) throw Error('角色已脱组、锁定或存在该帧及后续交接，请保留原动作。');
      const next = layerService().setParentKey(project, shotId, chosen.id, timeMs, null, { depthMode: 'preserve' });
      return { project: preserveShotTakes(project, next), receipt: { kind: edit.kind, layerId: chosen.id, controllerId: controller.id, timeMs } };
    }
    const moving = members.filter(row => !row.locked && !controller.crowdPilot?.pinned.includes(row.id));
    if (moving.length < 2) throw Error('当前帧需要至少两名未锁定的组内群演。');
    const order = orderedMembers(project, shot, moving.map(row => row.id), timeMs, edit.reverse);
    const next = form(project, shot, order, timeMs, edit.lane, true);
    return { project: preserveShotTakes(project, next), receipt: { kind: edit.kind, controllerId: controller.id, orderedLayerIds: order, timeMs } };
  }
  const ids = edit.members.filter(row => !row.excluded).map(row => row.layerId);
  const affected = groupImpact(shot, ids);
  for (const row of edit.members) {
    if (row.excluded && (row.actionId !== null || affected(row.layerId) ||
        !shot.layers.some(layer => layer.id === row.layerId && layer.source.kind === 'character'))) {
      throw Error('独立角色须保留原动作，且不能由当前群演带动。');
    }
  }
  if (ids.length < 2) throw Error('请至少选两位参与编排的角色。');
  if (new Set(edit.members.map(row => row.layerId)).size !== edit.members.length || !edit.members.some(row => row.actionId !== null)) throw Error('参与者不可重复，至少选择一个实际反应动作。');
  const actors = ids.map(id => shot.layers.find(row => row.id === id));
  if (actors.some(row => !row || row.source.kind !== 'character' || row.locked || row.parentLayerId || row.parentKeys?.length || row.parentAttachment || row.endEffectorLocks?.length)) {
    throw Error('请先选择未绑定、无独立接触锁且未锁定的角色，保留其他正式演法。');
  }
  const timeMs = atFrame(project, shot, edit.firstFrame);
  const physicalOrder = orderedMembers(project, shot, ids, timeMs, false);
  const order = edit.direction === 'right-left' ? [...physicalOrder].reverse() : physicalOrder;
  const reactions = order.map((layerId, index) => {
    const { actionId, amplitudeScale, delayFrames, directionSign } = edit.members.find(row => row.layerId === layerId)!;
    const first = edit.firstFrame + index * edit.gapFrames + (delayFrames ?? 0);
    const startMs = frameTimeMs(first, project.fps);
    const endMs = frameTimeMs(first + edit.durationFrames, project.fps);
    if (actionId && (endMs > shot.durationMs || shot.timelineEvents.some(row => row.type === 'character-action' && row.layerId === layerId && row.startMs < endMs && row.endMs > startMs))) {
      throw Error('错峰区间超出镜头或与已有角色动作重叠；未覆盖原表演。');
    }
    return { layerId, actionId, startMs, endMs, ...(directionSign === -1 ? { directionSign } : {}), ...(amplitudeScale !== undefined && amplitudeScale !== 1 ? { amplitudeScale } : {}) };
  });
  let next = edit.lane ? form(project, shot, physicalOrder, timeMs, edit.lane, false) : project;
  const service = layerService();
  const bound = service.createControllerAndBindLayers(next, shot.id, order, timeMs);
  next = service.renameContentLayers(bound.project, shot.id, new Map([[bound.layer.id, '群演控制层']]));
  for (const row of reactions) if (row.actionId) next = upsertCharacterActionEvent(next, shot.id, row.layerId,
    { actionId: row.actionId, startMs: row.startMs, endMs: row.endMs, amplitudeScale: row.amplitudeScale, directionSign: row.directionSign, name: '群演错峰反应' });
  return { project: preserveShotTakes(project, next), receipt: { kind: edit.kind, controllerId: bound.layer.id, reactions } };
}
