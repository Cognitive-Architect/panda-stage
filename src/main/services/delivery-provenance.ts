import { createHash } from 'node:crypto';
import { collectExportPreparationMedia } from '../../domain/export-preparation';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { projectEditorialPresentation } from '../../domain/services/EditorialPresentationService';
import { impactShotDigest } from '../../domain/services/ImpactReworkService';
import { occurrenceId } from '../../domain/composition-audio-occurrences';
import { ProjectSchema } from '../../domain/models/project';
import { editorialAudioForSpan } from '../../domain/selectors/editorialAudio';
import { editorialClock, editorialSequence, editorialView, type EditorialSpan } from '../../domain/selectors/editorialClock';
import { gainEnvelopeAt, selectEditorialAudioBus, selectExportAudioGroups } from '../../domain/selectors/editorialMix';
import { editorialSourceTime } from '../../domain/selectors/editorialTiming';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs } from '../../domain/timeline/frame-grid';
import { DELIVERY_REVIEW_RANGE_CAPACITY, DeliveryProvenanceArchiveSchema } from '../../shared/delivery-provenance';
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
  // Freeze only compact, recorded direct-layer FLA identities. No rendering,
  // original file scans or per-frame evaluation on the export hot path.
  const librarySources: NonNullable<DeliveryProvenanceArchive['librarySources']> = { rows: [], omitted: [] };
  const assets = new Map(project.assets.map(asset => [asset.id, asset]));
  const animations = new Map(project.animations.map(animation => [animation.id, animation]));
  function recordLibrarySources(span: EditorialSpan, occurrenceId: string) {
    let count = 0, omitted = 0;
    for (const layer of span.shot.layers) {
      const { source } = layer;
      const base = { layerId: layer.id, layerName: layer.name.slice(0, 200) };
      let reference: NonNullable<DeliveryProvenanceArchive['librarySources']>['rows'][number]['reference'] | undefined;
      if (source.kind === 'asset') {
        const asset = assets.get(source.assetId);
        const info = asset?.kind === 'image' ? asset.flaSnapshot : undefined;
        if (info?.sourceLibraryItemName) reference = { kind: 'still', ...base, assetId: source.assetId,
          sourceBasename: info.sourceBasename, sourceSha256: info.sourceSha256, symbolName: info.sourceLibraryItemName,
          selectedFrameIndex: info.selectedFrameIndex };
      } else if (source.kind === 'animation') {
        const info = animations.get(source.animationId)?.source;
        if (info?.targetKind === 'graphic-symbol' && info.sha256 && info.basename && info.renderTargetId) reference = { kind: 'animation', ...base,
          animationId: source.animationId, sourceBasename: info.basename, sourceSha256: info.sha256,
          ...(info.sourceLibraryItemName ? { symbolName: info.sourceLibraryItemName } : {}),
          displayName: info.targetName, renderTargetId: info.renderTargetId, startFrameIndex: info.startFrameIndex, endFrameIndex: info.endFrameIndex };
      }
      if (!reference) continue;
      if (count >= 32 || librarySources.rows.length >= 1024) { omitted++; continue; }
      librarySources.rows.push({ occurrenceId, reference });
      count++;
    }
    if (omitted) librarySources.omitted.push({ occurrenceId, count: omitted });
  }
  const spans = range.spans.flatMap(span => {
    const occurrence = frozenOccurrence(span);
    const row = span.occurrence;
    if (!occurrence || !row) return [];
    recordLibrarySources(span, occurrence.occurrenceId);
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
    ...(candidate.dirtyAtCapture === false && !candidate.presentationId && !candidate.actorDelivery &&
      !candidate.mediaScope && !candidate.dialogueSilence && !candidate.mutedRoles?.length &&
      wanted.kind === 'project' && hasAudio !== undefined &&
      'format' in candidate.renderSettings && (candidate.renderSettings.format === 'mp4' || candidate.renderSettings.format === 'webm') &&
      (!('audio' in candidate.renderSettings) || candidate.renderSettings.audio) &&
      completePerformanceMedia(candidate, source, range, manifest, hasAudio) &&
      { sourceProjectSha256: savedDeliveryProjectDigest(source), sourceCameraMode: candidate.cameraMode }),
    audioEvidence: hasAudio === undefined ? 'unverified' : hasAudio ? 'stream-present' : 'stream-absent', picture: spans, sound, ...(librarySources.rows.length ? { librarySources } : {}),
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
    const librarySources = archive.librarySources?.rows.filter(row => row.occurrenceId === span.occurrenceId).map(row => row.reference) ?? [];
    const omittedLibrarySources = archive.librarySources?.omitted.find(row => row.occurrenceId === span.occurrenceId)?.count ?? 0;
    return { ...span, ...(librarySources.length || omittedLibrarySources ? { librarySources, omittedLibrarySources } : {}),
      sourceTimeMs: editorialSourceTime(span, sequenceTimeMs),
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

type RangeCoverage = NonNullable<Extract<DeliveryProvenanceResult, { status: 'frozen' }>['reviewRangeCoverage']>;
type Frames = RangeCoverage['occurrences'][number]['expected'][number];
type Range = NonNullable<DeliveryProvenanceAction['reviewRanges']>[number];

function mergeFrames(ranges: Frames[]): Frames[] {
  const merged: Frames[] = [];
  for (const range of [...ranges].sort((a, b) => a.startFrame - b.startFrame)) {
    const last = merged.at(-1);
    if (last && last.endFrame >= range.startFrame) last.endFrame = Math.max(last.endFrame, range.endFrame);
    else merged.push({ startFrame: range.startFrame, endFrame: range.endFrame });
  }
  return merged;
}

function subtractFrames(expected: Frames[], checked: Frames[]): Frames[] {
  const remaining: Frames[] = [];
  const covered = mergeFrames(checked);
  for (const span of expected) {
    let start = span.startFrame;
    for (const range of covered) {
      if (range.endFrame <= start) continue;
      if (range.startFrame >= span.endFrame) break;
      if (range.startFrame > start) remaining.push({ startFrame: start, endFrame: range.startFrame });
      start = Math.max(start, range.endFrame);
    }
    if (start < span.endFrame) remaining.push({ startFrame: start, endFrame: span.endFrame });
  }
  return remaining;
}

/** Partition on actual frozen edit and transition boundaries, not nominal shot
 * times. The formal sampler selects the active occurrence at each boundary.
 * This remains bounded by the archived edit count, not the film frame count. */
export function locateDeclaredDeliveryRanges(archive: DeliveryProvenanceArchive, declarations: Range[], media?: DeliveryMedia, recordVersion = 0): RangeCoverage {
  const { fps, startMs, endMs } = archive;
  // Range declarations use probe extent, not the per-frame mixed-clip list.
  const pictureArchive = { ...archive, sound: [], librarySources: undefined };
  const expectedFrames = exportFrameIndexAtOrAfter(endMs - startMs, fps);
  const boundary = (ms: number) => Math.min(expectedFrames, exportFrameIndexAtOrAfter(Math.max(0, ms - startMs), fps));
  const cuts = [...new Set([0, expectedFrames, ...archive.picture.flatMap(span => [
    boundary(span.startMs), boundary(span.endMs), boundary(span.startMs + span.transitionMs),
  ])])].sort((a, b) => a - b);
  const expected = new Map<string, Frames[]>();
  for (let index = 0; index < cuts.length - 1; index++) {
    const startFrame = cuts[index]!, endFrame = cuts[index + 1]!;
    const located = locateDeliveryProvenance(pictureArchive, exportFrameTimeMs(startFrame, fps));
    if (located.status !== 'frozen') continue;
    for (const row of located.picture) {
      const list = expected.get(row.occurrenceId) ?? [];
      list.push({ startFrame, endFrame });
      expected.set(row.occurrenceId, list);
    }
  }
  for (const [id, frames] of expected) expected.set(id, mergeFrames(frames));
  const verifiedMedia = media && media.frames !== null && Math.abs(media.fps - fps) <= .01 ? media : undefined;
  const pictureLimit = verifiedMedia && verifiedMedia.frames !== null
    ? Math.min(expectedFrames, verifiedMedia.frames, exportFrameIndexAtOrAfter(Math.ceil(verifiedMedia.durationMs), fps)) : 0;
  const audioStart = verifiedMedia?.audioOffsetMs;
  const audioLength = verifiedMedia?.audioLengthDeltaMs === undefined ? undefined : verifiedMedia.durationMs + verifiedMedia.audioLengthDeltaMs;
  const audioEnd = audioStart === undefined || audioLength === undefined || audioLength <= 0 ? undefined : audioStart + audioLength;
  const soundStartFrame = audioStart === undefined ? 0 : Math.min(expectedFrames, exportFrameIndexAtOrAfter(Math.max(0, Math.ceil(audioStart)), fps));
  const soundEndFrame = audioEnd === undefined ? 0 : audioEnd >= endMs - startMs ? expectedFrames
    : Math.min(expectedFrames, Math.max(0, exportFrameIndexAtOrAfter(Math.floor(audioEnd) + 1, fps) - 1));
  const audioProbed = archive.audioEvidence === 'stream-present' && audioStart !== undefined && audioEnd !== undefined;
  const ranges: RangeCoverage['ranges'] = declarations.map(declaration => {
    const { startFrame, endFrame, occurrenceId } = declaration;
    const fail = (status: RangeCoverage['ranges'][number]['status']): RangeCoverage['ranges'][number] =>
      ({ declaration, status, sound: 'unverified' });
    if (!expected.get(occurrenceId)?.some(span => span.startFrame <= startFrame && span.endFrame >= endFrame))
      return fail('outside-occurrence');
    if (!verifiedMedia || verifiedMedia.frames === null) return fail('media-unverified');
    const outputTimeMs = exportFrameTimeMs(startFrame, fps);
    const lastTime = exportFrameTimeMs(endFrame - 1, fps);
    if (endFrame > verifiedMedia.frames || lastTime >= verifiedMedia.durationMs) return fail('outside-recorded-media');
    const located = locateDeliveryProvenance(pictureArchive, outputTimeMs);
    if (located.status !== 'frozen') return fail('outside-occurrence');
    const row = located.picture.find(item => item.occurrenceId === occurrenceId);
    if (!row) return fail('outside-occurrence');
    const endTime = Math.min(endMs - startMs, exportFrameTimeMs(endFrame, fps));
    const sound = archive.audioEvidence === 'stream-absent' ? 'stream-absent'
      : archive.audioEvidence !== 'stream-present' || audioStart === undefined || audioEnd === undefined ? 'audio-extent-unverified'
      : outputTimeMs < audioStart || endTime > audioEnd ? 'outside-audio-extent'
      : declaration.soundListened ? 'declared-listened' : 'unverified';
    const { shotId, takeId, sourceTimeMs, role } = row;
    return { declaration, status: 'bound', sound, position: { occurrenceId, shotId, takeId, sourceTimeMs, role,
      frameIndex: startFrame, outputFrameMs: outputTimeMs, sequenceTimeMs: located.sequenceTimeMs } };
  });
  return { wholeFilm: 'not-certified', evidence: 'director-declared-with-media-probe', expectedFrames,
    recordedFrames: verifiedMedia?.frames ?? null, recordVersion, rangeTotal: ranges.length, rangeOffset: 0, fps, ranges,
    occurrences: archive.picture.flatMap(({ occurrenceId, shotId, takeId, shotName, index }) => {
      const frames = expected.get(occurrenceId);
      if (!frames) return [];
      const valid = ranges.filter(row => row.status === 'bound' && row.declaration.occurrenceId === occurrenceId);
      const unchecked = (select: (row: RangeCoverage['ranges'][number]) => boolean) =>
        subtractFrames(frames, valid.filter(select).map(row => row.declaration));
      return [{ occurrenceId, shotId, takeId, shotName, index, expected: frames,
        media: { picture: verifiedMedia ? 'probed' as const : 'unknown' as const,
          sound: archive.audioEvidence === 'stream-absent' ? 'absent' as const : audioProbed ? 'probed' as const : 'unknown' as const,
          pictureUnavailable: subtractFrames(frames, pictureLimit ? [{ startFrame: 0, endFrame: pictureLimit }] : []),
          soundUnavailable: subtractFrames(frames, audioProbed && soundStartFrame < soundEndFrame
            ? [{ startFrame: soundStartFrame, endFrame: soundEndFrame }] : []) }, unchecked: {
        picture: unchecked(row => row.declaration.pictureViewed),
        sound: unchecked(row => row.sound === 'declared-listened'),
        subtitles: unchecked(row => row.declaration.subtitlesChecked),
        cuts: unchecked(row => row.declaration.cutsChecked),
      } }];
    }),
  };
}

/** Archive provenance is necessary but not sufficient for rendered equivalence.
 * Compare full frozen scope, including transitions and all audio origins, without
 * treating labels, per-shot digests or a probe as a pixel/audio proof. */
export function equivalentDeliveryScope(a: DeliveryProvenanceArchive, b: DeliveryProvenanceArchive, ignorePictureContent = false): boolean {
  const scope = ({ jobId, revision, capturedAt, librarySources, ...rest }: DeliveryProvenanceArchive) => {
    void jobId; void revision; void capturedAt; void librarySources;
    return ignorePictureContent ? { ...rest, picture: rest.picture.map(({ contentSha256, ...span }) => { void contentSha256; return span; }) } : rest;
  };
  return JSON.stringify(scope(a)) === JSON.stringify(scope(b));
}

/** Same frozen output clock, not yet a proof of source binding, picture or
 * sound. Individual occurrences or transitions may have changed locally. */
export function equivalentDecodedDeliveryScope(a: DeliveryProvenanceArchive, b: DeliveryProvenanceArchive): boolean {
  const scope = (archive: DeliveryProvenanceArchive) => [archive.projectId, archive.projectRoot,
    archive.sequenceId, archive.startMs, archive.endMs, archive.fps];
  return JSON.stringify(scope(a)) === JSON.stringify(scope(b));
}

/** Bind each decoded sample to the actual frozen source clock on both sides
 * of a transition. Comparing pixels alone cannot prove a cut: on uniform
 * footage two different transitions may decode exactly alike. A changed
 * transition style does not by itself invalidate matching PCM evidence. */
export function equivalentDeliveryFrameClocks(a: DeliveryProvenanceArchive, b: DeliveryProvenanceArchive, frames: number) {
  const binding = Array<boolean>(frames).fill(false), picture = Array<boolean>(frames).fill(false);
  if (!equivalentDecodedDeliveryScope(a, b) || frames !== exportFrameIndexAtOrAfter(a.endMs - a.startMs, a.fps))
    return { binding, picture };
  // An edit can move an exact half-open cut within a single sample interval
  // while leaving both sampled source times unchanged. Preserve all distant
  // frames, but explicitly invalidate the frame intervals touching the changed
  // edges before the ordinary immediate-neighbor guard is applied.
  const changedEdges = new Uint8Array(frames);
  const markEdge = (old: number, next: number) => {
    const from = Math.max(0, Math.floor((Math.min(old, next) - a.startMs) * a.fps / 1000));
    const to = Math.min(frames, Math.floor((Math.max(old, next) - a.startMs) * a.fps / 1000) + 1);
    if (from < to) changedEdges.fill(1, from, to);
  };
  const markInterval = (start: number, end: number) => {
    const from = Math.max(0, Math.floor((start - a.startMs) * a.fps / 1000));
    const to = Math.min(frames, Math.ceil((end - a.startMs) * a.fps / 1000));
    if (end > start && from < to) changedEdges.fill(1, from, to);
  };
  const oldIds = new Set(a.picture.map(span => span.occurrenceId));
  const nextSpans = new Map(b.picture.map(span => [span.occurrenceId, span]));
  // An inserted/deleted one-millisecond occurrence or blend may contain no
  // sampled frame at all. Its exact output interval is still a changed cut.
  for (const span of b.picture) if (!oldIds.has(span.occurrenceId)) markInterval(span.startMs, span.endMs);
  for (const span of a.picture) {
    const next = nextSpans.get(span.occurrenceId);
    if (!next) { markInterval(span.startMs, span.endMs); continue; }
    if (span.shotId !== next.shotId || span.rate !== next.rate || span.reverse !== next.reverse) {
      markInterval(Math.min(span.startMs, next.startMs), Math.max(span.endMs, next.endMs));
      continue;
    }
    if (span.startMs !== next.startMs || (span.reverse ? span.sourceOutMs : span.sourceInMs) !==
      (next.reverse ? next.sourceOutMs : next.sourceInMs)) markEdge(span.startMs, next.startMs);
    if (span.endMs !== next.endMs || (span.reverse ? span.sourceInMs : span.sourceOutMs) !==
      (next.reverse ? next.sourceInMs : next.sourceOutMs)) markEdge(span.endMs, next.endMs);
    if (span.startMs + span.transitionMs !== next.startMs + next.transitionMs)
      markEdge(span.startMs + span.transitionMs, next.startMs + next.transitionMs);
    if (JSON.stringify(span.transition) !== JSON.stringify(next.transition)) {
      markInterval(span.startMs, span.startMs + span.transitionMs);
      markInterval(next.startMs, next.startMs + next.transitionMs);
    }
  }
  const before = { ...a, sound: [], librarySources: undefined }, after = { ...b, sound: [], librarySources: undefined };
  const sourceKey = (trace: Extract<DeliveryProvenanceResult, { status: 'frozen' }>) => JSON.stringify(trace.picture.map(row =>
    [row.occurrenceId, row.shotId, row.index, row.sourceTimeMs, row.role, row.rate, row.reverse]));
  const transitionKey = (trace: Extract<DeliveryProvenanceResult, { status: 'frozen' }>) => {
    const transition = trace.transition;
    return transition ? JSON.stringify([transition.kind, transition.direction, transition.durationMs, transition.preserveTiming, transition.progress]) : undefined;
  };
  for (let frame = 0; frame < frames; frame++) {
    const time = exportFrameTimeMs(frame, a.fps);
    const old = locateDeliveryProvenance(before, time), next = locateDeliveryProvenance(after, time);
    if (old.status !== 'frozen' || next.status !== 'frozen' || old.frameIndex !== frame || next.frameIndex !== frame) continue;
    binding[frame] = sourceKey(old) === sourceKey(next);
    picture[frame] = binding[frame]! && changedEdges[frame] === 0 && transitionKey(old) === transitionKey(next);
  }
  return { binding, picture };
}

/** Known authored coverage for local PCM comparisons. A gap between frozen
 * sources is an authored quiet interval, not a missing packet. Actual packet
 * equality and a continuous verified clock are still required separately.
 * Unknown, mixed or complex sources invalidate only their affected windows. */
export function simpleDeliverySoundFrames(archive: DeliveryProvenanceArchive, frames: number): boolean[] {
  const { startMs, endMs, fps } = archive;
  if (archive.audioEvidence !== 'stream-present' || !archive.sound.length ||
      archive.sound.some(row => row.startMs < startMs || row.endMs <= row.startMs || row.endMs > endMs))
    return Array<boolean>(frames).fill(false);
  // Range-add invalid source spans, then rasterize the half-open output clock
  // including the same immediate neighbors as the PCM proof.
  const invalid = new Int32Array(frames + 1);
  const mark = (start: number, end: number) => {
    const from = Math.max(0, Math.floor((start - startMs) * fps / 1000) - 1);
    const to = Math.min(frames, Math.ceil((end - startMs) * fps / 1000) + 1);
    if (from < to) { invalid[from] = invalid[from]! + 1; invalid[to] = invalid[to]! - 1; }
  };
  let latestEnd = startMs;
  for (const row of [...archive.sound].sort((a, b) => a.startMs - b.startMs)) {
    if (row.origin.kind === 'unknown' || row.rate !== 1 || row.reverse || row.gainEnvelope?.length ||
        (row.sourceEndMs !== undefined && row.offsetMs + row.endMs - row.startMs > row.sourceEndMs))
      mark(row.startMs, row.endMs);
    if (row.startMs < latestEnd) mark(row.startMs, Math.min(latestEnd, row.endMs));
    latestEnd = Math.max(latestEnd, row.endMs);
  }
  let active = 0;
  return Array.from({ length: frames }, (_, frame) => {
    active += invalid[frame]!;
    return active === 0;
  });
}

type PcmProof = { sampleRate: number; packets: readonly { pts: number; count: number; hash: string }[] };

/** Compare only complete, aligned native PCM packets that cover the frame and
 * its immediate neighbors. A different packet partition does not prove equality. */
export function equivalentDeliveryAudioFrames(before: PcmProof | null, after: PcmProof | null, fps: number, frames: number): boolean[] {
  const result = Array<boolean>(frames).fill(false);
  if (!before || !after || before.sampleRate !== after.sampleRate) return result;
  const rate = before.sampleRate;
  if (!Number.isSafeInteger(rate) || rate <= 0 || !Number.isSafeInteger(fps) || fps <= 0) return result;
  const newPackets = new Map(after.packets.map(row => [row.pts, row]));
  let cursor = 0;
  for (let frame = 0; frame < frames; frame++) {
    const start = Math.floor(Math.max(0, frame - 1) * rate / fps);
    const end = Math.ceil(Math.min(frames, frame + 2) * rate / fps);
    while (cursor < before.packets.length && before.packets[cursor]!.pts + before.packets[cursor]!.count <= start) cursor++;
    let covered = start;
    for (let index = cursor; index < before.packets.length && covered < end; index++) {
      const packet = before.packets[index]!, other = newPackets.get(packet.pts);
      if (packet.pts > covered || other?.count !== packet.count || other.hash !== packet.hash) break;
      covered = packet.pts + packet.count;
    }
    result[frame] = covered >= end;
  }
  return result;
}

/** Retain only complete subintervals with equal decoded pixels and proof of
 * their immediate neighbor frames. The entire audio clock and samples must
 * already have been proven equal. Optional pictureClock binds decoded frames
 * to their equal source/transition clock, including the immediate neighbors. */
export function equivalentDeliveryRanges(declarations: readonly Range[], before: readonly string[], after: readonly string[],
  stored: readonly Range[] = [], capacity = DELIVERY_REVIEW_RANGE_CAPACITY, soundFrames?: readonly boolean[], requiresSoundForCuts = false,
  pictureClock?: readonly boolean[]): Range[] | undefined {
  if (before.length !== after.length || stored.length > capacity || (pictureClock && pictureClock.length !== before.length)) return undefined;
  const equal = (frame: number) => frame < 0 || frame >= before.length ||
    ((!pictureClock || pictureClock[frame] === true) && before[frame] === after[frame]);
  const proven: (Frames & { picture: boolean; sound: boolean })[] = [];
  for (let frame = 0; frame < before.length; frame++) {
    const picture = equal(frame - 1) && equal(frame) && equal(frame + 1);
    const sound = soundFrames === undefined ? picture : soundFrames[frame] === true;
    if (!picture && !sound) continue;
    const last = proven.at(-1);
    if (last?.endFrame === frame && last.picture === picture && last.sound === sound) last.endFrame++;
    else proven.push({ startFrame: frame, endFrame: frame + 1, picture, sound });
  }
  const known = new Set(stored.map(row => JSON.stringify(row)));
  const seen = new Set<string>();
  const result: Range[] = [];
  // Bound the amount of duplicate intersection work, too: many overlapping,
  // differently bounded historical declarations may yield identical fragments.
  // This is an explicit proof budget; exceeding it keeps the old declarations.
  let remainingIntersections = capacity * 8;
  for (const declaration of declarations) {
    if (declaration.startFrame < 0 || declaration.endFrame > before.length) continue;
    const key = JSON.stringify(declaration);
    if (seen.has(key)) continue;
    seen.add(key);
    let left = 0, right = proven.length;
    while (left < right) {
      const mid = (left + right) >>> 1;
      if (proven[mid]!.endFrame <= declaration.startFrame) left = mid + 1;
      else right = mid;
    }
    for (let i = left; i < proven.length; i++) {
      const interval = proven[i]!;
      if (interval.startFrame >= declaration.endFrame) break;
      if (--remainingIntersections < 0) return undefined;
      const row = { ...declaration, startFrame: Math.max(declaration.startFrame, interval.startFrame),
        endFrame: Math.min(declaration.endFrame, interval.endFrame),
        pictureViewed: declaration.pictureViewed && interval.picture, subtitlesChecked: declaration.subtitlesChecked && interval.picture,
        cutsChecked: declaration.cutsChecked && interval.picture && (!requiresSoundForCuts || interval.sound), soundListened: declaration.soundListened && interval.sound };
      if (!row.pictureViewed && !row.subtitlesChecked && !row.cutsChecked && !row.soundListened) continue;
      const fragment = JSON.stringify(row);
      if (known.has(fragment)) continue;
      if (stored.length + result.length >= capacity) return undefined;
      known.add(fragment);
      result.push(row);
    }
  }
  return result;
}

/** The preparation owner permits absent optional expression assets and
 * substitutes originals. Such a file is valid delivery, but not proof of the
 * unchanged saved Performance. Use the same effective graph/audio groups as
 * preparation and require all captured dependencies before sealing this pin. */
function completePerformanceMedia(candidate: ExportPreparationCandidate, source: ReturnType<typeof ProjectSchema.parse>,
  range: ReturnType<typeof resolveExportScope>, manifest: Map<string, string>, hasAudio: boolean) {
  const groups = selectEditorialAudioBus(selectExportAudioGroups(source, candidate.scope ? range : undefined));
  if (!hasAudio && groups.some(group => group.clips.some(clip => clip.volume > 0))) return false;
  const selectedShots = candidate.scope ? range.shots : source.shots;
  const required = collectExportPreparationMedia({ ...source, shots: selectedShots }, undefined, undefined, groups);
  return required.every(({ asset }) => !!asset.sha256 && manifest.get(asset.id) === asset.sha256);
}

/** Only new, exact unprojected full-project outputs may witness a saved editable selection. */
export function savedDeliveryProjectDigest(project: unknown) {
  return createHash('sha256').update(stableReceiptJson(ProjectSchema.parse(project))).digest('hex');
}

export function sealedPerformanceRange(archive: DeliveryProvenanceArchive, project: unknown,
  range: { shotId: string; startMs: number; endMs: number }, frames: number | null) {
  if (!archive.sourceCameraMode || !archive.sourceProjectSha256 || archive.sourceProjectSha256 !== savedDeliveryProjectDigest(project) ||
      !frames || range.startMs >= range.endMs) return undefined;
  const candidates = archive.picture.filter(row => row.shotId === range.shotId);
  // Repeated/Take-specific occurrences are ambiguous without a chosen occurrence identity.
  if (candidates.length !== 1) return undefined;
  const row = candidates[0]!;
  if (row.takeId || row.reverse || row.rate !== 1 || row.transitionMs ||
      range.startMs < row.sourceInMs || range.endMs > row.sourceOutMs) return undefined;
  const start = row.startMs + range.startMs - row.sourceInMs;
  const end = row.startMs + range.endMs - row.sourceInMs;
  if (start < archive.startMs || end > archive.endMs || end > row.endMs || archive.picture.some(other =>
      other !== row && other.startMs < end && other.endMs > start)) return undefined;
  const startFrame = exportFrameIndexAtOrAfter(start - archive.startMs, archive.fps);
  const endFrame = exportFrameIndexAtOrAfter(end - archive.startMs, archive.fps);
  if (startFrame >= endFrame || endFrame > frames) return undefined;
  return { jobId: archive.jobId, projectSha256: archive.sourceProjectSha256,
    occurrenceId: row.occurrenceId, startFrame, endFrame, capturedAt: archive.capturedAt, cameraMode: archive.sourceCameraMode };
}
