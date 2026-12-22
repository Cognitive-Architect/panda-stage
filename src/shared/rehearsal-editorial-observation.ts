import { z } from 'zod';
import { reachableCompositionShots } from '../domain/composition-playback';
import type { EditorialTransition } from '../domain/models/editorialSequence';
import { ANY_EVENT_TYPE_LABEL } from '../domain/services/TimelineEventBatchService';
import type { Project } from '../domain/models/project';
import { editorialClock, editorialSequence, editorialView } from '../domain/selectors/editorialClock';
import { editorialTimeForSource } from '../domain/selectors/editorialTiming';
import { animationTargetIdentity } from '../domain/models/animationCore';
import type { directorRootKeyLocator } from './desktop-automation-director-api';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs } from '../domain/timeline/frame-grid';
import { mapProjectTime } from '../domain/selectors/projectTime';
import { auditSourceActiveAt, matchesAuditNoteSource } from '../domain/services/rehearsalObservationAudit';
import type { AuthoredReviewSource, EditorialReviewClue } from './rehearsal-observation-audit';
import { resolveExportScope } from './export-types';

export function rehearsalEditorialObservation(project: Project, sequenceId: string | undefined, startFrame: number, endFrame: number) {
  const audition = editorialView(project, sequenceId);
  const { durationMs } = editorialClock(audition);
  const startMs = exportFrameTimeMs(startFrame, audition.fps);
  const finalFrameMs = exportFrameTimeMs(endFrame, audition.fps);
  if (finalFrameMs >= durationMs) throw new Error(sequenceId ? '选段超出作品序列。' : '选段超出工程时长。');
  const endMs = Math.min(durationMs, exportFrameTimeMs(endFrame + 1, audition.fps));
  const scope = { kind: 'range' as const, startMs, endMs };
  return { audition, scope, range: resolveExportScope(audition, scope) };
}


export function editorialReviewOccurrences(audition: Project, shotId: string) {
  const { spans } = editorialClock(audition);
  return spans.flatMap((span, index) => {
    if (span.shot.id !== shotId || !span.occurrence || span.occurrence.exchange?.gap) return [];
    // In a transition the incoming occurrence is the primary picture source.
    // Do not advertise the outgoing tail as an authored primary target.
    const endMs = Math.min(span.endMs, spans[index + 1]?.startMs ?? span.endMs);
    const first = exportFrameIndexAtOrAfter(span.startMs, audition.fps);
    const last = exportFrameIndexAtOrAfter(endMs, audition.fps) - 1;
    return first <= last ? [{ id: span.occurrence.id, label: `出镜 ${index + 1} · ${span.startMs}–${endMs} ms`, first, last, takeId: span.occurrence.takeId }] : [];
  });
}

// Solve on the same integer export grid as the rendered picture. A repeat of
// the same Shot (or an outgoing transition contribution) is not this location.
function editorialReviewFrame(audition: Project, shotId: string, occurrenceId: string, frame: number) {
  const timeMs = exportFrameTimeMs(frame, audition.fps);
  const mapped = mapProjectTime(audition, timeMs);
  const shot = mapped.shot;
  const span = mapped.shotIndex === null ? undefined : editorialClock(audition).spans[mapped.shotIndex];
  if (timeMs >= mapped.totalDurationMs || !shot || shot.id !== shotId || mapped.occurrenceId !== occurrenceId ||
      span?.occurrence?.exchange?.gap) return;
  return { timeMs, sourceTimeMs: mapped.shotLocalTimeMs, shot, span, transition: mapped.transition };
}

/** Workbench options come from the current primary picture's actual take. */
export function editorialReviewTargets(audition: Project, shotId: string, occurrenceId: string, frame: number, takeId: string | null, layerId?: string) {
  const sample = editorialReviewFrame(audition, shotId, occurrenceId, frame);
  if (!sample || (sample.span?.occurrence?.takeId ?? null) !== takeId ||
      takeId && !audition.shotTakes?.some(set => set.shotId === shotId && set.takes.some(take => take.id === takeId))) return;
  const { shot, sourceTimeMs } = sample;
  const layers = shot.layers.map(layer => ({ id: layer.id, label: layer.name }));
  const byLayer = new Map(layers.map(row => [row.id, row.label]));
  const namedAudio = layerId ? new Set(shot.effectCues?.filter(cue => cue.sourceLayerId === layerId).flatMap(cue => cue.audioClipIds)) : undefined;
  const sources: (AuthoredReviewSource & { label: string })[] = [
    ...shot.dialogues.filter(row => (!layerId || row.speakerLayerId === layerId) && auditSourceActiveAt(row, sourceTimeMs))
      .map(row => ({ kind: 'dialogue' as const, id: row.id, label: '对白 · ' + row.text.slice(0, 45) })),
    ...shot.audioClips.filter(row => (!namedAudio || namedAudio.has(row.id)) && auditSourceActiveAt(row, sourceTimeMs))
      .map(row => ({ kind: 'audio-clip' as const, id: row.id, label: '音轨 · ' + row.name })),
    ...shot.timelineEvents.filter(row => (!layerId || row.layerId === layerId) && auditSourceActiveAt(row, sourceTimeMs))
      .map(row => ({ kind: 'timeline-event' as const, id: row.id,
        label: ANY_EVENT_TYPE_LABEL[row.type] + ' · ' + (byLayer.get(row.layerId) ?? '') + ' · ' + row.startMs + ' ms' })),
    ...(shot.timelineMarkers ?? []).filter(row => (!layerId || row.footContact?.layerId === layerId) && row.timeMs === sourceTimeMs)
      .map(row => ({ kind: 'marker' as const, id: row.id, label: '标记 · ' + row.name })),
  ];
  return { layers, sources, sourceTimeMs };
}

export function editorialReviewPosition(audition: Project, shotId: string, clue: EditorialReviewClue) {
  const sample = editorialReviewFrame(audition, shotId, clue.occurrenceId, clue.frame);
  if (!sample) return;
  const { timeMs, sourceTimeMs, shot, span, transition } = sample;
  const hasTarget = (!clue.layerId || shot.layers.some(layer => layer.id === clue.layerId)) &&
    (!clue.source || matchesAuditNoteSource(shot, sourceTimeMs, clue.source, clue.layerId));
  const declaration = clue.technique;
  const technique = declaration && (() => {
    const kind = declaration.kind;
    const unavailable = { kind, status: 'unavailable' as const };
    const actor = shot.layers.find(row => row.id === clue.layerId && row.source.kind === 'character');
    const event = clue.source?.kind === 'timeline-event' && shot.timelineEvents.find(row =>
      row.id === clue.source?.id && row.layerId === actor?.id && (row.type === 'character-action' || row.type === 'move'));
    if (!event || transition) return unavailable;
    const sourceStartMs = event.startMs + (declaration.startOffsetMs ?? 0);
    const sourceEndMs = declaration.endOffsetMs === undefined ? event.endMs : event.startMs + declaration.endOffsetMs;
    if (sourceEndMs <= sourceStartMs || sourceEndMs > event.endMs) return unavailable;
    return { kind, sourceStartMs, sourceEndMs,
      status: sourceTimeMs >= sourceStartMs && sourceTimeMs < sourceEndMs ? 'declared-in-window' as const : 'outside-window' as const };
  })();
  return { position: { occurrenceId: clue.occurrenceId, shotId, frame: clue.frame, timeMs, sourceTimeMs,
    ...(span?.occurrence?.takeId && { takeId: span.occurrence.takeId }) },
    ...(technique && { technique }), authored: clue.layerId || clue.source ? hasTarget ? 'matched' as const : 'unavailable' as const : 'not-requested' as const };
}

// The live Player is distinct from the frozen candidate comparison. Preserve
// the active sequence and reject missing saved takes rather than playing the
// editorial clock's ordinary fallback to the source shot.
export function locateLiveEditorialReview(project: Project, sequenceId: string, shotId: string, clue: EditorialReviewClue, expectedTakeId?: string | null) {
  if (project.activeEditorialSequenceId !== sequenceId) return;
  const located = editorialReviewPosition(project, shotId, clue);
  if (!located || located.authored === 'unavailable') return;
  const { takeId } = located.position;
  if (expectedTakeId !== undefined && (takeId ?? null) !== expectedTakeId) return;
  if (takeId && !project.shotTakes?.some(set => set.shotId === shotId && set.takes.some(take => take.id === takeId))) return;
  return located.position;
}

type DirectorRootKey = NonNullable<ReturnType<typeof directorRootKeyLocator>>;
export type LiveDirectorKeyOccurrence = {
  sequenceId: string; label: string; takeId: string | null; clue: EditorialReviewClue;
};

/** A current cut offers choices, not a reconstructed historical occurrence.
 * The exact root address must still exist on the live Shot, not a pinned
 * alternate take. Only offer a render sample with one primary picture. */
export function liveDirectorKeyOccurrences(project: Project, key: DirectorRootKey): LiveDirectorKeyOccurrence[] {
  const sequence = editorialSequence(project);
  const shot = project.shots.find(row => row.id === key.shotId);
  const layer = shot?.layers.find(row => row.id === key.layerId);
  if (!sequence || !shot || !layer?.shotMotion?.tracks.some(track =>
    track.target.kind === 'layer' && animationTargetIdentity(track.target) + '/' + track.property === key.track &&
    track.keys.some(sample => sample.timeMs === key.timeMs))) return [];
  const takeSet = project.shotTakes?.find(row => row.shotId === shot.id);
  const activeTakeId = takeSet?.activeId;
  if (takeSet && !takeSet.takes.some(take => take.id === activeTakeId)) return [];
  const clock = editorialClock(project);
  const spans = new Map(clock.spans.flatMap(span => span.occurrence ? [[span.occurrence.id, span] as const] : []));
  return editorialReviewOccurrences(project, shot.id).flatMap(occurrence => {
    const span = spans.get(occurrence.id);
    // An empty alternate can share the native object but does not own this
    // receipt address. Require the explicit pin to name the actual active take.
    if (!span || (occurrence.takeId && occurrence.takeId !== activeTakeId) || span.reverse ||
        key.timeMs < span.sourceInMs || key.timeMs >= span.sourceOutMs) return [];
    const at = exportFrameIndexAtOrAfter(editorialTimeForSource(span, key.timeMs), project.fps);
    const first = exportFrameIndexAtOrAfter(span.startMs + span.transitionMs, project.fps);
    const takeId = occurrence.takeId ?? null;
    // Check both sides of the inverse on the actual Player clock. Its
    // continuous root motion need not use the rounded export authoring clock.
    for (const frame of [at - 1, at]) {
      if (frame < first || frame > occurrence.last) continue;
      const clue: EditorialReviewClue = { occurrenceId: occurrence.id, frame, layerId: layer.id, category: 'timing',
        expectation: '定位当前剪辑的原生关键帧', note: '不推断原采纳发生在哪次出镜' };
      if (locateLiveEditorialReview(project, sequence.id, shot.id, clue, takeId)?.sourceTimeMs === key.timeMs) {
        return [{ sequenceId: sequence.id, label: occurrence.label, takeId, clue }];
      }
    }
    return [];
  });
}

export type LiveEditorialPreviewSource = { projectRoot: string; projectId: string; instanceId: number; revision: number };

export function matchesLiveEditorialPreview(source: LiveEditorialPreviewSource, current: {
  projectRoot: string; project: { id: string }; revision: number;
} | null, instanceId: number | null) {
  return current !== null && source.projectRoot === current.projectRoot && source.projectId === current.project.id &&
    source.instanceId === instanceId && source.revision === current.revision;
}

export function assertEditorialReviewRange(audition: Project, shotId: string, clue: EditorialReviewClue, startFrame: number, endFrame: number) {
  const frameCount = exportFrameIndexAtOrAfter(editorialClock(audition).durationMs, audition.fps);
  if (startFrame !== Math.max(0, clue.frame - 1) || endFrame !== Math.min(frameCount - 1, clue.frame + 1) ||
      !editorialReviewPosition(audition, shotId, clue)) {
    throw new Error('疑点帧不是该镜头的指定出镜，或范围不是相邻三帧；未回退到同源镜头。');
  }
}

export const EditorialBlockedRangeSchema = z.strictObject({
  startFrame: z.int().nonnegative(),
  endFrame: z.int().nonnegative(),
  reason: z.enum(['embedded-video', 'video-transition']),
  shotId: z.uuid(),
  shotName: z.string(),
  occurrenceId: z.uuid().optional(),
  occurrenceIndex: z.int().nonnegative().optional(),
  transitionKind: z.string().optional(),
  message: z.string(),
});
export const EditorialUsableRangeSchema = z.strictObject({
  startFrame: z.int().nonnegative(),
  endFrame: z.int().nonnegative(),
  containsTargetShot: z.boolean(),
});
export const EditorialRangeSupportSchema = z.strictObject({
  blockedRanges: z.array(EditorialBlockedRangeSchema),
  usableRanges: z.array(EditorialUsableRangeSchema),
});
export type EditorialBlockedReason = z.infer<typeof EditorialBlockedRangeSchema>['reason'];
export type EditorialBlockedRange = z.infer<typeof EditorialBlockedRangeSchema>;
export type EditorialUsableRange = z.infer<typeof EditorialUsableRangeSchema>;
export type EditorialRangeSupport = z.infer<typeof EditorialRangeSupportSchema>;

const TRANSITION_KIND_LABELS: Readonly<Record<EditorialTransition['kind'], string>> = {
  cut: '硬切',
  dissolve: '叠化',
  fade: '淡出淡入',
  flash: '闪白',
  wipe: '擦除',
};

export function formatEditorialFrameSpan(startFrame: number, endFrame: number): string {
  return startFrame === endFrame ? `F${startFrame}` : `F${startFrame}–F${endFrame}`;
}

function shotHasVideoLayer(audition: Project, shot: Project['shots'][number], videoAssetIds: ReadonlySet<string>): boolean {
  const candidates = [shot, ...reachableCompositionShots(audition, [shot], undefined, true)];
  return candidates.some(row => row.layers.some(layer => layer.source.kind === 'video' && videoAssetIds.has(layer.source.assetId)));
}

function blockedLabel(entry: Omit<EditorialBlockedRange, 'message'>): string {
  const span = formatEditorialFrameSpan(entry.startFrame, entry.endFrame);
  const appearance = entry.occurrenceIndex !== undefined ? `第 ${entry.occurrenceIndex + 1} 次出镜「${entry.shotName}」` : `镜头「${entry.shotName}」`;
  if (entry.reason === 'video-transition') {
    const label = entry.transitionKind && entry.transitionKind in TRANSITION_KIND_LABELS
      ? TRANSITION_KIND_LABELS[entry.transitionKind as EditorialTransition['kind']] : undefined;
    return `${span}（${appearance}）过渡叠加了视频源${label ? `（${label}）` : ''}`;
  }
  return `${span}（${appearance}）包含嵌入视频`;
}

/** Classify each output frame in [startFrame, endFrame] for editorial observation support. */
export function inspectEditorialRangeSupport(
  audition: Project,
  startFrame: number,
  endFrame: number,
  targetShotId?: string,
): EditorialRangeSupport {
  const videoAssetIds = new Set(audition.assets.filter(asset => asset.kind === 'video').map(asset => asset.id));
  const { spans, durationMs } = editorialClock(audition);
  const lastAvailableFrame = Math.min(endFrame, exportFrameIndexAtOrAfter(durationMs, audition.fps) - 1);
  if (lastAvailableFrame < startFrame) return { blockedRanges: [], usableRanges: [] };
  if (!videoAssetIds.size) {
    let containsTargetShot = !targetShotId;
    if (targetShotId) {
      for (let frame = startFrame; frame <= lastAvailableFrame; frame++) {
        const position = mapProjectTime(audition, exportFrameTimeMs(frame, audition.fps));
        if (position.shot?.id === targetShotId || position.transition?.outgoingShot.id === targetShotId) {
          containsTargetShot = true;
          break;
        }
      }
    }
    return { blockedRanges: [], usableRanges: [{ startFrame, endFrame: lastAvailableFrame, containsTargetShot }] };
  }
  const blocked: EditorialBlockedRange[] = [];
  const usable: EditorialUsableRange[] = [];
  let usableStart: number | undefined;
  let usableHasTarget = false;
  let activeBlocked: Omit<EditorialBlockedRange, 'message'> | undefined;
  const flushBlocked = () => {
    if (!activeBlocked) return;
    blocked.push({ ...activeBlocked, message: blockedLabel(activeBlocked) });
    activeBlocked = undefined;
  };
  const flushUsable = () => {
    if (usableStart === undefined) return;
    usable.push({ startFrame: usableStart, endFrame: lastUsableFrame, containsTargetShot: usableHasTarget });
    usableStart = undefined;
    usableHasTarget = false;
  };
  let lastUsableFrame = startFrame;
  for (let frame = startFrame; frame <= lastAvailableFrame; frame++) {
    const timeMs = exportFrameTimeMs(frame, audition.fps);
    const position = mapProjectTime(audition, timeMs);
    const shot = position.shot;
    if (!shot) continue;
    const span = position.shotIndex !== null ? spans[position.shotIndex] : undefined;
    const incomingVideo = shotHasVideoLayer(audition, shot, videoAssetIds);
    const outgoingVideo = position.transition ? shotHasVideoLayer(audition, position.transition.outgoingShot, videoAssetIds) : false;
    const reason: EditorialBlockedReason | undefined =
      position.transition && (incomingVideo || outgoingVideo) ? 'video-transition'
        : incomingVideo ? 'embedded-video' : undefined;
    if (reason) {
      flushUsable();
      const transitionKind = position.transition?.kind;
      const sameGroup = activeBlocked && activeBlocked.endFrame === frame - 1 &&
        activeBlocked.reason === reason && activeBlocked.shotId === shot.id &&
        activeBlocked.occurrenceId === position.occurrenceId && activeBlocked.transitionKind === transitionKind;
      if (sameGroup) {
        activeBlocked!.endFrame = frame;
      } else {
        flushBlocked();
        activeBlocked = {
          startFrame: frame, endFrame: frame, reason, shotId: shot.id, shotName: shot.name,
          ...(position.occurrenceId ? { occurrenceId: position.occurrenceId } : {}),
          ...(span?.occurrence ? { occurrenceIndex: span.index } : {}),
          ...(transitionKind ? { transitionKind } : {}),
        };
      }
      continue;
    }
    flushBlocked();
    const touchesTarget = !targetShotId || shot.id === targetShotId || position.transition?.outgoingShot.id === targetShotId;
    if (usableStart === undefined) {
      usableStart = frame;
      usableHasTarget = touchesTarget;
    } else {
      usableHasTarget ||= touchesTarget;
    }
    lastUsableFrame = frame;
  }
  flushBlocked();
  flushUsable();
  return { blockedRanges: blocked, usableRanges: usable };
}

export function formatEditorialSupportMessage(support: EditorialRangeSupport): { problem: string; nextStep: string } {
  const details = support.blockedRanges.slice(0, 3).map(range => range.message).join('、');
  const overflow = support.blockedRanges.length > 3 ? ' 等' : '';
  const hasVideoTransition = support.blockedRanges.some(range => range.reason === 'video-transition');
  const problem = hasVideoTransition
    ? `当前选段过渡叠加了视频源（${details}${overflow}），无法同时验证两个视频取帧。`
    : `当前选段包含嵌入视频（${details}${overflow}）；跨切对照尚不能按独立出镜核验视频供帧。`;
  const usable = support.usableRanges.filter(range => range.containsTargetShot);
  const usableText = usable.slice(0, 3).map(range => formatEditorialFrameSpan(range.startFrame, range.endFrame)).join('、');
  const nextStep = usableText
    ? `可先查看可用片段 ${usableText}，或将视频所在过渡改为硬切／在单镜入口查看视频。`
    : '缩小到无嵌入视频的范围，或将视频所在过渡改为硬切／在单镜入口查看视频。';
  return { problem, nextStep };
}
