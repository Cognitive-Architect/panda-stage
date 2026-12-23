import { isNarratorDialogue, type AudioClip, type Dialogue, type Project, type Shot } from '../models';
import { effectDriverTime } from '../models/effectCue';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';
import { DialogueService } from '../services/DialogueService';
import { planScriptLineRevision, type ScriptLineRevisionInput } from './scriptLineRevision';
import { stableReceiptJson } from './stable-receipt-json';

export interface ScriptLineVoiceRevisionInput extends ScriptLineRevisionInput {
  assetId: string;
  recordingStartMs?: number;
  sourceStartMs?: number;
  sourceEndMs?: number;
}
export type ScriptLineVoiceMode = 'keep' | 'adjust';
type Timing = { startMs: number; endMs: number };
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
 * path. It never ripples another Dialogue, trims a new recording silently, or
 * claims that a candidate mouth draft has already been analyzed. */
export function planScriptLineVoiceRevision(project: Project, input: ScriptLineVoiceRevisionInput) {
  const { shotId, dialogueId } = input;
  const revision = planScriptLineRevision(project, input);
  const shot = getShot(project, shotId), line = getLine(shot, dialogueId);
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
  const target = describeScriptLineVoiceTarget(project, shotId);
  if (target.occurrences.some(row => !row.matchesEditing)) {
    common.push(`当前编辑演法“${target.editingTakeName}”与实际作品出场不一致（${target.occurrences.filter(row => !row.matchesEditing)
      .map(row => `${row.sequenceName} · ${row.takeName}`).join('、')}），请先切换到对应演法，再重新比较录音。`);
  }
  if (occurrences.length > 1) common.push('镜头有多个作品出场，先选择独立演法，避免同时换录。');
  if (occurrences.some(row => recordingTiming.startMs < row.sourceInMs || recordingTiming.endMs > row.sourceOutMs))
    common.push('新录音超出当前作品出场范围，需先核对剪辑切点。');
  const choices = (['keep', 'adjust'] as const).map(mode => {
    const blockers = [...common];
    const dialogueTiming = mode === 'keep' ? oldTiming : recordingTiming;
    if (mode === 'keep' && recordingTiming.endMs > fixedEnd) blockers.push('新录音超出保留时段，不会自动截断。');
    const conflicts = shot.dialogues.filter(row => row.id !== dialogueId && row.endMs > row.startMs &&
      (overlapsNew(oldRecording, recordingTiming, row) || overlapsNew(oldTiming, dialogueTiming, row)))
      .map(row => ({ dialogueId: row.id, text: row.text, ...timeSpan(row) }));
    if (conflicts.length) blockers.push('新录音或字幕会碰到所列对白，保留其他人的时段。');
    const conflictingAudio = shot.audioClips.filter(row => row.role === 'dialogue' && row.id !== oldClip?.id &&
      overlapsNew(oldRecording, recordingTiming, row)).map(row => ({ clipId: row.id, name: row.name, ...timeSpan(row) }));
    if (conflictingAudio.length) blockers.push('新录音会碰到其他对白音轨，不移动其他录音。');
    const caption = { startMs: input.recordingStartMs !== undefined && !line.subtitleWindow && mode === 'adjust' ? recordingStartMs : (line.subtitleWindow ?? oldTiming).startMs,
      endMs: line.subtitleWindow?.endMs ?? dialogueTiming.endMs };
    if (caption.startMs >= caption.endMs || caption.endMs > shot.durationMs) blockers.push('保留的字幕时段不再有效，请先调整字幕。');
    let candidate: Project | null = null;
    if (!blockers.length) {
      try {
        const dialogue = new DialogueService();
        const arranged = line.endMs <= line.startMs && input.recordingStartMs !== undefined
          ? dialogue.setTiming(revision.project, { shotId, dialogueId, ...recordingTiming }) : revision.project;
        let next = dialogue.bindAudio(arranged, { shotId, dialogueId, assetId: asset.id, sourceStartMs, sourceEndMs,
          recordingStartMs: input.recordingStartMs, durationPolicy: mode, preserveClipSettings: true });
        let after = getShot(next, shotId), changed = getLine(after, dialogueId);
        // Keep the authored subtitle opening (or its explicitly independent
        // range). The optional verified actual-onset step follows later.
        if (caption.startMs !== (changed.subtitleWindow ?? changed).startMs || caption.endMs !== (changed.subtitleWindow ?? changed).endMs) {
          next = dialogue.update(next, { shotId, dialogueId, subtitleWindow: caption });
          after = getShot(next, shotId); changed = getLine(after, dialogueId);
        }
        const newClip = getClip(after, changed);
        const originalManual = shot.timelineEvents.filter(event => event.type === 'mouth-pose' && event.origin === 'manual');
        const originalOther = shot.timelineEvents.filter(event => event.type !== 'mouth-pose' || event.origin !== 'manual' && event.dialogueId !== dialogueId);
        const nextOther = after.timelineEvents.filter(event => event.type !== 'mouth-pose' || event.origin !== 'manual' && event.dialogueId !== dialogueId);
        const manualGeometry = (row: typeof originalManual[number]) => row.type === 'mouth-pose' ? { ...row, dialogueId: undefined } : row;
        const sameManual = originalManual.every(row => {
          const actual = after.timelineEvents.find(event => event.id === row.id && event.type === 'mouth-pose' && event.origin === 'manual');
          return actual?.type === 'mouth-pose' && row.type === 'mouth-pose' &&
            (actual.dialogueId === row.dialogueId || row.dialogueId === dialogueId && actual.dialogueId === undefined) &&
            stableReceiptJson(manualGeometry(row)) === stableReceiptJson(manualGeometry(actual));
        });
        if (!newClip || stableReceiptJson(timeSpan(newClip)) !== stableReceiptJson(recordingTiming) || stableReceiptJson(timeSpan(changed)) !== stableReceiptJson(dialogueTiming))
          throw new Error('正式录音时段与所选方案不一致。');
        if (!sameManual || stableReceiptJson(originalOther) !== stableReceiptJson(nextOther) ||
            stableReceiptJson(shot.layers) !== stableReceiptJson(after.layers) || stableReceiptJson(shot.camera) !== stableReceiptJson(after.camera) ||
            stableReceiptJson(shot.dialogues.filter(row => row.id !== dialogueId)) !== stableReceiptJson(after.dialogues.filter(row => row.id !== dialogueId)))
          throw new Error('时段调整涉及既有手调或关联动作，需要单独确认。');
        // A native cue may otherwise follow a changed source/time on commit.
        if (shot.effectCues?.some(cue => effectDriverTime(shot, cue.driver) !== effectDriverTime(after, cue.driver) ||
          (oldClip && (cue.audioClipIds.includes(oldClip.id) || cue.lockedAudioClipIds?.includes(oldClip.id)))))
          throw new Error('换录涉及已关联的声音提示，先单独确认其后续动作。');
        if (stableReceiptJson(shot.audioClips.filter(row => row.id !== oldClip?.id)) !== stableReceiptJson(after.audioClips.filter(row => row.id !== newClip.id)))
          throw new Error('换录会改变其他音轨，保留当前版本。');
        candidate = next;
      } catch (error) { blockers.push(error instanceof Error ? error.message : '无法安全绑定新录音。'); }
    }
    return { mode, blockers, conflicts, conflictingAudio, dialogueTiming, recordingTiming, subtitleTiming: caption,
      remainingSilenceMs: Math.max(0, dialogueTiming.endMs - recordingTiming.endMs), project: candidate };
  });
  return { sourceId: input.sourceId, shotId, dialogueId, currentText: line.text, newText: revision.impact.nextText,
    baseProject: project, target, mouth, oldAssetId: oldClip?.assetId, assetId: asset.id,
    sourceStartMs, sourceEndMs, oldRecording, oldTiming, choices };
}

export type ScriptLineVoiceRevisionPlan = ReturnType<typeof planScriptLineVoiceRevision>;

export function describeScriptLineVoiceRevision(plan: ScriptLineVoiceRevisionPlan) {
  return { sourceId: plan.sourceId, shotId: plan.shotId, dialogueId: plan.dialogueId,
    currentText: plan.currentText, newText: plan.newText, target: plan.target, mouth: plan.mouth, oldAssetId: plan.oldAssetId, assetId: plan.assetId,
    sourceStartMs: plan.sourceStartMs, sourceEndMs: plan.sourceEndMs, oldRecording: plan.oldRecording, oldTiming: plan.oldTiming,
    choices: plan.choices.map(({ project, ...choice }) => ({ ...choice, canApply: project !== null })) };
}
