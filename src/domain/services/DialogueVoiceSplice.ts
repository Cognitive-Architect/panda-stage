import { isAutomaticSpeechDisabled } from '../models/speechPerformance';
import { z } from 'zod';
import { ProjectSchema, type AudioClip, type Dialogue, type Project, type Shot } from '../models';
import { effectDriverTime } from '../models/effectCue';
import type { MouthPoseEvent } from '../models';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';

const ms = z.number().int().nonnegative().safe();
const window = z.strictObject({ startMs: ms, endMs: ms }).refine(row => row.endMs > row.startMs);
export const DialogueVoiceSpliceInputSchema = z.strictObject({
  shotId: z.uuid(), dialogueId: z.uuid(), label: z.string().trim().min(1).max(128),
  selected: window, replacement: window.extend({ assetId: z.uuid() }).refine(row => row.endMs > row.startMs),
  protectedSilences: z.array(window).max(16).optional(),
});
export type DialogueVoiceSpliceInput = z.infer<typeof DialogueVoiceSpliceInputSchema>;
export type DialogueVoiceSpliceMode = 'fixed' | 'ripple';
type Window = { startMs: number; endMs: number };
type Segment = Omit<AudioClip, 'id'>;
const overlap = (a: Window, b: Window) => a.startMs < b.endMs && b.startMs < a.endMs;
const timing = (line: Dialogue): Window & { mode?: Dialogue['audioDurationMode'] } => ({ startMs: line.startMs, endMs: line.endMs, mode: line.audioDurationMode });
const sameTiming = (line: Dialogue, expected: ReturnType<typeof timing>) => line.startMs === expected.startMs &&
  line.endMs === expected.endMs && line.audioDurationMode === expected.mode;
const sameClip = (a: AudioClip, b: AudioClip) => a.id === b.id && a.assetId === b.assetId && a.name === b.name &&
  a.role === b.role && a.offsetMs === b.offsetMs && a.startMs === b.startMs && a.endMs === b.endMs &&
  a.volume === b.volume && a.muted === b.muted;
const owned = (shot: Shot, line: Dialogue, id: string) =>
  shot.dialogues.some(other => other.id !== line.id &&
    (other.audioClipId === id || other.voiceSplice?.clips.some(clip => clip.id === id)));

interface Choice {
  mode: DialogueVoiceSpliceMode;
  canApply: boolean; blockers: string[];
  parts: Segment[];
  replacementIndex: number;
  durationDeltaMs: number;
  sourceTrimmedMs: number;
  insertedSilenceMs: number;
  affected: Window;
  timing: ReturnType<typeof timing>;
  changes: { captions: string; listener: string; camera: string; music: string; effects: string };
}

export function planDialogueVoiceSplice(project: Project, raw: DialogueVoiceSpliceInput) {
  const input = DialogueVoiceSpliceInputSchema.parse(raw);
  const shot = project.shots.find(row => row.id === input.shotId);
  const line = shot?.dialogues.find(row => row.id === input.dialogueId);
  const original = shot?.audioClips.find(row => row.id === line?.audioClipId);
  if (!shot || !line || original?.role !== 'dialogue' || line.voiceSplice || original.muted || original.volume === 0 ||
    owned(shot, line, original.id)) throw new Error('请选择未局部替配且独立绑定的有效原对白录音。');
  const source = project.assets.find(row => row.id === original.assetId);
  const replacement = project.assets.find(row => row.id === input.replacement.assetId);
  if (source?.kind !== 'audio' || !source.sha256 || typeof source.durationMs !== 'number' ||
    original.offsetMs + original.endMs - original.startMs > source.durationMs ||
    replacement?.kind !== 'audio' || !replacement.sha256 || replacement.metadata?.status === 'error' ||
    typeof replacement.durationMs !== 'number' || replacement.durationMs < input.replacement.endMs)
    throw new Error('原录音与替录必须为已导入且范围有效的本地音频。');
  const { selected, protectedSilences = [] } = input;
  if (selected.startMs < original.startMs || selected.endMs > original.endMs ||
    selected.startMs === original.startMs && selected.endMs === original.endMs ||
    protectedSilences.some(row => row.endMs > shot.durationMs || overlap(original, row))) {
    throw new Error('只可圈选原对白内部局部，留有原声，同时不能包含已声明的静默保护区。');
  }
  const suffixLength = original.endMs - selected.endMs;
  const selectedLength = selected.endMs - selected.startMs;
  const replacementLength = input.replacement.endMs - input.replacement.startMs;
  const preservedGain = { volume: original.volume, role: 'dialogue' as const };
  const choices = (['fixed', 'ripple'] as const).map((mode): Choice => {
    const fixed = mode === 'fixed';
    const insertLength = fixed ? Math.min(replacementLength, selectedLength) : replacementLength;
    const tailStart = fixed ? selected.endMs : selected.startMs + insertLength;
    const delta = fixed ? 0 : replacementLength - selectedLength;
    const endMs = original.endMs + delta;
    const parts: Segment[] = [];
    if (selected.startMs > original.startMs) parts.push({ ...preservedGain, name: original.name, assetId: original.assetId,
      startMs: original.startMs, endMs: selected.startMs, offsetMs: original.offsetMs });
    const replacementIndex = parts.length;
    parts.push({ ...preservedGain, name: replacement.name, assetId: replacement.id, startMs: selected.startMs,
      endMs: selected.startMs + insertLength, offsetMs: input.replacement.startMs });
    if (suffixLength > 0) parts.push({ ...preservedGain, name: original.name, assetId: original.assetId,
      startMs: tailStart, endMs: tailStart + suffixLength, offsetMs: original.offsetMs + selected.endMs - original.startMs });
    const affected = { startMs: selected.startMs, endMs: fixed ? selected.endMs : Math.max(original.endMs, endMs) };
    const extension = { startMs: original.endMs, endMs: Math.max(original.endMs, endMs) };
    const blockers: string[] = [];
    if (endMs > shot.durationMs) blockers.push('超出镜头：不会延长镜头或移动后续镜头。');
    if (extension.endMs > extension.startMs && protectedSilences.some(row => overlap(row, extension)))
      blockers.push('顺延会侵入受保护的故意静默。');
    if (extension.endMs > extension.startMs &&
      (shot.audioClips.some(clip => clip.id !== original.id && clip.role === 'dialogue' && overlap(clip, extension)) ||
        shot.dialogues.some(candidate => candidate.id !== line.id && overlap(candidate, extension))))
      blockers.push('顺延会侵入相邻对白，不移动相邻对白。');
    const caption = timing(line);
    if (!fixed && line.audioDurationMode === 'auto' && !line.subtitleWindow) caption.endMs += Math.max(0, delta);
    const reviewedClock = { ...shot,
      audioClips: shot.audioClips.map(clip => clip.id === original.id ? { ...parts[0]!, id: original.id } : clip),
      dialogues: shot.dialogues.map(row => row.id === line.id ? { ...row, startMs: caption.startMs, endMs: caption.endMs } : row) };
    if (shot.effectCues?.some(cue => effectDriverTime(shot, cue.driver) !== effectDriverTime(reviewedClock, cue.driver) ||
      cue.audioClipIds.includes(original.id) || cue.lockedAudioClipIds?.includes(original.id))) blockers.push('换录会改变已绑定的开门或音效触发点，或涉及锁定音轨；该版本不可用。');
    if (caption.endMs <= caption.startMs || caption.endMs > shot.durationMs) blockers.push('自动字幕结束点不可用；先改用手动字幕范围。');
    return { mode, blockers, canApply: !blockers.length, parts, replacementIndex, durationDeltaMs: delta,
      sourceTrimmedMs: fixed ? Math.max(0, replacementLength - selectedLength) : 0,
      insertedSilenceMs: fixed ? Math.max(0, selectedLength - replacementLength) : 0,
      affected, timing: caption,
      changes: {
        captions: line.subtitleWindow ? '保留手动断句和显示范围' : caption.endMs === line.endMs ? '字幕时间不变' : '只调整自动字幕结束；文字和样式不变',
        listener: '听者、口型手修、说话对象和其他表演不变', camera: '镜头长度、运镜及开门触发保持原时刻',
        music: '音乐位置不变；与对白的重叠或对白触发的压低可能变化', effects: '音效事件不移动；新对白覆盖范围见试听时钟',
      },
    };
  });
  return { input, shot, line, original, source, replacement, choices };
}

export function describeDialogueVoiceSplice(plan: ReturnType<typeof planDialogueVoiceSplice>) {
  const { original, line, source, replacement, choices } = plan;
  return { shotId: plan.shot.id, dialogueId: line.id, captionText: line.text, original,
    sourceAssetHash: source.sha256, replacementAssetHash: replacement.sha256, choices };
}

/** Existing user-authored mouth keys remain exact. Existing generated samples
 * are invalid only when their clock/source has changed; mark their old IDs
 * in the receipt and leave untouched events independent of the new recording. */
function staleGenerated(shot: Shot, line: Dialogue, affected: Window): MouthPoseEvent[] {
  return shot.timelineEvents.filter((event): event is MouthPoseEvent => event.type === 'mouth-pose' &&
    event.origin === 'generated' && event.dialogueId === line.id && overlap(event, affected));
}

export function applyDialogueVoiceSplice(project: Project, input: DialogueVoiceSpliceInput, mode: DialogueVoiceSpliceMode,
  createId: () => string = () => crypto.randomUUID()) {
  const { shot, line, original, source, replacement, choices } = planDialogueVoiceSplice(project, input);
  const choice = choices.find(row => row.mode === mode);
  if (!choice?.canApply) throw new Error(choice?.blockers.join(' ') || '请选择有效试替版本。');
  const clips = choice.parts.map((clip, index) => ({ ...clip, id: index === 0 ? original.id : createId() }));
  const obsolete = staleGenerated(shot, line, choice.affected);
  const nextLine: Dialogue = { ...line, audioClipId: clips[0]!.id, startMs: choice.timing.startMs, endMs: choice.timing.endMs,
    voiceSplice: { mode, label: input.label, sourceHash: source.sha256!, replacementHash: replacement.sha256!, original, originalTiming: timing(line), appliedTiming: choice.timing, clips,
      changedStartMs: choice.affected.startMs, changedEndMs: choice.affected.endMs, replacementClipId: clips[choice.replacementIndex]!.id,
      beforeGeneratedMouthPoses: obsolete.map(event => event.id) } };
  const next = { ...shot, dialogues: shot.dialogues.map(row => row.id === line.id ? nextLine : row),
    audioClips: shot.audioClips.flatMap(clip => clip.id === original.id ? clips : [clip]) };
  return replace(project, next);
}

export function revertDialogueVoiceSplice(project: Project, shotId: string, dialogueId: string) {
  const shot = project.shots.find(row => row.id === shotId);
  const line = shot?.dialogues.find(row => row.id === dialogueId);
  const receipt = line?.voiceSplice;
  if (!shot || !line || !receipt || receipt.clips.some(expected =>
    !shot.audioClips.some(row => sameClip(row, expected)) || owned(shot, line, expected.id)) ||
    !sameTiming(line, receipt.appliedTiming)) throw new Error('找不到完整的局部换录，或它后来已改变。不会覆盖后续编辑。');
  const asset = project.assets.find(row => row.id === receipt.original.assetId);
  const source = receipt.clips.find(row => row.id === receipt.replacementClipId);
  const replacement = project.assets.find(row => row.id === source?.assetId);
  if (replacement?.kind !== 'audio' || replacement.sha256 !== receipt.replacementHash)
    throw new Error('替录现有版本与保存记录不符，请先恢复准确素材。');
  if (asset?.kind !== 'audio' || asset.sha256 !== receipt.sourceHash || typeof asset.durationMs !== 'number' ||
    asset.durationMs < receipt.original.offsetMs + receipt.original.endMs - receipt.original.startMs)
    throw new Error('原录音已缺失。不能切回未知来源。');
  const reverted = { ...line, ...receipt.originalTiming, audioDurationMode: receipt.originalTiming.mode, audioClipId: receipt.original.id };
  delete reverted.mode;
  delete reverted.voiceSplice;
  const spliceIds = new Set(receipt.clips.map(row => row.id));
  if (shot.effectCues?.some(cue => cue.audioClipIds.some(id => id !== receipt.original.id && spliceIds.has(id)) ||
    cue.lockedAudioClipIds?.some(id => spliceIds.has(id)) ||
    cue.driver.kind === 'audio' && spliceIds.has(cue.driver.id) &&
    (cue.driver.id !== receipt.original.id ||
      effectDriverTime(shot, cue.driver) !== receipt.original[cue.driver.edge === 'start' ? 'startMs' : 'endMs']) ||
    cue.driver.kind === 'dialogue' && cue.driver.id === line.id && cue.driver.edge === 'end' &&
      receipt.originalTiming.endMs !== line.endMs)) throw new Error('新增的音效关联依赖换录；先保留或解除关联。');
  const stale = new Set(receipt.beforeGeneratedMouthPoses);
  const affected = { startMs: receipt.changedStartMs, endMs: receipt.changedEndMs };
  const remove = new Set(staleGenerated(shot, line, affected).filter(row => !stale.has(row.id)).map(row => row.id));
  return replace(project, { ...shot, dialogues: shot.dialogues.map(row => row.id === dialogueId ? reverted : row),
    audioClips: shot.audioClips.flatMap(row => row.id === receipt.original.id ? [receipt.original] : spliceIds.has(row.id) ? [] : [row]),
    timelineEvents: shot.timelineEvents.filter(row => !remove.has(row.id)) });
}

export function spliceMouthSpeaker(shot: Shot, line: Dialogue) {
  if (line.speakerType === 'narrator' || isAutomaticSpeechDisabled(line)) return;
  return resolveDialogueSpeakerLayer(shot, line);
}

function replace(project: Project, shot: Shot): Project {
  return ProjectSchema.parse({ ...project, updatedAt: new Date().toISOString(),
    shots: project.shots.map(row => row.id === shot.id ? shot : row) });
}
