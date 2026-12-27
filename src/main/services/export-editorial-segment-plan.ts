import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { editorialClock, editorialSequence, editorialView } from '../../domain/selectors/editorialClock';
import { editorialTransitionWeights } from '../../domain/selectors/editorialTiming';
import { mapProjectTime } from '../../domain/selectors/projectTime';
import { formalFrameCount, iterateScopedExportFrames, resolveExportScope } from '../../shared/export-types';
import { MAX_EXPORT_SEGMENT_COUNT, type EditorialSegmentPlan } from '../../shared/export-production-check';
import type { FrozenExportInput } from './ExportPreparationService';
import { pictureSettings, stableFrozenMediaManifest, visualManifest } from './export-visual-inputs';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Qualification only: never publishes a cache key or authorizes actual encoded
 * reuse. The existing full-track / independent-segment guards stay unchanged. */
export async function planEditorialSegmentQualification(candidate: FrozenExportInput['candidate'],
  renderer: string | undefined, encoder: string | undefined, fontEnvironment?: string,
  signal?: AbortSignal, onClock?: (fromFrame: number, key: string) => void,
  decodedVideos?: ReadonlySet<string>): Promise<EditorialSegmentPlan | undefined> {
  const scope = candidate.scope ?? { kind: 'project' as const };
  if (scope.kind === 'shot') return;
  const project = scope.kind === 'sequence' ? editorialView(candidate.project, scope.sequenceId) : candidate.project;
  const sequence = editorialSequence(project);
  if (!sequence) return;
  // Preparation already materializes presentation profiles into the candidate.
  if (scope.kind === 'sequence' && scope.profileId) return { status: 'unavailable', reason: 'unfrozen-presentation' };
  const { spans } = editorialClock(project);
  const { durationMs, sampleDurationMs, startMs, shots } = resolveExportScope(project, scope);
  const settings = pictureSettings(candidate.renderSettings);
  const totalFrames = formalFrameCount(durationMs, settings.fps, sampleDurationMs);
  const visual = visualManifest({ ...candidate, project }, shots, fontEnvironment, false, decodedVideos);
  const reason = visual.reason ?? (!renderer || !encoder ? 'missing-route-identity' :
    !('format' in settings) || settings.format !== 'mp4' || settings.width % 2 || settings.height % 2 ||
    candidate.actorDelivery || candidate.composition || candidate.stageSize || candidate.cameraMode !== 'static'
      ? 'unsupported-profile' : undefined);
  const common = reason ? undefined : digest(['editorial-segment-metadata-v3', visual.common, visual.visualShots,
    stableFrozenMediaManifest(candidate), candidate.dialogueSilence, candidate.presentationId, candidate.cameraMode, settings,
    renderer, encoder]);
  const take = (index: number) => spans[index]?.occurrence?.takeId ??
    project.shotTakes?.find(set => set.shotId === spans[index]?.shot.id)?.activeId ?? null;
  type Row = Extract<EditorialSegmentPlan, { status: 'planned' }>['rows'][number];
  const rows: Row[] = [];
  let current: Row | undefined;
  let samples: unknown[] = [];
  let firstSampleMs = 0;
  let lastSampleMs = 0;
  let bucket: number | undefined;
  const aligned = (startMs * settings.fps) % 1000 === 0;
  const origin = startMs * settings.fps / 1000;
  const flush = () => {
    if (!current) return;
    if (current.endFrameExclusive - current.fromFrame < 3 && current.eligibility === 'metadata-candidate') {
      current.eligibility = 'not-eligible';
      current.reason = 'short-segment-unverified';
    }
    if (common && current.eligibility === 'metadata-candidate') {
      current.dependencyKey = digest([common, current, samples]);
      // Explicit captions are evaluated on the output clock, not on the
      // source Shot clock (which may be reversed or repeated). Keep the
      // authored order, including cues spanning two chunks or a cut.
      const captions = sequence.subtitleCues?.filter(cue =>
        cue.startMs <= lastSampleMs && cue.endMs > firstSampleMs);
      onClock?.(current.fromFrame, digest(captions ? [samples, captions] : samples));
    }
    rows.push(current);
    current = undefined;
    samples = [];
  };
  for (const frame of iterateScopedExportFrames(project, scope, settings.fps)) {
    const pos = mapProjectTime(project, frame.sourceTimeMs!);
    const span = spans[pos.shotIndex!];
    if (!span?.occurrence || pos.shot?.id !== frame.shotId || pos.shotLocalTimeMs !== frame.shotLocalTimeMs)
      return { status: 'unavailable', reason: 'clock-unverified' };
    const transition = pos.transition;
    // Only share canonical two-second boundaries on exactly aligned clocks.
    // Non-aligned selections still sample their own real output clock.
    const groupOrigin = Math.ceil((transition ? span.startMs : span.startMs + (span.transitionMs ?? 0)) * settings.fps / 1000);
    const frameBucket = aligned ? Math.floor((origin + frame.frameIndex - groupOrigin) / (settings.fps * 2)) : undefined;
    if (!current || current.occurrenceId !== span.occurrence.id ||
      current.outgoingOccurrenceId !== transition?.outgoingOccurrenceId ||
      bucket !== frameBucket || frame.frameIndex - current.fromFrame >= settings.fps * 2) {
      flush();
      bucket = frameBucket;
      if (rows.length >= MAX_EXPORT_SEGMENT_COUNT) return { status: 'unavailable', reason: 'segment-plan-budget' };
      const localReason = reason ?? (span.occurrence.exchange?.gap || (transition && spans[span.index - 1]?.occurrence?.exchange?.gap)
        ? 'exchange-gap' : undefined);
      current = { fromFrame: frame.frameIndex, endFrameExclusive: frame.frameIndex + 1,
        occurrenceId: span.occurrence.id, shotId: span.shot.id, takeId: take(span.index),
        ...(transition?.outgoingOccurrenceId ? { outgoingOccurrenceId: transition.outgoingOccurrenceId,
          outgoingShotId: transition.outgoingShot.id, outgoingTakeId: take(span.index - 1),
          outgoingFirstSourceMs: transition.outgoingTimeMs, outgoingLastSourceMs: transition.outgoingTimeMs,
          transitionKind: transition.kind, transitionFirstProgress: transition.progress, transitionLastProgress: transition.progress } : {}),
        sourceInMs: span.sourceInMs, sourceOutMs: span.sourceOutMs, rate: span.rate, reverse: span.reverse,
        firstSourceMs: frame.shotLocalTimeMs, lastSourceMs: frame.shotLocalTimeMs,
        eligibility: localReason ? 'not-eligible' : 'metadata-candidate',
        reason: localReason ?? 'editorial-route-unverified' };
    }
    current.endFrameExclusive = frame.frameIndex + 1;
    current.lastSourceMs = frame.shotLocalTimeMs;
    if (transition) {
      current.outgoingLastSourceMs = transition.outgoingTimeMs;
      current.transitionLastProgress = transition.progress;
    }
    if (!samples.length) firstSampleMs = frame.sourceTimeMs!;
    lastSampleMs = frame.sourceTimeMs!;
    samples.push([frame.sourceTimeMs, frame.shotLocalTimeMs, span.sourceInMs, span.sourceOutMs,
      span.rate, span.reverse, transition && [transition.kind, transition.direction, transition.progress, editorialTransitionWeights(transition.kind, transition.progress),
        transition.outgoingTimeMs, spans[span.index - 1]?.sourceInMs, spans[span.index - 1]?.sourceOutMs,
        spans[span.index - 1]?.rate, spans[span.index - 1]?.reverse]]);
    if (frame.frameIndex % 128 === 0) { await setImmediate(); signal?.throwIfAborted(); }
  }
  flush();
  return { status: 'planned', sequenceId: sequence.id, totalFrames, fps: settings.fps, rows };
}
