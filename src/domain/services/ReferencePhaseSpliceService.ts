import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { actionDefinitionHash } from './BorrowedCharacterAction';
import { resolveImageSequenceReferenceFrame, resolveVideoReferenceFrame } from '../../shared/fla-video-clock';
import { characterActionMaskBoneIds, characterActionMaskPartIds } from '../character-action-mix';
import { resolveCharacterActionSourceSample } from '../character-action-source-time';
import { resolveEffectiveRig, activeRiglessAppearance } from '../selectors/layerCharacterAppearance';
import { characterBoneProtectedPartIds } from '../character-bone-pose';
import { CHARACTER_ACTION_SOURCE_MAX_RATE, CHARACTER_ACTION_SOURCE_MIN_RATE } from '../constants';
import { ProjectSchema, type Project, type Shot, type Layer } from '../models';
import { CharacterActionEventSchema } from '../models/character-performance-event';
import type { AdaptivePartsCharacter } from '../models/character';
import type { CharacterActionEvent } from '../models/timeline-event';
import type { FootContact } from '../models/effectCue';
import { ReferencePhaseEvidenceSchema, type ReferencePhasePick } from '../models/referencePhase';
import { frameIndexForTimeMs, frameTimeMs, isValidFrameTime } from '../timeline/frame-grid';
import { applyCharacterActionEventSourceMapping } from './CharacterActionCopyService';
import { upsertCharacterActionEvent } from './CharacterActionEventService';

type Address = ReferencePhasePick['source'];
class UnavailablePhase extends Error {
  constructor(message: string) { super(message); this.name = 'UnavailablePhase'; }
}
const unsupported = (message: string): never => { throw new UnavailablePhase(message); };
const samePair = (left: FootContact, right: FootContact) =>
  left.side === right.side && left.occurrence === right.occurrence;
const reliable = (contact: FootContact) => contact.origin !== 'inferred';

function readAddress(project: Project, address: Address) {
  const shot = project.shots.find(row => row.id === address.shotId);
  const layer = shot?.layers.find(row => row.id === address.layerId);
  const owner = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const actor = project.characters.find(character => character.id === owner);
  const event = shot?.timelineEvents.find((item): item is CharacterActionEvent =>
    item.type === 'character-action' && item.layerId === address.layerId && item.id === address.eventId);
  const start = shot?.timelineMarkers?.find(marker => marker.id === address.startMarkerId && marker.footContact?.layerId === address.layerId);
  const end = shot?.timelineMarkers?.find(marker => marker.id === address.endMarkerId && marker.footContact?.layerId === address.layerId);
  if (!shot || !layer || actor?.mode !== 'adaptive-parts' || !event || !start?.footContact || !end?.footContact) {
    throw new UnavailablePhase('缺少同一动作和角色上的阶段边界。请先手标或校正原帧。');
  }
  if (start.timeMs < event.startMs || start.timeMs >= end.timeMs || end.timeMs > event.endMs ||
    !isValidFrameTime(start.timeMs) || !isValidFrameTime(end.timeMs) || !samePair(start.footContact, end.footContact) ||
    !reliable(start.footContact) || !reliable(end.footContact)) {
    throw new UnavailablePhase('两端必须是同侧同次、已核对且落在动作内的事件；未配对时保留原版。');
  }
  return { shot, layer, actor, event, start: { ...start, contact: start.footContact }, end: { ...end, contact: end.footContact } };
}

const transformFields = ['rotationDeg', 'offsetX', 'offsetY', 'scaleX', 'scaleY'] as const;

function hasControllerConflict(rig: AdaptivePartsCharacter, layer: Layer, parts: ReadonlySet<string>,
  bones: ReadonlySet<string> | null, startMs: number, endMs: number): boolean {
  const activeIds = new Set([...Object.keys(layer.controllerValues ?? {}),
    ...(layer.controllerTracks ?? []).map(track => track.controllerId)]);
  if (!activeIds.size) return false;
  const boneById = new Map(rig.bones?.map(bone => [bone.id, bone]));
  const affectedBones = new Set(bones ?? []);
  for (const bone of rig.bones ?? []) if (bone.partId && parts.has(bone.partId)) affectedBones.add(bone.id);
  for (const skin of rig.vectorSkins ?? []) if (parts.has(skin.partId)) {
    for (const id of skin.boneIds) affectedBones.add(id);
  }
  for (const skin of rig.bitmapSkins ?? []) if (parts.has(skin.partId)) {
    for (const binding of skin.bindBones) affectedBones.add(binding.boneId);
  }
  for (const id of affectedBones) {
    const parent = boneById.get(id)?.parentBoneId;
    if (parent) affectedBones.add(parent);
  }
  return (rig.controllers ?? []).some(controller => {
    if (!activeIds.has(controller.id)) return false;
    const writesSelectedTransform = controller.samples.some(sample =>
      Object.entries(sample.parts ?? {}).some(([id, values]) =>
        parts.has(id) && transformFields.some(property => values[property] !== undefined)) ||
      Object.entries(sample.bones ?? {}).some(([id, values]) =>
        affectedBones.has(id) && transformFields.some(property => values[property] !== undefined)));
    if (!writesSelectedTransform) return false;
    // The formal evaluator holds controller key values outside the keyed
    // interval. An out-of-range key alone cannot prove there is no driver.
    // Only explicit controller-unbound time ranges disable it.
    let next = startMs;
    for (const range of (layer.controllerUnboundRanges ?? []).filter(row => row.controllerId === controller.id)
      .sort((left, right) => left.startMs - right.startMs)) {
      if (range.startMs > next) break;
      next = Math.max(next, range.endMs);
      if (next >= endMs) return false;
    }
    return next < endMs;
  });
}

function checkedPhase(project: Project, pick: ReferencePhasePick) {
  const source = readAddress(project, pick.source), target = readAddress(project, pick.target);
  if (source.actor.id !== target.actor.id || target.layer.locked || source.event.reverse || source.event.loop ||
    (source.event.loopCount ?? 1) > 1 || source.event.mask || source.event.blendMode === 'additive' ||
    (source.event.weight ?? 1) !== 1 || source.event.fadeInMs || source.event.fadeOutMs) {
    unsupported('仅借同一装配中完整正放的已捕获动作；私有或混合源先另存为明确的源动作。');
  }
  if (source.start.contact.side !== target.start.contact.side ||
    source.start.contact.phase !== target.start.contact.phase || source.end.contact.phase !== target.end.contact.phase ||
    (pick.stage === 'heel' ? !['support', 'heel-lift'].includes(source.start.contact.phase) ||
      !['lift-off', 'passing', 'landing'].includes(source.end.contact.phase) :
      !['landing', 'support'].includes(source.start.contact.phase) || source.end.contact.phase !== 'pause')) {
    unsupported('原片和目标需要同侧、同阶段的可靠边界。');
  }
  const action = source.actor.actions?.find(row => row.id === source.event.actionId);
  if (!action || !('kind' in action) || 'instanceScope' in action && action.instanceScope) {
    throw new UnavailablePhase('源动作不是可跨出场绑定的共享分件动作。');
  }
  const media = action.captureSource?.media;
  if (!media || action.captureSource?.projectId !== project.id) throw new UnavailablePhase('源动作没有此工程可核对的 M03 原片版本。');
  const selection = media.selection;
  const assets = selection.kind === 'video' ? [project.assets.find(asset => asset.id === selection.assetId)] :
    selection.assetIds.map(id => project.assets.find(asset => asset.id === id));
  if (assets.some((asset, index) => !asset || asset.sha256 !== media.sourceHashes[index] ||
    asset.kind !== (selection.kind === 'video' ? 'video' : 'image'))) {
    unsupported('原片版本不符或素材缺失，不能沿用旧映射。');
  }
  const layeredAction = action;
  function original(point: typeof source.start) {
    const sample = resolveCharacterActionSourceSample(source.event, layeredAction, point.timeMs);
    const version = media!.sourceHashes[selection.kind === 'video' ? 0 : point.contact.source.frame];
    const sourceTimeMs = selection.startMs + (sample?.continuousSourceTimeMs ?? -1);
    const actual = selection.kind === 'video' && assets[0]?.kind === 'video'
      ? resolveVideoReferenceFrame(assets[0].videoTiming, { sourceTimeMs })
      : selection.kind === 'stills' ? resolveImageSequenceReferenceFrame(selection.assetIds.length, selection.fps, { sourceTimeMs }) : null;
    if (!sample || sample.released || !actual || actual.sampleIndex !== point.contact.source.frame ||
      point.contact.source.version !== version || actual.sampleIndex < media!.firstFrame || actual.sampleIndex > media!.lastFrame) {
      throw new UnavailablePhase('接触标记与动作的真实原帧映射不符，保留原版。');
    }
    return { sourceKeyTime: sample.sourceFrameTimeMs, markerId: point.id, timeMs: point.timeMs,
      frame: actual.sampleIndex, sourceTimeMs: actual.sourceTimeMs, version: version! };
  }
  const start = original(source.start), end = original(source.end);
  const playbackRate = (end.sourceKeyTime - start.sourceKeyTime) / (target.end.timeMs - target.start.timeMs);
  if (start.frame >= end.frame || playbackRate < CHARACTER_ACTION_SOURCE_MIN_RATE || playbackRate > CHARACTER_ACTION_SOURCE_MAX_RATE ||
    frameIndexForTimeMs(target.end.timeMs) - frameIndexForTimeMs(target.start.timeMs) < 3) {
    unsupported('阶段长度无法按两端接齐；请另选范围。');
  }
  const partIds = [...new Set(pick.partIds)], boneIds = [...new Set(pick.boneIds)];
  const parts = new Set(partIds), bones = new Set(boneIds);
  const rig = resolveEffectiveRig(target.actor, target.layer);
  const donorRig = resolveEffectiveRig(source.actor, source.layer);
  if (activeRiglessAppearance(target.actor, target.layer) || activeRiglessAppearance(source.actor, source.layer) ||
    JSON.stringify(rig.bones ?? []) !== JSON.stringify(donorRig.bones ?? [])) unsupported('两端未使用同一有效装配；请先完成明确映射。');
  const installedParts = new Set(rig.parts.map(row => row.partId)), protectedParts = characterBoneProtectedPartIds(rig);
  const descendants = characterActionMaskBoneIds({ boneIds, includeBoneDescendants: true }, rig);
  const physicallyAffected = [
    ...(rig.bones ?? []).flatMap(bone => descendants?.has(bone.id) && bone.partId ? [bone.partId] : []),
    ...(rig.vectorSkins ?? []).flatMap(skin => skin.boneIds.some(id => descendants?.has(id)) ? [skin.partId] : []),
  ];
  if (partIds.some(id => !installedParts.has(id) || protectedParts.has(id)) ||
    boneIds.some(id => !rig.bones?.some(bone => bone.id === id)) ||
    physicallyAffected.some(id => !parts.has(id) || protectedParts.has(id)) ||
    !action.tracks.some(track => parts.has(track.partId) && track.property.startsWith('transform.')) &&
      !(action.boneTracks ?? []).some(track => bones.has(track.boneId) && track.property.startsWith('transform.'))) {
    unsupported('所选部件/骨骼没有安全的可借用通道，或会带动未选上身。');
  }
  const startMs = target.start.timeMs, endMs = target.end.timeMs;
  const layeredPartLocks = target.layer.shotMotion?.tracks.some(track =>
    (track.target.kind === 'character-part' && parts.has(track.target.partId) ||
      track.target.kind === 'character-bone' && descendants?.has(track.target.boneId)) &&
    (track.keys.some(key => key.timeMs >= startMs && key.timeMs <= endMs) ||
      track.keys.length > 1 && track.keys[0]!.timeMs < endMs && track.keys.at(-1)!.timeMs > startMs));
  const otherTargets = target.shot.timelineEvents.some(event => {
    if (event.type !== 'character-action' || event.id === target.event.id || event.referencePhase ||
      event.layerId !== target.layer.id || event.startMs >= endMs || startMs >= event.endMs) return false;
    const authored = target.actor.actions?.find(action => action.id === event.actionId);
    if (!authored || !('kind' in authored)) return true;
    const authoredParts = characterActionMaskPartIds(event.mask, rig), authoredBones = characterActionMaskBoneIds(event.mask, rig);
    return authored.tracks.some(track => parts.has(track.partId) && authoredParts?.has(track.partId) !== false &&
      event.mask?.properties?.includes(track.property) !== false) || authored.boneTracks?.some(track =>
      descendants?.has(track.boneId) && authoredBones?.has(track.boneId) !== false &&
      event.mask?.properties?.includes(track.property) !== false) === true;
  });
  if (layeredPartLocks || otherTargets || hasControllerConflict(rig, target.layer, parts, descendants, startMs, endMs)) {
    unsupported('目标阶段含手修关键帧、控制器或其他叠加动作，保留原有编辑。');
  }
  if ((target.event.priority ?? 0) >= 1000) unsupported('原动作已占最高混合层；请另选可覆盖时段。');
  const A = target.actor.actions?.find(row => row.id === target.event.actionId);
  if (!A || !('kind' in A)) throw new UnavailablePhase('该原版不能安全叠加部件或骨骼动作。');
  const targetChannelsHash = bytesToHex(sha256(JSON.stringify([target.event,
    A.tracks.filter(track => parts.has(track.partId)), (A.boneTracks ?? []).filter(track => descendants?.has(track.boneId)),
  ])));
  return { source, target, action, partIds, boneIds, start, end, playbackRate, targetChannelsHash };
}

// Parse into canonical schema order, including nested blend/mask objects. Only the
// editorial label and the proof itself are excluded, so new event fields expire it too.
function installedPhasePolicyHash(event: CharacterActionEvent): string {
  return bytesToHex(sha256(JSON.stringify(CharacterActionEventSchema.parse({
    ...event, name: undefined, referencePhase: undefined,
  }))));
}

export function spliceReferencePhase(project: Project, pick: ReferencePhasePick, createId = () => crypto.randomUUID()) {
  try {
    const { source, target, action, partIds, boneIds, start, end, playbackRate, targetChannelsHash } = checkedPhase(project, pick);
    const startMs = target.start.timeMs, endMs = target.end.timeMs;
    const first = frameIndexForTimeMs(startMs), last = frameIndexForTimeMs(endMs);
    const eventId = createId();
    const name = (pick.stage === 'heel' ? '参考 · 抬跟' : '参考 · 收势') + ' · ' + source.shot.name;
    let next = upsertCharacterActionEvent(project, target.shot.id, target.layer.id, {
      startMs, endMs, actionId: action.id, name: name.slice(0, 120),
      ...(source.event.amplitudeScale !== undefined ? { amplitudeScale: source.event.amplitudeScale } : {}),
      blend: { priority: (target.event.priority ?? 0) + 1, blendMode: 'override',
        fadeInMs: frameTimeMs(first + 1) - startMs, fadeOutMs: endMs - frameTimeMs(last - 1),
        mask: { partIds, boneIds, includeBoneDescendants: false, properties: [
          'transform.offsetX', 'transform.offsetY', 'transform.rotationDeg', 'transform.scaleX', 'transform.scaleY',
        ] },
      },
    }, () => eventId);
    next = applyCharacterActionEventSourceMapping(next, { shotId: target.shot.id, layerId: target.layer.id, eventId },
      { sourceStartMs: start.sourceKeyTime, sourceEndMs: end.sourceKeyTime, playbackRate });
    const installed = next.shots.find(shot => shot.id === target.shot.id)?.timelineEvents.find(
      (event): event is CharacterActionEvent => event.type === 'character-action' && event.id === eventId);
    if (!installed) throw new Error('未找到已拼接的动作片段。');
    const installedEvent = { ...installed, sourceStartMs: start.sourceKeyTime, sourceEndMs: end.sourceKeyTime,
      ...(source.event.directionSign !== undefined ? { directionSign: source.event.directionSign } : {}) };
    const referencePhase = ReferencePhaseEvidenceSchema.parse({ ...pick, installedPolicyHash: installedPhasePolicyHash(installedEvent), sourceActionId: action.id, sourceActionHash: actionDefinitionHash(action), targetChannelsHash, partIds, boneIds,
      originalStart: { markerId: start.markerId, timeMs: start.timeMs, sourceTimeMs: start.sourceTimeMs, version: start.version, frame: start.frame },
      originalEnd: { markerId: end.markerId, timeMs: end.timeMs, sourceTimeMs: end.sourceTimeMs, version: end.version, frame: end.frame },
      targetStartMs: startMs, targetEndMs: endMs, sourceStartMs: start.sourceKeyTime, sourceEndMs: end.sourceKeyTime, playbackRate,
    });
    return { project: ProjectSchema.parse({ ...next, shots: next.shots.map(shot => shot.id !== target.shot.id ? shot : { ...shot,
      timelineEvents: shot.timelineEvents.map(event => event.type === 'character-action' && event.id === eventId ? {
        ...installedEvent, referencePhase,
      } : event),
    }) }), eventId, referencePhase };
  } catch (error) {
    return { reason: error instanceof Error ? error.message : '该参考阶段无法拼接。' };
  }
}

export function referencePhaseStillUsable(project: Project, shot: Shot, event: CharacterActionEvent): boolean {
  const proof = event.referencePhase;
  if (!proof) return true;
  if (proof.target.shotId !== shot.id || proof.target.layerId !== event.layerId || proof.sourceActionId !== event.actionId ||
    proof.targetStartMs !== event.startMs || proof.targetEndMs !== event.endMs ||
    proof.sourceStartMs !== event.sourceStartMs || proof.sourceEndMs !== event.sourceEndMs ||
    proof.playbackRate !== (event.playbackRate ?? 1)) return false;
  try {
    if (proof.installedPolicyHash !== installedPhasePolicyHash(event)) return false;
    const { start, end, target, action, targetChannelsHash } = checkedPhase(project, proof);
    return action.id === proof.sourceActionId && actionDefinitionHash(action) === proof.sourceActionHash &&
      targetChannelsHash === proof.targetChannelsHash && start.frame === proof.originalStart.frame && end.frame === proof.originalEnd.frame &&
      start.version === proof.originalStart.version && end.version === proof.originalEnd.version &&
      start.sourceTimeMs === proof.originalStart.sourceTimeMs && end.sourceTimeMs === proof.originalEnd.sourceTimeMs &&
      target.start.timeMs === proof.targetStartMs && target.end.timeMs === proof.targetEndMs &&
      start.sourceKeyTime === proof.sourceStartMs && end.sourceKeyTime === proof.sourceEndMs;
  } catch { return false; }
}
