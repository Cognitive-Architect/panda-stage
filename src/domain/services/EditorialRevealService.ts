import { occurrenceId } from '../composition-audio-occurrences';
import { effectDriverTime } from '../models/effectCue';
import { EditorialRevealSchema, type EditorialReveal, type RevealPoint } from '../models/editorialReveal';
import type { Project } from '../models/project';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { gainEnvelopeAt, resolveEditorialAudioMix, type EditorialMixClip } from '../selectors/editorialMix';
import { editorialSourceTime, editorialTimeForSource, editorialTransitionWeights } from '../selectors/editorialTiming';
import { mapProjectTime } from '../selectors/projectTime';
import { saveEditorialSequence } from './EditorialSequenceService';

export type RevealLocation = { atMs: number; shotId: string; occurrenceId: string; sourceTimeMs: number };
type Resolution = { status: 'located'; location: RevealLocation; basis: 'authored-source' | 'scheduled-audio' } |
  { status: 'unresolved'; reason: string };

function scope(project: Project, sequenceId: string) {
  const sequence = editorialSequence(project, sequenceId);
  if (!sequence) throw new Error('找不到线索的作品序列。');
  const view = editorialView(project, sequenceId);
  return { sequence, view, clock: editorialClock(view) };
}

function audibleStart(clip: EditorialMixClip) {
  if (clip.volume <= 0) return undefined;
  if (gainEnvelopeAt(clip.gainEnvelope, clip.startMs) > 0) return clip.startMs;
  const points = clip.gainEnvelope ?? [];
  for (const [index, point] of points.entries()) {
    if (point.gain <= 0 || point.timeMs < clip.startMs) continue;
    const start = Math.max(clip.startMs, (points[index - 1]?.timeMs ?? point.timeMs - 1) + 1);
    if (start < clip.endMs && gainEnvelopeAt(points, start) > 0) return start;
    if (point.timeMs < clip.endMs) return point.timeMs;
  }
  return undefined;
}

export function revealPlayPosition(view: Project, atMs: number): RevealLocation | undefined {
  if (!Number.isSafeInteger(atMs) || atMs < 0 || atMs >= editorialClock(view).durationMs) return undefined;
  const position = mapProjectTime(view, atMs);
  return position.shot && position.occurrenceId ? { atMs, shotId: position.shot.id,
    occurrenceId: position.occurrenceId, sourceTimeMs: position.shotLocalTimeMs } : undefined;
}

function resolvePoint(view: Project, clock: ReturnType<typeof editorialClock>, point: RevealPoint, audio?: ReturnType<typeof resolveEditorialAudioMix>): Resolution {
  const missing = (reason: string): Resolution => ({ status: 'unresolved', reason });
  const span = point.kind === 'mix-audio' ? undefined : clock.spans.find(row => row.occurrence?.id === point.occurrenceId &&
    row.occurrence.shotId === point.shotId && !row.occurrence.exchange?.gap);
  if (point.kind !== 'mix-audio' && !span) return missing('原镜头引用已移除、换绑或为占位。');
  if (point.kind === 'audio' || point.kind === 'mix-audio') {
    const asset = point.kind === 'audio' ? span?.shot.audioClips.find(row => row.id === point.clipId)?.assetId :
      editorialSequence(view)?.audioMix?.clips?.find(row => row.id === point.clipId)?.assetId;
    const nativeId = point.kind === 'audio' ? occurrenceId(point.occurrenceId, [], point.clipId) : point.clipId;
    // Use the same sequence mix as preview/export rather than a source clip's bare guessed timing.
    const clip = asset && audio?.clips.find(row => row.id === nativeId && row.assetId === asset);
    const atMs = clip ? audibleStart(clip) : undefined;
    const location = atMs === undefined ? undefined : revealPlayPosition(view, atMs);
    if (!location || !view.assets.some(row => row.id === asset && row.kind === 'audio'))
      return missing('无可核对的作品音频调度（可能被修剪、静音或替换）。');
    return { status: 'located', location, basis: 'scheduled-audio' };
  }
  const sourceTimeMs = point.kind === 'frame' ? point.sourceTimeMs : effectDriverTime(span!.shot, point.driver);
  if (sourceTimeMs === undefined || sourceTimeMs < span!.sourceInMs || sourceTimeMs >= span!.sourceOutMs)
    return missing('原记号缺失或已切出该镜头引用。');
  const atMs = editorialTimeForSource(span!, sourceTimeMs);
  if (atMs >= span!.endMs || Math.abs(editorialSourceTime(span!, atMs) - sourceTimeMs) > Math.max(1, Math.ceil(span!.rate / 2)))
    return missing('所选源点不落在正式作品采样范围。');
  const sample = mapProjectTime(view, atMs);
  const transition = sample.transition && editorialTransitionWeights(sample.transition.kind, sample.transition.progress);
  const sameOccurrence = sample.occurrenceId === point.occurrenceId;
  if ((!sameOccurrence && (!transition || sample.transition?.outgoingOccurrenceId !== point.occurrenceId || transition.from <= 0)) ||
      (sameOccurrence && transition && transition.to <= 0))
    return missing('该出镜在选定过渡帧尚未显示。');
  return { status: 'located',
    location: { atMs, shotId: span!.shot.id, occurrenceId: span!.occurrence!.id, sourceTimeMs }, basis: 'authored-source' };
}

export function inspectEditorialReveal(project: Project, sequenceId: string, clueId: string) {
  const { sequence, view, clock } = scope(project, sequenceId);
  const clue = sequence.reveals?.find(row => row.id === clueId);
  if (!clue) throw new Error('找不到已保存的线索。');
  const audio = resolveEditorialAudioMix(view);
  const resolve = (point: RevealPoint) => resolvePoint(view, clock, point, audio);
  const target = revealPlayPosition(view, clue.audienceTargetMs);
  const evidence = clue.evidence.map(row => {
    const resolution = resolve(row.at);
    const early = resolution.status === 'located' && !!target && resolution.location.atMs < target.atMs;
    return { ...row, resolution, disposition: row.disposition,
      finding: early ? row.disposition === 'intentional-early' ? 'intentional-early' as const : 'possible-spoiler' as const : 'not-flagged' as const };
  });
  const earliest = evidence.flatMap(row => row.finding === 'possible-spoiler' && row.resolution.status === 'located'
    ? [{ id: row.id, note: row.note, basis: row.resolution.basis, ...row.resolution.location }] : [])
    .sort((a, b) => a.atMs - b.atMs)[0];
  const knowledge = clue.knowledge.map(row => {
    const resolution = resolve(row.at);
    const character = row.kind === 'character' ? project.characters.find(item => item.id === row.characterId) : undefined;
    const relation = row.kind === 'character' && character && target && resolution.status === 'located' &&
      (row.state === 'saw' || row.state === 'heard')
      ? Math.sign(target.atMs - resolution.location.atMs) : undefined;
    return { ...row, resolution, characterName: character?.name, audienceOrder: relation === undefined ? undefined :
      relation === 0 ? 'simultaneous' : relation > 0 ? 'audience-later' : 'audience-earlier' };
  });
  const reactions = clue.reactions.map(row => ({ ...row, resolution: resolve(row.at) }));
  return { clue, target, happens: resolve(clue.happens), evidence, earliest, knowledge, reactions,
    coverage: 'only-authored-evidence' as const };
}

export function saveEditorialReveal(project: Project, sequenceId: string, source: EditorialReveal) {
  const { sequence, view, clock } = scope(project, sequenceId);
  const clue = EditorialRevealSchema.parse(source);
  if (!revealPlayPosition(view, clue.audienceTargetMs)) throw new Error('观众揭晓点必须落在作品内。');
  const old = sequence.reveals?.find(row => row.id === clue.id);
  // Existing trimmed/deleted references stay visible as unresolved; never silently attach to another occurrence.
  const original = (point: RevealPoint) => old && [old.happens, ...old.knowledge.map(row => row.at),
    ...old.evidence.map(row => row.at), ...old.reactions.map(row => row.at)].some(row => JSON.stringify(row) === JSON.stringify(point));
  const audio = resolveEditorialAudioMix(view);
  for (const point of [clue.happens, ...clue.knowledge.map(row => row.at), ...clue.evidence.map(row => row.at), ...clue.reactions.map(row => row.at)]) {
    const result = resolvePoint(view, clock, point, audio);
    if (result.status === 'unresolved' && !original(point)) throw new Error(result.reason);
  }
  for (const row of [...clue.knowledge.flatMap(row => row.kind === 'character' ? [row] : []), ...clue.reactions]) {
    if (row.characterId && !project.characters.some(item => item.id === row.characterId))
      throw new Error('所选人物已缺失，请重新选择。');
  }
  return saveEditorialSequence(project, { ...sequence, reveals: [...(sequence.reveals ?? []).filter(row => row.id !== clue.id), clue] });
}

export function moveEditorialReveal(project: Project, sequenceId: string, clueId: string, audienceTargetMs: number) {
  const { sequence, view } = scope(project, sequenceId);
  const clue = sequence.reveals?.find(row => row.id === clueId);
  if (!clue) throw new Error('找不到已保存的线索。');
  if (!revealPlayPosition(view, audienceTargetMs)) throw new Error('观众揭晓点必须落在作品内。');
  if (clue.audienceTargetMs === audienceTargetMs) return { project, affected: [] };
  const next = saveEditorialSequence(project, { ...sequence, reveals: sequence.reveals!.map(row =>
    row.id !== clueId ? row : { ...row, audienceTargetMs }) });
  const affected = inspectEditorialReveal(next, sequenceId, clueId).reactions;
  return { project: next, affected };
}

/** Optional real edit for a dedicated audience-only effect. Do not retime dialogue, actor cues or source shots. */
export function moveEditorialRevealSound(project: Project, sequenceId: string, clueId: string, clipId: string, audienceTargetMs: number) {
  const { sequence, view, clock } = scope(project, sequenceId);
  const clue = sequence.reveals?.find(row => row.id === clueId);
  const mix = sequence.audioMix, clip = mix?.clips?.find(row => row.id === clipId);
  if (!clue || !mix?.clips || !clip || clip.bus !== 'effects' || clip.fadeInMs ||
      clip.otioTrackId || !clue.evidence.some(row => row.at.kind === 'mix-audio' && row.at.clipId === clipId && row.disposition === 'review'))
    throw new Error('请选择本线索独立的、没有淡入的原生作品音效依据，不移动对白、画面或外来轨道。');
  const sameClip = (point: RevealPoint) => point.kind === 'mix-audio' && point.clipId === clipId;
  if (sequence.reveals?.some(row => sameClip(row.happens) || row.knowledge.some(item => sameClip(item.at)) ||
    row.reactions.some(item => sameClip(item.at)) || row.evidence.some(item => sameClip(item.at) &&
      (row.id !== clueId || item.disposition !== 'review'))))
    throw new Error('该音效同时是其他事实、角色知情、例外或反应的依据，不可只为观众移动。');
  const targetEnd = audienceTargetMs + clip.endMs - clip.startMs;
  const asset = project.assets.find(row => row.id === clip.assetId && row.kind === 'audio');
  if (!revealPlayPosition(view, audienceTargetMs) || targetEnd > clock.durationMs || !asset || asset.kind !== 'audio' || asset.durationMs === undefined ||
      clip.offsetMs + clip.endMs - clip.startMs > asset.durationMs)
    throw new Error('音效或目标位置超出来源／作品范围，不截短。');
  const key = { kind: 'mix-audio' as const, clipId };
  const oldLocation = resolvePoint(view, clock, key, resolveEditorialAudioMix(view));
  if (oldLocation.status !== 'located' || oldLocation.location.atMs !== clip.startMs)
    throw new Error('旧音效的实际混音调度与片段起点不一致，先核对混音。');
  const move = moveEditorialReveal(project, sequenceId, clueId, audienceTargetMs);
  if (clip.startMs === audienceTargetMs) return move;
  const draft = editorialSequence(move.project, sequenceId)!;
  const next = saveEditorialSequence(move.project, { ...draft, audioMix: { ...mix, clips: mix.clips.map(row => row !== clip ? row :
    { ...row, startMs: audienceTargetMs, endMs: targetEnd }) } });
  const updated = editorialView(next, sequenceId);
  const newLocation = resolvePoint(updated, editorialClock(updated), key, resolveEditorialAudioMix(updated));
  if (newLocation.status !== 'located' || newLocation.location.atMs !== audienceTargetMs)
    throw new Error('目标音效不能在所选点进入正式混音；旧方案保留。');
  return { project: next, affected: inspectEditorialReveal(next, sequenceId, clueId).reactions };
}
