import type { Layer, Project, Shot } from '../models';
import { resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { lastValidFrameTime, resolveTimelineFrameTime } from '../timeline/frame-grid';
import { invertAffineMatrix, projectAffinePoint } from '../../shared/affine-matrix';
import { LayerService } from './LayerService';

export type PropGroupLayout = { columns: number; spacing: number; reverse?: boolean };
const layers = new LayerService();
function grid(index: number, count: number, { columns, spacing }: PropGroupLayout) {
  return { x: (index % columns - (Math.min(columns, count) - 1) / 2) * spacing,
    y: (Math.floor(index / columns) - (Math.ceil(count / columns) - 1) / 2) * spacing };
}
function validateLayout({ columns, spacing }: PropGroupLayout) {
  if (!Number.isInteger(columns) || columns < 1 || columns > 99 || !Number.isFinite(spacing) || spacing <= 0 || spacing > 1920) {
    throw new Error('请输入 1–99 列及有效间距。');
  }
}
function shotFor(project: Project, shotId: string): Shot {
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot || shot.sharedSceneLink) throw new Error('请选择一个独立镜头。');
  return shot;
}
function plainBitmap(layer: Layer) {
  return layer.source.kind === 'asset' && !layer.particleEmitter && !layer.maskTargets && !layer.visualPlaceholder;
}

/** Native stable child identity is the base parent relation, even when a timed parent key detaches it. */
export function propGroupMembers(shot: Shot, groupId: string) {
  if (!shot.layers.some(row => row.id === groupId && row.source.kind === 'control' && !row.adjustment)) return [];
  return shot.layers.filter(row => row.parentLayerId === groupId && row.id !== shot.backgroundLayerId && plainBitmap(row))
    .sort((a, b) => a.zIndex - b.zIndex || a.id.localeCompare(b.id));
}
function groupFor(shot: Shot, groupId: string) {
  const group = shot.layers.find(row => row.id === groupId && row.source.kind === 'control' && !row.adjustment);
  if (!group || group.locked) throw new Error('请选择未锁定的控制组。');
  return group;
}

function layoutFrame(shot: Shot, timeMs: number) {
  if (!Number.isFinite(timeMs) || timeMs < 0 || timeMs >= shot.durationMs) throw new Error('请选择镜头内的有效帧。');
  return Math.min(resolveTimelineFrameTime(timeMs, shot.durationMs), lastValidFrameTime(shot.durationMs - 1));
}
function parkedDependency(shot: Shot, layerId: string) {
  const retained = shot.retainedBeyondDuration;
  return Boolean(retained && (retained.timelineEvents.some(event => event.layerId === layerId) ||
    [...retained.motionKeys, ...(retained.depthKeys ?? []), ...(retained.parentKeys ?? []), ...(retained.controllerKeys ?? [])]
      .some(entry => entry.layerId === layerId) ||
    retained.parentKeys?.some(entry => entry.key.parentLayerId === layerId)));
}

export class PropGroupService {
  create(project: Project, shotId: string, input: PropGroupLayout & { assetId: string; count: number; scale: number; x: number; y: number }) {
    shotFor(project, shotId);
    validateLayout(input);
    if (!Number.isInteger(input.count) || input.count < 1 || input.count > 99) throw new Error('一次可铺设 1–99 件道具。');
    let candidate = project;
    const memberIds: string[] = [];
    for (let i = 0; i < input.count; i++) {
      const offset = grid(i, input.count, input);
      const placed = layers.createFromAsset(candidate, shotId, { version: 2, type: 'asset-image', assetId: input.assetId,
        position: { x: input.x + offset.x, y: input.y + offset.y } });
      candidate = layers.updateTransform(placed.project, shotId, placed.layer.id, {
        x: input.x + offset.x, y: input.y + offset.y, scale: input.scale, rotationDeg: 0, flipX: false, opacity: 1 });
      memberIds.push(placed.layer.id);
    }
    const bound = layers.createControllerAndBindLayers(candidate, shotId, memberIds, 0, undefined, { x: input.x, y: input.y });
    const names = new Map(memberIds.map((id, i) => [id, `小道具 ${i + 1}`]));
    names.set(bound.layer.id, '小道具组');
    return { project: layers.renameContentLayers(bound.project, shotId, names), groupId: bound.layer.id, memberIds };
  }

  layout(project: Project, shotId: string, groupId: string, input: PropGroupLayout, timeMs = 0) {
    const shot = shotFor(project, shotId);
    groupFor(shot, groupId); validateLayout(input);
    const time = layoutFrame(shot, timeMs);
    const members = propGroupMembers(shot, groupId);
    // A returned member may participate in layout only from the current group segment.
    // Historical contacts/root keys are untouched; future or parked authored work stays protected.
    const ordinary = members.filter(row => {
      const binding = resolveLayerParentBindingAtTime(row, time);
      const returned = binding.source === 'key' && binding.parentLayerId === groupId &&
        row.parentKeys?.some(key => key.timeMs < binding.keyTimeMs! && key.parentLayerId !== groupId);
      if (row.locked || binding.parentLayerId !== groupId || binding.parentAttachment || row.parentAttachment ||
          parkedDependency(shot, row.id) || row.proceduralMotion?.length || row.animationTimeLink ||
          row.creativeActionBindings?.length || row.controllerTracks?.length ||
          shot.layers.some(child => child.parentLayerId === row.id || child.parentKeys?.some(key => key.parentLayerId === row.id))) return false;
      if (returned) return !row.parentKeys?.some(key => key.timeMs > time) &&
        !row.shotMotion?.tracks.some(track => track.keys.some(key => key.timeMs > time)) &&
        !row.depthKeys?.some(key => key.timeMs > time) &&
        !row.contactPasses?.some(pass => pass.endMs > time) &&
        !shot.timelineEvents.some(event => event.layerId === row.id && event.endMs > time);
      return !row.parentKeys?.length && !row.shotMotion?.tracks.length && !row.depthKeys?.length &&
        !row.contactPasses?.length && !row.contactMarks?.length && !shot.timelineEvents.some(event => event.layerId === row.id);
    });
    if (!ordinary.length) throw new Error('没有可安全重排的普通组员。');
    const ordered = input.reverse ? [...ordinary].reverse() : ordinary;
    let candidate = project;
    for (const [index, member] of ordered.entries()) {
      const local = grid(index, ordered.length, input);
      if (member.parentKeys?.length) {
        const binding = resolveLayerParentBindingAtTime(member, time);
        candidate = layers.setParentKey(candidate, shotId, member.id, time, groupId, {
          depthMode: binding.depthMode, parentLocalPosition: local,
        });
      } else {
        const inverse = member.parentSpaceOffset ? invertAffineMatrix(member.parentSpaceOffset) : undefined;
        if (member.parentSpaceOffset && !inverse) throw new Error('组员变换无法反算。');
        candidate = layers.updatePosition(candidate, shotId, member.id, inverse ? projectAffinePoint(inverse, local) : local);
      }
    }
    const movedIds = ordinary.map(row => row.id);
    return { project: candidate, movedIds, protectedIds: members.filter(row => !movedIds.includes(row.id)).map(row => row.id) };
  }

  switchMember(project: Project, shotId: string, groupId: string, memberId: string, timeMs: number, action: 'independent' | 'return') {
    const shot = shotFor(project, shotId);
    groupFor(shot, groupId);
    const member = propGroupMembers(shot, groupId).find(row => row.id === memberId);
    if (!member || member.locked || member.parentAttachment) throw new Error('请选择组内未锁定的小道具。');
    const time = layoutFrame(shot, timeMs);
    const binding = resolveLayerParentBindingAtTime(member, time);
    const grouped = binding.parentLayerId === groupId && !binding.parentAttachment;
    if ((action === 'independent') !== grouped) throw new Error('此帧组员状态与所选操作不一致。');
    if (parkedDependency(shot, member.id) || member.parentKeys?.some(key => key.timeMs >= time)) throw new Error('此帧或后续已有交接，请先在原生父级轨检查，避免覆盖独立轨迹。');
    return layers.setParentKey(project, shotId, member.id, time, action === 'independent' ? null : groupId);
  }
}
