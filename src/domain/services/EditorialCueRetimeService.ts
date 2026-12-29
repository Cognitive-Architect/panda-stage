import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { characterBoneProtectedPartIds, IDENTITY_CHARACTER_BONE_MATRIX } from '../character-bone-pose';
import { resolveCharacterPartAttachmentAtTime, resolveCharacterPartInstanceBaseSource } from '../character-part-instance';
import { resolveCharacterPartInstanceVisualSelection } from '../character-part-instance-deformation';
import { evaluateLayerPreTrackState, evaluatePreparedShotAtTime } from '../evaluate-shot-at-time';
import { effectDriverTime, type EffectCue, type EffectRetimeAudioPolicy } from '../models/effectCue';
import type { Layer } from '../models/layer';
import type { Shot } from '../models/shot';
import type { TimelineEvent } from '../models/timeline-event';
import { ProjectSchema, type Project } from '../models/project';
import { EditorialCueRetimeBatchSchema, type EditorialCueRetimeBatch, type EditorialSecondaryCompression } from '../models/editorialCueRetimeBatch';
import { prepareShot } from '../prepared-shot';
import { resolveActiveSkinIdAtTime, resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { assertShotEditable } from '../models/shotFinal';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { editorialClock, editorialSequence, editorialView, type EditorialSpan } from '../selectors/editorialClock';
import { selectExportAudioGroups } from '../selectors/editorialMix';
import { editorialSourceTime, editorialTimeForSource } from '../selectors/editorialTiming';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs, resolveExportFrameAuthoringTime } from '../timeline/frame-grid';
import { planEffectCueRetime } from './EffectCueRetimeService';
import { alignComicSound, validateComicSound } from './ComicPerfCueService';
import { setEffectCueAudioTiming } from './EffectCueService';
import { saveEditorialSequence } from './EditorialSequenceService';
import { readShotTake, shotTakeOverrides } from './RehearsalChanges';
import { isBatchShiftablePointEvent, TimelineEventBatchService, type BatchShiftablePointEvent } from './TimelineEventBatchService';

const digest = (value: unknown) => bytesToHex(sha256(stableReceiptJson(value)));
type Input = { sequenceId: string; occurrenceId: string; cueId: string; deltaFrames: number; audioPolicy?: EffectRetimeAudioPolicy };

export function resolveOccurrenceExclusiveBounds(project: Project, sequenceId: string, occurrenceId: string) {
  const sequence = editorialSequence(project, sequenceId);
  const clock = editorialClock(editorialView(project, sequenceId));
  const span = clock.spans.find(row => row.occurrence?.id === occurrenceId);
  const picked = span?.occurrence;
  const original = project.shots.find(row => row.id === picked?.shotId);
  if (!sequence || !span || !picked || !original) throw new Error('未找到指定出镜；不按源镜自动选择。');
  if (picked.exchange?.gap) throw new Error('剪辑交换占位不含可改时的正式出镜；原版保留。');
  assertShotEditable(project, original.id);
  const existing = project.shotTakes?.find(row => row.shotId === original.id);
  if (picked.takeId && !existing?.takes.some(take => take.id === picked.takeId))
    throw new Error('已选演法不可用；不改用源镜。');
  if (sequence.reveals?.some(reveal => [reveal.happens, ...reveal.knowledge.map(row => row.at),
    ...reveal.reactions.map(row => row.at), ...reveal.evidence.map(row => row.at)].some(point =>
      point.kind === 'driver' && point.occurrenceId === picked.id)))
    throw new Error('所选出镜已有观众信息接点，请用原接点编辑入口。');
  if (span.reverse || picked.rehearsalDraft || picked.selectionReason || picked.selectionReasonTakeId || picked.pickupSelection || sequence.cameraCut || span.shot.sharedSceneLink)
    throw new Error('反放、关联演法、机位对照或共享场景需用其原编辑入口。');
  const soleStart = span.startMs + span.transitionMs;
  const soleEnd = Math.min(span.endMs, clock.spans[span.index + 1]?.startMs ?? span.endMs);
  // Any source millisecond also sampled on either overlap's side is not exclusively owned.
  const sourceMin = soleStart === span.startMs ? span.sourceInMs : editorialSourceTime(span, soleStart - 1) + 1;
  const sourceMax = soleEnd === span.endMs ? span.sourceOutMs : editorialSourceTime(span, soleEnd);
  return { sequence, clock, span, picked, original, existing, soleStart, soleEnd, sourceMin, sourceMax };
}

/** Find the first editing frame that samples this source time, including millisecond rounding. */
export function editingFrameForSource(span: EditorialSpan, sourceMs: number, fps: number) {
  const sample = (frame: number) => exportFrameTimeMs(frame, fps);
  const sourceAt = (frame: number) => editorialSourceTime(span, sample(frame));
  let frame = exportFrameIndexAtOrAfter(editorialTimeForSource(span, sourceMs), fps);
  while (frame > 0 && sample(frame - 1) >= span.startMs && sourceAt(frame - 1) >= sourceMs) frame--;
  while (sample(frame) < span.endMs && sourceAt(frame) < sourceMs) frame++;
  return frame;
}

type SecondaryOption = {
  eventId: string; expectedEventDigest: string; layerId: string;
  fromStartMs: number; toStartMs: number; endMs: number; trimFrames: number;
};
class SecondaryTimingConflict extends Error {
  constructor(message: string, readonly option: SecondaryOption) { super(message); }
}

/** Contact/attachment evidence belongs to the dependent object, not
 * necessarily to the moving actor. A timing-only concession cannot re-solve
 * that world-space relationship, even when its forward keys are unchanged. */
export function hasTimingContactDependency(project: Project, shot: Shot, layerId: string, eventIds: readonly string[],
  scope?: { sequenceId: string; occurrenceId?: string }) {
  const referencesLayer = (id: string | null | undefined) => id === layerId;
  const referencesEvent = (id: string | undefined) => id !== undefined && eventIds.includes(id);
  const attachmentReferences = (attachment: Layer['parentAttachment']) =>
    attachment?.target.kind === 'composition-child' && referencesLayer(attachment.target.layerId);
  const parentReferences = (key: NonNullable<Layer['parentKeys']>[number] | undefined) =>
    referencesLayer(key?.parentLayerId) || attachmentReferences(key?.parentAttachment);
  const linkReferences = (link: Layer['animationTimeLink']) =>
    !!link && (referencesLayer(link.sourceLayerId) || referencesEvent(link.eventId));
  const localDependency = shot.layers.some(owner => referencesLayer(owner.parentLayerId) ||
    attachmentReferences(owner.parentAttachment) || owner.parentKeys?.some(parentReferences) ||
    owner.parkedRigParents?.some(row => referencesLayer(row.parentId) || attachmentReferences(row.attachment)) ||
    linkReferences(owner.animationTimeLink) || linkReferences(owner.parkedRigActionLink) ||
    !!owner.doorGrip && (referencesLayer(owner.doorGrip.actorLayerId) || referencesEvent(owner.doorGrip.sourceEventId) ||
      referencesEvent(owner.doorGrip.eventId)) ||
    owner.contactPasses?.some(pass => referencesLayer(pass.layerId) || pass.locks.some(lock => referencesLayer(lock.layerId)) ||
      pass.parents.some(key => parentReferences(key.before) || parentReferences(key.after)) ||
      referencesLayer(pass.handoffTiming?.first.actorId) || referencesLayer(pass.handoffTiming?.second.actorId) ||
      referencesLayer(pass.catchTiming?.receiverId) || referencesLayer(pass.catchTiming?.flight.releaseFromActorId) ||
      pass.handoffLink?.kind === 'editorial' && pass.handoffLink.actorPairs.some(pair => referencesLayer(pair.left))));
  if (localDependency) return true;
  // The incoming side of a cut handoff can be named only on the outgoing
  // prop's receipt, including a specifically retained occurrence Take.
  const peers = [...project.shots, ...(scope ? editorialClock(editorialView(project, scope.sequenceId)).spans.map(row => row.shot) : [])];
  return peers.some(peer => peer.layers.some(owner => owner.contactPasses?.some(pass => {
    const link = pass.handoffLink;
    return pass.handoffSource?.shotId === shot.id && referencesLayer(pass.handoffSource.propId) ||
      link?.rightShotId === shot.id && (referencesLayer(link.rightPropId) ||
        link.kind === 'editorial' && link.rightOccurrenceId === scope?.occurrenceId && link.actorPairs.some(pair => referencesLayer(pair.right)));
  })));
}

/** Only an explicitly independent ordinary Move has a proven duration
 * parameter that preserves both authored endpoints. Action source phases,
 * contact choreography, anchored/linked keys and other channels are not guessed. */
function secondaryOption(project: Project, sequenceId: string, span: EditorialSpan, cueId: string, deltaMs: number, sourceMin: number, sourceMax: number): SecondaryOption | undefined {
  if (deltaMs <= 0 || span.rate !== 1) return;
  const shot = span.shot;
  const cue = shot.effectCues?.find(row => row.id === cueId);
  const driver = cue?.driver.kind === 'event' && cue.driver.edge === 'start' ? shot.timelineEvents.find(row => row.id === cue.driver.id) : undefined;
  if (driver?.type !== 'move') return;
  const next = shot.timelineEvents.filter(row => row.type === 'move' && row.layerId === driver.layerId &&
    row.id !== driver.id && row.startMs >= driver.endMs).sort((a, b) => a.startMs - b.startMs);
  const secondary = next[0];
  const required = driver.endMs + deltaMs;
  if (!secondary || secondary.startMs >= required || secondary.endMs <= required ||
      next[1]?.startMs === secondary.startMs || secondary.startMs < sourceMin || secondary.endMs > sourceMax) return;
  const layer = shot.layers.find(row => row.id === secondary.layerId);
  if (!layer || layer.locked || layer.contactPasses?.length || layer.parentLayerId || layer.parentAttachment || layer.parentKeys?.length ||
      layer.doorGrip || layer.endEffectorLocks?.length || hasTimingContactDependency(project, shot, layer.id, [driver.id, secondary.id], { sequenceId, occurrenceId: span.occurrence?.id }) ||
      layer.shotMotion?.tracks.some(track => track.keys.length > 0) ||
      shot.dialogueAnchors?.some(anchor => anchor.target.kind === 'event' && anchor.target.eventId === secondary.id ||
        anchor.target.kind === 'motion' && anchor.target.layerId === layer.id) ||
      shot.timelineMarkers?.some(marker => marker.footContact?.layerId === layer.id &&
        marker.timeMs >= secondary.startMs && marker.timeMs <= secondary.endMs) ||
      shot.effectCues?.some(row => row.driver.kind === 'event' && row.driver.id === secondary.id ||
        row.eventIds.includes(secondary.id) || row.layerIds.includes(layer.id) ||
        row.parentKeys?.some(key => key.layerId === layer.id) || row.anchorLayerId === layer.id)) return;
  const fps = project.fps;
  const sourceAt = (frame: number) => editorialSourceTime(span, exportFrameTimeMs(frame, fps));
  const startFrame = editingFrameForSource(span, secondary.startMs, fps);
  const targetFrame = editingFrameForSource(span, required, fps);
  const endFrame = editingFrameForSource(span, secondary.endMs, fps);
  // Do not treat a fractional source/editing clock mapping as an exact frame
  // budget or shorten a secondary into an empty final frame.
  if (sourceAt(startFrame) !== secondary.startMs || sourceAt(endFrame) !== secondary.endMs ||
      targetFrame <= startFrame || targetFrame - startFrame > 24 || targetFrame >= endFrame || sourceAt(targetFrame) < required) return;
  return { eventId: secondary.id, expectedEventDigest: digest(secondary), layerId: secondary.layerId,
    fromStartMs: secondary.startMs, toStartMs: sourceAt(targetFrame), endMs: secondary.endMs, trimFrames: targetFrame - startFrame };
}

function compressSecondary(working: Project, shotId: string, option: SecondaryOption) {
  const timeline = new TimelineEventBatchService();
  const before = working.shots.find(row => row.id === shotId)!;
  const base = { shotId, eventIds: [option.eventId], boundaryMode: 'reject' as const };
  const duration = { ...base, edit: { action: 'unify-duration' as const, durationMs: option.endMs - option.toStartMs } };
  const first = timeline.plan(working, duration);
  if (first.skipped.length || first.entries.length !== 1) throw Error('无法缩短指定次要动作。');
  const shortened = timeline.apply(working, duration);
  const shift = { ...base, edit: { action: 'shift' as const, deltaMs: option.toStartMs - option.fromStartMs } };
  const second = timeline.plan(shortened, shift);
  if (second.skipped.length || second.entries.length !== 1) throw Error('指定次要动作不能安全让时。');
  const staged = timeline.apply(shortened, shift);
  const after = staged.shots.find(row => row.id === shotId)!;
  const expected = { ...before, timelineEvents: before.timelineEvents.map(row => row.id !== option.eventId ? row :
    { ...row, startMs: option.toStartMs, endMs: option.endMs }) };
  if (stableReceiptJson(after) !== stableReceiptJson(expected)) throw Error('次要动作让时将改变原生端点或其他内容。');
  return { ...working, updatedAt: staged.updatedAt, shots: working.shots.map(row => row.id === shotId ? after : row) };
}

export function planEditorialCueRetime(project: Project, input: Input, createId = () => crypto.randomUUID(), retainSelection = true, secondary?: EditorialSecondaryCompression) {
  const { sequence, clock, span, picked, original, existing, soleStart, soleEnd, sourceMin, sourceMax } =
    resolveOccurrenceExclusiveBounds(project, input.sequenceId, input.occurrenceId);
  if (!Number.isSafeInteger(input.deltaFrames) || Math.abs(input.deltaFrames) > 240 || !input.deltaFrames)
    throw new Error('请输入非零的作品编辑帧偏移（最多 240 帧）。');
  const cue = span.shot.effectCues?.find(row => row.id === input.cueId);
  const fromMs = cue && effectDriverTime(span.shot, cue.driver);
  const inside = (time: number) => time >= span.sourceInMs && time < span.sourceOutMs;
  if (!cue || fromMs === undefined || !inside(fromMs)) throw new Error('接点不在所选出镜的裁切范围内。');
  const sample = (frame: number) => exportFrameTimeMs(frame, project.fps);
  const sourceAt = (frame: number) => editorialSourceTime(span, sample(frame));
  const sole = (frame: number) => frame >= 0 && sample(frame) >= span.startMs && sample(frame) < span.endMs &&
    !clock.spans.some(other => other !== span && sample(frame) >= other.startMs && sample(frame) < other.endMs);
  const fromFrame = editingFrameForSource(span, fromMs, project.fps);
  const toFrame = fromFrame + input.deltaFrames;
  if (!sole(fromFrame) || !sole(toFrame)) throw new Error('成片帧越过切点或落在转场重叠内；原演法保留。');
  const toMs = sourceAt(toFrame);
  if (!inside(toMs) || toMs === fromMs || toFrame > 0 && sample(toFrame - 1) >= span.startMs && sourceAt(toFrame - 1) >= toMs)
    throw new Error('目标成片帧不能单独映射为新的接点；原演法保留。');
  // A pinned take can move just the recording while inheriting the source
  // sync offset. Use its audible position only when retiming that occurrence.
  let local = span.shot;
  if (picked.takeId && cue.driver.kind === 'marker' && cue.audioSyncOffsets?.length) {
    const offsets = cue.audioSyncOffsets.map(sync => {
      const clip = span.shot.audioClips.find(row => row.id === sync.clipId);
      const source = original.audioClips.find(row => row.id === sync.clipId);
      if (!source || clip?.syncPointSourceMs === undefined || clip.startMs === source.startMs ||
          cue.lockedAudioClipIds?.includes(sync.clipId)) return sync;
      return { ...sync, offsetMs: clip.startMs + clip.syncPointSourceMs - clip.offsetMs - fromMs };
    });
    local = { ...span.shot, effectCues: span.shot.effectCues?.map(row => row.id === cue.id
      ? { ...cue, audioSyncOffsets: offsets } : row) };
  }
  const working = local === original ? project : { ...project, shots: project.shots.map(row => row.id === original.id ? local : row) };
  let native = planEffectCueRetime(working, original.id, input.cueId, toMs, input.audioPolicy);
  let compressed: SecondaryOption | undefined;
  if (native.receipt.conflicts.length || !native.receipt.changed) {
    const option = retainSelection ? undefined : secondaryOption(project, sequence.id, span, input.cueId, toMs - fromMs, sourceMin, sourceMax);
    if (!option) throw new Error(native.receipt.conflicts[0] ?? '原生接点未改变。');
    if (!secondary || secondary.eventId !== option.eventId || secondary.expectedEventDigest !== option.expectedEventDigest ||
        option.trimFrames > secondary.maxTrimFrames)
      throw new SecondaryTimingConflict('原停顿不足；必须明确核对并授权此独立次要动作及让时上限。' +
        (native.receipt.conflicts[0] ?? ''), option);
    native = planEffectCueRetime(compressSecondary(working, original.id, option), original.id, input.cueId, toMs, input.audioPolicy);
    if (native.receipt.conflicts.length || !native.receipt.changed)
      throw new Error(native.receipt.conflicts[0] ?? '获准的次要动作让时仍无法解决冲突。');
    compressed = option;
  }
  const alternate = native.project.shots.find(row => row.id === original.id)!;
  if (compressed) {
    const before = span.shot.timelineEvents.find(row => row.id === compressed!.eventId);
    const after = alternate.timelineEvents.find(row => row.id === compressed!.eventId);
    if (!before || !after || stableReceiptJson(after) !== stableReceiptJson({ ...before, startMs: compressed.toStartMs }))
      throw Error('已授权的次要动作未保留原结束及其他原生参数；不提交。');
  }
  const exclusive = (entry: { startMs: number; endMs: number }) =>
    entry.startMs >= sourceMin && entry.startMs < sourceMax && entry.endMs <= sourceMax;

  const windowsSafe = <T extends { id: string; startMs: number; endMs: number }>(before: readonly T[], after: readonly T[]) => {
    if (before.length !== after.length) return false;
    const byId = new Map(after.map(row => [row.id, row]));
    return before.every(prior => {
      const next = byId.get(prior.id);
      return !!next && (stableReceiptJson(prior) === stableReceiptJson(next) || exclusive(prior) && exclusive(next));
    });
  };
  const hasIncomingOverlap = soleStart > span.startMs;
  const hasOutgoingOverlap = soleEnd < span.endMs;
  const timeInExclusive = (timeMs: number) => timeMs >= sourceMin && timeMs < sourceMax;
  const layersSafe = (before: readonly Layer[], after: readonly Layer[]) => {
    if (before.length !== after.length) return false;
    return before.every((prior, index) => {
      const next = after[index]!;
      if (prior.id !== next.id) return false;
      if (stableReceiptJson(prior) === stableReceiptJson(next)) return true;
      // Keep startTimeMs, static transforms, parent/attachments, and all key values unchanged;
      // only allow pure shotMotion key-time shifts whose adjacent segments stay off transition overlaps.
      if (prior.startTimeMs !== next.startTimeMs) return false;
      const stripTime = (layer: Layer) => ({
        ...layer,
        shotMotion: layer.shotMotion
          ? {
              ...layer.shotMotion,
              tracks: layer.shotMotion.tracks.map(track => ({
                ...track,
                keys: track.keys.map(key => ({ ...key, timeMs: 0 })),
              })),
            }
          : undefined,
      });
      if (stableReceiptJson(stripTime(prior)) !== stableReceiptJson(stripTime(next))) return false;
      const priorTracks = prior.shotMotion?.tracks ?? [];
      const nextTracks = next.shotMotion?.tracks ?? [];
      return priorTracks.every((track, t) => {
        const nextTrack = nextTracks[t]!;
        return track.keys.every((key, k) => {
          const nextKey = nextTrack.keys[k]!;
          if (key.timeMs === nextKey.timeMs) return true;
          if (!timeInExclusive(key.timeMs) || !timeInExclusive(nextKey.timeMs)) return false;
          const prevKey = track.keys[k - 1];
          const followKey = track.keys[k + 1];
          if (hasIncomingOverlap && prevKey && prevKey.timeMs < sourceMin && prevKey.interpolationToNext !== 'step') return false;
          if (hasOutgoingOverlap && followKey && followKey.timeMs >= sourceMax && key.interpolationToNext !== 'step') return false;
          return true;
        });
      });
    });
  };
  // Allow pure motion key-time shifts strictly isolated from transition overlaps;
  // static transforms, attachments, parentKeys and camera changes keep their own scope.
  if (!layersSafe(span.shot.layers, alternate.layers) ||
      stableReceiptJson(alternate.camera) !== stableReceiptJson(span.shot.camera) ||
      !windowsSafe(span.shot.timelineEvents, alternate.timelineEvents) || !windowsSafe(span.shot.audioClips, alternate.audioClips))
    throw new Error('关联内容越过裁切／转场独占范围，或需单独调整图层、挂接或相机；原演法保留。');
  const set = existing ?? { shotId: original.id, activeId: createId(), takes: [] };
  const takes = set.takes.length ? set.takes : [{ id: set.activeId, name: '原版', overrides: [] }];
  const takeId = createId();
  const label = '接点改时 · 第 ' + (span.index + 1) + ' 段';
  let name = label;
  for (let i = 2; takes.some(row => row.name === name); i++) name = label + ' ' + i;
  const withTake = { ...project, shotTakes: [...(project.shotTakes ?? []).filter(row => row.shotId !== original.id),
    { ...set, takes: [...takes, { id: takeId, name, overrides: shotTakeOverrides(original, alternate) }] }] };
  const take = withTake.shotTakes.at(-1)!.takes.find(row => row.id === takeId)!;
  const selection = { sequenceId: sequence.id, occurrenceId: picked.id, takeId, previousTakeId: picked.takeId,
    activeTakeId: set.activeId, takeDigest: digest(take.overrides),
    priorDigest: digest([original, span.shot, project.fps, span.startMs, span.endMs, soleStart, soleEnd, sourceMin, sourceMax, picked.sourceInMs, picked.sourceOutMs, picked.rate, picked.reverse, picked.transitionIn, picked.dialogueOffsetMs]) };
  const result = saveEditorialSequence(withTake, { ...sequence,
    occurrences: sequence.occurrences.map(row => row.id === picked.id ? { ...row, takeId, cueRetimeSelection: retainSelection ? selection : undefined } : row) });
  return { project: result, takeId, receipt: { ...native.receipt, sequenceId: sequence.id, occurrenceId: picked.id, shotId: original.id,
    fromFrame, toFrame, frameClock: 'project-editing' as const, fps: project.fps, rate: span.rate, previousTakeId: picked.takeId ?? null, ...(compressed && { secondaryCompression: compressed }) } };
}

export type OccurrenceSoundInput = { sequenceId: string; occurrenceId: string; cueId: string; clipId: string;
  takeId: string | null; sourceSha256: string; mode: 'early-three' | 'on-beat' | 'mute' | 'detach' };

/** Pin only this exact occurrence; do not activate the take or modify its source Shot. */
export function planOccurrenceSound(project: Project, input: OccurrenceSoundInput, createId = () => crypto.randomUUID()) {
  const { sequence, span, picked, original, existing, sourceMin, sourceMax } =
    resolveOccurrenceExclusiveBounds(project, input.sequenceId, input.occurrenceId);
  // The retime receipt owns a specific Take and dependency digest. Rebinding
  // it to this new sound Take would invalidate its withdrawal contract.
  if (picked.cueRetimeSelection)
    throw Error('此出场已有改时记录；请先核对并明确撤回该改时，再调整响点。');
  const cue = span.shot.effectCues?.find(row => row.id === input.cueId);
  const clip = span.shot.audioClips.find(row => row.id === input.clipId);
  const asset = project.assets.find(row => row.id === clip?.assetId);
  const take = picked.takeId ?? existing?.activeId ?? null;
  if (take !== input.takeId || span.rate !== 1 || !cue || !clip || asset?.kind !== 'audio' ||
      !asset.sha256 || asset.sha256 !== input.sourceSha256 || clip.startMs < sourceMin || clip.endMs > sourceMax ||
      cue.lastDriverMs < sourceMin || cue.lastDriverMs >= sourceMax ||
      picked.intentionalMisses?.length || picked.intentionalAirborne?.length)
    throw Error('出场、原媒体、受保护范围或演法已变化；不写入。');
  if (input.mode !== 'detach' && (cue.dialogueIds?.length ||
      cue.audioClipIds.some(id => id !== clip.id && !cue.lockedAudioClipIds?.includes(id))))
    throw Error('此接点还有其他随动声音或对白，须先独立核对固定关系；不写入。');
  const working = { ...project, shots: project.shots.map(row => row.id === original.id ? span.shot : row) };
  // Always validate current source and scope with the shared 07A planner.
  const window = { startMs: sourceMin, endMs: sourceMax };
  validateComicSound(working, span.shot, input, window);
  const staged = input.mode === 'detach'
    ? setEffectCueAudioTiming(working, original.id, cue.id, clip.id, 'detach') :
      alignComicSound(working, span.shot, { ...input, mode: input.mode }, window);
  const alternate = staged.shots.find(row => row.id === original.id)!;
  if (input.mode === 'detach' && stableReceiptJson(alternate.audioClips) !== stableReceiptJson(span.shot.audioClips))
    throw Error('解绑改变了声音位置；不写入。');
  const set = existing ?? { shotId: original.id, activeId: createId(), takes: [] };
  const takes = set.takes.length ? set.takes : [{ id: set.activeId, name: '原版', overrides: [] }];
  const takeId = createId();
  const label = '出场响点 · 第 ' + (span.index + 1) + ' 段';
  let name = label;
  for (let i = 2; takes.some(row => row.name === name); i++) name = label + ' ' + i;
  const withTake = { ...project, shotTakes: [...(project.shotTakes ?? []).filter(row => row.shotId !== original.id),
    { ...set, takes: [...takes, { id: takeId, name, overrides: shotTakeOverrides(original, alternate) }] }] };
  const candidate = saveEditorialSequence(withTake, { ...sequence, occurrences: sequence.occurrences.map(row =>
    row.id === picked.id ? { ...row, takeId } : row) });
  return { project: candidate, takeId, shotId: original.id, sourceAssetId: asset.id, sourceSha256: asset.sha256,
    startMs: span.startMs, clip: alternate.audioClips.find(row => row.id === clip.id)! };
}

export type OccurrenceSoundAuditionPlan = {
  kind?: 'voice-revision' | 'listener-expression' | 'shot-audio';
  initialTakeId: string;
  window: { startMs: number; endMs: number };
  reason: string;
  variants: { id: string; label: string; project: Project; window?: { startMs: number; endMs: number } }[];
};

/** All choices are already verified by the native occurrence planner. Keep
 * one output-clock window within the exclusive appearance, with the same
 * picture and untouched other sounds, and no write to the formal Project. */
export function planOccurrenceSoundAudition(base: Project, sequenceId: string, occurrenceId: string,
  cueId: string, choices: readonly { mode: OccurrenceSoundInput['mode']; plan: ReturnType<typeof planOccurrenceSound> }[],
  initialTakeId: string): OccurrenceSoundAuditionPlan {
  const { span, soleStart, soleEnd } = resolveOccurrenceExclusiveBounds(base, sequenceId, occurrenceId);
  const cue = span.shot.effectCues?.find(row => row.id === cueId);
  if (!cue || span.rate !== 1 || !choices.some(row => row.plan.takeId === initialTakeId))
    throw Error('原响点试听范围已变化。');
  const at = editorialTimeForSource(span, cue.lastDriverMs);
  // A short shared interval around the marked beat, including the early
  // cue's lead-in, never entering the adjacent cut or transition.
  const startMs = Math.max(soleStart, at - 750);
  const endMs = Math.min(soleEnd, at + 750);
  if (endMs <= startMs) throw Error('此响点没有独占试听区间。');
  const labels = { 'early-three': '提前三帧', 'on-beat': '正拍', mute: '指定音效静音', detach: '解除跟随' };
  return { initialTakeId, window: { startMs, endMs }, reason: '同一出场响点',
    variants: choices.map(row => ({ id: row.plan.takeId, label: labels[row.mode], project: editorialView(row.plan.project, sequenceId) })) };
}

type BatchPlanRow = ReturnType<typeof planEditorialCueRetime>['receipt'] & { fixedOmitted: number; followingOmitted: number };
const MAX_BATCH_PREVIEW_FOLLOWERS = 24;
type Sweep = { kind: 'event' | 'audio' | 'marker'; id: string; startFrame: number; endFrame: number };
type BatchConflict = { step: number; occurrenceId: string; cueId: string;
  kind: 'native' | 'protected-frame' | 'shared-change'; message: string;
  sweep?: Sweep; secondaryOption?: SecondaryOption; protectedFrame?: NonNullable<EditorialCueRetimeBatch['protectedFrames']>[number] };
const protectionOrder = ['approved-cut', 'original-voice', 'support', 'manual-edit'];

/** Withdraw only the reviewed occurrence pin, retaining both native takes. */
export function withdrawEditorialCueRetime(project: Project, sequenceId: string, occurrenceId: string, expectedTakeId: string) {
  const sequence = editorialSequence(project, sequenceId);
  const row = sequence?.occurrences.find(item => item.id === occurrenceId);
  const selection = row?.cueRetimeSelection;
  const original = project.shots.find(shot => shot.id === row?.shotId);
  const set = project.shotTakes?.find(item => item.shotId === original?.id);
  const take = set?.takes.find(item => item.id === expectedTakeId);
  if (!sequence || !row || !selection || !original || !set || !take ||
      row.takeId !== expectedTakeId || selection.takeId !== expectedTakeId || selection.sequenceId !== sequenceId ||
      selection.occurrenceId !== occurrenceId || row.selectionReason || row.selectionReasonTakeId || row.rehearsalDraft || row.pickupSelection ||
      set.activeId !== selection.activeTakeId || digest(take.overrides) !== selection.takeDigest)
    throw Error('改时记录、已选演法或后续独立编辑已变化；保留当前演法。');
  const { span, soleStart, soleEnd, sourceMin, sourceMax } = resolveOccurrenceExclusiveBounds(project, sequenceId, occurrenceId);
  const prior = selection.previousTakeId && set.takes.find(item => item.id === selection.previousTakeId);
  if (selection.previousTakeId && !prior) throw Error('原演法已不可用；保留当前演法。');
  const effective = prior && prior.id !== set.activeId ? readShotTake(original, prior.overrides) : original;
  if (digest([original, effective, project.fps, span.startMs, span.endMs, soleStart, soleEnd, sourceMin, sourceMax, row.sourceInMs, row.sourceOutMs, row.rate, row.reverse, row.transitionIn, row.dialogueOffsetMs]) !== selection.priorDigest)
    throw Error('源镜、原演法或出镜裁切已改变；保留当前演法，重新比较。');
  return saveEditorialSequence(project, { ...sequence,
    occurrences: sequence.occurrences.map(item => item.id !== occurrenceId ? item :
      { ...item, takeId: selection.previousTakeId, cueRetimeSelection: undefined }) });
}

function partVisualAt(project: Project, layer: Layer, partId: string, events: readonly TimelineEvent[], timeMs: number) {
  const source = layer.source;
  if (source.kind !== 'character') return;
  const raw = project.characters.find(row => row.id === source.characterId);
  const character = resolveLayerCharacter(project, layer, resolveActiveSkinIdAtTime(raw, layer, events, timeMs));
  if (character?.mode !== 'adaptive-parts' || characterBoneProtectedPartIds(character).has(partId)) return;
  const key = resolveCharacterPartAttachmentAtTime(events, layer.id, partId, timeMs);
  const { visual } = resolveCharacterPartInstanceVisualSelection(project, layer, character, partId, key);
  // A reset, an absent key and an explicit replacement can select the same art.
  return stableReceiptJson(visual ?? {
    source: resolveCharacterPartInstanceBaseSource(layer, character, partId), alignment: IDENTITY_CHARACTER_BONE_MATRIX,
  });
}

function retimeSweeps(project: Project, span: EditorialSpan, after: EditorialSpan, protectedFrames: NonNullable<EditorialCueRetimeBatch['protectedFrames']>) {
  const fps = project.fps;
  const time = (localMs: number) => editorialTimeForSource(span, localMs);
  const ceiling = (timeMs: number) => exportFrameIndexAtOrAfter(timeMs, fps);
  const sample = (frame: number) => exportFrameTimeMs(frame, fps);
  const firstFrame = ceiling(span.startMs), afterLastFrame = ceiling(span.endMs);
  // Forward takes have a monotonic source clock. Search actual output samples
  // rather than rounding a source boundary back to an editorial millisecond.
  const firstSampleAtSource = (sourceMs: number, authoringClock = false) => {
    let lo = firstFrame, hi = afterLastFrame;
    while (lo < hi) {
      const frame = lo + Math.floor((hi - lo) / 2);
      const source = editorialSourceTime(span, sample(frame));
      if ((authoringClock ? resolveExportFrameAuthoringTime(source, span.shot.durationMs) : source) < sourceMs) lo = frame + 1;
      else hi = frame;
    }
    return lo;
  };
  const timed = <T extends { id: string }>(kind: Sweep['kind'], before: readonly T[], updated: readonly T[],
    limits: (row: T) => [number, number]) => {
    const next = new Map(updated.map(row => [row.id, row]));
    return before.flatMap(prior => {
      const row = next.get(prior.id);
      if (!row || stableReceiptJson(row) === stableReceiptJson(prior)) return [];
      const [a, b] = limits(prior), [c, d] = limits(row);
      const sourceStart = Math.min(a, c), sourceEnd = Math.max(b, d);
      const startMs = time(sourceStart), firstAtOrAfter = ceiling(startMs);
      // Keep coverage for sounds/markers between samples. For a visual event,
      // also cover every formal sample before the exclusive source end.
      const intervalStart = sample(firstAtOrAfter) > startMs ? firstAtOrAfter - 1 : firstAtOrAfter;
      const startFrame = kind === 'event' ? Math.min(intervalStart, firstSampleAtSource(sourceStart)) : intervalStart;
      const intervalEnd = ceiling(time(sourceEnd));
      const endFrame = kind === 'event' ? Math.max(intervalEnd, firstSampleAtSource(sourceEnd)) : intervalEnd;
      return [{ kind, id: row.id, startFrame, endFrame: Math.max(startFrame + 1, endFrame) }];
    });
  };
  const moved = [
    // A shake is still evaluated at its authored end; convert it to an
    // exclusive upper bound for searching integer source samples.
    ...timed('event', span.shot.timelineEvents, after.shot.timelineEvents,
      row => [row.startMs, row.endMs + (row.type === 'shake' ? 1 : 0)]),
    ...timed('audio', span.shot.audioClips, after.shot.audioClips, row => [row.startMs, row.endMs]),
    ...timed('marker', span.shot.timelineMarkers ?? [], after.shot.timelineMarkers ?? [], row => [row.timeMs, row.timeMs + 1]),
  ];
  const persistentSwitches: Sweep[] = [];
  if (protectedFrames.length) {
    const movedSwitches = new Map<string, BatchShiftablePointEvent>();
    const movedEventIds = new Set(moved.filter(row => row.kind === 'event').map(row => row.id));
    for (const event of span.shot.timelineEvents) {
      if (isBatchShiftablePointEvent(event) && movedEventIds.has(event.id)) {
        const channel = event.layerId + ':' + event.type + (event.type === 'character-part-attachment' ? ':' + event.partId : '');
        if (!movedSwitches.has(channel)) movedSwitches.set(channel, event);
      }
    }
    for (const event of movedSwitches.values()) {
      const { layerId, id, type } = event;
      const layer = span.shot.layers.find(row => row.id === layerId);
      if (!layer) continue;
      const switches = (shot: EditorialSpan['shot']) =>
        shot.timelineEvents.filter(row => row.layerId === layerId && (event.type === 'character-part-attachment'
          ? row.type === 'character-skin' || row.type === 'character-part-attachment' && row.partId === event.partId
          : row.type === type));
      const before = switches(span.shot), updated = switches(after.shot);
      const afterLayer = after.shot.layers.find(row => row.id === layerId) ?? layer;
      const character = type === 'expression' ? resolveLayerCharacter(project, layer) : undefined;
      if (character?.mode === 'adaptive-parts' && character.controllers?.some(row => row.samples.some(value => value.expressionId))) {
        // A controller can take over exactly when an authored expression
        // expires, even when the authored/base expression IDs are equal.
        const prepared = prepareShot(project, span.shot), proposed = prepareShot(project, after.shot);
        for (const range of protectedFrames) {
          for (let frame = Math.max(firstFrame, range.startFrame); frame < Math.min(afterLastFrame, range.endFrame); frame++) {
            const time = editorialSourceTime(span, sample(frame));
            const options = { graphicFrameTimeMs: resolveExportFrameAuthoringTime(time, span.shot.durationMs) };
            const expression = (shot: typeof prepared) => evaluatePreparedShotAtTime(shot, time, options)
              .layers.find(row => row.id === layerId)?.currentExpressionId;
            if (expression(prepared) === expression(proposed)) continue;
            persistentSwitches.push({ kind: 'event', id, startFrame: frame, endFrame: frame + 1 });
            break;
          }
        }
        continue;
      }
      const bakeIds = new Set([...before, ...updated].flatMap(event =>
        event.type === 'expression' && event.localControllerBakeId ? [event.localControllerBakeId] : []));
      const bakeBoundaries = [...(layer.controllerUnboundRanges ?? []), ...(afterLayer.controllerUnboundRanges ?? [])]
        .filter(range => bakeIds.has(range.controllerId)).flatMap(range => [range.startMs, range.endMs + 1]);
      // Layer switches persist after the key's nominal interval. Compare the native
      // channel at both clocks' breakpoints, including the remaining clip tail.
      const boundaries = [...new Set([firstFrame, afterLastFrame, ...[...[...before, ...updated].map(row => row.startMs), ...bakeBoundaries].flatMap(timeMs =>
        [firstSampleAtSource(timeMs), firstSampleAtSource(timeMs, true)])])].sort((a, b) => a - b);
      for (let index = 0; index + 1 < boundaries.length; index++) {
        const startFrame = boundaries[index]!, endFrame = boundaries[index + 1]!;
        const time = editorialSourceTime(span, sample(startFrame));
        const graphicTime = resolveExportFrameAuthoringTime(time, span.shot.durationMs);
        const valueAt = (shot: EditorialSpan['shot'], target: Layer, keys: typeof before) => {
          if (event.type === 'character-part-attachment') return partVisualAt(project, target, event.partId, keys, graphicTime);
          const field = type === 'visibility' ? 'visible' : type === 'flip' ? 'flipX' : 'currentExpressionId';
          return evaluateLayerPreTrackState(shot, target, time, project, keys, graphicTime)[field];
        };
        if (valueAt(span.shot, layer, before) !== valueAt(after.shot, afterLayer, updated)) {
          const previous = persistentSwitches.at(-1);
          if (previous?.id === id && previous.endFrame === startFrame) previous.endFrame = endFrame;
          else persistentSwitches.push({ kind: 'event', id, startFrame, endFrame });
        }
      }
    }
  }
  return { moved, persistentSwitches };
}

/** Rehearse explicit native moves in order, publish exactly one complete candidate, or keep the original. */
function planEditorialCueRetimeBatchAttempt(project: Project, input: EditorialCueRetimeBatch) {
  const view = editorialView(project, input.sequenceId);
  const durationMs = editorialClock(view).durationMs;
  const totalFrames = exportFrameIndexAtOrAfter(durationMs, project.fps);
  const protectedFrames = [...input.protectedFrames ?? []].sort((a, b) =>
    protectionOrder.indexOf(a.reason) - protectionOrder.indexOf(b.reason) || a.startFrame - b.startFrame);
  if (protectedFrames.some(range => range.endFrame > totalFrames))
    throw new Error('导演声明的保护区超出作品帧范围，未改动。');
  const touched = new Set<string>();
  const createdTakes = new Set<string>();
  const finalTakes = new Map<string, string>();
  const priorTakes = new Map<string, string | null>();
  const rows: BatchPlanRow[] = [];
  let draft = project;
  for (const [index, step] of input.steps.entries()) {
    const at = { step: index + 1, occurrenceId: step.occurrenceId, cueId: step.cueId };
    const blocked = (conflict: BatchConflict) => ({
      project,
      receipt: { status: 'blocked' as const, sequenceId: input.sequenceId, fps: project.fps,
        declaredProtectedFrames: protectedFrames, checkedSteps: rows.length, conflict },
    });
    try {
      const current = editorialClock(editorialView(draft, input.sequenceId)).spans
        .find(row => row.occurrence?.id === step.occurrenceId);
      const plan = planEditorialCueRetime(draft, { ...step, sequenceId: input.sequenceId }, undefined, false, step.secondary);
      const after = editorialClock(editorialView(plan.project, input.sequenceId)).spans
        .find(row => row.occurrence?.id === step.occurrenceId);
      if (!current || !after) throw new Error('该出镜已不可核对。');
      if (stableReceiptJson(current.shot.dialogues) !== stableReceiptJson(after.shot.dialogues) ||
          stableReceiptJson(current.shot.dialogueAnchors) !== stableReceiptJson(after.shot.dialogueAnchors))
        throw new Error('正式对白或锚点会变化；未移动。');
      const { moved: sweeps, persistentSwitches } = retimeSweeps(draft, current, after, protectedFrames);
      if (!sweeps.length) throw new Error('未核对到正式接点内容的移动。');
      const protectionSweeps = [...sweeps, ...persistentSwitches];
      for (const protectedFrame of protectedFrames) {
        const sweep = protectionSweeps.find(row => row.startFrame < protectedFrame.endFrame && protectedFrame.startFrame < row.endFrame);
        if (sweep) return blocked({ ...at, kind: 'protected-frame', sweep, protectedFrame,
          message: '移动会经过导演声明的保护区，原版和未采纳动作均保留。' });
      }
      for (const sweep of sweeps) {
        const key = step.occurrenceId + ':' + sweep.kind + ':' + sweep.id;
        if (touched.has(key)) return blocked({ ...at, kind: 'shared-change', sweep,
          message: '两个接点会改同一段关联内容；未按顺序叠加。' });
        touched.add(key);
      }
      if (!priorTakes.has(step.occurrenceId)) priorTakes.set(step.occurrenceId, plan.receipt.previousTakeId);
      const { fixed, following, ...receipt } = plan.receipt;
      rows.push({ ...receipt, previousTakeId: priorTakes.get(step.occurrenceId)!,
        fixed: fixed.slice(0, MAX_BATCH_PREVIEW_FOLLOWERS), following: following.slice(0, MAX_BATCH_PREVIEW_FOLLOWERS),
        fixedOmitted: Math.max(0, fixed.length - MAX_BATCH_PREVIEW_FOLLOWERS),
        followingOmitted: Math.max(0, following.length - MAX_BATCH_PREVIEW_FOLLOWERS) });
      draft = plan.project;
      createdTakes.add(plan.takeId);
      finalTakes.set(step.occurrenceId, plan.takeId);
    } catch (error) {
      return blocked({ ...at, kind: 'native', ...(error instanceof SecondaryTimingConflict && { secondaryOption: error.option }),
        message: (error instanceof Error ? error.message : String(error)).slice(0, 600) });
    }
  }
  // The native single-occurrence planner makes a Take for each step. Keep only
  // the final candidate for each occurrence, plus every pre-existing Take.
  const used = new Set(finalTakes.values());
  const candidate = ProjectSchema.parse({ ...draft, shotTakes: draft.shotTakes?.map(set => ({
    ...set, takes: set.takes.filter(take => !createdTakes.has(take.id) || used.has(take.id)),
  })) });
  return { project: candidate, receipt: { status: 'ready' as const, sequenceId: input.sequenceId, fps: project.fps,
    declaredProtectedFrames: protectedFrames, checkedSteps: rows.length, steps: rows,
    takes: [...finalTakes].map(([occurrenceId, takeId]) => ({ occurrenceId, takeId })) } };
}

/** Exact authored records directly referenced by an omitted cue. */
function cueEvidence(shot: EditorialSpan['shot'], cue: EffectCue) {
  const driver = cue.driver;
  const events = shot.timelineEvents.filter(row => cue.eventIds.includes(row.id) || driver.kind === 'event' && row.id === driver.id);
  const layers = new Set([...cue.layerIds, cue.sourceLayerId, cue.anchorLayerId,
    ...cue.parentKeys?.map(key => key.layerId) ?? [], ...events.map(row => row.layerId)]);
  return { driverTime: effectDriverTime(shot, driver), events,
    layers: shot.layers.filter(row => layers.has(row.id)),
    markers: shot.timelineMarkers?.filter(row => driver.kind === 'marker' && row.id === driver.id),
    anchors: shot.dialogueAnchors?.filter(row => driver.kind === 'dialogue-anchor' && row.id === driver.id),
    audio: shot.audioClips.filter(row => cue.audioClipIds.includes(row.id) || driver.kind === 'audio' && row.id === driver.id),
    dialogues: shot.dialogues.filter(row => cue.dialogueIds?.includes(row.id) || driver.kind === 'dialogue' && row.id === driver.id),
    camera: cue.cameraKeyTimes?.length ? shot.camera : undefined,
  };
}

export function editorialCueRetimeAlternativeDigest(revision: number, planDigest: string,
  session: { sessionId: string; projectId: string; instanceId: number }) {
  return digest({ contract: 'cue-retime-alternative-1', revision, planDigest,
    sessionId: session.sessionId, projectId: session.projectId, instanceId: session.instanceId });
}

/** Preserve the failed, exact request as blocked. A separately named voiced
 * compromise is offered only if the same native planner verifies the entire
 * revised request with all original protections. It is never auto-adopted. */
export function planEditorialCueRetimeBatch(project: Project, raw: EditorialCueRetimeBatch) {
  const input = EditorialCueRetimeBatchSchema.parse(raw);
  const original = planEditorialCueRetimeBatchAttempt(project, input);
  if (original.receipt.status === 'ready') return { ...original, alternative: undefined };
  const conflict = original.receipt.conflict;
  const index = conflict.step - 1;
  const step = input.steps[index]!;
  type Choice = { kind: 'reduced-shift' | 'retain-occurrence' | 'retain-cue'; acceptedDeltaFrames: number; steps: EditorialCueRetimeBatch['steps'] };
  const choices: Choice[] = [];
  // Try at most two smaller same-direction offsets, without borrowing or
  // authorizing secondary motion. Do not infer a different audio policy.
  for (const delta of new Set([Math.trunc(step.deltaFrames / 2), Math.sign(step.deltaFrames)])) {
    if (delta && delta !== step.deltaFrames) choices.push({ kind: 'reduced-shift', acceptedDeltaFrames: delta,
      steps: input.steps.map((row, i) => i === index ? { ...row, deltaFrames: delta, secondary: undefined } : row) });
  }
  // If the requested cue cannot move, keep its authored timing and all
  // directly bound records. Re-plan the remaining explicit steps from the
  // original (not a partially mutated draft), even in the same occurrence.
  choices.push({ kind: input.steps.filter(row => row.occurrenceId === step.occurrenceId).length === 1
    ? 'retain-occurrence' : 'retain-cue', acceptedDeltaFrames: 0, steps: input.steps.filter((_, i) => i !== index) });

  for (const choice of choices) {
    if (!choice.steps.length) continue;
    try {
      const candidate = planEditorialCueRetimeBatchAttempt(project, { ...input, steps: choice.steps });
      if (candidate.receipt.status !== 'ready') continue;
      if (choice.kind !== 'reduced-shift') {
        const read = (model: Project) => editorialClock(editorialView(model, input.sequenceId)).spans
          .find(span => span.occurrence?.id === step.occurrenceId);
        const before = read(project), after = read(candidate.project);
        if (!before || !after) continue;
        if (choice.kind === 'retain-occurrence') {
          if (stableReceiptJson(before) !== stableReceiptJson(after)) continue;
        } else {
          // Preserve exact authored cue ownership, without claiming that other
          // moves in the same shot cannot change pixels around this cue.
          const cue = before.shot.effectCues?.find(row => row.id === step.cueId);
          if (!cue || stableReceiptJson(cue) !== stableReceiptJson(after.shot.effectCues?.find(row => row.id === cue.id)) ||
              stableReceiptJson(cueEvidence(before.shot, cue)) !== stableReceiptJson(cueEvidence(after.shot, cue))) continue;
        }
      }
      // A voiced alternative must retain the actual original dialogue/audio
      // records and cuts. Existing native shift protection handles overlaps,
      // fixed sounds and manually protected frames; never mute to get a pass.
      const before = editorialClock(editorialView(project, input.sequenceId));
      const after = editorialClock(editorialView(candidate.project, input.sequenceId));
      if (before.spans.length !== after.spans.length || before.spans.some((span, i) => {
        const next = after.spans[i]!;
        const voices = (shot: typeof span.shot) => shot.audioClips.filter(clip => clip.role === 'dialogue' ||
          shot.dialogues.some(dialogue => dialogue.audioClipId === clip.id));
        return span.occurrence?.id !== next.occurrence?.id || span.startMs !== next.startMs || span.endMs !== next.endMs ||
          stableReceiptJson(span.shot.dialogues) !== stableReceiptJson(next.shot.dialogues) ||
          stableReceiptJson(voices(span.shot)) !== stableReceiptJson(voices(next.shot));
      })) continue;
      const view = editorialView(candidate.project, input.sequenceId);
      const sound = selectExportAudioGroups(view).flatMap(group => group.clips).filter(clip => clip.volume > 0 &&
        (!clip.gainEnvelope?.length || clip.gainEnvelope.some(point => point.gain > 0)) &&
        view.assets.some(asset => asset.id === clip.assetId && asset.kind === 'audio'));
      if (!sound.length) continue;
      const { steps, takes } = candidate.receipt;
      const summary = { kind: choice.kind, requestedStep: conflict.step,
        originalDeltaFrames: step.deltaFrames, acceptedDeltaFrames: choice.acceptedDeltaFrames, soundClipCount: sound.length, steps };
      return { ...original, alternative: {
        project: candidate.project, receipt: { ...summary,
          digest: digest([project.id, input, summary]), takes },
      } };
    } catch {
      // Optional compromise cannot turn a valid blocked receipt into a
      // command failure. Unverifiable native plans/projections are omitted.
      continue;
    }
  }
  return { ...original, alternative: undefined };
}
