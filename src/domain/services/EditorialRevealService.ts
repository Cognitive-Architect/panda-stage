import { isNarratorDialogue } from '../models/dialogue';
import { editorialSubtitles } from './EditorialPresentationService';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { assertShotEditable } from '../models/shotFinal';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs } from '../timeline/frame-grid';
import { shotTakeOverrides } from './RehearsalChanges';
import { occurrenceId } from '../composition-audio-occurrences';
import { effectDriverTime } from '../models/effectCue';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { EditorialRevealOrderSelectionSchema, EditorialRevealSchema, type EditorialReveal, type RevealPoint } from '../models/editorialReveal';
import type { Project } from '../models/project';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { gainEnvelopeAt, resolveEditorialAudioMix, type EditorialMixClip } from '../selectors/editorialMix';
import { editorialSourceTime, editorialTimeForSource, editorialTransitionWeights } from '../selectors/editorialTiming';
import { mapProjectTime } from '../selectors/projectTime';
import { saveEditorialSequence } from './EditorialSequenceService';

export type RevealLocation = { atMs: number; shotId: string; occurrenceId: string; sourceTimeMs: number };
type Resolution = { status: 'located'; location: RevealLocation; basis: 'authored-source' | 'scheduled-audio' | 'scheduled-subtitle' } |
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
  const span = point.kind === 'mix-audio' || point.kind === 'sequence-subtitle' ? undefined : clock.spans.find(row => row.occurrence?.id === point.occurrenceId &&
    row.occurrence.shotId === point.shotId && !row.occurrence.exchange?.gap);
  if (point.kind !== 'mix-audio' && point.kind !== 'sequence-subtitle' && !span) return missing('原镜头引用已移除、换绑或为占位。');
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
  if (point.kind === 'dialogue') {
    const line = span!.shot.dialogues.find(row => row.id === point.dialogueId);
    if (!line || isNarratorDialogue(line) !== (point.channel === 'narration')) return missing('指定对白／旁白已缺失或类型改变。');
    const ids = line.voiceSplice?.clips.map(row => row.id) ?? (line.audioClipId ? [line.audioClipId] : []);
    const nativeIds = new Map(ids.filter(id => !span!.shot.dialogues.some(other => other.id !== line.id &&
      (other.audioClipId === id || other.voiceSplice?.clips.some(row => row.id === id)))).flatMap(id => { const clip = span!.shot.audioClips.find(row => row.id === id && row.role === 'dialogue');
      return clip ? [[occurrenceId(point.occurrenceId, [], id), clip.assetId] as const] : []; }));
    const atMs = audio?.clips.filter(clip => nativeIds.get(clip.mixSourceClipId ?? clip.id) === clip.assetId && clip.role === 'dialogue' &&
      view.assets.some(asset => asset.id === clip.assetId && asset.kind === 'audio'))
      .flatMap(clip => { const time = audibleStart(clip); return time === undefined ? [] : [time]; }).sort((a, b) => a - b)[0];
    const location = atMs === undefined ? undefined : revealPlayPosition(view, atMs);
    return location ? { status: 'located', location, basis: 'scheduled-audio' } : missing('指定录音没有可核对的作品音频调度。');
  }
  if (point.kind === 'subtitle' || point.kind === 'sequence-subtitle') {
    const sequence = editorialSequence(view)!;
    if (point.kind === 'subtitle' && (sequence.subtitleCues !== undefined || !span!.shot.dialogues.some(row => row.id === point.dialogueId)))
      return missing('原对白字幕已缺失或被独立作品字幕替代。');
    if (point.kind === 'sequence-subtitle' && sequence.subtitleCues === undefined) return missing('独立作品字幕已缺失。');
    const id = point.kind === 'subtitle' ? occurrenceId(point.occurrenceId, [], point.dialogueId) : point.cueId;
    const cue = editorialSubtitles(view, sequence.id).find(row => row.id === id);
    const location = cue && revealPlayPosition(view, cue.startMs);
    return location ? { status: 'located', location, basis: 'scheduled-subtitle' } : missing('所选字幕没有可核对的作品调度。');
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
  const source = project.genesisScriptSources?.find(row => row.id === clue.sourceClue?.sourceId);
  const authored = source?.adaptation?.clues.find(row => row.key === clue.sourceClue?.clueKey);
  const evidence = clue.evidence.map(row => {
    const at = row.at;
    const validSound = row.channel !== 'sound' || (at.kind === 'audio' ? clock.spans.find(span => span.occurrence?.id === at.occurrenceId && span.shot.id === at.shotId)?.shot.audioClips.find(clip => clip.id === at.clipId)?.role === 'sfx' :
      at.kind === 'mix-audio' && sequence.audioMix?.clips?.find(clip => clip.id === at.clipId)?.bus === 'effects');
    const resolution: Resolution = validSound ? resolve(at) : { status: 'unresolved', reason: '所选来源不是独立音效，请重新标记。' };
    const early = resolution.status === 'located' && !!target && resolution.location.atMs < target.atMs;
    const channel = row.at.kind === 'dialogue' ? row.at.channel : row.at.kind === 'subtitle' || row.at.kind === 'sequence-subtitle' ? 'subtitle' as const :
      row.channel ?? null;
    return { ...row, channel, resolution, disposition: row.disposition,
      finding: early ? row.disposition === 'intentional-early' ? 'intentional-early' as const : 'possible-spoiler' as const :
        resolution.status === 'unresolved' || !target ? 'unknown' as const : 'not-flagged' as const };
  });
  const reactions = clue.reactions.map(row => {
    const resolution = resolve(row.at);
    // Historical dependencies were not necessarily visible clues.
    const finding = !target || resolution.status !== 'located' || (!row.disposition && !row.disclosure) ? 'unknown' as const :
      resolution.location.atMs >= target.atMs ? 'not-flagged' as const :
      row.disposition === 'intentional-early' ? 'intentional-early' as const : 'possible-spoiler' as const;
    return { ...row, resolution, finding };
  });
  const earliest = [...evidence, ...reactions].flatMap(row => row.finding === 'possible-spoiler' && row.resolution.status === 'located'
    ? [{ id: row.id, note: row.note, basis: row.resolution.basis, ...row.resolution.location }] : [])
    .sort((a, b) => a.atMs - b.atMs)[0];
  const knowledge = clue.knowledge.map(row => {
    const resolution = resolve(row.at);
    const character = row.kind === 'character' ? project.characters.find(item => item.id === row.characterId) : undefined;
    const relation = row.kind === 'character' && character && target && resolution.status === 'located' &&
      !row.inference && ['saw', 'heard', 'confirmed', 'concealed'].includes(row.state)
      ? Math.sign(target.atMs - resolution.location.atMs) : undefined;
    return { ...row, resolution, characterName: character?.name, audienceOrder: relation === undefined ? undefined :
      relation === 0 ? 'simultaneous' : relation > 0 ? 'audience-later' : 'audience-earlier' };
  });
  const channels = (['picture', 'dialogue', 'narration', 'subtitle', 'sound'] as const).map(channel => {
    const marked = evidence.filter(row => row.channel === channel);
    const located = marked.filter(row => row.resolution.status === 'located');
    return { channel, status: !located.length ? 'unknown' as const : located.length === marked.length ? 'located' as const : 'partial' as const, evidence: marked };
  });
  return { clue, source: authored && source?.adaptation ? { sourceId: source.id, workId: source.adaptation.workId, title: source.adaptation.title, version: source.adaptation.version, clue: authored,
    excerpts: source.adaptation.excerpts.filter(row => source.adaptation!.claims.some(claim => authored.claimKeys.includes(claim.key) && claim.sourceKeys.includes(row.key))) } : null,
    channels, target, happens: resolve(clue.happens), evidence, earliest, knowledge, reactions,
    coverage: 'only-authored-evidence' as const };
}

/** Rehearsal-facing, deliberately narrower than the director's whole clue
 * inspector. Only explicitly authored knowledge for the exact chosen role and
 * occurrence at or before this playable point is exposed. Film ordering is
 * not evidence of story-time continuity across cuts, flashbacks or other works. */
export function inspectEditorialKnowledgeAt(project: Project, sequenceId: string, input: {
  clueId: string; characterId: string; occurrenceId: string; atMs: number;
}) {
  const { sequence, view, clock } = scope(project, sequenceId);
  const base = { projectId: project.id, sequenceId, clueId: input.clueId, characterId: input.characterId,
    occurrenceId: input.occurrenceId, atMs: input.atMs, basis: 'authored-occurrence-knowledge-only' as const };
  const unknown = (reason: 'POINT_UNAVAILABLE' | 'ROLE_UNAVAILABLE' | 'NO_VERIFIED_PRIOR_KNOWLEDGE' | 'AMBIGUOUS_AUTHOR_STATE') =>
    ({ ...base, status: 'unknown' as const, reason });
  const position = revealPlayPosition(view, input.atMs);
  const sample = position && mapProjectTime(view, input.atMs);
  const span = sample && clock.spans[sample.shotIndex ?? -1];
  if (!position || position.occurrenceId !== input.occurrenceId || !sample?.shot || sample.transition ||
      !span?.occurrence || span.reverse || span.occurrence.exchange?.gap) return unknown('POINT_UNAVAILABLE');
  // Exactly one real current occurrence of the selected role is required.
  const frame = evaluateShotAtTime(sample.shot, sample.shotLocalTimeMs, view);
  const roleLayers = new Set(sample.shot.layers.filter(row => row.source.kind === 'character' &&
    row.source.characterId === input.characterId && row.maskTargets === undefined).map(row => row.id));
  const actors = frame.layers.filter(row => roleLayers.has(row.id) && row.visible && row.opacity > 0 && !row.parentSpaceUnavailable);
  if (!project.characters.some(row => row.id === input.characterId) || actors.length !== 1) return unknown('ROLE_UNAVAILABLE');
  const clue = sequence.reveals?.find(row => row.id === input.clueId);
  if (!clue) return unknown('NO_VERIFIED_PRIOR_KNOWLEDGE');
  const audio = resolveEditorialAudioMix(view);
  const past = [];
  for (const row of clue.knowledge) {
    if (row.kind !== 'character' || row.characterId !== input.characterId || row.inference) continue;
    if ('occurrenceId' in row.at && row.at.occurrenceId !== input.occurrenceId) continue;
    const resolution = resolvePoint(view, clock, row.at, audio);
    // Unresolved markers for this role cannot support an inferred state (or
    // be placed before/after a valid marker by guessing).
    if (resolution.status !== 'located') return unknown('NO_VERIFIED_PRIOR_KNOWLEDGE');
    if (resolution.location.occurrenceId !== input.occurrenceId || resolution.location.atMs > input.atMs) continue;
    past.push({ state: row.state, location: resolution.location, evidenceBasis: resolution.basis });
  }
  const latest = past.sort((a, b) => b.location.atMs - a.location.atMs)[0];
  if (!latest) return unknown('NO_VERIFIED_PRIOR_KNOWLEDGE');
  if (past.some(row => row.location.atMs === latest.location.atMs && row.state !== latest.state))
    return unknown('AMBIGUOUS_AUTHOR_STATE');
  // Do not include clue text, author free-text notes, narrator/other actors,
  // later markers or the full report (even for an authored "unaware" state).
  return { ...base, status: 'recorded' as const, state: latest.state, actorLayerId: actors[0]!.id,
    evidence: { location: latest.location, basis: latest.evidenceBasis } };
}

export function saveEditorialReveal(project: Project, sequenceId: string, source: EditorialReveal) {
  const { sequence, view, clock } = scope(project, sequenceId);
  const clue = EditorialRevealSchema.parse(source);
  if (!revealPlayPosition(view, clue.audienceTargetMs)) throw new Error('观众揭晓点必须落在作品内。');
  const old = sequence.reveals?.find(row => row.id === clue.id);
  if (clue.sourceClue && !project.genesisScriptSources?.find(row => row.id === clue.sourceClue!.sourceId)?.adaptation?.clues.some(row => row.key === clue.sourceClue!.clueKey) &&
      JSON.stringify(old?.sourceClue) !== JSON.stringify(clue.sourceClue)) throw new Error('找不到指定原著线索。');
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

/**
 * Reuse only the scheduled order of two explicitly picked dedicated audio
 * reveal cues from another sequence in this project, never its timing/media.
 */
export function planEditorialRevealOrder(project: Project, sequenceId: string, raw: unknown) {
  const input = EditorialRevealOrderSelectionSchema.parse(raw);
  if (input.sourceSequenceId === sequenceId) throw new Error('请选择当前工程的另一条来源作品序列。');
  function dedicated(id: string, clueId: string) {
    const report = inspectEditorialReveal(project, id, clueId);
    const [evidence] = report.evidence;
    if (report.evidence.length !== 1 || !evidence || evidence.disposition !== 'review' || evidence.channel !== 'sound' ||
        evidence.at.kind !== 'mix-audio' || evidence.resolution.status !== 'located' ||
        evidence.resolution.location.atMs !== report.target?.atMs)
      throw new Error('仅支持有唯一明确作品音效依据且调度与计划一致的线索；不推断画面、对白或其他揭晓顺序。');
    const clip = editorialSequence(project, id)!.audioMix?.clips?.find(row => row.id === (evidence.at.kind === 'mix-audio' ? evidence.at.clipId : ''));
    if (!clip) throw new Error('独立音效已缺失。');
    // The existing native move checks shared evidence, fades, external tracks,
    // the source range and actual mix scheduling even at an unchanged time.
    moveEditorialRevealSound(project, id, clueId, clip.id, clip.startMs);
    return { clue: report.clue, clip, atMs: evidence.resolution.location.atMs };
  }
  const mapped = input.mappings.map(row => ({ source: dedicated(input.sourceSequenceId, row.sourceClueId),
    target: dedicated(sequenceId, row.targetClueId) })).sort((a, b) => a.source.atMs - b.source.atMs);
  const [first, second] = mapped;
  if (!first || !second || first.source.atMs === second.source.atMs || first.target.atMs === second.target.atMs ||
      first.source.clip.id === second.source.clip.id || first.target.clip.id === second.target.clip.id)
    throw new Error('两条线索必须有不同的独立音效及明确先后。');
  const slots = mapped.map(row => row.target.atMs).sort((a,b) => a-b);
  const rows = mapped.map((row, i) => ({ sourceClueId: row.source.clue.id, sourceName: row.source.clue.name, sourceTimeMs: row.source.atMs,
    targetClueId: row.target.clue.id, targetName: row.target.clue.name, clipId: row.target.clip.id,
    beforeMs: row.target.atMs, afterMs: slots[i]! }));
  const changed = rows.some(row => row.beforeMs !== row.afterMs);
  const targetMix = resolveEditorialAudioMix(editorialView(project, sequenceId))!;
  const chosenIds = new Set(rows.map(row => row.clipId));
  const untouched = (mix: typeof targetMix) => mix.clips.filter(clip => !chosenIds.has(clip.mixSourceClipId ?? clip.id))
    .sort((a,b) => a.id.localeCompare(b.id));
  let draft = project;
  if (changed) {
    for (const row of rows) draft = moveEditorialRevealSound(draft, sequenceId, row.targetClueId, row.clipId, row.afterMs).project;
    const actual = resolveEditorialAudioMix(editorialView(draft, sequenceId))!;
    if (stableReceiptJson(untouched(actual)) !== stableReceiptJson(untouched(targetMix)) ||
        stableReceiptJson(actual.mutedNativeClipIds) !== stableReceiptJson(targetMix.mutedNativeClipIds))
      throw new Error('换序会改变其他录音的正式混音，旧方案保留。');
    for (const row of rows) {
      const moved = actual.clips.find(clip => clip.id === row.clipId);
      if (!moved || actual.clips.some(clip => clip.id !== row.clipId && clip.bus === 'effects' &&
          clip.startMs < moved.endMs && moved.startMs < clip.endMs))
        throw new Error('换序后的独立音效会与其他音效重叠，旧方案保留。');
    }
  }
  const planDigest = bytesToHex(sha256(stableReceiptJson([project.id, sequenceId, input.sourceSequenceId, mapped, rows, targetMix])));
  return { project: draft, changed, rows, planDigest, coverage: 'dedicated-scheduled-sound-order-only' as const };
}

export function applyEditorialRevealOrder(project: Project, sequenceId: string, raw: unknown, expectedPlanDigest: string) {
  const plan = planEditorialRevealOrder(project, sequenceId, raw);
  if (plan.planDigest !== expectedPlanDigest) throw new Error('来源、目标或调度已变化，请重新核对揭晓顺序。');
  return plan;
}

/**
 * Occurrence-local visual gate. Only an explicit, dedicated native visibility
 * cue backed by an independently authored image can move without guessing
 * whether a character's pose, camera, effects or recording would be changed.
 */
export function moveEditorialRevealVisual(project: Project, sequenceId: string, clueId: string,
  evidenceId: string, audienceTargetMs: number, createId = () => crypto.randomUUID()) {
  const { sequence, view, clock } = scope(project, sequenceId);
  const clue = sequence.reveals?.find(row => row.id === clueId);
  const evidence = clue?.evidence.find(row => row.id === evidenceId && row.disposition === 'review');
  const point = evidence?.at;
  if (!clue || point?.kind !== 'driver' || point.driver.kind !== 'event' || point.driver.edge !== 'start')
    throw new Error('请选择明确标记为观众依据的独立显示事件。');
  const eventId = point.driver.id;
  const span = clock.spans.find(row => row.occurrence?.id === point.occurrenceId && row.shot.id === point.shotId);
  const picked = span?.occurrence;
  const at = revealPlayPosition(view, audienceTargetMs);
  const original = project.shots.find(row => row.id === point.shotId);
  if (!span || !picked || !original || !at || at.occurrenceId !== picked.id || span.rate !== 1 || span.reverse ||
      span.transitionMs || clock.spans[span.index + 1]?.transitionMs || picked.exchange || original.sharedSceneLink)
    throw new Error('只调整同一次正向普通出镜内的独立显示；过渡、裁出范围、共享布景或变速出镜保持原样。');
  assertShotEditable(project, original.id);
  const target = span.shot.timelineEvents.find(event => event.id === eventId && event.type === 'visibility' && event.visible);
  const layer = target && span.shot.layers.find(row => row.id === target.layerId);
  if (!target || !layer || layer.locked || original.layers.find(row => row.id === layer.id)?.locked || layer.visible || layer.opacity <= 0 ||
      layer.source.kind !== 'asset' || layer.id === span.shot.backgroundLayerId || !project.assets.some(asset =>
        asset.id === (layer.source.kind === 'asset' ? layer.source.assetId : undefined) && asset.kind === 'image') ||
      layer.maskTargets || layer.parentLayerId || layer.parentKeys?.length || layer.parentAttachment || layer.effectStack?.length || layer.adjustment || layer.particleEmitter || layer.compositionTiming ||
      span.shot.layers.some(row => row.id !== layer.id && (row.parentLayerId === layer.id ||
        row.parentKeys?.some(key => key.parentLayerId === layer.id) || row.maskTargets?.includes(layer.id))) ||
      span.shot.timelineEvents.some(row => row.layerId === layer.id && row.id !== target.id &&
        (row.type === 'visibility' || row.type === 'opacity')) ||
      span.shot.effectCues?.some(cue => cue.anchorLayerId === layer.id || cue.sourceLayerId === layer.id || cue.layerIds.includes(layer.id) ||
        cue.eventIds.includes(target.id) || cue.driver.kind === 'event' && cue.driver.id === target.id))
    throw new Error('依据必须是单独的、未锁定且无关联效果的隐藏图层显示事件；人物、遮罩、背景和联动保持原样。');
  const refers = (row: RevealPoint) => row.kind === 'driver' && row.occurrenceId === picked.id &&
    row.driver.kind === 'event' && row.driver.id === eventId;
  if (sequence.reveals?.some(row => refers(row.happens) || row.knowledge.some(item => refers(item.at)) ||
      row.reactions.some(item => refers(item.at)) || row.evidence.some(item =>
        (row.id !== clueId || item.id !== evidenceId) && refers(item.at))))
    throw new Error('该显示事件同时是其他事实、知情或反应的依据，不可只为观众移动。');
  const previous = resolvePoint(view, clock, point);
  if (previous.status !== 'located') throw new Error(previous.reason);
  const candidate = { ...span.shot, timelineEvents: span.shot.timelineEvents.map(row => row.id === eventId
    ? { ...target, startMs: at.sourceTimeMs, endMs: Math.max(at.sourceTimeMs, target.endMs) } : row) };
  const isVisible = (shot: typeof candidate, timeMs: number) => {
    const entry = evaluateShotAtTime(shot, timeMs, project).layers.find(row => row.id === layer.id);
    return !!entry?.visible && entry.opacity > 0 && !entry.parentSpaceUnavailable;
  };
  // This is where the native visibility gate opens, not an audience-pixel verification.
  const firstFrame = exportFrameIndexAtOrAfter(audienceTargetMs, project.fps);
  const frameMs = exportFrameTimeMs(firstFrame, project.fps);
  const first = revealPlayPosition(view, frameMs);
  if (first?.occurrenceId !== picked.id || !isVisible(span.shot, previous.location.sourceTimeMs) ||
      !isVisible(candidate, first.sourceTimeMs) || at.sourceTimeMs > span.sourceInMs && isVisible(candidate, at.sourceTimeMs - 1))
    throw new Error('未能验证所选原生出镜的首个显示开关画格；旧方案保留。');
  if (previous.location.sourceTimeMs === at.sourceTimeMs) {
    const moved = moveEditorialReveal(project, sequenceId, clueId, audienceTargetMs);
    return { ...moved, takeId: picked.takeId, firstGateFrameMs: frameMs, firstGateFrame: firstFrame };
  }
  const id = createId();
  const base = project.shotTakes?.find(set => set.shotId === original.id);
  const set = base ?? { shotId: original.id, activeId: createId(), takes: [] };
  const prior = set.takes.length ? set.takes : [{ id: set.activeId, name: '原版', overrides: [] }];
  const label = '观众显示 · ' + (span.index + 1);
  let name = label;
  for (let i = 2; prior.some(row => row.name === name); i++) name = label + ' ' + i;
  const withTake = { ...project, shotTakes: [...(project.shotTakes ?? []).filter(row => row.shotId !== original.id),
    { ...set, takes: [...prior, { id, name, overrides: shotTakeOverrides(original, candidate) }] }] };
  const next = saveEditorialSequence(withTake, { ...sequence, reveals: sequence.reveals!.map(row =>
    row.id === clueId ? { ...row, audienceTargetMs } : row), occurrences: sequence.occurrences.map(row =>
    row.id !== picked.id ? row : { ...row, takeId: id, selectionReason: row.selectionReasonTakeId ? undefined : row.selectionReason,
      selectionReasonTakeId: undefined, rehearsalDraft: undefined }) });
  const report = inspectEditorialReveal(next, sequenceId, clueId);
  const settled = report.evidence.find(row => row.id === evidenceId)?.resolution;
  if (settled?.status !== 'located' || settled.location.atMs !== audienceTargetMs)
    throw new Error('保存方案未能复现该显示时刻；旧方案保留。');
  return { project: next, takeId: id, firstGateFrameMs: frameMs, firstGateFrame: firstFrame, affected: report.reactions };
}
