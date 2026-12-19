import { z } from 'zod';
import { IdSchema, MillisecondsSchema } from './common';

const address = z.strictObject({
  shotId: IdSchema, layerId: IdSchema, eventId: IdSchema, startMarkerId: IdSchema, endMarkerId: IdSchema,
});
export const ReferencePhasePickSchema = z.strictObject({
  stage: z.enum(['heel', 'settle']),
  source: address,
  target: address,
  partIds: z.array(IdSchema).max(24),
  boneIds: z.array(IdSchema).max(24),
}).refine(value => value.partIds.length > 0 || value.boneIds.length > 0, 'Select editable Part or Bone channels.');
export type ReferencePhasePick = z.infer<typeof ReferencePhasePickSchema>;

const anchor = z.strictObject({ markerId: IdSchema, timeMs: MillisecondsSchema, frame: z.int().nonnegative(),
  sourceTimeMs: z.number().finite().nonnegative(), version: z.string().regex(/^[a-f0-9]{64}$/u) });
export const ReferencePhaseEvidenceSchema = z.strictObject({
  stage: z.enum(['heel', 'settle']),
  source: address, sourceActionId: IdSchema, sourceActionHash: z.string().regex(/^[a-f0-9]{64}$/u),
  installedPolicyHash: z.string().regex(/^[a-f0-9]{64}$/u),
  targetChannelsHash: z.string().regex(/^[a-f0-9]{64}$/u),
  target: address,
  originalStart: anchor, originalEnd: anchor,
  targetStartMs: MillisecondsSchema, targetEndMs: MillisecondsSchema,
  sourceStartMs: MillisecondsSchema, sourceEndMs: MillisecondsSchema,
  playbackRate: z.number().positive().finite(),
  partIds: z.array(IdSchema).max(24), boneIds: z.array(IdSchema).max(24),
}).refine(row => row.targetStartMs < row.targetEndMs && row.sourceStartMs < row.sourceEndMs &&
  row.originalStart.frame < row.originalEnd.frame, 'Phase anchors must form a forward interval.');
export type ReferencePhaseEvidence = z.infer<typeof ReferencePhaseEvidenceSchema>;
