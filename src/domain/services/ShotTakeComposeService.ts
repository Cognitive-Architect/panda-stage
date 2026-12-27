import { OccurrenceKeyReworkInputSchema, OccurrenceSingleKeyReworkInputSchema, type OccurrenceSingleKeyReworkInput, type OccurrenceSelectionReworkInput, type OccurrenceKeyReworkInput } from '../models/occurrenceKeyRework';
export type { OccurrenceKeyReworkInput } from '../models/occurrenceKeyRework';
import { verifyVisibleHandMark } from './ReviewMarkService';
import { inspectGripSlip, inspectGripSlipVersions, resolveGripSlipVersions } from './GripSlipCheckService';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs, frameIndexForTimeMs, frameTimeMs, isValidFrameTime } from '../timeline/frame-grid';
import { evaluateAnimationTrackAtTime } from '../evaluate-animation-core';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { assertShotEditable } from '../models/shotFinal';
import { ProjectSchema, type Project } from '../models/project';
import { ShotSchema, type Shot } from '../models/shot';
import { ShotTakeSetSchema, type ShotTakeSet } from '../models/shotTake';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';
import { editingFrameForSource, resolveOccurrenceExclusiveBounds } from './EditorialCueRetimeService';
import { editorialView } from '../selectors/editorialClock';
import { mapProjectTime } from '../selectors/projectTime';
import { editAnimationPropertyKey } from './AnimationPropertyCurveService';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { applyRehearsalChanges, rehearsalChanges, readShotTake, shotTakeOverrides, type RehearsalChange } from './RehearsalChanges';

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

/** R11: the ordinary root horizontal key owns only its neighboring segments.
 * Retain every other current field; allow independent Y and distant X keys
 * only on ordinary unbaked root tracks with unchanged anchor bindings. Grip
 * proof still demands the original exact layer because it certifies geometry. */
function sameOrdinaryReworkBasis(original: Shot['layers'][number] | undefined, current: Shot['layers'][number],
  keyTimeMs: number, gripProof: boolean) {
  if (!original) return false;
  if (stableReceiptJson(original) === stableReceiptJson(current)) return true;
  if (gripProof || !original.shotMotion || !current.shotMotion) return false;
  const split = ({ shotMotion, ...layer }: Shot['layers'][number]) => ({ layer,
    basis: { ...shotMotion, tracks: undefined },
    tracks: shotMotion?.tracks ?? [] });
  const old = split(original), live = split(current);
  if (stableReceiptJson([old.layer, old.basis]) !== stableReceiptJson([live.layer, live.basis]) ||
    original.shotMotion.graphicBasis || original.shotMotion.adaptiveBasis || original.shotMotion.nodeBases) return false;
  const isIndependent = (track: typeof old.tracks[number]) => track.target.kind === 'layer' &&
    track.target.layerId === current.id && !track.localControllerBakeId &&
    (track.property === 'transform.offsetX' || track.property === 'transform.offsetY');
  // Other tracks are still exact dependencies; no arbitrary target additions.
  if (stableReceiptJson(old.tracks.filter(track => !isIndependent(track))) !==
      stableReceiptJson(live.tracks.filter(track => !isIndependent(track)))) return false;
  const select = (tracks: typeof old.tracks) => tracks.filter(isIndependent);
  const oldTracks = select(old.tracks), liveTracks = select(live.tracks);
  if (stableReceiptJson(oldTracks.map(({ target, property }) => ({ target, property }))) !==
      stableReceiptJson(liveTracks.map(({ target, property }) => ({ target, property })))) return false;
  const anchors = (tracks: typeof old.tracks) => tracks.map(track => track.keys.filter(key => !!key.dialogueAnchorId));
  if (stableReceiptJson(anchors(oldTracks)) !== stableReceiptJson(anchors(liveTracks))) return false;
  function neighborhood(tracks: typeof old.tracks) {
    const keys = tracks.find(track => track.property === 'transform.offsetX')?.keys;
    const i = keys?.findIndex(key => key.timeMs === keyTimeMs) ?? -1;
    return keys && i > 0 && i < keys.length - 1 ? keys.slice(i - 1, i + 2) : undefined;
  }
  const originalKeys = neighborhood(oldTracks);
  return !!originalKeys && stableReceiptJson(originalKeys) === stableReceiptJson(neighborhood(liveTracks));
}

function layerMarkerSoundBasis(project: Project, shot: Shot, layerId: string, forbidAll: boolean) {
  return (shot.effectCues ?? [])
    .filter(cue => cue.layerIds.includes(layerId) || cue.sourceLayerId === layerId || cue.anchorLayerId === layerId)
    .map(cue => {
      const marker = shot.timelineMarkers?.find(row => row.id === cue.driver.id);
      if (forbidAll || cue.driver.kind !== 'marker' || !marker || marker.footContact ||
          !cue.audioClipIds.length || cue.parentKeys?.length || cue.eventIds.length)
        throw Error(`「${cue.name}」涉及动作依赖，仅支持标记驱动的音效。`);
      const audio = cue.audioClipIds.map(id => {
        const clip = shot.audioClips.find(row => row.id === id);
        const asset = project.assets.find(row => row.id === clip?.assetId);
        if (!clip || asset?.kind !== 'audio') throw Error(`「${cue.name}」缺少音效片段或素材。`);
        return { clip, asset };
      });
      return { cue, marker, audio };
    });
}

/** Source-local half-open permission, interpreted using the pinned output occurrence clock.
 * Read-only, explicitly authorized adjustment of an existing ordinary
 * horizontal motion key in one occurrence. The frozen project is the
 * proposal's original basis, never substituted with a current scalar value.
 * Adoption/version ownership belongs to the existing editor transaction. */
function planOccurrenceSingleKeyRework(frozen: Project, current: Project, raw: OccurrenceSingleKeyReworkInput,
  createId = () => crypto.randomUUID()) {
  const conflict = (reason: string) => ({ status: 'conflict' as const, reason,
    occurrenceId: raw.occurrenceId, layerId: raw.layerId, property: raw.property,
    startMs: raw.startMs, endMs: raw.endMs });
  try {
    const input = OccurrenceSingleKeyReworkInputSchema.parse(raw);
    if (frozen.id !== input.projectId || current.id !== input.projectId || input.property !== 'transform.offsetX' ||
      ![input.keyTimeMs, input.startMs, input.endMs, input.value].every(Number.isFinite) ||
      input.startMs >= input.endMs) return conflict('缺少明确的出场、对象、属性或时间授权。');
    const resolve = (project: Project) => {
      const { span, picked, existing: take, sourceMin, sourceMax } =
        resolveOccurrenceExclusiveBounds(project, input.sequenceId, input.occurrenceId);
      if (span.shot.id !== input.shotId || input.startMs < sourceMin || input.endMs > sourceMax)
        throw Error('出场授权跨越共享转场区间。');
      if (picked.cueRetimeSelection || picked.intentionalAirborne?.length || picked.intentionalMisses?.length)
        throw Error('已存在作者选版、保护或返工收据；须先明确授权处置原收据。');
      return { span, take, occurrence: picked, clock: [span.startMs, span.endMs, span.sourceInMs, span.sourceOutMs, span.rate,
        picked.takeId ?? take?.activeId, picked.transitionIn] };
    };
    const old = resolve(frozen), live = resolve(current);
    assertShotEditable(current, input.shotId);
    if (stableReceiptJson(old.clock) !== stableReceiptJson(live.clock) ||
      stableReceiptJson(old.occurrence) !== stableReceiptJson(live.occurrence) ||
      input.startMs < live.span.sourceInMs || input.endMs > live.span.sourceOutMs) return conflict('出场或剪辑时钟已变化。');
    const getLayer = (shot: Shot) => shot.layers.find(layer => layer.id === input.layerId);
    const originalLayer = getLayer(old.span.shot), layer = getLayer(live.span.shot);
    // A marker clocks its sound independently of a root X value. Compare the
    // resolved take, including the actual recording and its per-take offset.
    if (stableReceiptJson(layerMarkerSoundBasis(frozen, old.span.shot, input.layerId, Boolean(input.gripProof))) !==
        stableReceiptJson(layerMarkerSoundBasis(current, live.span.shot, input.layerId, Boolean(input.gripProof))))
      return conflict(`「${layer?.name}」的联动标记、音效绑定或录音已变化。`);
    if (!layer || layer.locked || layer.source.kind !== 'asset' || layer.parentLayerId || layer.parentKeys?.length ||
      layer.animationTimeLink || layer.maskTargets !== undefined || layer.pinWarp || layer.particleEmitter ||
      layer.parentSpaceOffset || layer.parentAttachment || layer.proceduralMotion || layer.effectStack?.length || layer.visualEffects ||
      layer.contactMarks || layer.contactPasses?.length || layer.doorGrip || layer.endEffectorLocks || layer.controllerTracks?.length ||
      [old.span.shot, live.span.shot].some(shot => shot.recurringRules?.length ||
        shot.timelineEvents.some(event => event.layerId === layer.id) || shot.layers.some(row =>
        row.parentLayerId === layer.id || row.parentKeys?.some(key => key.parentLayerId === layer.id) ||
        row.maskTargets?.includes(layer.id) || row.particleEmitter?.anchor?.layerId === layer.id ||
        row.animationTimeLink?.sourceLayerId === layer.id ||
        row.contactPasses?.some(pass => pass.handoffLink?.rightPropId === layer.id || pass.handoffSource?.propId === layer.id)))) return conflict('对象或动作相关依赖已变更，或当前路径不支持。');
    if (!sameOrdinaryReworkBasis(originalLayer, layer, input.keyTimeMs, !!input.gripProof))
      return conflict(`「${layer.name}」横移 ${input.keyTimeMs} ms 的原键、相邻插值或对象依赖已变更。`);
    const assetId = layer.source.assetId;
    const asset = current.assets.find(row => row.id === assetId);
    const oldAsset = frozen.assets.find(row => row.id === asset?.id);
    if (!asset || asset.kind !== 'image' || stableReceiptJson(asset) !== stableReceiptJson(oldAsset)) return conflict('素材身份不一致。');
    const target = { kind: 'layer' as const, layerId: layer.id };
    const track = layer.shotMotion?.tracks.find(row => row.target.kind === 'layer' && row.target.layerId === layer.id && row.property === input.property);
    const index = track?.keys.findIndex(key => key.timeMs === input.keyTimeMs) ?? -1;
    const key = track?.keys[index], before = track?.keys[index - 1], after = track?.keys[index + 1];
    const keyLabel = `「${layer.name}」横移 ${input.keyTimeMs} ms`;
    if (!key || !before || !after || key.dialogueAnchorId || before.timeMs < input.startMs || after.timeMs >= input.endMs)
      return conflict(keyLabel + ' 的相邻插值范围超出授权，或者缺少稳定原键。');
    if (input.targetTimeMs !== undefined) {
      if (!isValidFrameTime(input.targetTimeMs, current.fps))
        return conflict(`${keyLabel} 的目标时刻 ${input.targetTimeMs} ms 不在有效帧网格上（授权源区间 ${input.startMs}–${input.endMs} ms）。`);
      if (input.targetTimeMs <= before.timeMs || input.targetTimeMs >= after.timeMs)
        return conflict(`${keyLabel} 移至 ${input.targetTimeMs} ms 会跨越相邻键（合法源区间 ${before.timeMs}–${after.timeMs} ms）。`);
    }
    const protection = input.protectedRanges?.find(range => range.endMs > live.span.shot.durationMs ||
      range.startMs <= after.timeMs && range.endMs > before.timeMs);
    if (protection) {
      const range = `导演保护区间 ${protection.startMs}–${protection.endMs} ms`;
      return conflict(keyLabel + (protection.endMs > live.span.shot.durationMs
        ? '：' + range + ' 超出镜头时长。' : ' 的相邻插值与' + range + ' 重叠。'));
    }
    const grip = input.gripProof;
    if (grip) {
      if (grip.propPoint.layerId !== layer.id || grip.propPoint.partId !== layer.id + ':whole-image' ||
        grip.handPoint.layerId === layer.id || grip.handPoint.partId !== grip.handPoint.layerId + ':whole-image' ||
        grip.candidateTakeId !== live.clock[5] || grip.candidateTakeId !== old.clock[5] ||
        input.startMs < frameTimeMs(grip.gripStartFrame, current.fps) ||
        input.endMs > frameTimeMs(grip.releaseFrame, current.fps))
        return conflict('手工握点、当前演法或持握授权不匹配；复杂握持暂不自动返工。');
      const checkInput = { ...grip, shotId: input.shotId };
      const oldCheck = inspectGripSlip(frozen, checkInput), liveCheck = inspectGripSlip(current, checkInput);
      const peak = liveCheck.worstSlipFrame;
      if (!peak || liveCheck.unverifiableRanges.length || oldCheck.checkDigest !== grip.checkDigest ||
        liveCheck.checkDigest !== grip.checkDigest || peak.timeMs !== input.keyTimeMs ||
        Math.abs(peak.baseline.offset.dy - peak.candidate.offset.dy) > 1e-6 ||
        Math.abs(input.value - (key.value + peak.baseline.offset.dx - peak.candidate.offset.dx)) > 1e-6)
        return conflict('握点证据、最差帧或最小横移修正不匹配；需重新检查。');
      if (grip.visibleHandMarkId && (!oldCheck.worstSlipFrame || ![frozen, current].every((project, index) =>
        verifyVisibleHandMark(project, input.shotId, grip.visibleHandMarkId!, {
          sequenceId: input.sequenceId, occurrenceId: input.occurrenceId, candidateTakeId: grip.candidateTakeId,
          handLayerId: grip.handPoint.layerId, propLayerId: grip.propPoint.layerId, timeMs: input.keyTimeMs,
          hand: (index === 0 ? oldCheck.worstSlipFrame! : peak).candidate.hand,
        })))) return conflict('实际可见手框已失效或握点不在已核验的画格区域。');
      if (!asset.sha256 || asset.usage !== 'prop') return conflict('道具素材身份未登记。');
      let gripAssetBasis: string | undefined;
      for (const project of [frozen, current]) {
        const source = project.shots.find(row => row.id === input.shotId)!;
        const versions = resolveGripSlipVersions(project, source, grip);
        for (const shot of [versions.baseline.shot, versions.candidate.shot]) {
          const hand = shot.layers.find(row => row.id === grip.handPoint.layerId);
          const handAssetId = hand?.source.kind === 'asset' ? hand.source.assetId : undefined;
          const handAsset = project.assets.find(row => row.id === handAssetId);
          const prop = shot.layers.find(row => row.id === layer.id);
          const rigid = (row: Shot['layers'][number] | undefined) => row && row.source.kind === 'asset' &&
            !row.parentLayerId && !row.parentKeys?.length && !row.parentSpaceOffset && !row.parentAttachment &&
            !row.animationTimeLink && row.maskTargets === undefined && !row.pinWarp && !row.particleEmitter &&
            !row.visualEffects && !row.effectStack?.length && !row.adjustment && !row.proceduralMotion &&
            !row.contactMarks && !row.contactPasses?.length && !row.doorGrip && !row.endEffectorLocks &&
            !row.controllerTracks?.length && !row.creativeActionBindings?.length && !row.ordinaryPopShakes?.length &&
            !row.depthKeys?.length && row.cameraSpace !== 'screen' &&
            !shot.layers.some(other => other.maskTargets?.includes(row.id) || other.parentLayerId === row.id ||
              other.parentKeys?.some(key => key.parentLayerId === row.id) ||
              other.particleEmitter?.anchor?.layerId === row.id || other.animationTimeLink?.sourceLayerId === row.id) &&
            !shot.timelineEvents.some(event => event.layerId === row.id) &&
            !shot.effectCues?.some(cue => cue.layerIds.includes(row.id) || cue.sourceLayerId === row.id || cue.anchorLayerId === row.id) &&
            !shot.recurringRules?.length;
          if (!rigid(hand) || !rigid(prop) || !handAsset || handAsset.kind !== 'image' || !handAsset.sha256 || hand?.parentLayerId === layer.id ||
            prop?.source.kind !== 'asset' || prop.source.assetId !== assetId)
            return conflict('手工握点的普通图像或依赖无法验证。');
          const basis = stableReceiptJson(handAsset);
          if (gripAssetBasis !== undefined && basis !== gripAssetBasis)
            return conflict('手工握点的图像身份已变化。');
          gripAssetBasis = basis;
        }
      }
    }
    const materialize = (project: Project, shot: Shot): Project => ({ ...project, shots: project.shots.map(row => row.id === shot.id ? shot : row) });
    const base = materialize(frozen, old.span.shot), latest = materialize(current, live.span.shot);
    const keyChange = input.targetTimeMs !== undefined && input.targetTimeMs !== input.keyTimeMs
      ? { timeMs: input.targetTimeMs, value: input.value }
      : { value: input.value };
    const proposed = editAnimationPropertyKey(base, { shotId: input.shotId, target, property: input.property, keyTimeMs: input.keyTimeMs }, keyChange);
    const changes = rehearsalChanges(base, proposed, [input.shotId]);
    if (!changes.length) return conflict('没有实际动作差异。');
    const rebased = applyRehearsalChanges(latest, changes, { requireSemanticBaseline: true });
    if (rebased.conflicts.length) return { ...conflict('原值或语义依赖已变化。'), conflicts: rebased.conflicts };
    const source = current.shots.find(row => row.id === input.shotId)!;
    const alternate = rebased.project.shots.find(row => row.id === input.shotId)!;
    if (grip) {
      const sourceVersions = resolveGripSlipVersions(current, source, grip);
      const baseline = { ...sourceVersions.baseline, project: current };
      const beforeCheck = inspectGripSlip(current, { ...grip, shotId: input.shotId });
      const corrected = inspectGripSlipVersions(baseline, { id: grip.candidateTakeId, shot: alternate, project: current },
        { ...grip, shotId: input.shotId });
      if (corrected.status !== 'clear' || corrected.samples.length !== beforeCheck.samples.length ||
        corrected.samples.some((sample, index) => {
          const before = beforeCheck.samples[index]!;
          return sample.addedSlipPx > before.addedSlipPx + 1e-6 ||
            stableReceiptJson(sample.candidate.hand) !== stableReceiptJson(before.candidate.hand);
        })) return conflict('单键横移不能安全消除本段滑动，未建立候选。');
    }
    const set = live.take ?? { shotId: source.id, activeId: createId(), takes: [] };
    const prior = set.takes.length ? set.takes : [{ id: set.activeId, name: '原版', overrides: [] }];
    const takeId = createId();
    const label = '局部返工 ' + takeId;
    const candidateProject = ProjectSchema.parse({ ...current,
      shotTakes: [...(current.shotTakes ?? []).filter(row => row.shotId !== source.id),
        { ...set, takes: [...prior, { id: takeId, name: label, overrides: shotTakeOverrides(source, alternate) }] }],
      editorialSequences: current.editorialSequences!.map(sequence => sequence.id !== input.sequenceId ? sequence : {
        ...sequence, occurrences: sequence.occurrences.map(row => row.id !== input.occurrenceId ? row : {
          ...row, takeId,
        }),
      }),
    });
    return { status: 'ready' as const, candidateProject, takeId, changes, occurrenceId: input.occurrenceId,
      preserved: '当前其它对象及其手调、其它出场与原源镜保持不变' };
  } catch (error) { return conflict(error instanceof Error ? error.message : '候选无法重建。'); }
}

export interface OccurrenceReworkItemReceipt {
  kind: 'motion' | 'expression';
  layerId: string;
  eventId?: string;
  startMs: number;
  endMs: number;
  original: unknown;
  candidate: unknown;
  current: unknown;
  sounds: string[];
  status: 'ready' | 'conflict' | 'unchanged';
  reason?: string;
}

/** Independent chosen items; a short continuous range is one atomic member.
 * The legacy native single-key validator still owns interpolation, dependency
 * and marker/SFX protections for every constituent key. */
function planOccurrenceSelectionRework(frozen: Project, current: Project, input: OccurrenceSelectionReworkInput,
  createId: () => string) {
  const items: OccurrenceReworkItemReceipt[] = [];
  const conflict = (reason: string) => ({ status: 'conflict' as const, reason, items,
    occurrenceId: input.occurrenceId, layerId: input.layerId, property: input.property, startMs: input.startMs, endMs: input.endMs });
  try {
    if (frozen.id !== input.projectId || current.id !== input.projectId) return conflict('工程身份已变化。');
    const resolve = (project: Project) => {
      const bounds = resolveOccurrenceExclusiveBounds(project, input.sequenceId, input.occurrenceId);
      const { span, picked, existing, sourceMin, sourceMax } = bounds;
      if (span.shot.id !== input.shotId || input.startMs < sourceMin || input.endMs > sourceMax ||
          picked.cueRetimeSelection || picked.intentionalAirborne?.length || picked.intentionalMisses?.length)
        throw Error('出场或授权区间不适用。');
      return { ...bounds, basis: [span.startMs, span.endMs, span.sourceInMs, span.sourceOutMs, span.rate,
        picked.takeId ?? existing?.activeId, picked, sourceMin, sourceMax] };
    };
    const old = resolve(frozen), live = resolve(current);
    if (stableReceiptJson(old.basis) !== stableReceiptJson(live.basis)) return conflict('出场或剪辑时钟已变化。');
    assertShotEditable(current, input.shotId);
    const materialize = (project: Project, shot: Shot): Project =>
      ({ ...project, shots: project.shots.map(row => row.id === shot.id ? shot : row) });
    const base = materialize(frozen, old.span.shot), latest = materialize(current, live.span.shot);
    let edited = latest;
    const changes: RehearsalChange[] = [];
    const protectedAt = (start: number, end: number) => input.protectedRanges?.some(range =>
      range.endMs > live.span.shot.durationMs || range.startMs < end && range.endMs > start);
    for (const item of input.items) {
      const getLayer = (shot: Shot) => shot.layers.find(layer => layer.id === item.layerId);
      const oldLayer = getLayer(old.span.shot), liveLayer = getLayer(live.span.shot);
      const soundNames = (shot: Shot) => (shot.effectCues ?? []).filter(cue => cue.layerIds.includes(item.layerId) ||
        cue.sourceLayerId === item.layerId || cue.anchorLayerId === item.layerId ||
        item.kind === 'expression' && cue.eventIds.includes(item.eventId))
         .flatMap(cue => cue.audioClipIds.map(id => {
          const clip = shot.audioClips.find(clip => clip.id === id);
          return clip ? clip.name + ' ' + clip.startMs + '–' + clip.endMs + 'ms（源偏移 ' + clip.offsetMs + 'ms）' : '音效不可核对';
        }));
      const receipt: OccurrenceReworkItemReceipt = { kind: item.kind, layerId: item.layerId,
        ...(item.kind === 'expression' && { eventId: item.eventId }),
        startMs: input.startMs, endMs: input.endMs, original: null, candidate: null, current: null,
        sounds: [...new Set([...soundNames(old.span.shot), ...soundNames(live.span.shot)])], status: 'conflict' };
      items.push(receipt);
      try {
        if (!oldLayer || !liveLayer || liveLayer.locked) throw Error('对象不存在或已锁定。');
        let memberChanges: RehearsalChange[] = [];
        if (item.kind === 'motion') {
          const getKeys = (layer: typeof oldLayer) => layer?.shotMotion?.tracks.find(row =>
            row.target.kind === 'layer' && row.target.layerId === item.layerId && row.property === 'transform.offsetX')?.keys ?? [];
          const prior = getKeys(oldLayer), now = getKeys(liveLayer);
          const first = prior.findIndex(key => key.timeMs === item.keys[0]!.timeMs);
          const last = first + item.keys.length - 1;
          receipt.original = prior.slice(Math.max(0, first - 1), last + 2);
          receipt.current = now.filter(key => key.timeMs >= (prior[first - 1]?.timeMs ?? input.startMs) &&
            key.timeMs <= (prior[last + 1]?.timeMs ?? input.endMs));
          receipt.candidate = prior.slice(Math.max(0, first - 1), last + 2).map(key => {
            const selected = item.keys.find(row => row.timeMs === key.timeMs);
            return selected ? { ...key, value: selected.value } : key;
          });
          if (first <= 0 || last >= prior.length - 1 || !item.keys.every((key, i) => prior[first + i]?.timeMs === key.timeMs))
            throw Error('短段必须是原生轨连续中间键。');
          receipt.startMs = prior[first - 1]!.timeMs;
          receipt.endMs = prior[last + 1]!.timeMs + 1;
          if (receipt.startMs < input.startMs || receipt.endMs > input.endMs || protectedAt(receipt.startMs, receipt.endMs))
            throw Error('短段前后插值越过授权或保护区间。');
          for (const key of item.keys) {
            const original = prior.find(row => row.timeMs === key.timeMs)!;
            if (key.value === original.value) continue;
            const result = planOccurrenceSingleKeyRework(frozen, current, {
              projectId: input.projectId, sequenceId: input.sequenceId, occurrenceId: input.occurrenceId, shotId: input.shotId,
              layerId: item.layerId, property: 'transform.offsetX', keyTimeMs: key.timeMs,
              value: key.value, startMs: receipt.startMs, endMs: receipt.endMs, protectedRanges: input.protectedRanges,
            });
            if (result.status !== 'ready') throw Error(result.reason);
            memberChanges.push(...result.changes);
          }
          // A no-op constituent is nevertheless a protected neighbor of any
          // changed key; compare the full selected interpolation corridor.
          if (stableReceiptJson(receipt.original) !== stableReceiptJson(receipt.current))
            throw Error('短段或相邻插值已由导演修改，保留整段当前版。');
        } else {
          const find = (shot: Shot) => shot.timelineEvents.find(row => row.id === item.eventId);
          const previous = find(old.span.shot), now = find(live.span.shot);
          receipt.original = previous; receipt.current = now; receipt.candidate = item.expressionId;
          if (previous?.type !== 'expression' || now?.type !== 'expression' || previous.layerId !== item.layerId ||
              stableReceiptJson(previous) !== stableReceiptJson(now) || previous.comicCue || previous.localControllerBakeId || previous.switchClock === 'frame' ||
              previous.startMs !== previous.endMs || liveLayer.source.kind !== 'character' || oldLayer.source.kind !== 'character' ||
              stableReceiptJson(oldLayer) !== stableReceiptJson(liveLayer))
            throw Error('原表情事件或角色绑定已变化。');
          const layerEvents = (shot: Shot) => shot.timelineEvents.filter(row => row.layerId === item.layerId && row.type === 'expression');
          const next = (shot: Shot) => layerEvents(shot).filter(row => row.startMs > previous.startMs).sort((a,b) => a.startMs - b.startMs)[0];
          const oldNext = next(old.span.shot), liveNext = next(live.span.shot);
          receipt.startMs = previous.startMs; receipt.endMs = oldNext?.startMs ?? old.span.shot.durationMs;
          // An authored event is not necessarily an effective restore: baked
          // switches may be skipped by the evaluator and frame-clock switches
          // may be sampled later than the millisecond start. Only the unique
          // ordinary point switch can prove this bounded influence interval.
          if (stableReceiptJson(oldNext) !== stableReceiptJson(liveNext) ||
              oldNext && (oldNext.type !== 'expression' || oldNext.localControllerBakeId || oldNext.switchClock === 'frame' ||
                oldNext.comicCue || oldNext.startMs !== oldNext.endMs) ||
              [old.span.shot, live.span.shot].some(shot => layerEvents(shot).filter(row => row.startMs === previous.startMs).length !== 1 ||
                oldNext && layerEvents(shot).filter(row => row.startMs === oldNext.startMs).length !== 1) ||
              receipt.startMs < input.startMs || receipt.endMs > input.endMs || protectedAt(receipt.startMs, receipt.endMs))
            throw Error('表情持续范围或相邻恢复点越过授权、保护区间，或已变化。');
          const characterId = liveLayer.source.characterId;
          const character = current.characters.find(row => row.id === characterId);
          const originalCharacter = frozen.characters.find(row => row.id === characterId);
          if (character?.mode !== 'single-image' || liveLayer.characterAppearance || character.defaultSkinId ||
              stableReceiptJson(character) !== stableReceiptJson(originalCharacter) ||
              !character.expressions?.some(row => row.id === item.expressionId) ||
              [previous.expressionId, item.expressionId, ...(oldNext?.type === 'expression' ? [oldNext.expressionId] : [])].some(id => {
                const assetId = character.expressions?.find(row => row.id === id)?.assetId;
                const asset = current.assets.find(row => row.id === assetId);
                return !asset || asset.kind !== 'image' || stableReceiptJson(asset) !==
                  stableReceiptJson(frozen.assets.find(row => row.id === assetId));
              }))
            throw Error('目标表情或角色素材已变化。');
          // Independent whole-expression switch only: do not override mouth
          // tracks, actor actions, cue ownership or attached object geometry.
          const dependent = (shot: Shot) => shot.recurringRules?.length ||
            shot.layers.some(row => row.parentLayerId === item.layerId || row.parentKeys?.some(key => key.parentLayerId === item.layerId) ||
              row.maskTargets?.includes(item.layerId) || row.animationTimeLink?.sourceLayerId === item.layerId ||
              row.particleEmitter?.anchor?.layerId === item.layerId ||
              row.contactPasses?.some(pass => pass.handoffLink?.rightPropId === item.layerId || pass.handoffSource?.propId === item.layerId)) ||
            shot.effectCues?.some(cue => cue.layerIds.includes(item.layerId) || cue.sourceLayerId === item.layerId ||
              cue.anchorLayerId === item.layerId || cue.eventIds.includes(item.eventId)) ||
            shot.dialogueAnchors?.some(anchor => anchor.target.kind === 'event' && anchor.target.eventId === item.eventId) ||
            shot.dialogues.some(line => (resolveDialogueSpeakerLayer(shot,line)?.id === item.layerId ||
                line.speakerLayerId === undefined && line.characterId === characterId) &&
              line.startMs < receipt.endMs && line.endMs > receipt.startMs) ||
            shot.timelineEvents.some(row => row.layerId === item.layerId && (row.type === 'character-action' || row.type === 'mouth-cue'));
          if (liveLayer.parentLayerId || liveLayer.parentKeys?.length || liveLayer.animationTimeLink ||
              liveLayer.parentAttachment || liveLayer.parentSpaceOffset || liveLayer.maskTargets !== undefined ||
              liveLayer.contactMarks || liveLayer.contactPasses?.length || liveLayer.endEffectorLocks || liveLayer.controllerTracks?.length || liveLayer.controllerUnboundRanges?.length ||
              liveLayer.doorGrip || liveLayer.proceduralMotion || liveLayer.pinWarp || liveLayer.effectStack?.length ||
              liveLayer.visualEffects || liveLayer.adjustment || liveLayer.creativeActionBindings?.length ||
              [old.span.shot,live.span.shot].some(dependent))
            throw Error('表情依赖声音、口型或其他对象；须用原编辑入口。');
          if (item.expressionId !== previous.expressionId) {
            const proposed = materialize(frozen, { ...old.span.shot, timelineEvents: old.span.shot.timelineEvents.map(row =>
              row.id === previous.id ? { ...previous, expressionId: item.expressionId } : row) });
            memberChanges = rehearsalChanges(base, proposed, [input.shotId]);
          }
        }
        if (!memberChanges.length) { receipt.status = 'unchanged'; continue; }
        const rebased = applyRehearsalChanges(edited, memberChanges, { requireSemanticBaseline: true });
        if (rebased.conflicts.length) throw Error('选中项原值或语义依赖已变化。');
        edited = rebased.project;
        receipt.status = 'ready';
        changes.push(...memberChanges);
      } catch (error) { receipt.reason = error instanceof Error ? error.message : '选中项不可重建。'; }
    }
    if (!changes.length) return conflict('没有可安全采纳的独立差异。');
    const source = live.original, alternate = edited.shots.find(row => row.id === input.shotId)!;
    const set = live.existing ?? { shotId: source.id, activeId: createId(), takes: [] };
    const prior = set.takes.length ? set.takes : [{ id: set.activeId, name: '原版', overrides: [] }];
    const takeId = createId();
    const candidateProject = ProjectSchema.parse({ ...current,
      shotTakes: [...(current.shotTakes ?? []).filter(row => row.shotId !== source.id),
        { ...set, takes: [...prior, { id: takeId, name: '选段返工 ' + takeId, overrides: shotTakeOverrides(source, alternate) }] }],
      editorialSequences: current.editorialSequences!.map(sequence => sequence.id !== input.sequenceId ? sequence : {
        ...sequence, occurrences: sequence.occurrences.map(row => row.id !== input.occurrenceId ? row : { ...row, takeId }),
      }),
    });
    return { status: 'ready' as const, candidateProject, takeId, changes, occurrenceId: input.occurrenceId, items,
      preserved: '冲突项、未选择项、声音、其他出场与源镜均保留当前版。' };
  } catch (error) { return conflict(error instanceof Error ? error.message : '候选无法重建。'); }
}

/** Source-key and output-clock evidence for the exact private occurrence.
 * This locates samples, not captured pixels; a missing/cross-cut frame remains unknown. */
type OccurrenceKeyNeighborhoodInput = Pick<OccurrenceSingleKeyReworkInput, 'projectId' | 'sequenceId' | 'occurrenceId' | 'shotId' | 'layerId' | 'keyTimeMs'>;
function readOccurrenceKeyNeighborhood(project: Project, input: OccurrenceKeyNeighborhoodInput) {
  try {
    if (project.id !== input.projectId) return;
    const { span, soleStart, soleEnd, sourceMin, sourceMax, picked, existing } = resolveOccurrenceExclusiveBounds(project, input.sequenceId, input.occurrenceId);
    if (span.shot.id !== input.shotId) return;
    const layer = span.shot.layers.find(row => row.id === input.layerId);
    const track = layer?.shotMotion?.tracks.find(row => row.target.kind === 'layer' &&
      row.target.layerId === input.layerId && row.property === 'transform.offsetX');
    const index = track?.keys.findIndex(row => row.timeMs === input.keyTimeMs) ?? -1;
    const before = track?.keys[index - 1], key = track?.keys[index], after = track?.keys[index + 1];
    if (!track || !before || !key || !after || before.timeMs < sourceMin || after.timeMs + 1 > sourceMax) return;
    const view = editorialView(project, input.sequenceId);
    const sample = (frame: number) => {
      if (!Number.isSafeInteger(frame) || frame < 0) return;
      const timeMs = exportFrameTimeMs(frame, project.fps);
      if (timeMs < soleStart || timeMs >= soleEnd) return;
      const mapped = mapProjectTime(view, timeMs);
      if (mapped.transition || mapped.occurrenceId !== input.occurrenceId || mapped.shot?.id !== input.shotId) return;
      return { frame, timeMs, sourceTimeMs: mapped.shotLocalTimeMs };
    };
    const sourceWindow = { startMs: before.timeMs, endMs: after.timeMs + 1 };
    const startFrame = Math.max(editingFrameForSource(span, sourceWindow.startMs, project.fps), exportFrameIndexAtOrAfter(soleStart, project.fps));
    const endFrame = Math.min(editingFrameForSource(span, sourceWindow.endMs, project.fps), exportFrameIndexAtOrAfter(soleEnd, project.fps));
    const firstSample = sample(startFrame), lastSample = sample(endFrame - 1);
    const outputWindow = endFrame > startFrame && firstSample && lastSample && firstSample.sourceTimeMs >= sourceWindow.startMs &&
      lastSample.sourceTimeMs < sourceWindow.endMs ? { startFrame, endFrame } : undefined;
    const nearest = (sourceMs: number, eligible: (row: NonNullable<ReturnType<typeof sample>>) => boolean = () => true) => {
      if (!outputWindow) return;
      const right = editingFrameForSource(span, sourceMs, project.fps);
      const candidates = [sample(right - 1), sample(right)].flatMap(row => row &&
        row.sourceTimeMs >= sourceWindow.startMs && row.sourceTimeMs < sourceWindow.endMs && eligible(row) ? [row] : []);
      return candidates.sort((a, b) => Math.abs(a.sourceTimeMs - sourceMs) - Math.abs(b.sourceTimeMs - sourceMs))[0];
    };
    const keys = [before, key, after].map(row => ({ sourceTimeMs: row.timeMs, value: row.value, output: nearest(row.timeMs) }));
    const center = keys[1]!.output;
    const frames = [-1, 0, 1].map(offset => ({ offset, sample: center ? sample(center.frame + offset) : undefined }));
    return { shot: span.shot, track, sample, nearest, neighborhood: { layerId: input.layerId, sequenceId: input.sequenceId, occurrenceId: input.occurrenceId,
      takeId: picked.takeId ?? existing?.activeId, sourceWindow, outputWindow, keys, frames } };
  } catch { return; }
}
export function inspectOccurrenceKeyNeighborhood(project: Project, input: OccurrenceKeyNeighborhoodInput) {
  return readOccurrenceKeyNeighborhood(project, input)?.neighborhood;
}
export type OccurrenceKeyNeighborhood = NonNullable<ReturnType<typeof inspectOccurrenceKeyNeighborhood>>;

/** Require the same exact source object/key clock on both independently resolved Takes.
 * When retiming, locate the moved key at targetTimeMs on the candidate while verifying
 * identical neighboring keys and output windows, then pick an actually changed shared frame. */
export function compareOccurrenceKeyNeighborhood(original: Project, candidate: Project, input: OccurrenceKeyReworkInput) {
  if (input.property !== 'transform.offsetX') return;
  const candidateKeyTimeMs = input.targetTimeMs ?? input.keyTimeMs;
  const retimed = candidateKeyTimeMs !== input.keyTimeMs;
  const left = readOccurrenceKeyNeighborhood(original, input);
  const right = readOccurrenceKeyNeighborhood(candidate, { ...input, keyTimeMs: candidateKeyTimeMs });
  if (!left || !right) return;
  const a = left.neighborhood, b = right.neighborhood;
  const timing = (row: OccurrenceKeyNeighborhood) => ({ window: row.sourceWindow, outputWindow: row.outputWindow,
    keys: row.keys.map(({ sourceTimeMs, output }) => ({ sourceTimeMs, output })), frames: row.frames });
  if (!retimed) {
    if (stableReceiptJson(timing(a)) !== stableReceiptJson(timing(b))) return;
  } else {
    const boundary = (row: OccurrenceKeyNeighborhood) => ({
      window: row.sourceWindow,
      outputWindow: row.outputWindow,
      before: { sourceTimeMs: row.keys[0]!.sourceTimeMs, output: row.keys[0]!.output },
      after: { sourceTimeMs: row.keys[2]!.sourceTimeMs, output: row.keys[2]!.output },
    });
    if (stableReceiptJson(boundary(a)) !== stableReceiptJson(boundary(b))) return;
  }
  // A mapped authored key is not proof that a delivered sample changed. Test
  // the closest eligible samples on BOTH sides using the native track evaluator.
  // Adjacent unchanged endpoints, skipped keys and net-zero are not confirmation
  // evidence. No source/neighbor position is fabricated if no sample changed.
  const changedAt = (row: NonNullable<ReturnType<typeof left.sample>>) => {
    const paired = right.sample(row.frame);
    if (!paired || paired.timeMs !== row.timeMs || paired.sourceTimeMs !== row.sourceTimeMs) return false;
    const before = evaluateAnimationTrackAtTime(left.track, row.sourceTimeMs), after = evaluateAnimationTrackAtTime(right.track, paired.sourceTimeMs);
    if (!Number.isFinite(before) || !Number.isFinite(after) || before === after) return false;
    try {
      const leftX = evaluateShotAtTime(left.shot, row.sourceTimeMs, original).layers.find(layer => layer.id === input.layerId)?.x;
      const rightX = evaluateShotAtTime(right.shot, paired.sourceTimeMs, candidate).layers.find(layer => layer.id === input.layerId)?.x;
      return leftX !== undefined && rightX !== undefined && Number.isFinite(leftX) && Number.isFinite(rightX) && leftX !== rightX;
    } catch { return false; }
  };
  let center = left.nearest(candidateKeyTimeMs, changedAt);
  if (!center && retimed) {
    center = left.nearest(input.keyTimeMs, changedAt);
    if (!center && a.outputWindow) {
      let best: { row: NonNullable<ReturnType<typeof left.sample>>; distance: number } | undefined;
      for (let frame = a.outputWindow.startFrame; frame < a.outputWindow.endFrame; frame++) {
        const row = left.sample(frame);
        if (!row || row.sourceTimeMs < a.sourceWindow.startMs || row.sourceTimeMs >= a.sourceWindow.endMs || !changedAt(row)) continue;
        const distance = Math.abs(row.sourceTimeMs - candidateKeyTimeMs);
        if (!best || distance < best.distance) best = { row, distance };
      }
      center = best?.row;
    }
  }
  const frames = [-1, 0, 1].map(offset => {
    const sample = center && left.sample(center.frame + offset), paired = center && right.sample(center.frame + offset);
    return { offset, sample: sample && paired && sample.timeMs === paired.timeMs && sample.sourceTimeMs === paired.sourceTimeMs ? sample : undefined };
  });
  return { originalTakeId: a.takeId, candidateTakeId: b.takeId, window: a.sourceWindow, outputWindow: a.outputWindow,
    keys: b.keys.map(({ sourceTimeMs, output }) => ({ sourceTimeMs, output })), frames, originalKeys: a.keys, candidateKeys: b.keys };
}
export type OccurrenceKeyComparison = NonNullable<ReturnType<typeof compareOccurrenceKeyNeighborhood>>;

export interface ReturnedOccurrenceRetimeBasis {
  input: OccurrenceSingleKeyReworkInput;
  archivedShot: Shot;
  originalValue: number;
  archivedLayerName: string;
  /** Effective take resolved at return time (`occurrence.takeId ?? shotTakeSet.activeId`). */
  archivedEffectiveTakeId?: string;
  /** Explicit occurrence pin (`occurrence.takeId`) recorded in the comparison baseline, if any. */
  archivedPinnedTakeId?: string;
  /** Frozen image/audio asset records from the retained archive, when present. */
  archivedAssets?: readonly Project['assets'][number][];
  deltaFrames: number;
}

/** Continue a returned ordinary horizontal-key archive by shifting the live key
 * in source frames while preserving its current value and unrelated edits.
 * Rejects same-property mutations, deleted/moved keys, replaced occurrences,
 * archived media changes, adjacent-key collisions, and protected-range overlaps with exact scope. */
export function planReturnedOccurrenceRetime(
  current: Project,
  basis: ReturnedOccurrenceRetimeBasis,
  createId = () => crypto.randomUUID(),
) {
  const { input } = basis;
  const scopeLabel = `授权源区间 ${input.startMs}–${input.endMs} ms`;
  const conflict = (reason: string) => ({
    status: 'conflict' as const, reason,
    occurrenceId: input.occurrenceId, layerId: input.layerId, property: input.property,
    startMs: input.startMs, endMs: input.endMs,
  });
  try {
    const parsed = OccurrenceSingleKeyReworkInputSchema.parse(input);
    if (current.id !== parsed.projectId || parsed.gripProof ||
        !Number.isSafeInteger(basis.deltaFrames) || basis.deltaFrames === 0) {
      return conflict(`「${basis.archivedLayerName}」原退回留档不适用于改时续改（${scopeLabel}）。`);
    }
    const live = resolveOccurrenceExclusiveBounds(current, parsed.sequenceId, parsed.occurrenceId);
    if (live.span.shot.id !== parsed.shotId) {
      return conflict(`「${basis.archivedLayerName}」原出场已替换为其他镜头（${scopeLabel}）。`);
    }
    const liveEffectiveTakeId = live.picked.takeId ?? live.existing?.activeId;
    if ((basis.archivedEffectiveTakeId !== undefined && liveEffectiveTakeId !== basis.archivedEffectiveTakeId) ||
        (basis.archivedPinnedTakeId !== undefined && live.picked.takeId !== basis.archivedPinnedTakeId) ||
        (basis.archivedEffectiveTakeId === undefined && live.picked.takeId !== undefined)) {
      return conflict(`「${basis.archivedLayerName}」原出场已替换为其他演法，拒绝续改（${scopeLabel}）。`);
    }
    if (parsed.startMs < live.sourceMin || parsed.endMs > live.sourceMax ||
        parsed.startMs < live.span.sourceInMs || parsed.endMs > live.span.sourceOutMs) {
      return conflict(`「${basis.archivedLayerName}」原出场的剪辑范围已变化（${scopeLabel}）。`);
    }
    const archivedLayer = basis.archivedShot.layers.find(row => row.id === parsed.layerId);
    const liveLayer = live.span.shot.layers.find(row => row.id === parsed.layerId);
    if (!archivedLayer || !liveLayer) {
      return conflict(`「${basis.archivedLayerName}」在当前出场已不存在（${scopeLabel}）。`);
    }
    const liveTrack = liveLayer.shotMotion?.tracks.find(row =>
      row.target.kind === 'layer' && row.target.layerId === liveLayer.id && row.property === parsed.property);
    const liveKey = liveTrack?.keys.find(row => row.timeMs === parsed.keyTimeMs);
    if (!liveKey) {
      return conflict(`「${liveLayer.name}」横移 ${parsed.keyTimeMs} ms 的原键已删除或移位（${scopeLabel}）。`);
    }
    if (liveKey.value !== basis.originalValue) {
      return conflict(`「${liveLayer.name}」横移 ${parsed.keyTimeMs} ms 已由其他编辑改为 ${liveKey.value}（原 ${basis.originalValue}），保留当前手调（${scopeLabel}）。`);
    }
    if (!sameOrdinaryReworkBasis(archivedLayer, liveLayer, parsed.keyTimeMs, false)) {
      return conflict(`「${liveLayer.name}」横移 ${parsed.keyTimeMs} ms 的原键、相邻插值或对象依赖已变更（${scopeLabel}）。`);
    }
    if (liveLayer.source.kind === 'asset' && basis.archivedAssets?.length) {
      const liveAssetId = liveLayer.source.assetId;
      const archivedAsset = basis.archivedAssets.find(row => row.id === liveAssetId);
      const liveAsset = current.assets.find(row => row.id === liveAssetId);
      if (archivedAsset && stableReceiptJson(archivedAsset) !== stableReceiptJson(liveAsset)) {
        return conflict(`「${liveLayer.name}」的素材身份已变更（${scopeLabel}）。`);
      }
    }
    const archivedProject = basis.archivedAssets?.length
      ? { ...current, assets: [...basis.archivedAssets, ...current.assets.filter(row => !basis.archivedAssets!.some(saved => saved.id === row.id))] }
      : current;
    if (stableReceiptJson(layerMarkerSoundBasis(archivedProject, basis.archivedShot, parsed.layerId, false)) !==
        stableReceiptJson(layerMarkerSoundBasis(current, live.span.shot, parsed.layerId, false))) {
      return conflict(`「${liveLayer.name}」的联动标记、音效绑定或录音已变化（${scopeLabel}）。`);
    }
    const targetFrame = frameIndexForTimeMs(parsed.keyTimeMs, current.fps) + basis.deltaFrames;
    if (targetFrame < 0) {
      return conflict(`「${liveLayer.name}」横移 ${parsed.keyTimeMs} ms 移时超出零帧（${scopeLabel}）。`);
    }
    const targetTimeMs = frameTimeMs(targetFrame, current.fps);
    const nextInput: OccurrenceSingleKeyReworkInput = {
      projectId: current.id,
      sequenceId: parsed.sequenceId,
      occurrenceId: parsed.occurrenceId,
      shotId: parsed.shotId,
      layerId: parsed.layerId,
      property: 'transform.offsetX',
      keyTimeMs: parsed.keyTimeMs,
      targetTimeMs,
      startMs: parsed.startMs,
      endMs: parsed.endMs,
      value: liveKey.value,
      ...(parsed.protectedRanges?.length ? { protectedRanges: parsed.protectedRanges } : {}),
    };
    const planned = planOccurrenceSingleKeyRework(current, current, nextInput, createId);
    if (planned.status !== 'ready') return planned;
    return { ...planned, input: nextInput };
  } catch (error) {
    return conflict(`「${basis.archivedLayerName}」${error instanceof Error ? error.message : '候选无法重建。'}（${scopeLabel}）`);
  }
}

export function planOccurrenceKeyRework(frozen: Project, current: Project, raw: OccurrenceKeyReworkInput,
  createId = () => crypto.randomUUID()) {
  const parsed = OccurrenceKeyReworkInputSchema.safeParse(raw);
  if (!parsed.success) return { status: 'conflict' as const, reason: '缺少明确的出场、对象、属性或时间授权。',
    occurrenceId: raw.occurrenceId, layerId: raw.layerId, property: raw.property, startMs: raw.startMs, endMs: raw.endMs,
    items: undefined };
  return parsed.data.property === 'selection' ? planOccurrenceSelectionRework(frozen,current,parsed.data,createId) :
    { ...planOccurrenceSingleKeyRework(frozen,current,parsed.data,createId), items: undefined };
}
