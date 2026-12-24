import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { ProjectSchema, type Project } from '../models/project';
import { MuseCausalCutReceiptSchema, type MuseCausalShorten } from '../models/museAdaptation';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { readShotTake } from '../services/RehearsalChanges';
import type { Shot } from '../models/shot';
import { saveEditorialSequence } from '../services/EditorialSequenceService';
import { previewMuseCausalReview } from './museAdaptation';
import { stableReceiptJson } from './stable-receipt-json';

const digest = (value: unknown) => bytesToHex(sha256(new TextEncoder().encode(stableReceiptJson(value))));
/** Only the exact simple trailing occurrence is eligible. Keep source Shot,
 * provenance, other cut times and every explicitly located cue intact. */
function basis(project: Project, request: MuseCausalShorten) {
  const source = project.genesisScriptSources?.find(row => row.id === request.sourceId);
  const sequence = editorialSequence(project, request.review.sequenceId);
  const occurrence = sequence?.occurrences.at(-1);
  const shot = project.shots.find(row => row.id === occurrence?.shotId);
  if (!source?.adaptation || source.adaptation.version !== request.review.sourceVersion ||
      !sequence || !occurrence || !shot || request.review.operation !== 'delete-scene' ||
      request.review.affectedOccurrenceIds.length !== 1 || request.review.affectedOccurrenceIds[0] !== occurrence.id)
    throw Error('仅可处理已明确选择的普通末次出镜，复杂迁移或并角保留原版。');
  // Block special timelines, authored sequence-level tracks and non-native clocks.
  if (sequence.cameraCut || sequence.cameraBorrow || sequence.verticalCut || sequence.exchange || sequence.audioMix ||
      sequence.markers?.length || sequence.reveals?.length || sequence.subtitleCues?.length ||
      sequence.transitionChoices?.length || sequence.range || occurrence.transitionIn ||
      occurrence.takeId || occurrence.reverse || (occurrence.rate ?? 1) !== 1 || occurrence.dialogueOffsetMs ||
      occurrence.exchange || occurrence.pickupSelection || occurrence.cueRetimeSelection ||
      occurrence.intentionalAirborne?.length || occurrence.intentionalMisses?.length || occurrence.rehearsalDraft || occurrence.selectionReason || occurrence.selectionReasonTakeId ||
      project.shotTakes?.some(row => row.shotId === shot.id) || shot.sharedSceneLink)
    throw Error('存在复杂出镜、时钟或已确认剪辑选择；保留原版。');
  return { source, adaptation: source.adaptation, sequence, occurrence, shot };
}
/** Formal saved derivations and cross-shot evidence must not silently lose
 * their source clock or seam. A source version with dependants is retained. */
function assertNoSavedDependants(project: Project, sequenceId: string) {
  const refers = (shot: Pick<Shot, 'reviewMarks' | 'layers'>) =>
    shot.reviewMarks?.some(mark => mark.occurrence?.sequenceId === sequenceId) ||
    shot.layers.some(layer => layer.contactPasses?.some(pass =>
      pass.handoffLink?.kind === 'editorial' && pass.handoffLink.sequenceId === sequenceId));
  if (project.editorialSequences?.some(row => row.id !== sequenceId && (
    row.verticalCut?.sourceSequenceId === sequenceId ||
    row.cameraCut?.sourceSequenceId === sequenceId ||
    row.cameraBorrow?.source.kind === 'saved-camera' && row.cameraBorrow.source.projectId === project.id &&
      row.cameraBorrow.source.sequenceId === sequenceId ||
    row.transitionChoices?.some(receipt => receipt.choice.sequenceId === sequenceId) ||
    row.occurrences.some(occurrence => occurrence.pickupSelection?.input.sequenceId === sequenceId ||
      occurrence.cueRetimeSelection?.sequenceId === sequenceId ||
      occurrence.intentionalAirborne?.some(item => item.sequenceId === sequenceId) ||
      occurrence.intentionalMisses?.some(item => item.sequenceId === sequenceId))
  )) || project.shotSplitReceipts?.some(receipt => receipt.splitPairs.some(pair => pair.sequenceId === sequenceId)) ||
    project.shots.some(shot => refers(shot) || project.shotTakes?.find(row => row.shotId === shot.id)?.takes.some(take =>
      take.overrides.length > 0 && refers(readShotTake(shot, take.overrides)))) ||
    project.compositions?.some(row => refers(row.content)))
    throw Error('该剪法存在已保存的派生作品或跨镜证据依赖；请保留来源剪法。');
}

function identity(project: Project, request: MuseCausalShorten) {
  const source = project.genesisScriptSources?.find(row => row.id === request.sourceId);
  const sequence = editorialSequence(project, request.review.sequenceId);
  if (!source?.adaptation || !sequence) throw Error('原采纳对象已变化。');
  return digest([project.id, source.adaptation, source.adaptationBindings, source.shots, sequence,
    project.assets, project.characters, project.animations, project.shots, project.shotTakes,
    project.shotFinals, project.genesisScriptSources?.filter(row => row.id !== source.id).map(row => ({ ...row, causalBindings: undefined }))]);
}
export function planMuseCausalShorten(project: Project, request: MuseCausalShorten) {
  const { source, adaptation, sequence, occurrence, shot } = basis(project, request);
  assertNoSavedDependants(project, sequence.id);
  if (source.causalCuts?.some(row => row.request.operationId === request.operationId)) throw Error('操作编号已使用。');
  if (project.genesisScriptSources?.some(row => row.id !== source.id && row.adaptation?.clues.length))
    throw Error('另有来源的时间线索尚未核验；保留原版。');
  const report = previewMuseCausalReview(project, source, request.review);
  const protection = report.protectedOccurrences[0];
  if (!protection || protection.finalized || protection.baselineState !== 'unchanged' || protection.otherSourceBinding ||
      protection.actions.some(row => row.protectedOutcome || row.protection === 'keep-intentional') ||
      report.unresolved.length || report.rows.some(row => row.status !== 'located'))
    throw Error('有未核线索、定稿、手修或已有保护；保留原版。');
  // Only delete a truly repeated plain tail where every authored cue remains
  // located in the surviving copy. The source Shot and original work evidence
  // never disappear; a unique scene or dependency needing migration is rejected.
  const retainedCopy = request.removeOccurrence ? sequence.occurrences.slice(-2, -1).find(row =>
    row.shotId === occurrence.shotId && row.sourceInMs === occurrence.sourceInMs &&
    row.sourceOutMs === occurrence.sourceOutMs && digest({ ...row, id: occurrence.id }) === digest(occurrence)) : undefined;
  if (request.removeOccurrence && (!retainedCopy || report.rows.some(row => row.occurrenceId === occurrence.id) ||
      source.causalCuts?.length || source.propRevisions?.some(row => row.request.review.occurrenceId === occurrence.id)))
    throw Error('末次出镜没有完全相同的保留副本，或仍有确切因果依据；请保留原版。');
  const out = request.removeOccurrence ? occurrence.sourceOutMs : request.sourceOutMs!;
  if (!request.removeOccurrence && (out <= occurrence.sourceInMs || out >= occurrence.sourceOutMs ||
      shot.dialogues.some(row => row.endMs > out) || shot.audioClips.some(row => row.endMs > out) ||
      shot.timelineEvents.some(row => row.startMs >= out || ('endMs' in row && typeof row.endMs === 'number' && row.endMs > out))))
    throw Error('所选缩短会影响已有声画事件，或区间不合法。');
  // No authored motion or cross-cut attachments can be truncated in this limited path.
  if (shot.camera?.keys.some(key => key.timeMs >= out) ||
      shot.camera?.overrides?.some(row => row.endMs > out || row.startMs >= out) ||
      shot.creativeIntents?.some(row => row.endMs > out || row.startMs >= out) ||
      shot.layers.some(layer => layer.depthKeys?.some(key => key.timeMs >= out) ||
        layer.parentKeys?.some(key => key.timeMs >= out) ||
        layer.creativeActionBindings?.some(row => row.requestedEndMs >= out)))
    throw Error('所选缩短会影响已安排的镜头、景深、父子或创作时间。');
  if (shot.layers.some(layer => layer.shotMotion?.tracks.length || layer.locked ||
      layer.endEffectorLocks || layer.controllerTracks?.length || layer.controllerUnboundRanges?.length ||
      layer.ordinaryPopShakes?.length || layer.contactMarks || layer.doorGrip || layer.contactPasses?.length ||
      layer.proceduralMotion || layer.motionBorrowReceipt || layer.parkedRigPerformance ||
      layer.parkedRigBacklog?.length || layer.parkedRigParents?.length || layer.parkedRigActionLink ||
      layer.animationTimeLink || ['animation', 'video', 'composition', 'particle'].includes(layer.source.kind)) ||
      shot.dialogueAnchors?.length || shot.effectCues?.length || shot.recurringRules?.length ||
      shot.timelineMarkers?.length || shot.reviewMarks?.length || shot.retainedBeyondDuration)
    throw Error('所选镜头有独立动画键、复杂时间关系或锚点，须另行规划。');
  const next = saveEditorialSequence(project, { ...sequence, occurrences: request.removeOccurrence
    ? sequence.occurrences.slice(0, -1) : sequence.occurrences.map(row => row.id === occurrence.id ? { ...row, sourceOutMs: out } : row) });
  // Native sequence save must not normalize unrelated occurrences as a side effect.
  const editedSequence = editorialSequence(next, sequence.id)!;
  if (digest(editedSequence.occurrences.filter(row => row.id !== occurrence.id)) !==
      digest(sequence.occurrences.filter(row => row.id !== occurrence.id))) throw Error('其他出镜会被同时改变，请保留原版。');
  const end = editorialClock(editorialView(next, sequence.id)).durationMs;
  if (adaptation.clues.some(clue => clue.adaptationRevealMs >= end ||
      clue.knowledge.some(row => row.atMs >= end) || clue.cues.some(row => row.atMs >= end)))
    throw Error('缩短会丢失已保存的原著提示、知情或揭晓时刻。');
  const post = previewMuseCausalReview(next, source, retainedCopy ? { ...request.review, affectedOccurrenceIds: [retainedCopy.id] } : request.review);
  if (post.rows.some(row => row.status !== 'located') || post.unresolved.length ||
      digest(report.rows) !== digest(post.rows)) throw Error('缩短后原依据定位已变化。');
  const receipt = MuseCausalCutReceiptSchema.parse({ request, projectId: project.id, priorOutMs: occurrence.sourceOutMs, ...(request.removeOccurrence && { removedOccurrence: occurrence }),
    beforeDigest: identity(project, request), afterDigest: identity(next, request) });
  return { project: ProjectSchema.parse({ ...next, genesisScriptSources: next.genesisScriptSources!.map(row => row.id === source.id
    ? { ...row, causalCuts: [...(row.causalCuts ?? []), receipt] } : row) }), receipt };
}

export function applyMuseCausalShorten(project: Project, request: MuseCausalShorten, expectedDigest: string) {
  const prior = project.genesisScriptSources?.find(row => row.id === request.sourceId)?.causalCuts?.find(row => row.request.operationId === request.operationId);
  if (prior) {
    if (digest(prior.request) !== digest(request) || prior.projectId !== project.id || prior.beforeDigest !== expectedDigest ||
        identity(project, request) !== prior.afterDigest) throw Error('原采纳记录已变化。');
    return { project, receipt: prior };
  }
  const plan = planMuseCausalShorten(project, request);
  if (plan.receipt.beforeDigest !== expectedDigest) throw Error('预览已变化。');
  return plan;
}
export function withdrawMuseCausalShorten(project: Project, sourceId: string, operationId: string) {
  const source = project.genesisScriptSources?.find(row => row.id === sourceId);
  const receipt = source?.causalCuts?.find(row => row.request.operationId === operationId);
  if (!source || !receipt || receipt.projectId !== project.id || receipt.afterDigest !== identity(project, receipt.request))
    throw Error('原采纳记录已变化，保留手修。');
  const sequence = editorialSequence(project, receipt.request.review.sequenceId)!;
  assertNoSavedDependants(project, sequence.id);
  const next = receipt.removedOccurrence ? saveEditorialSequence(project, { ...sequence,
    occurrences: [...sequence.occurrences, receipt.removedOccurrence] }) :
    saveEditorialSequence(project, { ...sequence, occurrences: sequence.occurrences.map(row =>
      row.id === receipt.request.review.affectedOccurrenceIds[0] ? { ...row, sourceOutMs: receipt.priorOutMs } : row) });
  if (identity(next, receipt.request) !== receipt.beforeDigest) throw Error('无法准确恢复原剪法。');
  // New metadata bindings do not change the exact sequence inverse, but a
  // withdrawal may not invalidate a currently located confirmed cue.
  for (const owner of project.genesisScriptSources ?? []) {
    const stored = owner.causalBindings?.filter(row => row.request.sequenceId === sequence.id) ?? [];
    if (!stored.length || !owner.adaptation) continue;
    const before = previewMuseCausalReview(project, owner, { sourceVersion: owner.adaptation.version,
      sequenceId: sequence.id, affectedOccurrenceIds: [sequence.occurrences[0]!.id], operation:'delete-scene', bindings:[] });
    const after = previewMuseCausalReview(next, owner, { sourceVersion: owner.adaptation.version,
      sequenceId: sequence.id, affectedOccurrenceIds: [sequence.occurrences[0]!.id], operation:'delete-scene', bindings:[] });
    for (const binding of before.rows) {
      if (!binding.confirmationId || binding.status !== 'located') continue;
      const restored = after.rows.find(row => row.confirmationId === binding.confirmationId);
      if (!restored || restored.status !== 'located' || restored.proof !== binding.proof)
        throw Error('撤回将改变新确认的原著依据；保留当前剪法。');
    }
  }
  return ProjectSchema.parse({ ...next, genesisScriptSources: next.genesisScriptSources!.map(row => row.id === sourceId
    ? { ...row, causalCuts: row.causalCuts?.filter(item => item !== receipt && item.request.operationId !== operationId) } : row) });
}
