import { assertShotEditable } from '../models/shotFinal';
import { ProjectSchema, type Project } from '../models/project';
import { ShotSchema, type Shot } from '../models/shot';
import { ShotTakeSetSchema, type ShotTakeSet } from '../models/shotTake';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { readShotTake, shotTakeOverrides } from './RehearsalChanges';

export type ShotTakeComposeChannel = 'pauses' | 'voice' | 'expressions' | 'audio' | 'motion';

export interface ShotTakeComposeSelection {
  pauses?: string;
  voice?: string;
  expressions?: string;
  audio?: string;
  motion?: string;
}

export interface ShotTakeComposeInput {
  shotId: string;
  baseTakeId?: string;
  selections: ShotTakeComposeSelection;
  lockedDialogueIds?: readonly string[];
  fallbackConflictingChannels?: boolean;
  saveAsTakeName?: string;
}

export interface OccurrenceTakeComposeInput {
  sequenceId: string;
  occurrenceId: string;
  selections: ShotTakeComposeSelection;
  lockedDialogueIds?: readonly string[];
  fallbackConflictingChannels?: boolean;
  saveAsTakeName?: string;
}

export interface ShotTakeComposeConflict {
  channel: ShotTakeComposeChannel;
  dialogueId?: string;
  dialogueText?: string;
  eventId?: string;
  startMs: number;
  endMs: number;
  reason: string;
}

export interface ShotTakeChannelSource {
  takeId: string;
  takeName: string;
  fellBackToBase: boolean;
}

export interface ShotTakeComposePlan {
  shotId: string;
  baseTakeId: string;
  canApply: boolean;
  conflicts: ShotTakeComposeConflict[];
  sources: Record<ShotTakeComposeChannel, ShotTakeChannelSource>;
  candidateProject: Project | null;
}

const isExpressionEvent = (event: Shot['timelineEvents'][number]) =>
  event.type === 'expression';

function splitShotAudioClips(shot: Shot) {
  const boundIds = new Set(shot.dialogues.map(d => d.audioClipId).filter((id): id is string => Boolean(id)));
  const dialogueClips = shot.audioClips.filter(c => c.role === 'dialogue' || boundIds.has(c.id));
  const nonDialogueClips = shot.audioClips.filter(c => c.role !== 'dialogue' && !boundIds.has(c.id));
  return { boundIds, dialogueClips, nonDialogueClips };
}

function resolveTakeShot(shot: Shot, set: ShotTakeSet, takeId: string) {
  const take = set.takes.find(row => row.id === takeId);
  if (!take) throw new Error(`找不到指定创作方案（${takeId}）。`);
  const resolved = take.id === set.activeId ? shot : ShotSchema.parse(readShotTake(shot, take.overrides));
  return { take, shot: resolved };
}

function rebaseTakeSet(set: ShotTakeSet, before: Shot, next: Shot, activeId: string, extraTake?: { id: string; name: string }) {
  const takes = set.takes.map(take => ({
    ...take,
    overrides: take.id === activeId ? [] : shotTakeOverrides(next, readShotTake(before, take.overrides)),
  }));
  if (extraTake) {
    takes.push({ id: extraTake.id, name: extraTake.name, overrides: [] });
  }
  return ShotTakeSetSchema.parse({ ...set, activeId, takes });
}

/** Compose pauses, expressions, and non-dialogue audio from distinct takes of the same shot.
 * Read-only planning: never mutates the live project or existing takes. */
export function planShotTakeComposition(project: Project, input: ShotTakeComposeInput): ShotTakeComposePlan {
  assertShotEditable(project, input.shotId);
  const shot = project.shots.find(row => row.id === input.shotId);
  if (!shot) throw new Error('找不到目标镜头。');
  if (shot.sharedSceneLink) throw new Error('请先将共享场景转为独立镜头后再合版。');
  const set = project.shotTakes?.find(row => row.shotId === input.shotId);
  if (!set || set.takes.length === 0) throw new Error('当前镜头尚未建立可比较的创作方案。');

  const baseTakeId = input.baseTakeId ?? set.activeId;
  const baseResolved = resolveTakeShot(shot, set, baseTakeId);
  const baseShot = baseResolved.shot;

  const requested: Record<ShotTakeComposeChannel, string> = {
    pauses: input.selections.pauses ?? baseTakeId,
    voice: input.selections.voice ?? baseTakeId,
    expressions: input.selections.expressions ?? baseTakeId,
    audio: input.selections.audio ?? baseTakeId,
    motion: input.selections.motion ?? baseTakeId,
  };

  const resolvedMap = {
    pauses: resolveTakeShot(shot, set, requested.pauses),
    voice: resolveTakeShot(shot, set, requested.voice),
    expressions: resolveTakeShot(shot, set, requested.expressions),
    audio: resolveTakeShot(shot, set, requested.audio),
    motion: resolveTakeShot(shot, set, requested.motion),
  };

  for (const channel of ['pauses', 'voice', 'expressions', 'audio', 'motion'] as const) {
    if (resolvedMap[channel].shot.durationMs !== baseShot.durationMs) {
      throw new Error(`方案“${resolvedMap[channel].take.name}”镜长与基准不一致，仅支持等长镜头跨版合成。`);
    }
  }

  const conflicts: ShotTakeComposeConflict[] = [];
  const lockedDialogues = new Set(input.lockedDialogueIds ?? []);
  const fallback = Boolean(input.fallbackConflictingChannels);

  const effectiveSource = (channel: ShotTakeComposeChannel): ShotTakeChannelSource => ({
    takeId: resolvedMap[channel].take.id,
    takeName: resolvedMap[channel].take.name,
    fellBackToBase: false,
  });
  const sources: Record<ShotTakeComposeChannel, ShotTakeChannelSource> = {
    pauses: effectiveSource('pauses'),
    voice: effectiveSource('voice'),
    expressions: effectiveSource('expressions'),
    audio: effectiveSource('audio'),
    motion: effectiveSource('motion'),
  };

  // 1. Pauses / Voice channel (voice transfers replaced recordings + timings; pauses transfers timing only)
  const baseAudio = splitShotAudioClips(baseShot);
  let nextDialogues = baseShot.dialogues;
  let nextDialogueClips = baseAudio.dialogueClips;

  if (requested.voice !== baseTakeId) {
    const voiceShot = resolvedMap.voice.shot;
    const voiceConflicts: ShotTakeComposeConflict[] = [];
    for (const baseLine of baseShot.dialogues) {
      const candidateLine = voiceShot.dialogues.find(row => row.id === baseLine.id);
      const baseClip = baseShot.audioClips.find(c => c.id === baseLine.audioClipId);
      const candClip = voiceShot.audioClips.find(c => c.id === candidateLine?.audioClipId);
      const changed = stableReceiptJson(candidateLine) !== stableReceiptJson(baseLine) ||
        stableReceiptJson(candClip) !== stableReceiptJson(baseClip);
      if (!changed) continue;
      const speakerLayer = resolveDialogueSpeakerLayer(baseShot, baseLine);
      if (lockedDialogues.has(baseLine.id) || speakerLayer?.locked) {
        voiceConflicts.push({
          channel: 'voice',
          dialogueId: baseLine.id,
          dialogueText: baseLine.text,
          startMs: baseLine.startMs,
          endMs: baseLine.endMs,
          reason: `对白“${baseLine.text}”已锁定，不能采用方案“${resolvedMap.voice.take.name}”的换录。`,
        });
      }
    }
    conflicts.push(...voiceConflicts);
    if (voiceConflicts.length === 0) {
      nextDialogues = voiceShot.dialogues;
      nextDialogueClips = splitShotAudioClips(voiceShot).dialogueClips;
    } else if (fallback) {
      sources.voice = { takeId: baseResolved.take.id, takeName: baseResolved.take.name, fellBackToBase: true };
    }
  }
  if (input.selections.pauses === undefined) {
    // With no separate timing choice the selected recording supplies both clocks.
    sources.pauses = { ...sources.voice };
  } else if (requested.pauses !== sources.voice.takeId) {
    const pausesShot = resolvedMap.pauses.shot;
    const pauseConflicts: ShotTakeComposeConflict[] = [];
    for (const baseLine of baseShot.dialogues) {
      const candidateLine = pausesShot.dialogues.find(row => row.id === baseLine.id);
      const selected = nextDialogues.find(row => row.id === baseLine.id);
      const recording = nextDialogueClips.find(c => c.id === selected?.audioClipId);
      const timing = pausesShot.audioClips.find(c => c.id === candidateLine?.audioClipId);
      if (!candidateLine || !selected || (recording && (!timing ||
          recording.endMs - recording.startMs !== timing.endMs - timing.startMs))) {
        pauseConflicts.push({ channel: 'pauses', dialogueId: baseLine.id, startMs: baseLine.startMs,
          endMs: baseLine.endMs, reason: '对白或录音长度与所选停顿不匹配，请保留原时点。' });
        continue;
      }
      const timingChanged = recording?.startMs !== timing?.startMs || recording?.endMs !== timing?.endMs ||
        candidateLine.startMs !== baseLine.startMs ||
        candidateLine.endMs !== baseLine.endMs ||
        stableReceiptJson(candidateLine.subtitleWindow) !== stableReceiptJson(baseLine.subtitleWindow);
      if (!timingChanged) continue;
      const speakerLayer = resolveDialogueSpeakerLayer(baseShot, baseLine);
      if (lockedDialogues.has(baseLine.id) || speakerLayer?.locked) {
        pauseConflicts.push({
          channel: 'pauses',
          dialogueId: baseLine.id,
          dialogueText: baseLine.text,
          startMs: baseLine.startMs,
          endMs: baseLine.endMs,
          reason: `对白“${baseLine.text}”已锁定，不能采用方案“${resolvedMap.pauses.take.name}”的停顿时点。`,
        });
      }
    }
    conflicts.push(...pauseConflicts);
    if (pauseConflicts.length === 0) {
      nextDialogues = nextDialogues.map(baseLine => {
        const candidateLine = pausesShot.dialogues.find(row => row.id === baseLine.id);
        if (!candidateLine) return baseLine;
        const nextLine = { ...baseLine, startMs: candidateLine.startMs, endMs: candidateLine.endMs };
        if (candidateLine.subtitleWindow) nextLine.subtitleWindow = candidateLine.subtitleWindow;
        else delete nextLine.subtitleWindow;
        return nextLine;
      });
      nextDialogueClips = nextDialogueClips.map(baseClip => {
        const line = nextDialogues.find(row => row.audioClipId === baseClip.id);
        const timing = pausesShot.dialogues.find(row => row.id === line?.id);
        const candidateClip = pausesShot.audioClips.find(row => row.id === timing?.audioClipId);
        return candidateClip ? { ...baseClip, startMs: candidateClip.startMs, endMs: candidateClip.endMs } : baseClip;
      });
    } else if (fallback) {
      sources.pauses = { ...sources.voice, fellBackToBase: true };
    }
  }

  // 2. Expressions channel (expression events)
  let nextTimelineEvents = baseShot.timelineEvents;
  if (requested.expressions !== baseTakeId) {
    const exprShot = resolvedMap.expressions.shot;
    const exprConflicts: ShotTakeComposeConflict[] = [];
    const baseExprs = baseShot.timelineEvents.filter(isExpressionEvent);
    const candExprs = exprShot.timelineEvents.filter(isExpressionEvent);
    const seenEventIds = new Set<string>();
    for (const ev of [...baseExprs, ...candExprs]) {
      if (seenEventIds.has(ev.id)) continue;
      seenEventIds.add(ev.id);
      const inBase = baseExprs.find(row => row.id === ev.id);
      const inCand = candExprs.find(row => row.id === ev.id);
      const layer = baseShot.layers.find(l => l.locked && (l.id === inBase?.layerId || l.id === inCand?.layerId));
      if (!layer) continue;
      if (stableReceiptJson(inBase) !== stableReceiptJson(inCand)) {
        exprConflicts.push({
          channel: 'expressions',
          eventId: ev.id,
          startMs: ev.startMs,
          endMs: ev.endMs,
          reason: `图层“${layer.name}”已锁定，不能替换其表情事件。`,
        });
      }
    }
    conflicts.push(...exprConflicts);
    if (exprConflicts.length === 0) {
      nextTimelineEvents = [
        ...baseShot.timelineEvents.filter(event => !isExpressionEvent(event)),
        ...candExprs,
      ];
    } else if (fallback) {
      sources.expressions = { takeId: baseResolved.take.id, takeName: baseResolved.take.name, fellBackToBase: true };
    }
  }

  // 3. Non-dialogue audio channel (sfx / bgm), respecting effectCues.lockedAudioClipIds
  let nextNonDialogueClips = baseAudio.nonDialogueClips;
  if (requested.audio !== baseTakeId) {
    const audioShotNonDialogue = splitShotAudioClips(resolvedMap.audio.shot).nonDialogueClips;
    const lockedCueClipIds = new Set((baseShot.effectCues ?? []).flatMap(cue => cue.lockedAudioClipIds ?? []));
    const audioConflicts: ShotTakeComposeConflict[] = [];
    for (const clipId of lockedCueClipIds) {
      const baseClip = baseAudio.nonDialogueClips.find(c => c.id === clipId);
      const candClip = audioShotNonDialogue.find(c => c.id === clipId);
      if (baseClip && stableReceiptJson(baseClip) !== stableReceiptJson(candClip)) {
        audioConflicts.push({
          channel: 'audio',
          startMs: baseClip.startMs,
          endMs: baseClip.endMs,
          reason: `音效“${baseClip.name}”已锁定，不能替换其时点。`,
        });
      }
    }
    conflicts.push(...audioConflicts);
    if (audioConflicts.length === 0) {
      nextNonDialogueClips = audioShotNonDialogue;
    } else if (fallback) {
      sources.audio = { takeId: baseResolved.take.id, takeName: baseResolved.take.name, fellBackToBase: true };
    }
  }

  // 4. Motion channel (layer shotMotion tracks on unlocked layers)
  let nextLayers = baseShot.layers;
  if (requested.motion !== baseTakeId) {
    const motionShot = resolvedMap.motion.shot;
    const motionConflicts: ShotTakeComposeConflict[] = [];
    for (const baseLayer of baseShot.layers) {
      const candLayer = motionShot.layers.find(l => l.id === baseLayer.id);
      if (candLayer && baseLayer.locked && stableReceiptJson(baseLayer.shotMotion) !== stableReceiptJson(candLayer.shotMotion)) {
        motionConflicts.push({
          channel: 'motion',
          startMs: 0,
          endMs: baseShot.durationMs,
          reason: `图层“${baseLayer.name}”已锁定，不能替换其动作关键帧。`,
        });
      }
    }
    conflicts.push(...motionConflicts);
    if (motionConflicts.length === 0) {
      nextLayers = baseShot.layers.map(baseLayer => {
        const candLayer = motionShot.layers.find(l => l.id === baseLayer.id);
        return candLayer ? { ...baseLayer, shotMotion: candLayer.shotMotion } : baseLayer;
      });
    } else if (fallback) {
      sources.motion = { takeId: baseResolved.take.id, takeName: baseResolved.take.name, fellBackToBase: true };
    }
  }

  const hasBlockingConflict = conflicts.length > 0 && !fallback;
  if (hasBlockingConflict) {
    return { shotId: input.shotId, baseTakeId, canApply: false, conflicts, sources, candidateProject: null };
  }

  const composedShot = ShotSchema.parse({
    ...baseShot,
    layers: nextLayers,
    dialogues: nextDialogues,
    timelineEvents: nextTimelineEvents,
    audioClips: [...nextDialogueClips, ...nextNonDialogueClips],
  });

  const candidateProject = ProjectSchema.parse({
    ...project,
    shots: project.shots.map(row => row.id === input.shotId ? composedShot : row),
    shotTakes: project.shotTakes?.map(row => row.shotId === input.shotId
      ? rebaseTakeSet(row, shot, composedShot, row.activeId)
      : row),
  });

  return { shotId: input.shotId, baseTakeId, canApply: true, conflicts, sources, candidateProject };
}

/** Adopt a composed take as a new independent named ShotTake so all original takes stay intact
 * and a single undo reverts only this composition. */
export function applyShotTakeComposition(
  project: Project,
  input: ShotTakeComposeInput,
  createId: () => string = () => crypto.randomUUID(),
): { project: Project; takeId: string; plan: ShotTakeComposePlan } {
  const plan = planShotTakeComposition(project, input);
  if (!plan.canApply || !plan.candidateProject) {
    throw new Error(plan.conflicts[0]?.reason ?? '当前合版存在冲突，未写入。');
  }
  const shot = project.shots.find(row => row.id === input.shotId)!;
  const set = project.shotTakes!.find(row => row.shotId === input.shotId)!;
  const composedShot = plan.candidateProject.shots.find(row => row.id === input.shotId)!;
  const takeName = (input.saveAsTakeName?.trim() || '合版方案');
  if (set.takes.some(row => row.name === takeName)) {
    throw new Error(`已有同名方案“${takeName}”，请换一个名称。`);
  }
  const newTakeId = createId();
  const nextSet = rebaseTakeSet(set, shot, composedShot, newTakeId, { id: newTakeId, name: takeName });
  const nextProject = ProjectSchema.parse({
    ...project,
    shots: project.shots.map(row => row.id === input.shotId ? composedShot : row),
    shotTakes: project.shotTakes!.map(row => row.shotId === input.shotId ? nextSet : row),
  });
  return { project: nextProject, takeId: newTakeId, plan };
}

/** Scope a cross-take composition strictly to ONE editorial occurrence without mutating
 * the source shot's active take or any other occurrence sharing the same source shot. */
export function planOccurrenceTakeComposition(
  project: Project,
  input: OccurrenceTakeComposeInput,
  createId: () => string = () => crypto.randomUUID(),
): {
  sequenceId: string;
  occurrenceId: string;
  shotId: string;
  takeId: string | null;
  plan: ShotTakeComposePlan;
  candidateProject: Project | null;
} {
  const sequence = project.editorialSequences?.find(row => row.id === input.sequenceId);
  const occurrence = sequence?.occurrences.find(row => row.id === input.occurrenceId);
  if (!sequence || !occurrence) throw new Error('找不到目标作品出场。');
  const set = project.shotTakes?.find(row => row.shotId === occurrence.shotId);
  if (!set) throw new Error('目标出场所在镜头尚未建立可比较的创作方案。');
  const baseTakeId = occurrence.takeId ?? set.activeId;
  const plan = planShotTakeComposition(project, {
    shotId: occurrence.shotId,
    baseTakeId,
    selections: input.selections,
    lockedDialogueIds: input.lockedDialogueIds,
    fallbackConflictingChannels: input.fallbackConflictingChannels,
  });
  if (!plan.canApply || !plan.candidateProject) {
    return { sequenceId: sequence.id, occurrenceId: occurrence.id, shotId: occurrence.shotId, takeId: null, plan, candidateProject: null };
  }
  const liveShot = project.shots.find(row => row.id === occurrence.shotId)!;
  const composedShot = plan.candidateProject.shots.find(row => row.id === occurrence.shotId)!;
  const takeName = (input.saveAsTakeName?.trim() || `${occurrence.id.slice(0, 6)}合版`);
  const newTakeId = createId();
  // Keep liveShot, set.activeId, and all sibling occurrences untouched; bind newTakeId ONLY to occurrenceId.
  const newTake = { id: newTakeId, name: takeName, overrides: shotTakeOverrides(liveShot, composedShot) };
  const nextSet = ShotTakeSetSchema.parse({ ...set, takes: [...set.takes, newTake] });
  const nextSequences = project.editorialSequences!.map(seq => seq.id !== sequence.id ? seq : {
    ...seq,
    occurrences: seq.occurrences.map(occ => occ.id === occurrence.id ? { ...occ, takeId: newTakeId } : occ),
  });
  const candidateProject = ProjectSchema.parse({
    ...project,
    shotTakes: project.shotTakes!.map(row => row.shotId === occurrence.shotId ? nextSet : row),
    editorialSequences: nextSequences,
  });
  return { sequenceId: sequence.id, occurrenceId: occurrence.id, shotId: occurrence.shotId, takeId: newTakeId, plan, candidateProject };
}

export function applyOccurrenceTakeComposition(
  project: Project,
  input: OccurrenceTakeComposeInput,
  createId: () => string = () => crypto.randomUUID(),
): { project: Project; takeId: string; plan: ShotTakeComposePlan } {
  const sequence = project.editorialSequences?.find(row => row.id === input.sequenceId);
  const occurrence = sequence?.occurrences.find(row => row.id === input.occurrenceId);
  const set = occurrence ? project.shotTakes?.find(row => row.shotId === occurrence.shotId) : undefined;
  const takeName = (input.saveAsTakeName?.trim() || (occurrence ? `${occurrence.id.slice(0, 6)}合版` : '合版'));
  if (set?.takes.some(row => row.name === takeName)) {
    throw new Error(`已有同名方案“${takeName}”，请换一个名称。`);
  }
  const planned = planOccurrenceTakeComposition(project, input, createId);
  if (!planned.plan.canApply || !planned.candidateProject || !planned.takeId) {
    throw new Error(planned.plan.conflicts[0]?.reason ?? '当前出场合版存在冲突，未写入。');
  }
  return { project: planned.candidateProject, takeId: planned.takeId, plan: planned.plan };
}
