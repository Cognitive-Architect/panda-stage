import { setTargetKeyEasing } from '../animation-track-ops';
import { layerRootMotionClip } from '../layer-animation';
import { resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { sameAnimationTarget, type AnimationTargetRef } from '../models/animationCore';
import type { Project } from '../models/project';
import { resolveCharacterPartVisualSource } from '../models/character';
import { assertShotEditable } from '../models/shotFinal';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { frameIndexForTimeMs, frameTimeMs, isValidFrameTime, lastValidFrameTime } from '../timeline/frame-grid';
import { replaceLayerAnimation } from './replaceLayerAnimation';
import { resolveStagePickOccurrence } from './StagePickService';

export type ReviewTweenSide = 'before' | 'after';
export interface ReviewNeighborTweenInput {
  shotId: string;
  markId: string;
  /** Explicit Part selection; omission targets the marked ordinary bitmap prop. */
  partId?: string;
  side: ReviewTweenSide;
}

function reviewTarget(project: Project, shotId: string, markId: string) {
  const shot = project.shots.find(row => row.id === shotId);
  const mark = shot?.reviewMarks?.find(row => row.id === markId);
  if (!shot || !mark || !isValidFrameTime(mark.timeMs) || mark.timeMs > lastValidFrameTime(shot.durationMs)) {
    throw new Error('批注或其中心帧已失效。');
  }
  if (mark.occurrence) {
    const resolved = resolveStagePickOccurrence(project, shotId, mark.occurrence);
    if (resolved.occurrence?.takeId || mark.occurrence.takeId) throw new Error('请先回到批注所指的独立演法镜头。');
  }
  const layer = shot.layers.find(row => row.id === mark.target?.layerId);
  if (!layer || layer.id === shot.backgroundLayerId) throw new Error('请将批注定位到可独立编辑的对象。');
  return { shot, mark, layer };
}

/** Actual neighboring frame times on the same saved review anchor, never a second playhead. */
export function reviewNeighborFrames(project: Project, shotId: string, markId: string) {
  const { shot, mark } = reviewTarget(project, shotId, markId);
  const frame = frameIndexForTimeMs(mark.timeMs, project.fps);
  const next = frameTimeMs(frame + 1, project.fps);
  return { centerMs: mark.timeMs, ...(frame > 0 ? { beforeMs: frameTimeMs(frame - 1, project.fps) } : {}),
    ...(next <= lastValidFrameTime(shot.durationMs, project.fps) ? { afterMs: next } : {}) };
}

export function reviewNeighborParts(project: Project, shotId: string, markId: string) {
  const { layer } = reviewTarget(project, shotId, markId);
  const character = project.characters.find(row => layer.source.kind === 'character' && row.id === layer.source.characterId);
  if (character?.mode !== 'adaptive-parts' || activeRiglessAppearance(character, layer)) return [];
  const rig = resolveEffectiveRig(character, layer);
  return rig.parts.filter(part => part.visible && resolveCharacterPartVisualSource(part).kind === 'image' && !rig.bitmapSkins?.some(s => s.partId === part.partId) && !rig.vectorSkins?.some(s => s.partId === part.partId))
    .map(part => ({ id: part.partId, name: part.displayName ?? part.partId }));
}

/** Use the original property-track interpolation, changing only the outgoing
 * interval on one side of an explicitly authored center position key. Every
 * authored value, the other side, and other tracks remain the original. */
export function planReviewNeighborTween(project: Project, input: ReviewNeighborTweenInput) {
  const { shot, mark, layer } = reviewTarget(project, input.shotId, input.markId);
  assertShotEditable(project, shot.id);
  if (shot.sharedSceneLink || project.shotTakes?.some(row => row.shotId === shot.id) ||
    (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === shot.id)).length > 1) {
    throw new Error('此源镜头被共用；请先给本次出镜另留独立镜头。');
  }
  if (layer.locked || layer.maskTargets?.length || layer.pinWarp || layer.proceduralMotion?.length || layer.effectStack?.length || layer.visualEffects ||
    shot.layers.some(row => row.maskTargets?.includes(layer.id))) {
    throw new Error('该对象已锁定或有特殊形变/效果，请在普通原生位移轨上调整。');
  }
  if (input.partId ? !reviewNeighborParts(project, shot.id, mark.id).some(part => part.id === input.partId) : layer.source.kind !== 'asset') {
    throw new Error('请选择批注中的普通道具或明确的角色部件。');
  }
  const target: AnimationTargetRef = input.partId ? { kind: 'character-part', layerId: layer.id, partId: input.partId } : { kind: 'layer', layerId: layer.id };
  const clip = input.partId ? layer.shotMotion : layerRootMotionClip(layer);
  if (!clip) throw new Error('先在批注中心帧手调位置并记录原生关键帧。');
  const centerMs = mark.timeMs;
  const changes: { property: string; fromMs: number; toMs: number }[] = [];
  const easing = input.side === 'before' ? 'ease-out' : 'ease-in';
  let centerKeys = 0;
  const tracks = clip.tracks.map(track => {
    if (!sameAnimationTarget(track.target, target) || (track.property !== 'transform.offsetX' && track.property !== 'transform.offsetY')) return track;
    const centerIndex = track.keys.findIndex(key => key.timeMs === centerMs);
    if (centerIndex < 0) return track;
    centerKeys++;
    const from = input.side === 'before' ? track.keys[centerIndex - 1] : track.keys[centerIndex];
    const to = input.side === 'before' ? track.keys[centerIndex] : track.keys[centerIndex + 1];
    if (!from || !to || from.value === to.value || frameIndexForTimeMs(to.timeMs) - frameIndexForTimeMs(from.timeMs) < 2) return track;
    if (from.dialogueAnchorId || track.localControllerBakeId) throw new Error('相邻区段有对白锚点或控制器生成记录，保留该区段。');
    if (shot.timelineEvents.some(event => event.layerId === layer.id && event.startMs < to.timeMs && event.endMs > from.timeMs &&
      (event.type === 'move' || event.type === 'character-action'))) throw new Error('相邻区段有其他动作驱动，未覆盖原演法。');
    if (shot.layers.some(row => [from.timeMs, ...(row.parentKeys ?? []).filter(key => key.timeMs > from.timeMs && key.timeMs <= to.timeMs).map(key => key.timeMs)].some(time => {
      const parent = resolveLayerParentBindingAtTime(row, time);
      return parent.parentLayerId === layer.id && (!input.partId || parent.parentAttachment?.target.kind === 'character-part' && parent.parentAttachment.target.partId === input.partId);
    }))) throw new Error('目标带有其他挂接图层，请使用正式联动调整。');
    const changed = setTargetKeyEasing([track], target, from.timeMs, easing)[0]!;
    if (changed !== track) changes.push({ property: track.property, fromMs: from.timeMs, toMs: to.timeMs });
    return changed;
  });
  if (!centerKeys) throw new Error('先在批注中心帧手调位置并记录原生关键帧，不会替换其当前姿势。');
  return { project: changes.length ? replaceLayerAnimation(project, shot.id, layer.id, { ...clip, tracks }) : project,
    centerMs, side: input.side, target, changes };
}
