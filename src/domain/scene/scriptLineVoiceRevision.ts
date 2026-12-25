import { isNarratorDialogue, type AudioClip, type Dialogue, type Project, type Shot } from '../models';
import { effectDriverTime } from '../models/effectCue';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';
import { followEffectCues, setEffectCueAudioTiming } from '../services/EffectCueService';
import { DialogueService } from '../services/DialogueService';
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
}
export type ScriptLineVoiceMode = 'keep' | 'adjust' | 'borrow-tail' | 'borrow-pause';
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
export function planScriptLineVoiceRevision(project: Project, input: ScriptLineVoiceRevisionInput) {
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
  const followPerformanceEventIds = new Set(input.followPerformanceEventIds ?? []);
  if (input.followPerformanceEventIds?.some(id => !shot.timelineEvents.some(event => event.id === id &&
    (event.type === 'expression' || (event.type === 'mouth-pose' && event.origin === 'manual'))))) throw new Error('手调表现授权事件已失效。');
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
  const mouth = isNarratorDialogue(line) || line.autoSpeechDisabled || line.speakerLayerId === null ? 'none' as const : !layer ? 'unresolved' as const :
    project.characters.find(row => row.id === line.characterId)?.mouthPoseSet?.driveMode === 'mouth-poses' ? 'analyze' as const : 'native' as const;
  const common: string[] = [];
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
  const modes: ScriptLineVoiceMode[] = ['keep', 'adjust', 'borrow-tail', 'borrow-pause'];
  const choices = modes.map(mode => {
    const isBorrow = mode === 'borrow-tail' || mode === 'borrow-pause';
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
      if (!subsequentConflicts.length && mode === 'borrow-pause') {
        blockers.push('没有需顺延的后句；直接比较合法调整或短录。');
      } else if (!subsequentConflicts.length) {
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
        const rippleStartMs = Math.min(...subsequentConflicts.map(row => row.startMs));
        const borrowMs = recordingTiming.endMs - rippleStartMs;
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
          } else if (!isNarratorDialogue(row) && !row.autoSpeechDisabled && row.speakerLayerId !== null && !movedSpeaker) {
            const label = `后续对白“${row.text}”说话实例未确认，保留原版。`;
            blockers.push(label);
            borrowConflicts.push({ kind: 'uncertain-association', severity: 'blocker', dialogueId: row.id, dialogueText: row.text,
              startMs: row.startMs, endMs: row.endMs, label });
          }
          if (row.voiceSplice || row.preparedAudio) {
            const label = `后续对白“${row.text}”包含局部换录或待用录音，先在原对白工具处理。`;
            blockers.push(label);
            borrowConflicts.push({ kind: 'uncertain-association', severity: 'blocker', dialogueId: row.id, dialogueText: row.text,
              startMs: row.startMs, endMs: row.endMs, label });
          }
          if (row.audioClipId) {
            const boundClip = getClip(shot, row);
            if (!boundClip || boundClip.role !== 'dialogue' || boundClip.startMs < rippleStartMs ||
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
        for (const eventId of borrowFollowedEventIds) {
          const event = shot.timelineEvents.find(row => row.id === eventId);
          if (event && borrowedPause && (event.endMs + borrowMs > borrowedPause.endMs ||
            (event.startMs === event.endMs && event.startMs + borrowMs >= borrowedPause.endMs))) {
            blockers.push('授权跟随的手调表现会越过内部停顿的批准范围，保留原位或重新选择方案。');
            break;
          }
          if (event && (event.endMs + borrowMs > maxAllowedEndMs ||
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
        const hasMovedAnchor = (shot.dialogueAnchors ?? []).some(anchor => borrowMovedDialogueIds.has(anchor.dialogueId));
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
        const hasOwnedFollowEvent = (shot.dialogueAnchors ?? []).some(anchor => anchor.target.kind === 'event' && borrowFollowedEventIds.has(anchor.target.eventId)) ||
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
          followedEventIds: followedEventIdList, conflicts: borrowConflicts, ...(mode === 'borrow-pause' && { availablePauseMs, borrowedPause }) };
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
    if (borrowTail && borrowTail.borrowMs > 0) {
      const swept = (row: Timing) => ({ startMs: row.startMs, endMs: row.endMs + borrowTail!.borrowMs });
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
            action: 'insert-gap',
            startMs: borrowTail.rippleStartMs,
            durationMs: borrowTail.borrowMs,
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
                if (borrowFollowedEventIds.has(event.id)) {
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
        }
        const arranged = line.endMs <= line.startMs && input.recordingStartMs !== undefined
          ? dialogue.setTiming(baseForBind, { shotId, dialogueId, ...recordingTiming }) : baseForBind;
        let next = dialogue.bindAudio(arranged, { shotId, dialogueId, assetId: asset.id, sourceStartMs, sourceEndMs,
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
