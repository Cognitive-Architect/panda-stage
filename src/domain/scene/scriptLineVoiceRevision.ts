import { recordingPermission } from '../models/eventSound';
import { isAutomaticSpeechDisabled } from '../models/speechPerformance';
import { isNarratorDialogue, type AudioClip, type Dialogue, type Project, type Shot } from '../models';
import { editorialClock, editorialView } from '../selectors/editorialClock';
import { readShotTake } from '../services/RehearsalChanges';
import { replaceEditorialOccurrences } from '../services/EditorialSequenceService';
import { assertShotEditable } from '../models/shotFinal';
import { effectDriverTime } from '../models/effectCue';
import { assertUnchangedParticleDriverClocks, findParticleAnchoredToParts } from '../models/particleEmitter';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';
import { followEffectCues, setEffectCueAudioTiming } from '../services/EffectCueService';
import { followDialogueAnchors } from '../services/DialogueAnchorService';
import { DialogueService, type RecordingSteps } from '../services/DialogueService';
import { applyRippleRangeEdit, resizeShotDurationNonDestructive } from '../services/TimelineIntelligenceService';
import { planScriptLineRevision, type ScriptLineRevisionInput } from './scriptLineRevision';
import { stableReceiptJson } from './stable-receipt-json';

export type BorrowTailManualPolicy = 'keep-in-place' | 'follow-dialogue';
export interface BorrowTailConflict {
  kind: 'locked-dialogue' | 'reserved-tail-silence' | 'manual-mouth-pose' | 'expression-event' | 'uncertain-association' | 'protected-range' | 'borrowable-range';
  severity: 'blocker' | 'warning';
  dialogueId?: string;
  dialogueText?: string;
  eventId?: string;
  startMs: number;
  endMs: number;
  label: string;
}
export interface ScriptLineVoiceRevisionInput extends ScriptLineRevisionInput {
  assetId: string;
  recordingStartMs?: number;
  sourceStartMs?: number;
  sourceEndMs?: number;
  reservedTailSilenceMs?: number;
  lockedDialogueIds?: readonly string[];
  manualPerformancePolicy?: BorrowTailManualPolicy;
  /** Shot-local half-open author approvals. Omitted retains the legacy tail policy. */
  protectedRanges?: readonly Timing[];
  borrowableRanges?: readonly Timing[];
  soundCuePolicies?: readonly SoundCuePolicy[];
  followGeneratedDialogueIds?: readonly string[];
  followPerformanceEventIds?: readonly string[];
  /** Explicit director approval to increase this shot and its single ordinary occurrence. */
  allowExtendShot?: boolean;
}
export type ScriptLineVoiceMode = 'keep' | 'adjust' | 'borrow-tail' | 'borrow-pause' | 'extend' | 'tighten';
export interface ScriptLineVoiceBorrowTailSummary {
  borrowMs: number;
  rippleStartMs: number;
  availableTailMs: number;
  shortfallMs: number;
  remainingTailMs: number;
  reservedTailSilenceMs: number;
  manualPerformancePolicy: BorrowTailManualPolicy;
  movedDialogueIds: string[];
  movedAudioClipIds: string[];
  followedEventIds: string[];
  conflicts: BorrowTailConflict[];
  /** An internal, explicitly authorized half-open pause consumed instead of the shot tail. */
  borrowedPause?: Timing;
  availablePauseMs?: number;
  /** Positive magnitude of explicitly chosen earlier movement. borrowMs is the signed displacement. */
  tightenMs?: number;
}
type Timing = { startMs: number; endMs: number };
export type SoundCuePolicy = { cueId: string; clipId: string; mode: 'follow' | 'lock' };
type SoundChange = SoundCuePolicy & { assetId: string; before: Timing; after: Timing };
/** Only ordinary standalone SFX can be settled without editing other cue-owned tracks. */
export function scriptLineSoundCueOptions(project: Project, shotId: string) {
  const shot = project.shots.find(s => s.id === shotId);
  if (!shot) return [];
  return (shot.effectCues ?? []).flatMap(cue => {
    if (cue.layerIds.length || cue.eventIds.length || cue.dialogueIds?.length || cue.parentKeys?.length || cue.cameraKeyTimes?.length ||
      effectDriverTime(shot, cue.driver) !== cue.lastDriverMs || !cue.audioClipIds.length) return [];
    const clips = cue.audioClipIds.map(id => shot.audioClips.find(row => row.id === id));
    if (clips.some(clip => !clip || clip.role !== 'sfx' || shot.dialogues.some(line => line.audioClipId === clip.id) ||
      (shot.effectCues ?? []).filter(row => row.audioClipIds.includes(clip.id) || (row.driver.kind === 'audio' && row.driver.id === clip.id)).length !== 1 ||
      !project.assets.some(asset => asset.id === clip.assetId && asset.kind === 'audio' && asset.sha256))) return [];
    return clips.map(clip => ({ cueId: cue.id, clipId: clip!.id, cueName: cue.name, clipName: clip!.name,
      driver: cue.driver, fixed: Boolean(cue.lockedAudioClipIds?.includes(clip!.id)) }));
  });
}
/** An emitter can depend on a moved native action's Part pose at birth
 * (or throughout local-space playback), even with an unchanged driver clock.
 * Keep the narrow independent layered action proof used by head reactions;
 * unknown/bone-driven action ancestry is not an authorization to move a dependent emitter. */
export function assertUnchangedVoiceParticleDependencies(project: Project, before: Shot, after: Shot) {
  assertUnchangedParticleDriverClocks(before, after, '换录');
  for (const event of before.timelineEvents) {
    if (event.type !== 'character-action') continue;
    const next = after.timelineEvents.find(row => row.id === event.id);
    if (next?.startMs === event.startMs && next.endMs === event.endMs) continue;
    const actor = before.layers.find(layer => layer.id === event.layerId);
    const characterId = actor?.source.kind === 'character' ? actor.source.characterId : undefined;
    const actions = project.characters.find(row => row.id === characterId)?.actions ?? [];
    const action = actions.find(row => row.id === event.actionId);
    // Mixing can propagate a plain Part track through another action's
    // head/bone/pivot basis. Do not assume the moved event alone owns pose.
    const hasComplexContributor = [...before.timelineEvents, ...after.timelineEvents].some(row => {
      if (row.type !== 'character-action' || row.layerId !== event.layerId) return false;
      const contributor = actions.find(item => item.id === row.actionId);
      return !contributor || !('kind' in contributor) || !!contributor.boneTracks?.length ||
        !!contributor.headAnchorPartId || ('partPivotOffsets' in contributor && Boolean(contributor.partPivotOffsets));
    });
    const dependent = action && 'kind' in action && !hasComplexContributor
      ? findParticleAnchoredToParts(before, event.layerId, new Set(action.tracks.map(track => track.partId)))
      : before.layers.find(layer => layer.particleEmitter?.anchor?.layerId === event.layerId);
    if (dependent) throw Error('粒子“' + dependent.name + '”绑定到将改变的表演部件；其出生姿态或尾部无法可靠保持，请单独确认。');
  }
}
function validateRanges(ranges: readonly Timing[] | undefined, shot: Shot): Timing[] {
  if (!ranges) return [];
  if (ranges.length > 100 || ranges.some(row => !Number.isSafeInteger(row.startMs) || !Number.isSafeInteger(row.endMs) ||
    row.startMs < 0 || row.endMs <= row.startMs || row.endMs > shot.durationMs)) throw new Error('作者指定时段无效，请重新选择镜内范围。');
  return ranges.map(timeSpan);
}
function intersectsRange(a: Timing, b: Timing) {
  return a.startMs === a.endMs ? a.startMs >= b.startMs && a.startMs < b.endMs : a.startMs < b.endMs && a.endMs > b.startMs;
}
function continuousBorrow(startMs: number, endMs: number, authorized: readonly Timing[] | undefined, protectedRanges: readonly Timing[]) {
  let limit = endMs;
  for (const range of protectedRanges) if (range.endMs > startMs && range.startMs < limit) limit = Math.max(startMs, range.startMs);
  if (authorized === undefined) return Math.max(0, limit - startMs);
  let cursor = startMs;
  for (const range of [...authorized].sort((a, b) => a.startMs - b.startMs)) {
    if (range.startMs > cursor) break;
    cursor = Math.max(cursor, range.endMs);
  }
  return Math.max(0, Math.min(limit, cursor) - startMs);
}
const timeSpan = (row: Timing): Timing => ({ startMs: row.startMs, endMs: row.endMs });
export function overlapsNew(before: Timing, after: Timing, other: Timing) {
  const startMs = Math.max(after.startMs, other.startMs), endMs = Math.min(after.endMs, other.endMs);
  return endMs > startMs && (startMs < before.startMs || endMs > before.endMs);
}
function getShot(project: Project, id: string): Shot { return project.shots.find(row => row.id === id)!; }
function getLine(shot: Shot, id: string): Dialogue { return shot.dialogues.find(row => row.id === id)!; }
function getClip(shot: Shot, line: Dialogue): AudioClip | undefined { return shot.audioClips.find(row => row.id === line.audioClipId); }

/** Match the actual editorial take selection, not merely the source Shot ID.
 * An unspecified take follows the active editor take, as in editorialClock. */
export function describeScriptLineVoiceTarget(project: Project, shotId: string) {
  const set = project.shotTakes?.find(row => row.shotId === shotId);
  const editing = set?.takes.find(row => row.id === set.activeId);
  const occurrences = (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences
    .filter(row => row.shotId === shotId).map(row => {
      const selected = row.takeId === undefined ? editing : set?.takes.find(take => take.id === row.takeId);
      return { sequenceId: sequence.id, sequenceName: sequence.name, occurrenceId: row.id,
        takeId: selected?.id ?? row.takeId ?? null, takeName: selected?.name ?? (row.takeId ? '演法已失效' : '原镜头'),
        matchesEditing: row.takeId === undefined || Boolean(selected && editing && selected.id === editing.id),
        explicitlySelected: row.takeId !== undefined };
    }));
  const mismatches = occurrences.filter(row => !row.matchesEditing);
  const switchTo = occurrences.length === 1 && mismatches.length === 1
    ? set?.takes.find(row => row.id === mismatches[0]!.takeId) : undefined;
  return { editingTakeId: editing?.id ?? null, editingTakeName: editing?.name ?? '原镜头', occurrences,
    switchTo: switchTo ? { id: switchTo.id, name: switchTo.name } : null };
}

/** A whole-sentence replacement reuses the exact source-link and native binding
 * path. `keep` and `adjust` never ripple another Dialogue; explicit `borrow-tail`
 * or `borrow-pause` borrows legal space within the same shot without changing shot duration,
 * never silently trims a new recording, and never claims a candidate mouth draft
 * has already been analyzed. */
/** A stored event anchor (not proximity or an inferred speaker) is the
 * narrow native relation we can verify. Motion groups/cameras and other
 * controller/compound anchors remain on their existing dedicated editor. */
export function scriptLinePerformanceAnchorOptions(project: Project, shotId: string) {
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot) return [];
  return (shot.dialogueAnchors ?? []).flatMap(anchor => {
    if (anchor.target.kind !== 'event') return [];
    const eventId = anchor.target.eventId;
    const event = shot.timelineEvents.find(row => row.id === eventId);
    const layer = event && shot.layers.find(row => row.id === event.layerId);
    const line = shot.dialogues.find(row => row.id === anchor.dialogueId);
    if (!event || (event.type !== 'expression' && event.type !== 'character-action') || !layer || layer.locked || !line ||
        event.startMs - (anchor.edge === 'start' ? line.startMs : line.endMs) !== anchor.offsetMs ||
        (shot.effectCues ?? []).some(cue => cue.eventIds.includes(eventId))) return [];
    return [{ anchorId: anchor.id, dialogueId: line.id, dialogueText: line.text, eventId, layerName: layer.name,
      timing: timeSpan(event), edge: anchor.edge }];
  });
}

function planScriptLineVoiceRevisionCore(project: Project, input: ScriptLineVoiceRevisionInput, recordingSteps?: RecordingSteps) {
  const { shotId, dialogueId } = input;
  const revision = planScriptLineRevision(project, input);
  const shot = getShot(project, shotId), line = getLine(shot, dialogueId);
  const protectedRanges = validateRanges(input.protectedRanges, shot);
  const borrowableRanges = input.borrowableRanges === undefined ? undefined : validateRanges(input.borrowableRanges, shot);
  const soundOptions = scriptLineSoundCueOptions(project, shotId);
  const soundCuePolicies = input.soundCuePolicies ?? [];
  if (soundCuePolicies.length > 128 || new Set(soundCuePolicies.map(row => row.clipId)).size !== soundCuePolicies.length ||
    soundCuePolicies.some(row => !soundOptions.some(option => option.cueId === row.cueId && option.clipId === row.clipId) ||
      (row.mode !== 'follow' && row.mode !== 'lock'))) throw new Error('声音授权与当前正式关联不一致。');
  const followGeneratedDialogueIds = new Set(input.followGeneratedDialogueIds ?? []);
  if (input.followGeneratedDialogueIds?.some(id => id === dialogueId || !shot.dialogues.some(row => row.id === id))) throw new Error('自动口型跟随授权对白已失效。');
  const performanceAnchorOptions = scriptLinePerformanceAnchorOptions(project, shotId);
  const followPerformanceEventIds = new Set(input.followPerformanceEventIds ?? []);
  if (input.followPerformanceEventIds?.some(id => !shot.timelineEvents.some(event => event.id === id &&
    (event.type === 'expression' || (event.type === 'mouth-pose' && event.origin === 'manual') || performanceAnchorOptions.some(option => option.eventId === id))))) throw new Error('手调表现授权事件已失效。');
  const oldClip = getClip(shot, line);
  const asset = project.assets.find(row => row.id === input.assetId);
  if (asset?.kind !== 'audio' || !asset.sha256 || asset.durationMs === undefined || asset.metadata?.status === 'error')
    throw new Error('请选择已导入、具有时长及内容校验的本地录音。');
  const sourceStartMs = input.sourceStartMs ?? 0, sourceEndMs = input.sourceEndMs ?? asset.durationMs;
  if (![sourceStartMs, sourceEndMs].every(Number.isSafeInteger) || sourceStartMs < 0 || sourceEndMs <= sourceStartMs || sourceEndMs > asset.durationMs)
    throw new Error('录音裁切范围无效。');
  const oldTiming = timeSpan(line), oldRecording = oldClip ? timeSpan(oldClip) : { startMs: line.startMs, endMs: line.startMs };
  const recordingStartMs = input.recordingStartMs ?? oldClip?.startMs ?? line.startMs;
  const recordingTiming = { startMs: recordingStartMs, endMs: recordingStartMs + sourceEndMs - sourceStartMs };
  const fixedEnd = Math.max(line.endMs, oldRecording.endMs);
  const layer = resolveDialogueSpeakerLayer(shot, line);
  const mouth = isNarratorDialogue(line) || isAutomaticSpeechDisabled(line) || line.speakerLayerId === null ? 'none' as const : !layer ? 'unresolved' as const :
    project.characters.find(row => row.id === line.characterId)?.mouthPoseSet?.driveMode === 'mouth-poses' ? 'analyze' as const : 'native' as const;
  const common: string[] = [];
  if (recordingPermission(project, asset) === 'restricted') common.push('此版录音已限制工程使用，请选择另一份获准录音。');
  if (revision.impact.blockedReason) common.push(revision.impact.blockedReason);
  if (mouth === 'unresolved') common.push('请先确认本句说话实例。');
  if (line.endMs <= line.startMs && input.recordingStartMs === undefined || line.preparedAudio) common.push('请先完成本句排轴，保留待用录音。');
  if (line.voiceSplice || (line.audioClipId && (!oldClip || oldClip.role !== 'dialogue')) || (oldClip && (oldClip.muted || oldClip.volume === 0 ||
    shot.dialogues.some(row => row.id !== dialogueId && row.audioClipId === oldClip.id)))) common.push('本句已有局部换录、共享或非可核对的原音，先在原对白工具处理。');
  if (oldClip?.assetId === asset.id) common.push('请选择另一份录音。');
  if (!Number.isSafeInteger(recordingStartMs) || recordingStartMs < 0 || recordingTiming.endMs > shot.durationMs) common.push('新录音超出镜头，不会延长镜头或移动其他镜头。');
  const occurrences = (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === shotId));
  const maxAllowedEndMs = occurrences.length > 0 ? Math.min(shot.durationMs, ...occurrences.map(row => row.sourceOutMs)) : shot.durationMs;
  const target = describeScriptLineVoiceTarget(project, shotId);
  if (target.occurrences.some(row => !row.matchesEditing)) {
    common.push(`当前编辑演法“${target.editingTakeName}”与实际作品出场不一致（${target.occurrences.filter(row => !row.matchesEditing)
      .map(row => `${row.sequenceName} · ${row.takeName}`).join('、')}），请先切换到对应演法，再重新比较录音。`);
  }
  if (occurrences.length > 1) common.push('镜头有多个作品出场，先选择独立演法，避免同时换录。');
  if (occurrences.some(row => recordingTiming.startMs < row.sourceInMs || recordingTiming.endMs > row.sourceOutMs))
    common.push('新录音超出当前作品出场范围，需先核对剪辑切点。');
  const modes: ScriptLineVoiceMode[] = ['keep', 'adjust', 'borrow-tail', 'borrow-pause', 'tighten'];
  const choices = modes.map(mode => {
    const isBorrow = mode === 'borrow-tail' || mode === 'borrow-pause' || mode === 'tighten';
    const blockers = [...common];
    const dialogueTiming = mode === 'keep' ? oldTiming : recordingTiming;
    if (mode === 'keep' && recordingTiming.endMs > fixedEnd) blockers.push('新录音超出保留时段，不会自动截断。');
    const conflicts = shot.dialogues.filter(row => row.id !== dialogueId && row.endMs > row.startMs &&
      (overlapsNew(oldRecording, recordingTiming, row) || overlapsNew(oldTiming, dialogueTiming, row)))
      .map(row => ({ dialogueId: row.id, text: row.text, ...timeSpan(row) }));
    let conflictingAudio = shot.audioClips.filter(row => row.role === 'dialogue' && row.id !== oldClip?.id &&
      overlapsNew(oldRecording, recordingTiming, row)).map(row => ({ clipId: row.id, name: row.name, ...timeSpan(row) }));
    let borrowTail: ScriptLineVoiceBorrowTailSummary | undefined;
    let borrowMovedDialogueIds = new Set<string>();
    let borrowMovedClipIds = new Set<string>();
    let borrowFollowedEventIds = new Set<string>();
    const generatedFollowedIds = new Set<string>();
    const nativeAnchorEventIds = new Set<string>();
    const approvedAnchorIds = new Set<string>();
    let soundChanges: SoundChange[] = [];
    const reservedTailSilenceMs = Math.max(0, Math.round(input.reservedTailSilenceMs ?? 0));
    const manualPerformancePolicy: BorrowTailManualPolicy = input.manualPerformancePolicy ?? 'keep-in-place';
    const explicitLockedDialogues = new Set(input.lockedDialogueIds ?? []);
    const shortfallBlocker = (borrowMs: number, availableTailMs: number, shortfallMs: number) =>
      `镜尾可用时间不足：需借 ${borrowMs}ms，镜尾仅余 ${availableTailMs}ms（差 ${shortfallMs}ms），保留原版。`;
    if (isBorrow) {
      const borrowConflicts: BorrowTailConflict[] = [];
      const earlierConflicts = conflicts.filter(row => row.startMs < oldTiming.endMs);
      const subsequentConflicts = conflicts.filter(row => row.startMs >= oldTiming.endMs);
      if (earlierConflicts.length) blockers.push('新录音会碰到前序对白，无法通过借镜尾解决。');
      const oldEnvelopeEnd = Math.max(oldTiming.endMs, oldRecording.endMs, line.subtitleWindow?.endMs ?? 0);
      // Do not consume an already authored post-recording hold when choosing
      // the independent tightening candidate. Only the shorter source frees new time.
      const authoredHoldMs = Math.max(0, oldEnvelopeEnd - oldRecording.endMs);
      const tightenedEnd = Math.max(recordingTiming.endMs + authoredHoldMs, line.subtitleWindow?.endMs ?? 0);
      const released = oldEnvelopeEnd - tightenedEnd;
      const canTighten = mode === 'tighten' && oldClip && released > 0 && recordingTiming.startMs === oldRecording.startMs &&
        shot.dialogues.some(row => row.id !== dialogueId && row.endMs > row.startMs && row.startMs >= oldEnvelopeEnd);
      if (mode === 'tighten' && !canTighten) {
        blockers.push('这份录音没有可单独收紧的后续对白时段。');
      } else if (!subsequentConflicts.length && mode === 'borrow-pause') {
        blockers.push('没有需顺延的后句；直接比较合法调整或短录。');
      } else if (!subsequentConflicts.length && mode !== 'tighten') {
        const effectiveMaxEndMs = Math.max(0, maxAllowedEndMs - reservedTailSilenceMs);
        if (recordingTiming.endMs > effectiveMaxEndMs || recordingTiming.endMs - oldTiming.endMs > continuousBorrow(oldTiming.endMs, effectiveMaxEndMs, borrowableRanges, protectedRanges)) {
          const borrowMs = recordingTiming.endMs - oldTiming.endMs;
          const availableTailMs = continuousBorrow(oldTiming.endMs, effectiveMaxEndMs, borrowableRanges, protectedRanges);
          const shortfallMs = Math.max(0, borrowMs - availableTailMs);
          if (reservedTailSilenceMs > 0 && borrowMs > Math.max(0, effectiveMaxEndMs - oldTiming.endMs)) {
            borrowConflicts.push({
              kind: 'reserved-tail-silence', severity: 'blocker',
              startMs: effectiveMaxEndMs, endMs: maxAllowedEndMs,
              label: `镜尾保护留白 ${reservedTailSilenceMs}ms 不可侵占（预留后最多 ${Math.max(0, effectiveMaxEndMs - oldTiming.endMs)}ms，需借 ${borrowMs}ms）`,
            });
          }
          if (shortfallMs > 0 && availableTailMs < Math.max(0, effectiveMaxEndMs - oldTiming.endMs)) {
            borrowConflicts.push({ kind: 'borrowable-range', severity: 'blocker', startMs: oldTiming.endMs,
              endMs: Math.max(oldTiming.endMs, effectiveMaxEndMs), label: `作者连续可借范围仅余 ${availableTailMs}ms，保护或未经授权的区间不能借用。` });
          }
          borrowTail = { borrowMs, rippleStartMs: oldTiming.endMs, availableTailMs, shortfallMs, remainingTailMs: 0,
            reservedTailSilenceMs, manualPerformancePolicy, movedDialogueIds: [], movedAudioClipIds: [], followedEventIds: [], conflicts: borrowConflicts };
          blockers.push(shortfallBlocker(borrowMs, availableTailMs, shortfallMs));
        } else {
          blockers.push('无需借用镜尾时间，请直接使用保留时段或调整时段。');
        }
      } else {
        const rippleStartMs = mode === 'tighten' ? oldEnvelopeEnd : Math.min(...subsequentConflicts.map(row => row.startMs));
        // Positive delta inserts time; explicit tightening only consumes time
        // released by the replacement, preserving every existing gap.
        const borrowMs = mode === 'tighten' ? -released : recordingTiming.endMs - rippleStartMs;
        if (mode === 'tighten' && shot.dialogues.some(row => row.id !== dialogueId && row.endMs > row.startMs &&
          row.startMs < rippleStartMs && row.endMs > tightenedEnd)) blockers.push('收紧会经过其他已有对白，保留原位。');
        const subsequent = shot.dialogues.filter(row => row.id !== dialogueId && row.endMs > row.startMs && row.startMs >= rippleStartMs);
        let movedDialogues = subsequent;
        let borrowedPause: Timing | undefined;
        let availablePauseMs = 0;
        if (mode === 'borrow-pause') {
          // Only consume a confirmed gap between dialogue envelopes in the
          // current shot. Moving the preceding group uniformly preserves its
          // internal timing; later lines and the tail are not moved.
          const ordered = [...subsequent].sort((a, b) => a.startMs - b.startMs);
          let groupEnd = recordingTiming.endMs - borrowMs;
          for (let i = 0; borrowableRanges && i + 1 < ordered.length; i++) {
            const row = ordered[i]!;
            groupEnd = Math.max(groupEnd, row.endMs, row.subtitleWindow?.endMs ?? row.endMs, getClip(shot, row)?.endMs ?? row.endMs);
            const remaining = ordered.slice(i + 1);
            const nextStart = Math.min(...remaining.map(next => Math.min(next.startMs, next.subtitleWindow?.startMs ?? next.startMs,
              getClip(shot, next)?.startMs ?? next.startMs)));
            const available = continuousBorrow(groupEnd, Math.min(nextStart, maxAllowedEndMs - reservedTailSilenceMs), borrowableRanges, protectedRanges);
            availablePauseMs = Math.max(availablePauseMs, available);
            if (borrowMs > 0 && available >= borrowMs) {
              borrowedPause = { startMs: groupEnd, endMs: groupEnd + borrowMs };
              const group = new Set(ordered.slice(0, i + 1).map(item => item.id));
              movedDialogues = subsequent.filter(item => group.has(item.id));
              break;
            }
          }
          if (!borrowedPause) blockers.push('没有足够的明确获准内部停顿，保留原版；请选择实际短录或其他方案。');
        }
        const movedDialogueIds = movedDialogues.map(row => row.id);
        borrowMovedDialogueIds = new Set(movedDialogueIds);
        const movedAudioClipIds: string[] = [];
        const followedEventIdList: string[] = [];
        const seenFollowableEvents = new Set<string>();
        for (const row of movedDialogues) {
          const movedSpeaker = resolveDialogueSpeakerLayer(shot, row);
          if (explicitLockedDialogues.has(row.id) || movedSpeaker?.locked) {
            const label = `后续对白“${row.text}”已锁定，不得顺延，保留原版。`;
            blockers.push(label);
            borrowConflicts.push({ kind: 'locked-dialogue', severity: 'blocker', dialogueId: row.id, dialogueText: row.text,
              startMs: row.startMs, endMs: row.endMs, label });
          } else if (!isNarratorDialogue(row) && !isAutomaticSpeechDisabled(row) && row.speakerLayerId !== null && !movedSpeaker) {
            const label = `后续对白“${row.text}”说话实例未确认，保留原版。`;
            blockers.push(label);
            borrowConflicts.push({ kind: 'uncertain-association', severity: 'blocker', dialogueId: row.id, dialogueText: row.text,
              startMs: row.startMs, endMs: row.endMs, label });
          }
          if (mode === 'tighten' && (row.subtitleWindow?.startMs ?? row.startMs) + borrowMs < tightenedEnd)
            blockers.push('收紧会与原有字幕时段相撞，保留原位。');
          if (row.voiceSplice || row.preparedAudio) {
            const label = `后续对白“${row.text}”包含局部换录或待用录音，先在原对白工具处理。`;
            blockers.push(label);
            borrowConflicts.push({ kind: 'uncertain-association', severity: 'blocker', dialogueId: row.id, dialogueText: row.text,
              startMs: row.startMs, endMs: row.endMs, label });
          }
          if (row.audioClipId) {
            const boundClip = getClip(shot, row);
            if (!boundClip || boundClip.role !== 'dialogue' || boundClip.startMs < rippleStartMs ||
              (mode === 'tighten' && Math.min(row.startMs, boundClip.startMs, row.subtitleWindow?.startMs ?? row.startMs) + borrowMs < tightenedEnd) ||
              shot.dialogues.some(other => other.id !== row.id && other.audioClipId === boundClip.id)) {
              const label = `后续对白“${row.text}”绑定录音关联不确定，保留原版。`;
              blockers.push(label);
              borrowConflicts.push({ kind: 'uncertain-association', severity: 'blocker', dialogueId: row.id, dialogueText: row.text,
                startMs: row.startMs, endMs: row.endMs, label });
            } else {
              movedAudioClipIds.push(boundClip.id);
            }
          }
          for (const event of shot.timelineEvents) {
            if (event.type === 'mouth-pose' && event.origin === 'manual' && event.dialogueId === row.id) {
              if (!seenFollowableEvents.has(event.id)) {
                seenFollowableEvents.add(event.id);
                const followsManual = manualPerformancePolicy === 'follow-dialogue' &&
                  followPerformanceEventIds.has(event.id);
                borrowConflicts.push({ kind: 'manual-mouth-pose', severity: 'warning', dialogueId: row.id, dialogueText: row.text,
                  eventId: event.id, startMs: event.startMs, endMs: event.endMs,
                  label: `后续对白“${row.text}”含手调口型（${event.startMs}–${event.endMs}ms）` + (!followsManual && event.startMs < row.startMs + borrowMs ? '，保留原位将解除对白关联' : '') });
                if (followsManual) followedEventIdList.push(event.id);
              }
            } else if (event.type === 'expression' && movedSpeaker && event.layerId === movedSpeaker.id &&
              event.startMs >= row.startMs && event.startMs < row.endMs) {
              if (!seenFollowableEvents.has(event.id)) {
                seenFollowableEvents.add(event.id);
                borrowConflicts.push({ kind: 'expression-event', severity: 'warning', dialogueId: row.id, dialogueText: row.text,
                  eventId: event.id, startMs: event.startMs, endMs: event.endMs,
                  label: `后续对白“${row.text}”含表情事件（${event.startMs}ms）` });
                if (manualPerformancePolicy === 'follow-dialogue' && followPerformanceEventIds.has(event.id)) followedEventIdList.push(event.id);
              }
            }
          }
        }
        borrowMovedClipIds = new Set(movedAudioClipIds);
        borrowFollowedEventIds = new Set(followedEventIdList);
        for (const option of performanceAnchorOptions) {
          if (!borrowMovedDialogueIds.has(option.dialogueId) || manualPerformancePolicy !== 'follow-dialogue' ||
            !followPerformanceEventIds.has(option.eventId)) continue;
          approvedAnchorIds.add(option.anchorId);
          nativeAnchorEventIds.add(option.eventId);
          if (!borrowFollowedEventIds.has(option.eventId)) followedEventIdList.push(option.eventId);
          borrowFollowedEventIds.add(option.eventId);
        }
        for (const eventId of borrowFollowedEventIds) {
          const event = shot.timelineEvents.find(row => row.id === eventId);
          if (event && borrowedPause && (event.endMs + borrowMs > borrowedPause.endMs ||
            (event.startMs === event.endMs && event.startMs + borrowMs >= borrowedPause.endMs))) {
            blockers.push('授权跟随的手调表现会越过内部停顿的批准范围，保留原位或重新选择方案。');
            break;
          }
          if (event && (event.startMs + borrowMs < (occurrences[0]?.sourceInMs ?? 0) || event.endMs + borrowMs > maxAllowedEndMs ||
            (occurrences.length > 0 && event.startMs === event.endMs && event.startMs + borrowMs >= maxAllowedEndMs))) {
            blockers.push(maxAllowedEndMs < shot.durationMs ? '授权跟随的手调口型或表情会跨越作品出场切点，保留原版。' :
              '授权跟随的手调口型或表情会超出镜头时长或出场切点，保留原版。');
            break;
          }
        }
        const unboundDialogueAudio = shot.audioClips.filter(row => row.role === 'dialogue' && row.id !== oldClip?.id && !borrowMovedClipIds.has(row.id) &&
          (overlapsNew(oldRecording, recordingTiming, row) ||
            movedDialogues.some(moved => row.endMs > moved.startMs + borrowMs && row.startMs < moved.endMs + borrowMs)));
        conflictingAudio = unboundDialogueAudio.map(row => ({ clipId: row.id, name: row.name, ...timeSpan(row) }));
        if (unboundDialogueAudio.length) {
          blockers.push('后续存在未绑定到顺延对白的对白音轨，保留原版。');
        }
        const unsupportedMovedAnchors = (shot.dialogueAnchors ?? []).filter(anchor => borrowMovedDialogueIds.has(anchor.dialogueId) && !approvedAnchorIds.has(anchor.id));
        const hasMovedAnchor = unsupportedMovedAnchors.length > 0;
        for (const anchor of unsupportedMovedAnchors) {
          const relatedLine = getLine(shot, anchor.dialogueId);
          const target = anchor.target;
          const event = target.kind === 'event' ? shot.timelineEvents.find(row => row.id === target.eventId) : undefined;
          const label = '后续对白“' + relatedLine.text + '”的' + (event ? '关联表演 ' + event.startMs + 'ms' : anchor.target.kind === 'camera' ? '关联运镜' : '关联动作关键帧') + '未获确切跟随授权或超出支持范围，保留原版。';
          blockers.push(label);
          borrowConflicts.push({ kind: 'uncertain-association', severity: 'blocker', dialogueId: relatedLine.id,
            dialogueText: relatedLine.text, ...(event && { eventId: event.id }), ...(event ? timeSpan(event) : timeSpan(relatedLine)), label });
        }
        const hasMovedCue = (shot.effectCues ?? []).some(cue =>
          cue.dialogueIds?.some(id => borrowMovedDialogueIds.has(id)) ||
          cue.audioClipIds.some(id => borrowMovedClipIds.has(id)) ||
          cue.lockedAudioClipIds?.some(id => borrowMovedClipIds.has(id)));
        for (const event of shot.timelineEvents) {
          if (event.type !== 'mouth-pose' || event.origin !== 'generated' || !event.dialogueId || !borrowMovedDialogueIds.has(event.dialogueId)) continue;
          const row = getLine(shot, event.dialogueId), clip = getClip(shot, row);
          if (!followGeneratedDialogueIds.has(row.id) || !clip || !borrowMovedClipIds.has(clip.id) ||
            resolveDialogueSpeakerLayer(shot, row)?.id !== event.layerId || event.startMs < clip.startMs || event.endMs > clip.endMs ||
            !project.assets.some(asset => asset.id === clip.assetId && asset.kind === 'audio' && asset.sha256))
            blockers.push('后续自动口型缺少确切对白、原录音或显式跟随授权，保留原版。');
          else {
            borrowFollowedEventIds.add(event.id); generatedFollowedIds.add(event.id); followedEventIdList.push(event.id);
          }
        }
        const hasOwnedFollowEvent = (shot.dialogueAnchors ?? []).some(anchor => anchor.target.kind === 'event' && borrowFollowedEventIds.has(anchor.target.eventId) && !approvedAnchorIds.has(anchor.id)) ||
          (shot.effectCues ?? []).some(cue => cue.eventIds.some(id => borrowFollowedEventIds.has(id)));
        if (hasMovedAnchor || hasMovedCue || hasOwnedFollowEvent) {
          blockers.push('后续对白包含未支持的关联动作或绑定录音组，需单独确认，保留原版。');
        }
        const lastDialogueEndMs = Math.max(...movedDialogues.map(row => Math.max(row.endMs, row.subtitleWindow?.endMs ?? row.endMs, getClip(shot, row)?.endMs ?? row.endMs)));
        const shotDialogueEndMs = Math.max(lastDialogueEndMs, ...subsequent.map(row => Math.max(row.endMs, row.subtitleWindow?.endMs ?? row.endMs, getClip(shot, row)?.endMs ?? row.endMs)));
        const rawAvailableTailMs = Math.max(0, maxAllowedEndMs - shotDialogueEndMs);
        const availableTailMs = continuousBorrow(shotDialogueEndMs, maxAllowedEndMs - reservedTailSilenceMs, borrowableRanges, protectedRanges);
        const shortfallMs = Math.max(0, borrowMs - (mode === 'borrow-pause' ? availablePauseMs : availableTailMs));
        const remainingTailMs = mode === 'borrow-pause' ? rawAvailableTailMs : Math.max(0, rawAvailableTailMs - borrowMs);
        if (mode !== 'borrow-pause' && reservedTailSilenceMs > 0 && borrowMs > Math.max(0, rawAvailableTailMs - reservedTailSilenceMs)) {
          borrowConflicts.push({
            kind: 'reserved-tail-silence', severity: 'blocker',
            startMs: Math.max(0, maxAllowedEndMs - reservedTailSilenceMs), endMs: maxAllowedEndMs,
            label: `镜尾保护留白 ${reservedTailSilenceMs}ms 不可侵占（预留后最多 ${Math.max(0, rawAvailableTailMs - reservedTailSilenceMs)}ms，需借 ${borrowMs}ms）`,
          });
        }
        if (mode !== 'borrow-pause' && shortfallMs > 0 && availableTailMs < Math.max(0, rawAvailableTailMs - reservedTailSilenceMs)) {
          borrowConflicts.push({ kind: 'borrowable-range', severity: 'blocker', startMs: lastDialogueEndMs,
            endMs: Math.max(lastDialogueEndMs, maxAllowedEndMs - reservedTailSilenceMs),
            label: `作者连续可借范围仅余 ${availableTailMs}ms，保护或未经授权的区间不能借用。` });
        }
        borrowTail = { borrowMs, rippleStartMs, availableTailMs, shortfallMs, remainingTailMs,
          reservedTailSilenceMs, manualPerformancePolicy, movedDialogueIds, movedAudioClipIds,
          followedEventIds: followedEventIdList, conflicts: borrowConflicts, ...(mode === 'borrow-pause' && { availablePauseMs, borrowedPause }),
          ...(mode === 'tighten' && { tightenMs: -borrowMs }) };
        if (mode !== 'borrow-pause' && shortfallMs > 0) {
          blockers.push(shortfallBlocker(borrowMs, availableTailMs, shortfallMs));
        }
      }
    } else {
      if (conflicts.length) blockers.push('新录音或字幕会碰到所列对白，保留其他人的时段。');
      if (conflictingAudio.length) blockers.push('新录音会碰到其他对白音轨，不移动其他录音。');
      if (mode === 'adjust' && reservedTailSilenceMs > 0 && recordingTiming.endMs > maxAllowedEndMs - reservedTailSilenceMs) {
        blockers.push(`新录音会侵占镜尾保护留白 ${reservedTailSilenceMs}ms，保留原版。`);
      }
    }
    const caption = { startMs: input.recordingStartMs !== undefined && !line.subtitleWindow && mode !== 'keep' ? recordingStartMs : (line.subtitleWindow ?? oldTiming).startMs,
      endMs: line.subtitleWindow?.endMs ?? dialogueTiming.endMs };
    if (caption.startMs >= caption.endMs || caption.endMs > shot.durationMs) blockers.push('保留的字幕时段不再有效，请先调整字幕。');
    // A fixed author range protects its contents and timing. Evaluate the
    // actual affected spans, not amplitude or frame-rounded silence.
    const affected: Timing[] = [oldTiming, oldRecording, dialogueTiming, recordingTiming, caption];
    if (borrowTail && borrowTail.borrowMs !== 0) {
      const swept = (row: Timing) => ({ startMs: Math.min(row.startMs, row.startMs + borrowTail!.borrowMs),
        endMs: Math.max(row.endMs, row.endMs + borrowTail!.borrowMs) });
      for (const row of shot.dialogues) if (borrowMovedDialogueIds.has(row.id)) {
        affected.push(swept(row));
        if (row.subtitleWindow) affected.push(swept(row.subtitleWindow));
      }
      for (const row of shot.audioClips) if (borrowMovedClipIds.has(row.id)) affected.push(swept(row));
      for (const row of shot.timelineEvents) if (borrowFollowedEventIds.has(row.id)) affected.push(swept(row));
    }
    for (const range of protectedRanges) {
      if (!affected.some(row => intersectsRange(row, range))) continue;
      const label = `作者保护区间 ${range.startMs}–${range.endMs}ms 不可改动，保留原版。`;
      blockers.push(label);
      borrowTail?.conflicts.push({ kind: 'protected-range', severity: 'blocker', ...range, label });
    }
    if (borrowableRanges !== undefined) {
      const originalStart = Math.min(oldTiming.startMs, oldRecording.startMs);
      const originalEnd = Math.max(oldTiming.endMs, oldRecording.endMs);
      const newStart = Math.min(dialogueTiming.startMs, recordingTiming.startMs, caption.startMs);
      const newEnd = Math.max(dialogueTiming.endMs, recordingTiming.endMs, caption.endMs);
      // In a ripple, an existing internal pause before the next dialogue is
      // still content. It cannot be consumed just because the tail is approved.
      const limit = isBorrow && borrowTail ? Math.min(newEnd, borrowTail.rippleStartMs) : newEnd;
      const needed = Math.max(0, limit - originalEnd);
      const available = continuousBorrow(originalEnd, maxAllowedEndMs - reservedTailSilenceMs, borrowableRanges, protectedRanges);
      if (needed > available)
        blockers.push(`获准连续可借 ${available}ms，仍差 ${needed - available}ms；请选短录、批准额外停顿或另开延镜方案。`);
      if (newStart < originalStart && continuousBorrow(newStart, originalStart, borrowableRanges, protectedRanges) < originalStart - newStart)
        blockers.push('向前占用的时段未经作者连续授权，保留原版。');
    }
    if (borrowTail?.shortfallMs) blockers.push('请选择短录、批准额外停顿或另开延镜方案，原版保持不变。');
    let candidate: Project | null = null;
    if (!blockers.length) {
      try {
        const dialogue = new DialogueService();
        let baseForBind = revision.project;
        if (isBorrow && borrowTail) {
          const detachedDialogueIds = new Map<string, string>();
          const preparedForRipple: Project = {
            ...baseForBind,
            shots: baseForBind.shots.map(s => s.id !== shotId ? s : {
              ...s,
              timelineEvents: s.timelineEvents.filter(event => !generatedFollowedIds.has(event.id)).map(event => {
                if (event.type === 'mouth-pose' && event.origin === 'manual' && event.dialogueId && borrowMovedDialogueIds.has(event.dialogueId)) {
                  detachedDialogueIds.set(event.id, event.dialogueId);
                  const detached = { ...event };
                  delete detached.dialogueId;
                  return detached;
                }
                return event;
              }),
            }),
          };
          const rippled = applyRippleRangeEdit(preparedForRipple, {
            shotId,
            action: mode === 'tighten' ? 'close-gap' : 'insert-gap',
            startMs: mode === 'tighten' ? borrowTail.rippleStartMs + borrowTail.borrowMs : borrowTail.rippleStartMs,
            durationMs: Math.abs(borrowTail.borrowMs),
            ...(mode === 'tighten' && { preserveShotDuration: true as const }),
            scope: { kind: 'tracks', includeDialogues: true },
            alreadyMovedDialogueIds: new Set(shot.dialogues.filter(row => !borrowMovedDialogueIds.has(row.id)).map(row => row.id)),
          });
          const restored = resizeShotDurationNonDestructive(rippled.project, shotId, shot.durationMs);
          if (restored.retainedCount > 0) throw new Error('恢复原镜长时存在越界内容，保留原版。');
          baseForBind = {
            ...restored.project,
            shots: restored.project.shots.map(s => {
              if (s.id !== shotId) return s;
              const nextTimelineEvents = s.timelineEvents.map(event => {
                const linked = detachedDialogueIds.get(event.id);
                if (linked && !borrowFollowedEventIds.has(event.id) && event.type === 'mouth-pose') {
                  const moved = s.dialogues.find(row => row.id === linked);
                  return moved && event.startMs >= moved.startMs && event.endMs <= moved.endMs
                    ? { ...event, dialogueId: linked } : event;
                }
                if (borrowFollowedEventIds.has(event.id) && !nativeAnchorEventIds.has(event.id)) {
                  const restoredDialogueId = detachedDialogueIds.get(event.id);
                  return {
                    ...event,
                    startMs: event.startMs + borrowTail.borrowMs,
                    endMs: event.endMs + borrowTail.borrowMs,
                    ...(restoredDialogueId ? { dialogueId: restoredDialogueId } : {}),
                  };
                }
                return event;
              });
              return {
                ...s,
                timelineEvents: generatedFollowedIds.size ? (() => {
                  const byId = new Map(nextTimelineEvents.map(event => [event.id, event]));
                  const restoredEvents = shot.timelineEvents.flatMap(event => {
                    if (generatedFollowedIds.has(event.id)) return [{ ...event, startMs: event.startMs + borrowTail!.borrowMs, endMs: event.endMs + borrowTail!.borrowMs }];
                    const current = byId.get(event.id); byId.delete(event.id); return current ? [current] : [];
                  });
                  return [...restoredEvents, ...byId.values()];
                })() : nextTimelineEvents,
                ...(shot.retainedBeyondDuration ? { retainedBeyondDuration: shot.retainedBeyondDuration } : {}),
              };
            }),
          };
          if (approvedAnchorIds.size) {
            // Ripple owns the dialogue/recording positions. The native anchor
            // owner follows the proven events once using the original anchor
            // and the actual new line clock, not an independently copied key.
            const anchored = followDialogueAnchors(baseForBind, shot, getShot(baseForBind, shotId));
            baseForBind = { ...baseForBind, shots: baseForBind.shots.map(row => row.id === shotId ? anchored : row) };
            if (stableReceiptJson(anchored.dialogueAnchors) !== stableReceiptJson(shot.dialogueAnchors))
              throw new Error('关联表演不能保持原锚点偏移，请独立核对。');
          }
        }
        const arranged = line.endMs <= line.startMs && input.recordingStartMs !== undefined
          ? dialogue.setTiming(baseForBind, { shotId, dialogueId, ...recordingTiming }) : baseForBind;
        let next = dialogue.bindAudio(arranged, { shotId, dialogueId, recordingSteps, assetId: asset.id, sourceStartMs, sourceEndMs,
          timingPreviewOnly: recordingSteps ? undefined : true,
          recordingStartMs: input.recordingStartMs, durationPolicy: mode === 'keep' ? 'keep' : 'adjust', preserveClipSettings: true });
        let after = getShot(next, shotId), changed = getLine(after, dialogueId);
        // Keep the authored subtitle opening (or its explicitly independent
        // range). The optional verified actual-onset step follows later.
        if (caption.startMs !== (changed.subtitleWindow ?? changed).startMs || caption.endMs !== (changed.subtitleWindow ?? changed).endMs) {
          next = dialogue.update(next, { shotId, dialogueId, subtitleWindow: caption });
          after = getShot(next, shotId); changed = getLine(after, dialogueId);
        }
        const newClip = getClip(after, changed);
        const shiftFollowed = <T extends { id: string; startMs: number; endMs: number }>(row: T): T =>
          isBorrow && borrowTail && borrowFollowedEventIds.has(row.id)
            ? { ...row, startMs: row.startMs + borrowTail.borrowMs, endMs: row.endMs + borrowTail.borrowMs }
            : row;
        const originalManual = shot.timelineEvents.filter(event => event.type === 'mouth-pose' && event.origin === 'manual');
        const originalOther = shot.timelineEvents
          .filter(event => event.type !== 'mouth-pose' || event.origin !== 'manual' && event.dialogueId !== dialogueId)
          .map(shiftFollowed);
        const nextOther = after.timelineEvents.filter(event => event.type !== 'mouth-pose' || event.origin !== 'manual' && event.dialogueId !== dialogueId);
        const manualGeometry = (row: typeof originalManual[number]) => row.type === 'mouth-pose' ? { ...row, dialogueId: undefined } : row;
        const sameManual = originalManual.every(row => {
          const expected = shiftFollowed(row);
          const actual = after.timelineEvents.find(event => event.id === row.id && event.type === 'mouth-pose' && event.origin === 'manual');
          if (expected.type !== 'mouth-pose' || actual?.type !== 'mouth-pose') return false;
          const allowedDetach = (expected.dialogueId === dialogueId || (isBorrow && expected.dialogueId !== undefined && borrowMovedDialogueIds.has(expected.dialogueId))) && actual?.dialogueId === undefined;
          return (actual.dialogueId === expected.dialogueId || allowedDetach) &&
            stableReceiptJson(manualGeometry(expected)) === stableReceiptJson(manualGeometry(actual));
        });
        const expectedOtherDialogues = shot.dialogues.filter(row => row.id !== dialogueId).map(row => {
          if (!isBorrow || !borrowTail || !borrowMovedDialogueIds.has(row.id)) return row;
          return {
            ...row,
            startMs: row.startMs + borrowTail.borrowMs,
            endMs: row.endMs + borrowTail.borrowMs,
            ...(row.subtitleWindow
              ? { subtitleWindow: { startMs: row.subtitleWindow.startMs + borrowTail.borrowMs, endMs: row.subtitleWindow.endMs + borrowTail.borrowMs } }
              : {}),
          };
        });
        const expectedOtherAudio = shot.audioClips.filter(row => row.id !== oldClip?.id).map(row => {
          if (!isBorrow || !borrowTail || !borrowMovedClipIds.has(row.id)) return row;
          return { ...row, startMs: row.startMs + borrowTail.borrowMs, endMs: row.endMs + borrowTail.borrowMs };
        });
        if (!newClip || after.durationMs !== shot.durationMs ||
            stableReceiptJson(timeSpan(newClip)) !== stableReceiptJson(recordingTiming) ||
            stableReceiptJson(timeSpan(changed)) !== stableReceiptJson(dialogueTiming))
          throw new Error('正式录音时段与所选方案不一致。');
        if (!sameManual || stableReceiptJson(originalOther) !== stableReceiptJson(nextOther) ||
            stableReceiptJson(shot.layers) !== stableReceiptJson(after.layers) || stableReceiptJson(shot.camera) !== stableReceiptJson(after.camera) ||
            stableReceiptJson(expectedOtherDialogues) !== stableReceiptJson(after.dialogues.filter(row => row.id !== dialogueId)))
          throw new Error('时段调整涉及既有手调或关联动作，需要单独确认。');
        if (stableReceiptJson(expectedOtherAudio) !== stableReceiptJson(after.audioClips.filter(row => row.id !== newClip.id)))
          throw new Error('换录会改变其他音轨，保留当前版本。');
        const activeCueDeltas = new Map<string, number>();
        for (const cue of shot.effectCues ?? []) {
          if (oldClip && (cue.audioClipIds.includes(oldClip.id) || cue.lockedAudioClipIds?.includes(oldClip.id) ||
            (cue.driver.kind === 'audio' && cue.driver.id === oldClip.id))) throw new Error('换录涉及旧录音关联，先单独确认。');
          const oldDriver = effectDriverTime(shot, cue.driver), nextDriver = effectDriverTime(after, cue.driver);
          const hasExplicitPolicy = soundCuePolicies.some(policy => policy.cueId === cue.id);
          if (oldDriver === nextDriver && !hasExplicitPolicy) continue;
          const options = soundOptions.filter(row => row.cueId === cue.id);
          if (oldDriver === undefined || nextDriver === undefined || !options.length || options.length !== cue.audioClipIds.length ||
            (oldDriver !== nextDriver && options.some(option => !option.fixed && !soundCuePolicies.some(row => row.cueId === cue.id && row.clipId === option.clipId))))
            throw new Error('换录涉及已关联的声音提示，先单独确认其后续动作。');
          for (const option of options) {
            const policy = soundCuePolicies.find(row => row.cueId === cue.id && row.clipId === option.clipId);
            if (policy) next = setEffectCueAudioTiming(next, shotId, cue.id, option.clipId, policy.mode);
          }
          activeCueDeltas.set(cue.id, nextDriver - oldDriver);
        }
        const settled = followEffectCues(project, next), settledShot = getShot(settled, shotId);
        if (stableReceiptJson(after.layers) !== stableReceiptJson(settledShot.layers) ||
          stableReceiptJson(after.camera) !== stableReceiptJson(settledShot.camera) ||
          stableReceiptJson(after.dialogues) !== stableReceiptJson(settledShot.dialogues) ||
          stableReceiptJson(after.timelineEvents) !== stableReceiptJson(settledShot.timelineEvents))
          throw new Error('声音提示联动超出获准音轨，保留原版。');
        const changedSounds: SoundChange[] = [];
        for (const prior of after.audioClips) {
          const result = settledShot.audioClips.find(row => row.id === prior.id);
          if (!result) throw new Error('声音提示联动丢失音轨。');
          const option = soundOptions.find(row => activeCueDeltas.has(row.cueId) && row.clipId === prior.id &&
            (activeCueDeltas.get(row.cueId) !== 0 || soundCuePolicies.some(policy => policy.clipId === prior.id)));
          if (!option) {
            if (stableReceiptJson(prior) !== stableReceiptJson(result)) throw new Error('声音提示联动涉及未选声音，保留原版。');
            continue;
          }
          const mode = soundCuePolicies.find(row => row.clipId === prior.id)?.mode ?? 'lock';
          const delta = result.startMs - prior.startMs;
          const settledCue = settledShot.effectCues?.find(cue => cue.id === option.cueId);
          if (stableReceiptJson({ ...result, startMs: prior.startMs, endMs: prior.endMs }) !== stableReceiptJson(prior) ||
            result.endMs - prior.endMs !== delta || !settledCue || settledCue.lastDriverMs !== effectDriverTime(settledShot, settledCue.driver) ||
            Boolean(settledCue.lockedAudioClipIds?.includes(prior.id)) !== (mode === 'lock') ||
            delta !== (mode === 'lock' ? 0 : activeCueDeltas.get(option.cueId)) ||
            result.startMs < 0 || result.endMs > maxAllowedEndMs ||
            (occurrences.length > 0 && result.startMs < occurrences[0]!.sourceInMs) ||
            (delta !== 0 && reservedTailSilenceMs > 0 && overlapsNew(prior, result, { startMs: Math.max(0, maxAllowedEndMs - reservedTailSilenceMs), endMs: maxAllowedEndMs })) ||
            (delta !== 0 && protectedRanges.some(range => intersectsRange({ startMs: Math.min(prior.startMs, result.startMs), endMs: Math.max(prior.endMs, result.endMs) }, range))))
            throw new Error('声音提示联动侵占保护区间、超出切点或改变原音，保留原版。');
          changedSounds.push({ cueId: option.cueId, clipId: prior.id, mode, assetId: prior.assetId, before: timeSpan(prior), after: timeSpan(result) });
        }
        if (settledShot.audioClips.length !== after.audioClips.length ||
          (shot.effectCues ?? []).some(cue => !activeCueDeltas.has(cue.id) &&
            stableReceiptJson(cue) !== stableReceiptJson(settledShot.effectCues?.find(row => row.id === cue.id))))
          throw new Error('声音提示联动改变了未授权关联，保留原版。');
        assertUnchangedVoiceParticleDependencies(project, shot, settledShot);
        soundChanges = changedSounds;
        next = settled;
        candidate = next;
      } catch (error) { blockers.push(error instanceof Error ? error.message : '无法安全绑定新录音。'); }
    }
    return { mode, blockers, conflicts, conflictingAudio, borrowTail, dialogueTiming, recordingTiming, subtitleTiming: caption,
      remainingSilenceMs: Math.max(0, dialogueTiming.endMs - recordingTiming.endMs), soundChanges, project: candidate };
  });
  const unassociatedSounds = shot.audioClips.filter(clip => clip.role === 'sfx' && !(shot.effectCues ?? []).some(cue => cue.audioClipIds.includes(clip.id)))
    .map(clip => ({ clipId: clip.id, name: clip.name, timing: timeSpan(clip), disposition: 'unknown-kept-fixed' as const }));
  return { sourceId: input.sourceId, shotId, dialogueId, currentText: line.text, newText: revision.impact.nextText,
    baseProject: project, target, mouth, oldAssetId: oldClip?.assetId, assetId: asset.id,
    sourceStartMs, sourceEndMs, oldRecording, oldTiming, protectedRanges, borrowableRanges, unassociatedSounds, choices };
}

type VoiceChoice = ReturnType<typeof planScriptLineVoiceRevisionCore>['choices'][number] & {
  extension?: ScriptLineVoiceExtensionSummary;
};
interface ScriptLineVoiceExtensionSummary {
  purpose: 'cover-shortfall' | 'preserve-tail';
  addedMs: number;
  legalShortfallMs: number;
  executableWhenAuthorized: boolean;
  shotBeforeMs: number;
  shotAfterMs: number;
  episodeBeforeMs: number;
  episodeAfterMs: number;
  sequenceName?: string;
  affectedAudio: { name: string; timing: Timing }[];
  affectedGainBuses: string[];
  affectedSpans: { shotId: string; shotName: string; occurrenceId?: string; before: Timing; after: Timing; transitionMs: number; finalized: boolean }[];
}

/** An extension is a separate explicitly approved candidate, not an automatic
 * fallback. Keep the formal shot/sequence editors as owners of duration and
 * occurrence placement; never rewrite a timed external relation. */
function planScriptLineVoiceRevisionChoices(project: Project, input: ScriptLineVoiceRevisionInput, recordingSteps?: RecordingSteps) {
  const base = planScriptLineVoiceRevisionCore(project, input, recordingSteps);
  const choices: VoiceChoice[] = [...base.choices];
  // Increasing space cannot make a restricted source a legal recording.
  const recording = project.assets.find(row => row.id === base.assetId);
  if (recording?.kind === 'audio' && recordingPermission(project, recording) === 'restricted') return { ...base, choices };
  const hasOrdinaryChoice = choices.some(choice => choice.project);
  const shot = getShot(project, input.shotId);
  const borrow = base.choices.find(choice => choice.mode === 'borrow-tail')!;
  const futureEnds = (borrow.borrowTail?.movedDialogueIds ?? []).map(id => {
    const line = getLine(shot, id);
    return Math.max(line.endMs, line.subtitleWindow?.endMs ?? line.endMs, getClip(shot, line)?.endMs ?? line.endMs) + (borrow.borrowTail?.borrowMs ?? 0);
  });
  const reserve = Math.max(0, Math.round(input.reservedTailSilenceMs ?? 0));
  // Even a formally blocked initial plan has the exact native IDs and signed
  // displacement of the proposed dialogue ripple. Size the extension for
  // explicitly following dependencies as well, not only dialogue envelopes.
  const delta = borrow.borrowTail?.borrowMs ?? 0;
  const movedDialogues = new Set(borrow.borrowTail?.movedDialogueIds);
  const movedClips = new Set(borrow.borrowTail?.movedAudioClipIds);
  const followedEvents = new Set(borrow.borrowTail?.followedEventIds);
  const originalLine = getLine(shot, input.dialogueId), originalClip = getClip(shot, originalLine);
  const shift = <T extends Timing>(row: T): T => ({ ...row, startMs: row.startMs + delta, endMs: row.endMs + delta });
  // This projection is only for evaluating the already defined cue drivers;
  // it is never offered/committed. The extended native plan revalidates every
  // clip, target, association, policy and actual follow displacement below.
  const projected: Shot = { ...shot,
    dialogues: shot.dialogues.map(line => line.id === input.dialogueId ? { ...line, ...borrow.dialogueTiming }
      : movedDialogues.has(line.id) ? shift(line) : line),
    audioClips: shot.audioClips.map(clip => clip.id === originalClip?.id ? { ...clip, ...borrow.recordingTiming }
      : movedClips.has(clip.id) ? shift(clip) : clip),
    timelineEvents: shot.timelineEvents.map(event => followedEvents.has(event.id) ? shift(event) : event),
  };
  const soundOptions = scriptLineSoundCueOptions(project, shot.id);
  const followingSoundEnds = (input.soundCuePolicies ?? []).flatMap(policy => {
    if (policy.mode !== 'follow' || !soundOptions.some(row => row.cueId === policy.cueId && row.clipId === policy.clipId)) return [];
    const cue = shot.effectCues?.find(row => row.id === policy.cueId);
    const clip = shot.audioClips.find(row => row.id === policy.clipId);
    if (!cue || !clip) return [];
    const beforeDriver = effectDriverTime(shot, cue.driver), afterDriver = effectDriverTime(projected, cue.driver);
    return beforeDriver !== undefined && afterDriver !== undefined && afterDriver > beforeDriver
      ? [clip.endMs + afterDriver - beforeDriver] : [];
  });
  const followingEventEnds = projected.timelineEvents.flatMap(event => followedEvents.has(event.id)
    ? [event.endMs + (event.startMs === event.endMs && base.target.occurrences.length > 0 ? 1 : 0)] : []);
  // Reserved tail silence is an audio constraint; a following visual expression
  // can continue through that quiet interval but cannot cross the shot boundary.
  const minimumEnd = Math.max(Math.max(borrow.recordingTiming.endMs, borrow.subtitleTiming.endMs, ...futureEnds, ...followingSoundEnds) + reserve,
    ...followingEventEnds);
  // If borrowing already fits, an explicitly selected extension can keep the
  // old tail rather than consume it. A last-line legal adjustment likewise
  // can keep the old tail when a longer real recording expands its envelope.
  // This is independent of the minimum shortfall candidate, not a fictitious deficit.
  const oldEnvelopeEnd = Math.max(base.oldTiming.endMs, base.oldRecording.endMs, originalLine.subtitleWindow?.endMs ?? 0);
  const adjustment = choices.find(choice => choice.mode === 'adjust' && choice.project);
  const noLaterLine = !shot.dialogues.some(row => row.id !== originalLine.id && row.endMs > oldEnvelopeEnd);
  const preserveTailMs = borrow.project && delta > 0 ? delta : adjustment && noLaterLine
    ? Math.max(0, adjustment.recordingTiming.endMs - oldEnvelopeEnd) : 0;
  if (hasOrdinaryChoice && !preserveTailMs && delta <= 0 && borrow.recordingTiming.endMs <= oldEnvelopeEnd)
    return { ...base, choices };
  const preserveTail = hasOrdinaryChoice && minimumEnd <= shot.durationMs && preserveTailMs > 0;
  const requiredEnd = preserveTail ? Math.max(minimumEnd, shot.durationMs + preserveTailMs) : minimumEnd;
  const addedMs = requiredEnd - shot.durationMs;
  if (addedMs <= 0 || !Number.isSafeInteger(addedMs)) return { ...base, choices };

  const extension: VoiceChoice = { ...borrow, mode: 'extend', project: null, blockers: [] };
  choices.push(extension);
  const fail = (message: string) => { extension.blockers.push(message); return { ...base, choices }; };
  const references = (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === shot.id).map(occurrence => ({ sequence, occurrence })));
  if (references.length > 1) return fail('多个作品出场不能共同延镜；请先选择独立演法。');
  const reference = references[0];
  const sequence = reference?.sequence, occurrence = reference?.occurrence;
  if (base.target.occurrences.some(row => !row.matchesEditing)) return fail('当前编辑演法与作品出场不一致。');
  if (occurrence && (occurrence.sourceOutMs !== shot.durationMs || occurrence.rate !== undefined && occurrence.rate !== 1 ||
    occurrence.reverse || occurrence.dialogueOffsetMs || occurrence.exchange || occurrence.pickupSelection ||
    occurrence.cueRetimeSelection || occurrence.rehearsalDraft || occurrence.intentionalAirborne?.length || occurrence.intentionalMisses?.length))
    return fail('此出场已有裁切、变速或特殊关联，需先单独核对切点及演法。');
  if (shot.sharedSceneLink) return fail('共享镜头需先转为独立演法，不延长共享来源。');
  const before = editorialClock(editorialView(project, sequence?.id));
  const beforeTarget = before.spans.find(span => occurrence ? span.occurrence?.id === occurrence.id : span.shot.id === shot.id);
  if (!beforeTarget) return fail('找不到此镜头的作品时钟。');
  try {
    // The existing non-destructive duration owner can restore parked content;
    // that restoration is a different author decision, so never fold it into a voice change.
    assertShotEditable(project, shot.id);
    const resize = resizeShotDurationNonDestructive(project, shot.id, requiredEnd);
    const resizedShot = getShot(resize.project, shot.id);
    if (resize.retainedCount || resize.restoredCount || resize.restoreConflicts.length ||
      stableReceiptJson({ ...resizedShot, durationMs: shot.durationMs }) !== stableReceiptJson(shot))
      return fail('延镜会恢复或改变旧的画声内容；请先独立核对。');
    const extendedProject = sequence && occurrence
      ? replaceEditorialOccurrences(resize.project, sequence.id, sequence.occurrences.map(row => row.id === occurrence.id
        ? { ...row, sourceOutMs: requiredEnd } : row))
      : resize.project;
    const after = editorialClock(editorialView(extendedProject, sequence?.id));
    const finals = new Set((project.shotFinals ?? []).map(row => row.shotId));
    const changedFrom = before.spans[beforeTarget.index + 1]?.startMs ?? beforeTarget.endMs;
    const affectedAudio = (sequence?.audioMix?.clips ?? []).filter(clip => clip.endMs > changedFrom)
      .map(clip => ({ name: clip.name, timing: timeSpan(clip) }));
    const affectedGainBuses = sequence?.audioMix?.buses
      ? Object.entries(sequence.audioMix.buses).flatMap(([name, bus]) => bus?.keys?.some(key => key.timeMs >= changedFrom) ? [name] : [])
      : [];
    const legalShortfallMs = Math.max(0, minimumEnd - shot.durationMs, borrow.borrowTail?.shortfallMs ?? 0);
    extension.extension = {
      affectedAudio, affectedGainBuses,
      purpose: preserveTail ? 'preserve-tail' : 'cover-shortfall',
      addedMs, legalShortfallMs, executableWhenAuthorized: false,
      shotBeforeMs: shot.durationMs, shotAfterMs: requiredEnd,
      episodeBeforeMs: before.durationMs, episodeAfterMs: after.durationMs, sequenceName: sequence?.name,
      affectedSpans: before.spans.flatMap((span, index) => {
        const next = after.spans[index];
        if (!next || (next.startMs === span.startMs && next.endMs === span.endMs)) return [];
        return [{ shotId: span.shot.id, shotName: span.shot.name, occurrenceId: span.occurrence?.id,
          before: { startMs: span.startMs, endMs: span.endMs }, after: { startMs: next.startMs, endMs: next.endMs },
          transitionMs: span.transitionMs, finalized: finals.has(span.shot.id) }];
      }),
    };
    if (after.spans.length !== before.spans.length || after.durationMs - before.durationMs !== addedMs ||
      after.spans.some((span, index) => span.shot.id !== before.spans[index]!.shot.id ||
        span.occurrence?.id !== before.spans[index]!.occurrence?.id || span.transitionMs !== before.spans[index]!.transitionMs))
      return fail('延镜会改变其他出场或转场长度，请先单独核对切点。');
    if (extension.extension.affectedSpans.some(span => span.finalized)) return fail('延镜影响后续定稿镜头的作品时刻，保留原版。');
    if (before.spans.some(span => span.index > beforeTarget.index && span.occurrence?.transitionIn?.preserveTiming))
      return fail('延镜经过已保护转场时刻，请先核对。');
    if (before.spans.some(span => span.index > beforeTarget.index && (span.occurrence?.pickupSelection ||
      span.occurrence?.cueRetimeSelection || span.occurrence?.intentionalAirborne?.length || span.occurrence?.intentionalMisses?.length ||
      span.occurrence?.rehearsalDraft))) return fail('后续出场已有独立采纳或检查依据，延镜前需核对。');
    const affectedOccurrences = new Set(extension.extension.affectedSpans.flatMap(span => span.occurrenceId ? [span.occurrenceId] : []));
    if (sequence && (sequence.cameraCut || sequence.cameraBorrow || sequence.verticalCut || sequence.exchange ||
      sequence.transitionChoices?.length || sequence.reveals?.length || sequence.subtitleCues?.length || sequence.range ||
      sequence.markers?.some(marker => !marker.occurrenceId && marker.timeMs >= changedFrom) ||
      project.editorialSequences?.some(row => row.id !== sequence.id && (row.cameraCut?.sourceSequenceId === sequence.id ||
        row.verticalCut?.sourceSequenceId === sequence.id || row.cameraBorrow?.source.kind === 'saved-camera' &&
        row.cameraBorrow.source.projectId === project.id && row.cameraBorrow.source.sequenceId === sequence.id)) ||
      project.shotSplitReceipts?.some(receipt => receipt.splitPairs.some(pair => pair.sequenceId === sequence.id &&
        (affectedOccurrences.has(pair.leftReferenceId) || affectedOccurrences.has(pair.rightReferenceId))))))
      return fail('该作品已有定时标记、字幕、转场回执或派生剪法；延镜需先单独核对。');
    // Cross-shot audio is expressed in absolute output time. An extension
    // cannot infer whether those clips/gain keys should follow the cut.
    if (affectedAudio.length || affectedGainBuses.length)
      return fail('整集音轨或包络将受切点变化影响，未获准联动，保留原版。');
    if (sequence) {
      const refers = (row: Pick<Shot, 'reviewMarks' | 'layers'>) => row.reviewMarks?.some(mark => mark.occurrence?.sequenceId === sequence.id &&
        affectedOccurrences.has(mark.occurrence.occurrenceId)) ||
        row.layers.some(layer => layer.contactPasses?.some(pass => pass.handoffLink?.kind === 'editorial' &&
          pass.handoffLink.sequenceId === sequence.id && (affectedOccurrences.has(pass.handoffLink.leftOccurrenceId) ||
            affectedOccurrences.has(pass.handoffLink.rightOccurrenceId))));
      if (project.shots.some(row => refers(row) || project.shotTakes?.find(set => set.shotId === row.id)?.takes.some(take =>
        take.overrides.length > 0 && refers(readShotTake(row, take.overrides)))) || project.compositions?.some(row => refers(row.content)))
        return fail('作品有跨镜接触或审片定位，延镜前需核对关联。');
    }
    // Reuse the exact core constraints before asking for extension approval.
    // New duration is approved space, but existing fixed protected or
    // unapproved ranges do not become crossable just because the shot grows.
    const extended = planScriptLineVoiceRevisionCore(extendedProject, { ...input,
      ...(input.borrowableRanges === undefined ? {} : { borrowableRanges: [...input.borrowableRanges, { startMs: shot.durationMs, endMs: requiredEnd }] }),
    }, recordingSteps);
    const candidate = extended.choices.find(choice => choice.mode === 'borrow-tail' && choice.project) ??
      extended.choices.find(choice => choice.mode === 'adjust' && choice.project);
    if (!candidate) {
      const failed = extended.choices.find(choice => choice.mode === (futureEnds.length ? 'borrow-tail' : 'adjust'));
      const failedBorrow = extended.choices.find(choice => choice.mode === 'borrow-tail');
      const failureBorrowTail = failed?.borrowTail ?? failedBorrow?.borrowTail ?? borrow.borrowTail;
      if (failureBorrowTail) extension.borrowTail = failureBorrowTail;
      if (failureBorrowTail) extension.extension.legalShortfallMs = Math.max(extension.extension.legalShortfallMs, failureBorrowTail.shortfallMs);
      const protectedConflicts = (failureBorrowTail?.conflicts ?? []).filter(item => item.kind === 'protected-range');
      if (protectedConflicts.length) {
        const spans = protectedConflicts.map(item => `${item.startMs}–${item.endMs}ms`).join('、');
        extension.blockers.push(
          `无法跨越作者保护区间 ${spans}，即使授权延镜 +${addedMs}ms（至 ${requiredEnd}ms）也不可执行（合法缺口 ${extension.extension.legalShortfallMs}ms）；请选择真实短录、重新划定获准停顿或调整保护区间，保留原版。`,
        );
      }
      const details = (failed?.blockers.length ? failed.blockers : ['延镜后仍没有合法换录方案，保留原版。']).filter(message =>
        message !== '请选择短录、批准额外停顿或另开延镜方案，原版保持不变。' &&
        !(protectedConflicts.length && /^作者保护区间 .+ 不可改动，保留原版。$/u.test(message)));
      for (const message of details) {
        if (!extension.blockers.includes(message)) extension.blockers.push(message);
      }
      return { ...base, choices };
    }
    extension.extension.executableWhenAuthorized = true;
    if (!input.allowExtendShot) return fail('延长镜头需明确授权；其他候选与当前工程保持不变。');
    Object.assign(extension, { ...candidate, mode: 'extend', extension: extension.extension });
  } catch (error) { return fail(error instanceof Error ? error.message : '不能安全延长镜头。'); }
  return { ...base, choices };
}

export interface ScriptLineVoiceTimingImpact {
  kind: 'dialogue' | 'subtitle' | 'recording' | 'mouth' | 'performance' | 'sound';
  id: string;
  label: string;
  disposition: 'fixed' | 'follow' | 'changed' | 'removed' | 'added' | 'detached';
  before?: Timing;
  after?: Timing;
}

/** Derive the preview receipt from the actual formal candidate, never a
 * proposed delta that was rejected by the native editor. Shot-local ms. */
export function scriptLineVoiceTimingImpact(base: Project, candidate: Project, shotId: string, dialogueId: string): ScriptLineVoiceTimingImpact[] {
  const oldShot = getShot(base, shotId), nextShot = getShot(candidate, shotId);
  const rows: ScriptLineVoiceTimingImpact[] = [];
  const add = (kind: ScriptLineVoiceTimingImpact['kind'], id: string, label: string, before?: Timing, after?: Timing,
    changed = false, detached = false) => {
    if (!before && !after) return;
    const displacement = before && after ? after.startMs - before.startMs : 0;
    const disposition = !before ? 'added' : !after ? 'removed' : detached ? 'detached' : changed ? 'changed' :
      displacement && after.endMs - before.endMs === displacement ? 'follow' :
      stableReceiptJson(timeSpan(before)) === stableReceiptJson(timeSpan(after)) ? 'fixed' : 'changed';
    rows.push({ kind, id, label, disposition, ...(before && { before: timeSpan(before) }), ...(after && { after: timeSpan(after) }) });
  };
  for (const row of oldShot.dialogues) {
    const next = nextShot.dialogues.find(item => item.id === row.id);
    add('dialogue', row.id, row.text, row, next, row.id === dialogueId && row.text !== next?.text);
    add('subtitle', row.id, row.text, row.subtitleHidden ? undefined : row.subtitleWindow ?? row,
      !next || next.subtitleHidden ? undefined : next.subtitleWindow ?? next, row.id === dialogueId && row.text !== next?.text);
    const before = getClip(oldShot, row), after = next && getClip(nextShot, next);
    add('recording', row.id, row.text, before, after, row.id === dialogueId && (before?.assetId !== after?.assetId || before?.offsetMs !== after?.offsetMs));
  }
  for (const clip of oldShot.audioClips.filter(row => row.role !== 'dialogue')) {
    const next = nextShot.audioClips.find(row => row.id === clip.id);
    add('sound', clip.id, clip.name, clip, next);
  }
  const nextEvents = new Map(nextShot.timelineEvents.map(event => [event.id, event]));
  const anchoredEvents = new Set((oldShot.dialogueAnchors ?? []).flatMap(anchor => anchor.target.kind === 'event' ? [anchor.target.eventId] : []));
  for (const event of oldShot.timelineEvents) {
    const next = nextEvents.get(event.id);
    nextEvents.delete(event.id);
    if (event.type !== 'mouth-pose' && event.type !== 'expression' && event.type !== 'character-action' && !anchoredEvents.has(event.id)) continue;
    const label = oldShot.layers.find(row => row.id === event.layerId)?.name ?? '表演';
    const detached = event.type === 'mouth-pose' && next?.type === 'mouth-pose' && !!event.dialogueId && !next.dialogueId;
    add(event.type === 'mouth-pose' ? 'mouth' : 'performance', event.id,
      label + (event.type === 'mouth-pose' ? event.origin === 'manual' ? ' · 手调口型' : ' · 自动口型' : ' · 表演'),
      event, next, false, detached);
  }
  for (const event of nextEvents.values()) if (event.type === 'mouth-pose' || event.type === 'expression' || event.type === 'character-action') {
    add(event.type === 'mouth-pose' ? 'mouth' : 'performance', event.id,
      (nextShot.layers.find(row => row.id === event.layerId)?.name ?? '表演') + (event.type === 'mouth-pose' ? ' · 自动口型' : ' · 表演'), undefined, event);
  }
  return rows;
}

export function planScriptLineVoiceRevision(project: Project, input: ScriptLineVoiceRevisionInput, recordingSteps?: RecordingSteps) {
  const plan = planScriptLineVoiceRevisionChoices(project, input, recordingSteps);
  return { ...plan, choices: plan.choices.map(choice => ({ ...choice,
    timingImpact: choice.project ? scriptLineVoiceTimingImpact(project, choice.project, input.shotId, input.dialogueId) : undefined })) };
}

export type ScriptLineVoiceRevisionPlan = ReturnType<typeof planScriptLineVoiceRevision>;

export function describeScriptLineVoiceRevision(plan: ScriptLineVoiceRevisionPlan) {
  return { sourceId: plan.sourceId, shotId: plan.shotId, dialogueId: plan.dialogueId,
    currentText: plan.currentText, newText: plan.newText, target: plan.target, mouth: plan.mouth, oldAssetId: plan.oldAssetId, assetId: plan.assetId,
    sourceStartMs: plan.sourceStartMs, sourceEndMs: plan.sourceEndMs, oldRecording: plan.oldRecording, oldTiming: plan.oldTiming,
    protectedRanges: plan.protectedRanges, borrowableRanges: plan.borrowableRanges, unassociatedSounds: plan.unassociatedSounds,
    choices: plan.choices.map(({ project, ...choice }) => ({ ...choice, canApply: project !== null })) };
}

/** A shorter recording is only a candidate when the director explicitly names
 * that different imported recording for this line. Never infer equivalence from
 * similar names or durations and never crop a recording to make it fit. */
export function planShortScriptLineVoiceAlternative(project: Project, input: ScriptLineVoiceRevisionInput,
  primary: ScriptLineVoiceRevisionPlan, shortAssetId: string) {
  const asset = project.assets.find(row => row.id === shortAssetId);
  if (shortAssetId === primary.assetId || asset?.kind !== 'audio' || asset.durationMs === undefined ||
    asset.durationMs >= primary.sourceEndMs - primary.sourceStartMs)
    throw new Error('请选择另一份实际时长更短的完整录音。');
  const alternateInput = { ...input, assetId: shortAssetId, sourceStartMs: 0, sourceEndMs: asset.durationMs };
  return { input: alternateInput, plan: planScriptLineVoiceRevision(project, alternateInput) };
}
