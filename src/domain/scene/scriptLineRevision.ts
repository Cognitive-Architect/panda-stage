import { isAutomaticSpeechDisabled } from '../models/speechPerformance';
import { isNarratorDialogue, type Dialogue, type Project, type Shot } from '../models';
import { dialogueAnchorTargetTimes } from '../models/dialogueAnchor';
import { resolveEffectiveMouthCueEvent } from '../evaluate-shot-at-time';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';
import { resolveDialogueVoiceParts } from '../selectors/dialogue-voice';
import { DialogueService } from '../services/DialogueService';
import { buildDialogueSubtitleCues } from '../../shared/preview/dialogue-subtitle';

export interface ScriptLineRevisionInput {
  sourceId: string;
  shotId: string;
  dialogueId: string;
  text: string;
}

function speakerName(project: Project, line: Dialogue) {
  return isNarratorDialogue(line) ? '旁白' : project.characters.find(role => role.id === line.characterId)?.name ?? '未确认说话人';
}

function timeSpan(line: Pick<Dialogue, 'startMs' | 'endMs'>) {
  return { startMs: line.startMs, endMs: line.endMs };
}

/** Only persisted script ↔ native Dialogue links are eligible; never infer a link by equal words. */
export function listScriptLineRevisionTargets(project: Project, sourceId: string) {
  const source = project.genesisScriptSources?.find(row => row.id === sourceId);
  return source?.shots.flatMap(row => {
    const shot = project.shots.find(shot => shot.id === row.shotId);
    if (!shot) return [];
    return row.dialogues.flatMap(original => {
      const line = shot.dialogues.find(line => line.id === original.dialogueId);
      if (!line) return [];
      return [{ shotId: shot.id, shotName: shot.name, dialogueId: line.id, originalText: original.text,
        currentText: line.text, speakerName: speakerName(project, line), timing: timeSpan(line) }];
    });
  }) ?? [];
}

function adjacentDialogueGaps(shot: Shot, line: Dialogue) {
  if (line.endMs <= line.startMs) return null;
  const others = shot.dialogues.filter(row => row.id !== line.id && row.endMs > row.startMs);
  const earlier = others.filter(row => row.endMs <= line.startMs).sort((a, b) => b.endMs - a.endMs)[0];
  const later = others.filter(row => row.startMs >= line.endMs).sort((a, b) => a.startMs - b.startMs)[0];
  return { beforeMs: line.startMs - (earlier?.endMs ?? 0), afterMs: (later?.startMs ?? shot.durationMs) - line.endMs,
    overlappingDialogueIds: others.filter(row => row.endMs > line.startMs && row.startMs < line.endMs).map(row => row.id),
    beforeDialogueId: earlier?.id, afterDialogueId: later?.id };
}

/** Independent controls are not claimed as Dialogue-owned even when their
 * persisted state overlaps the actual speech on the same confirmed Layer. */
function independentMouthControls(shot: Shot, line: Dialogue, layerId: string | undefined,
  voices: readonly { startMs: number; endMs: number }[]) {
  const windows = [timeSpan(line), ...voices].filter(window => window.endMs > window.startMs);
  const intersects = (startMs: number, endMs: number) => windows.some(window => startMs < window.endMs && endMs > window.startMs);
  const independentManual = layerId ? shot.timelineEvents.flatMap(row => row.type === 'mouth-pose' && row.origin === 'manual' &&
    row.layerId === layerId && !row.dialogueId && intersects(row.startMs, row.endMs) ? [{ id: row.id, ...timeSpan(row) }] : []) : [];
  const independentCues = layerId ? windows.flatMap(window => {
    const points = [...new Set([window.startMs, ...shot.timelineEvents.flatMap(row => row.type === 'mouth-cue' &&
      row.layerId === layerId && row.startMs > window.startMs && row.startMs < window.endMs ? [row.startMs] : []), window.endMs])].sort((a, b) => a - b);
    return points.slice(0, -1).flatMap((startMs, index) => {
      const event = resolveEffectiveMouthCueEvent(shot, layerId, startMs);
      return event ? [{ id: event.id, state: event.state, authoredAtMs: event.startMs, startMs, endMs: points[index + 1]! }] : [];
    });
  }) : [];
  // The same native cue can intersect both the subtitle and bound audio:
  // union only overlapping intervals of that cue, never fill a silent gap.
  const merged: typeof independentCues = [];
  for (const row of independentCues.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)) {
    const prior = merged.at(-1);
    if (prior?.id === row.id && prior.endMs >= row.startMs) prior.endMs = Math.max(prior.endMs, row.endMs);
    else merged.push(row);
  }
  return { independentManual, independentCues: merged };
}

/** Plan a single explicitly selected source sentence against the live take. The
 * saved script baseline and current recording remain evidence, not write targets. */
export function planScriptLineRevision(project: Project, input: ScriptLineRevisionInput) {
  const { sourceId, shotId, dialogueId } = input;
  const source = project.genesisScriptSources?.find(row => row.id === sourceId);
  const sourceShot = source?.shots.find(row => row.shotId === shotId);
  const original = sourceShot?.dialogues.find(row => row.dialogueId === dialogueId);
  const shot = project.shots.find(row => row.id === shotId);
  const line = shot?.dialogues.find(row => row.id === dialogueId);
  if (!sourceShot || !original || !shot || !line) throw new Error('找不到对应的已导入剧本对白，请重新选择对象。');
  const text = input.text.trim();
  if (!text || text.length > 8_000) throw new Error('请输入不超过 8000 字的非空对白。');
  const layer = resolveDialogueSpeakerLayer(shot, line);
  const blockedReason = project.shotFinals?.some(row => row.shotId === shotId) ? '镜头已定稿，先解除定稿保护。'
    : shot.sharedSceneLink || project.shotSplitReceipts?.some(row => row.leftId === shotId || row.rightId === shotId)
      ? '共享布景或拆分编辑需先确认影响范围，保留当前对白。' : layer?.locked ? '说话图层已锁定。' : undefined;
  const anchors = (shot.dialogueAnchors ?? []).filter(row => row.dialogueId === dialogueId);
  const performances = sourceShot.performances.filter(row => row.dialogueId === dialogueId);
  const cues = (shot.effectCues ?? []).filter(row => row.dialogueIds?.includes(dialogueId) ||
    row.driver.kind === 'dialogue' && row.driver.id === dialogueId ||
    row.driver.kind === 'dialogue-anchor' && anchors.some(anchor => anchor.id === row.driver.id));
  const relatedIds = new Set([...performances.flatMap(row => row.events.map(event => event.id)),
    ...anchors.flatMap(row => row.target.kind === 'event' ? [row.target.eventId] : []), ...cues.flatMap(row => row.eventIds)]);
  const mouthPoses = shot.timelineEvents.flatMap(row => row.type === 'mouth-pose' && row.dialogueId === dialogueId ?
    [{ id: row.id, origin: row.origin, ...timeSpan(row) }] : []);
  const mouthMode = isNarratorDialogue(line) || isAutomaticSpeechDisabled(line) ? 'none' as const : layer ? 'review' as const : 'unresolved' as const;
  const voices = resolveDialogueVoiceParts(shot, line, id => project.assets.find(asset => asset.id === id));
  const recording = voices.map(({ clip, asset, startMs, endMs }) => ({ clipId: clip.id, assetId: asset.id, name: asset.name,
    startMs, endMs, sourceStartMs: clip.offsetMs, sourceEndMs: clip.offsetMs + endMs - startMs, muted: clip.muted || clip.volume === 0 }));
  const expectedVoiceParts = line.voiceSplice?.clips.length ?? (line.audioClipId ? 1 : 0);
  const preparedAsset = line.preparedAudio && project.assets.find(asset => asset.id === line.preparedAudio?.assetId);
  const recordingState = line.preparedAudio ? 'prepared' as const : expectedVoiceParts === 0 ? 'none' as const
    : expectedVoiceParts !== recording.length ? 'incomplete' as const : 'bound' as const;
  // Exact whole-line replacement is the native text-only operation; it does
  // not retime or run an unrelated audio/mouth/anchor reconciliation.
  const next = blockedReason ? project : new DialogueService().replaceText(project, { shotId, query: line.text }, text,
    { shotId, dialogueId, text: line.text, offset: 0 });
  const subtitleBefore = buildDialogueSubtitleCues([line])[0];
  const subtitleAfter = buildDialogueSubtitleCues([{ ...line, text }])[0];
  const impact = {
    sourceId, shotId, shotName: shot.name, dialogueId, speakerName: speakerName(project, line),
    speakerLayerId: layer?.id, originalText: original.text, currentText: line.text, nextText: text,
    manualTextChanged: original.text !== line.text, timing: timeSpan(line),
    subtitle: subtitleBefore && subtitleAfter ? { before: subtitleBefore.text, after: subtitleAfter.text,
      startMs: subtitleBefore.startMs, endMs: subtitleBefore.endMs } : null,
    recording, recordingState, preparedRecordingName: preparedAsset?.name,
    mouth: { mode: mouthMode, generated: mouthPoses.filter(row => row.origin === 'generated'), manual: mouthPoses.filter(row => row.origin === 'manual'),
      ...independentMouthControls(shot, line, layer?.id, voices) },
    pauses: adjacentDialogueGaps(shot, line),
    relatedEvents: shot.timelineEvents.filter(row => relatedIds.has(row.id)).map(row => ({ id: row.id, type: row.type,
      layerName: shot.layers.find(layer => layer.id === row.layerId)?.name, ...timeSpan(row) })),
    missingRelatedEventCount: [...relatedIds].filter(id => !shot.timelineEvents.some(row => row.id === id)).length,
    relatedAnchors: anchors.map(row => ({ id: row.id, kind: row.target.kind, times: dialogueAnchorTargetTimes(shot, row) })),
    relatedCues: cues.map(row => ({ id: row.id, name: row.name })),
    incompletePerformanceLink: performances.some(row => row.incompleteAnchors),
    blockedReason, canApply: !blockedReason && next !== project,
  };
  return { baseProject: project, project: next, impact };
}

export type ScriptLineRevisionPlan = ReturnType<typeof planScriptLineRevision>;

export function applyScriptLineRevision(project: Project, plan: ScriptLineRevisionPlan): Project {
  if (project !== plan.baseProject) throw new Error('工程已变化，请重新预览改稿影响。');
  if (plan.impact.blockedReason) throw new Error(plan.impact.blockedReason);
  return plan.project;
}
