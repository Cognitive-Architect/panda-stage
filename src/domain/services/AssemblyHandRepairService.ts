import { readImageSourceEvidence } from './PartSourceEvidenceService';
import { CharacterPartAttachmentEventService } from './CharacterPartAttachmentEventService';
import { readHandoffTiming } from './PropHandoffService';
import { inspectActorPerformance } from './ActorPerformanceService';
import { resolveCharacterPartAttachmentAtTime } from '../character-part-instance';
import { contactHandBones } from '../character-semantic-slots';
import { resolveLayerCharacter, resolveActiveSkinIdAtTime } from '../selectors/layerCharacterAppearance';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { resolveLayerVisualParts } from '../selectors/visualParts';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { frameIndexForTimeMs, frameTimeMs, isValidFrameTime } from '../timeline/frame-grid';
import { artworkReturnShotBlock } from './ShotArtworkReturnService';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import type { Project } from '../models/project';
import type { AssemblyHandRepairGuard } from '../../shared/series-assembly-api';

/** A bounded native swap of the exact recorded stand-in key. Preserve all
 * authored timing, bone motion, attachments, sound and unrelated manual edits.
 * Native attachment geometry is checked, never inferred from bitmap overlap. */
export function planAssemblyHandRepair(project: Project, request: AssemblyHandRepairGuard) {
  const { selection, attachmentEventId, originalAssetId, replacementAssetId } = request;
  const { shotId, actorLayerId, propLayerId, startMs, endMs, contactMs, calibration } = selection;
  const shot = project.shots.find(row => row.id === shotId);
  const actor = shot?.layers.find(row => row.id === actorLayerId);
  const prop = shot?.layers.find(row => row.id === propLayerId);
  const mark = prop?.contactMarks?.find(row => row.id === calibration?.markId && row.kind === 'grip');
  const event = shot?.timelineEvents.find(row => row.id === selection.eventId && row.type === 'character-action' && row.layerId === actorLayerId);
  if (!shot || !actor || actor.source.kind !== 'character' || actor.locked || !prop || prop.locked ||
      !mark || calibration?.kind !== 'grip' || !calibration.humanConfirmed || !event ||
      !shot.dialogues.some(row => row.id === selection.dialogueId && row.speakerLayerId === actorLayerId) ||
      event.startMs > startMs || event.endMs < endMs || endMs > shot.durationMs || endMs - startMs > 5000 ||
      artworkReturnShotBlock(project, shot) || selection.standIn !== 'borrow-hand' && selection.standIn !== 'repair-part')
    throw Error('仅支持当前未锁定的已记录借手／补件实演，需原动作、对白及已确认握点。');
  const occurrences = (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === shotId));
  if (occurrences.length > 1 || project.shotTakes?.some(row => row.shotId === shotId))
    throw Error('原镜头有多个出镜或独立演法，请先隔离本次出镜。');
  if (selection.occurrence) {
    const pin = selection.occurrence;
    const span = editorialSequence(project, pin.sequenceId) && editorialClock(editorialView(project, pin.sequenceId)).spans
      .find(row => row.occurrence?.id === pin.occurrenceId);
    if (!span || span.shot !== shot || startMs < span.sourceInMs || endMs > span.sourceOutMs)
      throw Error('原场记出镜已变化，请重新定位。');
  }
  const definition = project.characters.find(row => row.id === (actor.source.kind === 'character' && actor.source.characterId));
  const effective = resolveLayerCharacter(project, actor, resolveActiveSkinIdAtTime(definition, actor, shot.timelineEvents, contactMs));
  const partId = calibration.partId;
  const hand = effective?.mode === 'adaptive-parts' ? contactHandBones(effective).find(row => row.partId === partId) : undefined;
  if (!hand) throw Error('此处没有原生映射的手部，不能把图片重叠当握持。');
  const key = resolveCharacterPartAttachmentAtTime(shot.timelineEvents, actor.id, partId, contactMs);
  if (!key || key.id !== attachmentEventId || key.attachment.kind !== 'source' ||
      key.attachment.visual.source.kind !== 'image' || key.attachment.visual.source.assetId !== originalAssetId ||
      key.startMs < startMs || !isValidFrameTime(key.startMs))
    throw Error('原借手换件键已变化，或不在场记时段内。');
  const nextKey = shot.timelineEvents.filter(row => row.type === 'character-part-attachment' && row.layerId === actor.id &&
    row.partId === partId && row.startMs > key.startMs).sort((a,b) => a.startMs-b.startMs)[0];
  const untilMs = nextKey?.startMs ?? shot.durationMs;
  if (untilMs > endMs) throw Error('换件仍影响场记以外的时段，请先在原时间轴设定独立结束键。');
  const old = project.assets.find(row => row.id === originalAssetId && row.kind === 'image');
  const fresh = project.assets.find(row => row.id === replacementAssetId && row.kind === 'image');
  if (old?.kind !== 'image' || fresh?.kind !== 'image' || old.sha256 !== request.originalSha256 || fresh.sha256 !== request.replacementSha256 ||
      old.id === fresh.id || old.sha256 === fresh.sha256 || old.width !== fresh.width || old.height !== fresh.height)
    throw Error('原画或正式手势缺来源、版本变化或注册尺寸不一致。');
  const rights = readImageSourceEvidence(project, fresh.id, 'project-use');
  if (rights.status !== 'allowed') throw Error('正式手势缺当前工程、确切版本的使用许可，请先核对授权。');
  const source = { ...key.attachment.visual.source, assetId: fresh.id };
  const target = { shotId, layerId: actor.id, partId, timeMs: key.startMs };
  const next = new CharacterPartAttachmentEventService().setSource(project, { ...target, source, sizeMode: 'original' });
  const candidateShot = next.shots.find(row => row.id === shotId)!;
  const changed = candidateShot.timelineEvents.find(row => row.id === key.id);
  if (changed?.type !== 'character-part-attachment' || changed.attachment.kind !== 'source' ||
      stableReceiptJson({ ...changed.attachment.visual, source: key.attachment.visual.source }) !== stableReceiptJson(key.attachment.visual))
    throw Error('正式手势需要独立校准；本次不改变原握点注册。');

  function at(model: Project, scene: typeof shot, timeMs: number) {
    const rows = evaluateShotAtTime(scene!, timeMs, model).layers;
    const propPose = rows.find(row => row.id === propLayerId);
    const actorPose = rows.find(row => row.id === actorLayerId);
    const binding = resolveLayerParentBindingAtTime(prop!, timeMs);
    const visible = Boolean(propPose?.visible && propPose.opacity > 0.01 && !propPose.parentAttachmentFallback && !propPose.parentSpaceUnavailable);
    const palm = actorPose && resolveLayerVisualParts(model, scene!, actorPose, timeMs).parts.find(row =>
      'characterPartId' in row.source && row.source.characterPartId === partId && row.visible !== false && (row.opacity ?? 1) > 0);
    return { timeMs, state: binding.parentLayerId === actorLayerId && binding.parentAttachment?.target.kind === 'character-part' &&
      binding.parentAttachment.target.partId === partId ? 'held-by-selected-hand' : binding.parentLayerId === actorLayerId ? 'actor-parent' : binding.parentLayerId ? 'other-parent' : 'unparented',
      parentLayerId: binding.parentLayerId ?? null,
      visible, matrix: propPose ? evaluatedLayerWorldMatrix(propPose) : null, depth: propPose?.effectiveDepth ?? null,
      cameraSpace: propPose?.effectiveCameraSpace ?? null, handAssetId: palm?.assetId ?? null };
  }
  const times = new Set([startMs, contactMs, endMs - 1, key.startMs]);
  for (let frame = frameIndexForTimeMs(startMs); frameTimeMs(frame) < endMs; frame++) {
    const atMs = frameTimeMs(frame);
    if (atMs >= startMs) times.add(atMs);
  }
  const samples = [...times].sort((a,b) => a-b).map(timeMs => {
    const oldState = at(project, shot, timeMs), newState = at(next, candidateShot, timeMs);
    const { handAssetId: beforeHand, ...before } = oldState;
    const { handAssetId: afterHand, ...after } = newState;
    if (stableReceiptJson(before) !== stableReceiptJson(after)) throw Error('换件影响道具位置、深度或父子绑定；未更改。');
    if (timeMs >= key.startMs && timeMs < untilMs && beforeHand === originalAssetId && afterHand !== replacementAssetId)
      throw Error('正式手势未能在原换件时段实际显示。');
    return { ...after, beforeHand, afterHand };
  });
  const contact = samples.find(row => row.timeMs === contactMs)!;
  if (contact.beforeHand !== originalAssetId || contact.afterHand !== replacementAssetId)
    throw Error('所选接触帧没有实际可见的原手势／正式手势。');
  const grip = inspectActorPerformance(next, candidateShot, candidateShot.layers.find(row => row.id === actorLayerId)!,
    { timeMs: contactMs, grip: { propLayerId, handBoneId: hand.id, markId: mark.id } })?.grip;
  if (!grip || grip.status === 'blocked') throw Error('正式手势的接触准备不完整：' + (grip?.reasons.join('、') ?? '缺手部'));
  const handoffs = prop.contactPasses?.flatMap(pass => {
    const timing = readHandoffTiming(project, shot, prop, pass);
    return timing ? [timing] : [];
  }) ?? [];
  return { project: next, source, target, endMs: untilMs, handAssetName: fresh.name,
    samples: samples.filter(row => row.timeMs === startMs || row.timeMs === contactMs || row.timeMs === endMs - 1),
    sampledFrames: samples.length, authoredHandoffs: handoffs, contactVerified: false,
    pending: ['实际握持像素、落地真实性、火焰遮挡和跨镜连续性仍需按原片观看。'] };
}
