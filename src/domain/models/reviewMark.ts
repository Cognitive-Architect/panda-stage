import { z } from 'zod';
import { FiniteNumberSchema, IdSchema, MillisecondsSchema } from './common';

const point = z.strictObject({ x: FiniteNumberSchema, y: FiniteNumberSchema });

export const OcclusionPictureReferenceSchema = z.strictObject({
  jobId: IdSchema, projectId: IdSchema, shotId: IdSchema, sequenceId: IdSchema, occurrenceId: IdSchema, takeId: IdSchema.optional(),
  candidateId: IdSchema, candidateVersion: z.int().positive(), revision: z.int().nonnegative(),
  frame: z.int().nonnegative(), timeMs: MillisecondsSchema, sourceTimeMs: MillisecondsSchema,
  subjectLayerId: IdSchema, occluderLayerId: IdSchema, regionKind: z.enum(['eye', 'hand', 'mouth']).optional(),
  region: z.strictObject({ x: z.int().nonnegative(), y: z.int().nonnegative(), width: z.int().positive(), height: z.int().positive() }),
  pngSha256: z.hash('sha256'), coveredPixels: z.int().nonnegative(), exposedPixels: z.int().nonnegative(), unknownPixels: z.int().nonnegative(),
}).refine(row => row.subjectLayerId !== row.occluderLayerId &&
  row.coveredPixels + row.exposedPixels + row.unknownPixels === row.region.width * row.region.height);
export type OcclusionPictureReference = z.infer<typeof OcclusionPictureReferenceSchema>;

const OcclusionRegistrationSchema = z.strictObject({
    evidence: z.literal('author-intent-registration'),
    scope: z.hash('sha256'),
    authoring: z.strictObject({
      projectId: IdSchema, shotId: IdSchema, markId: IdSchema,
      occurrence: z.strictObject({ sequenceId: IdSchema, occurrenceId: IdSchema, takeId: IdSchema.optional(),
        sourceInMs: MillisecondsSchema, sourceOutMs: MillisecondsSchema, rate: z.literal(1) }),
      target: z.strictObject({ layerId: IdSchema, name: z.string(), position: point }),
      points: z.array(point).min(2), tool: z.enum(['ellipse', 'box']),
      timeMs: MillisecondsSchema, range: z.strictObject({ startMs: MillisecondsSchema, endMs: MillisecondsSchema }).optional(),
      camera: z.boolean(), fps: z.number().positive(), width: z.number().positive(), height: z.number().positive(),
    }),
    pixelEvidence: z.literal('unknown'),
    // Immutable historical evidence; not a current pixel-approval flag.
    retainedPicture: OcclusionPictureReferenceSchema.optional(),
    frames: z.array(z.strictObject({ frame: z.int().nonnegative(), digest: z.hash('sha256').nullable() })).min(1).max(24),
  });

/** Review ink is fixed to the recorded view, never a drawing layer or an effect trigger. */
export const ReviewMarkSchema = z.strictObject({
  id: IdSchema,
  timeMs: MillisecondsSchema,
  range: z.strictObject({ startMs: MillisecondsSchema, endMs: MillisecondsSchema }).optional(),
  tool: z.enum(['ellipse', 'arrow', 'freehand', 'box']),
  points: z.array(point).min(2),
  text: z.string().trim().max(500).optional(),
  camera: z.boolean().optional(),
  target: z.strictObject({ layerId: IdSchema, name: z.string(), position: point }).optional(),
  // A human-authored intent note, not a pixel or geometric pass certificate.
  intentionalOcclusion: z.array(OcclusionRegistrationSchema).min(1).max(16).optional(),
  // Actual output-frame problem markup is deliberately not an occlusion exemption.
  retainedProblem: OcclusionRegistrationSchema.extend({ evidence: z.literal('author-observed-problem-registration'),
    retainedPicture: OcclusionPictureReferenceSchema }).optional(),
  visibleHand: OcclusionRegistrationSchema.extend({ evidence: z.literal('author-visible-hand-registration'),
    retainedPicture: OcclusionPictureReferenceSchema }).optional(),
  occurrence: z.strictObject({ sequenceId: IdSchema, occurrenceId: IdSchema, takeId: IdSchema.optional() }).optional(),
}).refine(mark => !mark.range || mark.range.startMs <= mark.timeMs && mark.timeMs < mark.range.endMs);

export type ReviewMark = z.infer<typeof ReviewMarkSchema>;
