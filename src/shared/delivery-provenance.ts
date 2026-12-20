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
  audioEvidence: AudioEvidence, picture: z.array(Span).min(1).max(2048), sound: z.array(Sound).max(32_768),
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
export const DeliveryProvenanceActionSchema = z.strictObject({ kind: z.literal('provenance'), jobId: z.uuid(), timeMs: Time,
  reviewPoints: z.array(ReviewPoint).min(1).max(12).optional(),
});

export type DeliveryProvenanceAction = z.infer<typeof DeliveryProvenanceActionSchema>;
const Source = Span.omit({ transition: true, transitionMs: true }).extend({
  sourceTimeMs: Time, role: z.enum(['incoming', 'outgoing', 'single']),
});
export const DeliveryProvenanceResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unknown'), jobId: z.uuid(), reason: z.enum(['NO_FROZEN_TRACE', 'OUTPUT_CHANGED', 'TIME_OUTSIDE']) }),
  z.strictObject({ status: z.literal('frozen'), jobId: z.uuid(), projectId: z.uuid(), revision: Time,
    capturedAt: z.string().datetime(), sequenceId: z.uuid(), sequenceName: z.string(),
    frameIndex: Time, outputFrameMs: Time, sequenceTimeMs: Time, outputTimeMs: Time, audioEvidence: AudioEvidence,
    picture: z.array(Source).min(1).max(2),
    transition: EditorialTransitionSchema.extend({ progress: z.number().min(0).max(1) }).optional(),
    sound: z.array(Sound.omit({ gainEnvelope: true }).extend({ sourceTimeMs: Scalar, gain: Scalar })).max(128),
    omittedSounds: Time, reviewCoverage: ReviewCoverage.optional(),
  }),
]);
export type DeliveryProvenanceResult = z.infer<typeof DeliveryProvenanceResultSchema>;
