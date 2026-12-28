import { z } from 'zod';
import { EditorialTransitionSchema } from '../domain/models/editorialSequence';
import { ExportOutputFpsSchema } from './export-output-profile';

const Time = z.number().int().nonnegative().safe();
const Scalar = z.number().finite().nonnegative();
const AudioEvidence = z.enum(['stream-present', 'stream-absent', 'unverified']);
const Identity = { shotId: z.uuid(), occurrenceId: z.uuid(), takeId: z.uuid().optional() };
const Span = z.strictObject({ ...Identity,
  contentSha256: z.string().regex(/^[0-9a-f]{64}$/u).optional(), shotName: z.string(), takeName: z.string().optional(),
  selectionReason: z.string().max(240).optional(), reasonScope: z.enum(['occurrence', 'take']).optional(), rehearsalDraftId: z.uuid().optional(),
  index: Time, startMs: Time, endMs: Time, sourceInMs: Time, sourceOutMs: Time, rate: z.number().finite().positive(),
  reverse: z.boolean(), transitionMs: Time, transition: EditorialTransitionSchema.optional() });
// These are exact recorded source identities of direct Shot layers, not a
// pixel-level visibility/occlusion analysis or a visual-similarity match.
const LibrarySourceBase = { layerId: z.uuid(), layerName: z.string().max(200),
  sourceBasename: z.string().min(1).max(260), sourceSha256: z.hash('sha256') };
const LibrarySource = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('still'), ...LibrarySourceBase, symbolName: z.string().min(1).max(500), assetId: z.uuid(), selectedFrameIndex: Time }),
  z.strictObject({ kind: z.literal('animation'), ...LibrarySourceBase, animationId: z.uuid(), symbolName: z.string().min(1).max(500).optional(),
    displayName: z.string().min(1).max(500), renderTargetId: z.string().min(1).max(180), startFrameIndex: Time, endFrameIndex: Time }),
]);
const LibrarySources = z.strictObject({
  rows: z.array(z.strictObject({ occurrenceId: z.uuid(), reference: LibrarySource })).max(1024),
  omitted: z.array(z.strictObject({ occurrenceId: z.uuid(), count: Time })).max(2048),
});
const Sound = z.strictObject({
  id: z.uuid(), assetId: z.uuid(), assetSha256: z.string().regex(/^[a-f0-9]{64}$/u), name: z.string(),
  role: z.enum(['dialogue', 'sfx', 'bgm']), startMs: Time, endMs: Time, offsetMs: Scalar,
  sourceEndMs: Scalar.optional(), rate: z.number().finite().positive(), reverse: z.boolean(),
  volume: Scalar, gainEnvelope: z.array(z.strictObject({ timeMs: Time, gain: Scalar })).optional(),
  origin: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('occurrence'), ...Identity, clipId: z.uuid(),
      index: Time.optional(), shotName: z.string().optional(), takeName: z.string().optional(),
      selectionReason: z.string().max(240).optional(), reasonScope: z.enum(['occurrence', 'take']).optional(),
      instancePath: z.array(z.strictObject({ layerId: z.uuid(), pass: Time })).optional() }),
    z.strictObject({ kind: z.literal('sequence'), clipId: z.uuid() }),
    z.strictObject({ kind: z.literal('unknown') }),
  ]),
});

export const DeliveryProvenanceArchiveSchema = z.strictObject({
  version: z.literal(1), jobId: z.uuid(), projectId: z.uuid(), revision: Time, capturedAt: z.string().datetime(),
  projectRoot: z.string().min(1), sequenceId: z.uuid(), sequenceName: z.string(), startMs: Time, endMs: Time, fps: ExportOutputFpsSchema,
  sourceProjectSha256: z.hash("sha256").optional(), sourceCameraMode: z.enum(['static', 'speaker-focus']).optional(), audioEvidence: AudioEvidence, librarySources: LibrarySources.optional(), picture: z.array(Span).min(1).max(2048), sound: z.array(Sound).max(32_768),
});
export type DeliveryProvenanceArchive = z.infer<typeof DeliveryProvenanceArchiveSchema>;
const ReviewPoint = z.strictObject({
  timeMs: Time, occurrenceId: z.uuid(), note: z.string().trim().min(1).max(180),
  disposition: z.enum(['unresolved', 'intentional', 'transition-added']),
  pictureViewed: z.boolean(), soundListened: z.boolean(),
});
const ReviewCoverage = z.strictObject({
  mode: z.literal('director-declared'), wholeFilm: z.literal('not-certified'),
  points: z.array(z.strictObject({
    ...ReviewPoint.shape,
    status: z.enum(['bound', 'wrong-occurrence', 'outside-frozen-range', 'outside-recorded-media', 'media-unverified', 'no-frozen-frame']),
    position: z.strictObject({ ...Identity, frameIndex: Time, outputFrameMs: Time, sequenceTimeMs: Time,
      sourceTimeMs: Time, role: z.enum(['incoming', 'outgoing', 'single']) }).optional(),
    picture: z.enum(['declared-viewed', 'unverified']),
    sound: z.enum(['declared-listened', 'stream-absent', 'before-stream', 'after-stream', 'audio-extent-unverified', 'unverified']),
  })).min(1).max(12),
});
const FrameRange = z.strictObject({ startFrame: Time, endFrame: Time });
export const DeliveryReviewRangeSchema = FrameRange.extend({
  occurrenceId: z.uuid(), note: z.string().trim().min(1).max(180),
  disposition: ReviewPoint.shape.disposition,
  pictureViewed: z.boolean(), soundListened: z.boolean(), subtitlesChecked: z.boolean(), cutsChecked: z.boolean(),
}).refine(range => range.startFrame < range.endFrame, 'Expected a nonempty half-open frame interval');
export const DELIVERY_REVIEW_RANGE_CAPACITY = 2048 * 4;
export const DELIVERY_REVIEW_RANGE_PAGE = 64;
export const DeliveryReviewRangeCoverageSchema = z.strictObject({
  wholeFilm: z.literal('not-certified'), evidence: z.literal('director-declared-with-media-probe'),
  expectedFrames: Time, recordedFrames: Time.nullable(), recordVersion: Time, rangeTotal: Time, rangeOffset: Time, fps: ExportOutputFpsSchema,
  occurrences: z.array(z.strictObject({ ...Identity, shotName: z.string(), index: Time,
    expected: z.array(FrameRange),
    media: z.strictObject({ picture: z.enum(['probed', 'unknown']), sound: z.enum(['probed', 'absent', 'unknown']),
      pictureUnavailable: z.array(FrameRange), soundUnavailable: z.array(FrameRange) }),
    unchecked: z.strictObject({ picture: z.array(FrameRange), sound: z.array(FrameRange), subtitles: z.array(FrameRange), cuts: z.array(FrameRange) }),
  })),
  ranges: z.array(z.strictObject({
    declaration: DeliveryReviewRangeSchema,
    status: z.enum(['bound', 'outside-occurrence', 'media-unverified', 'outside-recorded-media']),
    position: z.strictObject({ ...Identity, frameIndex: Time, outputFrameMs: Time, sequenceTimeMs: Time,
      sourceTimeMs: Time, role: z.enum(['incoming', 'outgoing', 'single']) }).optional(),
    sound: z.enum(['declared-listened', 'outside-audio-extent', 'stream-absent', 'audio-extent-unverified', 'unverified']),
  })),
});
export type DeliveryReviewRangeCoverage = z.infer<typeof DeliveryReviewRangeCoverageSchema>;
export const DeliveryProvenanceActionSchema = z.strictObject({ kind: z.literal('provenance'), jobId: z.uuid(), timeMs: Time,
  reviewPoints: z.array(ReviewPoint).min(1).max(12).optional(),
  reviewRanges: z.array(DeliveryReviewRangeSchema).max(DELIVERY_REVIEW_RANGE_PAGE).optional(),
  reviewRangePatch: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('append'), declarations: z.array(DeliveryReviewRangeSchema).min(1).max(DELIVERY_REVIEW_RANGE_PAGE) }),
    z.strictObject({ kind: z.literal('remove'), indexes: z.array(Time).min(1).max(DELIVERY_REVIEW_RANGE_PAGE) }),
  ]).optional(),
  inheritReviewFromJobId: z.uuid().optional(),
  reviewRangeOffset: Time.optional(),
  includeStoredReviewRanges: z.literal(true).optional(),
  expectedReviewRangeVersion: Time.optional(),
});

export type DeliveryProvenanceAction = z.infer<typeof DeliveryProvenanceActionSchema>;
const Source = Span.omit({ transition: true, transitionMs: true }).extend({
  sourceTimeMs: Time, role: z.enum(['incoming', 'outgoing', 'single']),
  librarySources: z.array(LibrarySource).max(32).optional(), omittedLibrarySources: Time.optional(),
});
export const DeliveryProvenanceResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unknown'), jobId: z.uuid(), reason: z.enum(['NO_FROZEN_TRACE', 'OUTPUT_CHANGED', 'TIME_OUTSIDE']) }),
  z.strictObject({ status: z.literal('frozen'), jobId: z.uuid(), projectId: z.uuid(), revision: Time,
    capturedAt: z.string().datetime(), sequenceId: z.uuid(), sequenceName: z.string(),
    frameIndex: Time, outputFrameMs: Time, sequenceTimeMs: Time, outputTimeMs: Time, audioEvidence: AudioEvidence,
    picture: z.array(Source).min(1).max(2),
    transition: EditorialTransitionSchema.extend({ progress: z.number().min(0).max(1) }).optional(),
    sound: z.array(Sound.omit({ gainEnvelope: true }).extend({ sourceTimeMs: Scalar, gain: Scalar })).max(128),
    omittedSounds: Time, reviewCoverage: ReviewCoverage.optional(), reviewRangeCoverage: DeliveryReviewRangeCoverageSchema.optional(),
    reviewInheritance: z.strictObject({ sourceJobId: z.uuid(), status: z.enum(['inherited', 'partial-inherited', 'not-equivalent', 'source-unavailable']),
      reason: z.enum(['scope-or-media-not-equivalent', 'decoded-proof-unavailable']).optional(),
      affected: z.array(z.strictObject({ occurrenceId: z.uuid(), index: Time })).max(2048) }).optional(),
  }),
]);
export type DeliveryProvenanceResult = z.infer<typeof DeliveryProvenanceResultSchema>;
