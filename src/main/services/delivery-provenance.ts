import { projectEditorialPresentation } from '../../domain/services/EditorialPresentationService';
import { impactShotDigest } from '../../domain/services/ImpactReworkService';
import { occurrenceId } from '../../domain/composition-audio-occurrences';
import { ProjectSchema } from '../../domain/models/project';
import { editorialAudioForSpan } from '../../domain/selectors/editorialAudio';
import { editorialClock, editorialSequence, editorialView, type EditorialSpan } from '../../domain/selectors/editorialClock';
import { gainEnvelopeAt, selectEditorialAudioBus, selectExportAudioGroups } from '../../domain/selectors/editorialMix';
import { editorialSourceTime } from '../../domain/selectors/editorialTiming';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs } from '../../domain/timeline/frame-grid';
import { DeliveryProvenanceArchiveSchema } from '../../shared/delivery-provenance';
import type { DeliveryProvenanceAction, DeliveryProvenanceArchive, DeliveryProvenanceResult } from '../../shared/delivery-provenance';
import type { DeliveryMedia } from '../../shared/export-review';
import type { ExportPreparationCandidate } from '../../shared/export-preparation-types';
import { resolveExportScope } from '../../shared/export-types';

type Sound = DeliveryProvenanceArchive['sound'][number];

/** Compact editorial evidence, not a second project or a catalog of live versions. */
export function freezeDeliveryProvenance(jobId: string, candidate: ExportPreparationCandidate, hasAudio?: boolean): DeliveryProvenanceArchive | undefined {
  if (candidate.pngSequence || candidate.composition || candidate.scope?.kind === 'shot') return undefined;
  const source = ProjectSchema.parse(candidate.project);
  const wanted = candidate.scope ?? { kind: 'project' as const };
  const project = wanted.kind === 'sequence'
    ? wanted.profileId ? projectEditorialPresentation(source, wanted.sequenceId, wanted.profileId).project : editorialView(source, wanted.sequenceId)
    : source;
  const scope = wanted.kind === 'sequence' && wanted.profileId ? { ...wanted, profileId: undefined } : wanted;
  const sequence = editorialSequence(project, scope.kind === 'sequence' ? scope.sequenceId : undefined);
  if (!sequence) return undefined;
  const range = resolveExportScope(project, scope);
  function frozenOccurrence(span: EditorialSpan) {
    const row = span.occurrence;
    if (!row) return undefined;
    const set = project.shotTakes?.find(takes => takes.shotId === row.shotId);
    const takeId = row.takeId ?? set?.activeId;
    const takeName = set?.takes.find(take => take.id === takeId)?.name;
    return { shotId: row.shotId, occurrenceId: row.id, index: span.index, shotName: span.shot.name,
      ...(takeId ? { takeId } : {}), ...(takeName ? { takeName } : {}),
      ...(row.selectionReason && (!row.selectionReasonTakeId || row.selectionReasonTakeId === row.takeId)
        ? { selectionReason: row.selectionReason, reasonScope: row.selectionReasonTakeId ? 'take' as const : 'occurrence' as const } : {}) };
  }
  const spans = range.spans.flatMap(span => {
    const occurrence = frozenOccurrence(span);
    const row = span.occurrence;
    if (!occurrence || !row) return [];
    return [{ ...occurrence, contentSha256: impactShotDigest(span.shot),
      // Active take fallback shifts independently. Never recast an unpinned
      // draft as evidence for whichever take happens to be active at export.
      ...(row.rehearsalDraft?.takeId === row.takeId && row.rehearsalDraft ? { rehearsalDraftId: row.rehearsalDraft.draftId } : {}),
      startMs: span.startMs, endMs: span.endMs, sourceInMs: span.sourceInMs, sourceOutMs: span.sourceOutMs,
      rate: span.rate, reverse: span.reverse, transitionMs: span.transitionMs,
      ...(row.transitionIn ? { transition: row.transitionIn } : {}) }];
  });
  const active = hasAudio !== false && !('format' in candidate.renderSettings && candidate.renderSettings.format === 'gif') &&
    (!('audio' in candidate.renderSettings) || candidate.renderSettings.audio);
  const manifest = new Map(candidate.mediaManifest.map(entry => [entry.assetId, entry.sha256]));
  const origins = new Map<string, Sound['origin']>();
  for (const row of sequence.audioMix?.clips ?? []) origins.set(row.id, { kind: 'sequence', clipId: row.id });
  // Audio can start outside the exported picture range and spill into it.
  // Freeze the source occurrence independently from the pictures in scope.
  if (active) for (const span of editorialClock(project).spans) {
    const row = frozenOccurrence(span);
    if (!row) continue;
    for (const clip of editorialAudioForSpan(project, { ...span, occurrence: undefined })) {
      origins.set(occurrenceId(row.occurrenceId, [], clip.id), { kind: 'occurrence', ...row, clipId: clip.id,
        ...(clip.instancePath ? { instancePath: [...clip.instancePath] } : {}) });
    }
  }
  const sound: Sound[] = [];
  if (active) for (const group of selectEditorialAudioBus(selectExportAudioGroups(project, range), undefined, candidate.mutedRoles)) for (const clip of group.clips) {
    if (clip.volume <= 0) continue;
    const assetSha256 = manifest.get(clip.assetId);
    if (!assetSha256) return undefined;
    // Gain-envelope pieces carry their original mix ID, not a guessed owner.
    sound.push({ id: clip.id, assetId: clip.assetId, assetSha256, name: clip.name, role: clip.role,
      startMs: group.startMs + clip.startMs, endMs: group.startMs + clip.endMs,
      offsetMs: clip.offsetMs, sourceEndMs: clip.sourceEndMs, rate: clip.playbackRate ?? 1,
      reverse: clip.reverse === true, volume: clip.volume, gainEnvelope: clip.gainEnvelope,
      origin: origins.get(clip.mixSourceClipId ?? clip.id) ?? { kind: 'unknown' } });
  }
  return DeliveryProvenanceArchiveSchema.parse({
    version: 1, jobId, projectId: candidate.projectId, revision: candidate.revision, capturedAt: candidate.capturedAt,
    projectRoot: candidate.projectRoot, sequenceId: sequence.id, sequenceName: sequence.name, startMs: range.startMs, endMs: range.endMs, fps: candidate.renderSettings.fps,
    audioEvidence: hasAudio === undefined ? 'unverified' : hasAudio ? 'stream-present' : 'stream-absent', picture: spans, sound,
  });
}

export function locateDeliveryProvenance(archive: DeliveryProvenanceArchive, timeMs: number): DeliveryProvenanceResult {
  const { startMs, endMs, jobId, fps } = archive;
  if (timeMs >= endMs - startMs) return { status: 'unknown', jobId, reason: 'TIME_OUTSIDE' };
  // The requested playhead belongs to the last published sample at or before
  // it; audio still uses the requested continuous time rather than a picture frame.
  const frameIndex = Math.max(0, exportFrameIndexAtOrAfter(timeMs + 1, fps) - 1);
  const outputFrameMs = exportFrameTimeMs(frameIndex, fps);
  const sequenceTimeMs = startMs + outputFrameMs;
  const at = archive.picture.filter(row => row.startMs <= sequenceTimeMs && sequenceTimeMs < row.endMs);
  if (!at.length) return { status: 'unknown', jobId, reason: 'NO_FROZEN_TRACE' };
  const incoming = at.at(-1)!;
  const transition = at.length === 2 && incoming.transition && incoming.transitionMs > 0 &&
    sequenceTimeMs < incoming.startMs + incoming.transitionMs
    ? { ...incoming.transition, progress: (sequenceTimeMs - incoming.startMs) / incoming.transitionMs } : undefined;
  const picture = (transition ? at : [incoming]).map(({ transition: authored, transitionMs, ...span }, index) => {
    void authored;
    void transitionMs;
    return { ...span, sourceTimeMs: editorialSourceTime(span, sequenceTimeMs),
      role: transition ? index === 0 ? 'outgoing' as const : 'incoming' as const : 'single' as const };
  });
  const audioTime = startMs + timeMs;
  const audible = archive.sound.flatMap(({ gainEnvelope, ...clip }) => {
    if (clip.startMs > audioTime || clip.endMs <= audioTime) return [];
    const gain = clip.volume * gainEnvelopeAt(gainEnvelope, audioTime);
    if (gain <= 0) return [];
    const elapsed = (audioTime - clip.startMs) * clip.rate;
    const sourceEnd = clip.sourceEndMs ?? clip.offsetMs + (clip.endMs - clip.startMs) * clip.rate;
    return [{ ...clip, gain, sourceTimeMs: clip.reverse ? Math.max(clip.offsetMs, sourceEnd - elapsed) : Math.min(sourceEnd, clip.offsetMs + elapsed) }];
  });
  const { projectId, revision, capturedAt, sequenceId, sequenceName, audioEvidence } = archive;
  return { status: 'frozen', jobId, projectId, revision, capturedAt, sequenceId, sequenceName, frameIndex, outputFrameMs,
    sequenceTimeMs, outputTimeMs: timeMs, audioEvidence, picture, ...(transition ? { transition } : {}),
    sound: audible.slice(0, 128), omittedSounds: Math.max(0, audible.length - 128) };
}

type Coverage = NonNullable<Extract<DeliveryProvenanceResult, { status: 'frozen' }>['reviewCoverage']>;
function declaredReviewSound(media: DeliveryMedia, evidence: DeliveryProvenanceArchive['audioEvidence'],
  point: NonNullable<DeliveryProvenanceAction['reviewPoints']>[number]): Coverage['points'][number]['sound'] {
  if (evidence === 'stream-absent') return 'stream-absent';
  const start = media.audioOffsetMs;
  const length = media.audioLengthDeltaMs === undefined ? undefined : media.durationMs + media.audioLengthDeltaMs;
  if (evidence !== 'stream-present' || start === undefined) return 'audio-extent-unverified';
  if (point.timeMs < start) return 'before-stream';
  if (length === undefined || length <= 0) return 'audio-extent-unverified';
  if (point.timeMs >= start + length) return 'after-stream';
  return point.soundListened ? 'declared-listened' : 'unverified';
}

export function locateDeclaredDeliveryReview(archive: DeliveryProvenanceArchive,
  points: NonNullable<DeliveryProvenanceAction['reviewPoints']>, media?: DeliveryMedia): Coverage {
  return { mode: 'director-declared', wholeFilm: 'not-certified', points: points.map(point => {
    const unresolved = (status: Exclude<Coverage['points'][number]['status'], 'bound'>): Coverage['points'][number] =>
      ({ ...point, status, picture: 'unverified', sound: 'unverified' });
    const located = locateDeliveryProvenance(archive, point.timeMs);
    if (located.status !== 'frozen') return unresolved(located.reason === 'TIME_OUTSIDE' ? 'outside-frozen-range' : 'no-frozen-frame');
    const span = located.picture.find(row => row.occurrenceId === point.occurrenceId);
    if (!span) return unresolved('wrong-occurrence');
    if (!media || media.frames === null || Math.abs(media.fps - archive.fps) > .01) return unresolved('media-unverified');
    if (point.timeMs >= media.durationMs || located.frameIndex >= media.frames) return unresolved('outside-recorded-media');
    const { occurrenceId, shotId, takeId, sourceTimeMs, role } = span;
    const { frameIndex, outputFrameMs, sequenceTimeMs } = located;
    return { ...point, status: 'bound', position: { occurrenceId, shotId, takeId, sourceTimeMs, role, frameIndex, outputFrameMs, sequenceTimeMs },
      picture: point.pictureViewed ? 'declared-viewed' : 'unverified',
      sound: declaredReviewSound(media, archive.audioEvidence, point) };
  }) };
}
