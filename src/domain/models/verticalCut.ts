import { z } from 'zod';
import { IdSchema, NameSchema } from './common';

const Time = z.int().nonnegative().max(86_400_000);
const Unit = z.number().finite().min(0).max(1);
const box = z.strictObject({ x: Unit, y: Unit, width: Unit, height: Unit })
  .refine(row => row.width > 0 && row.height > 0 && row.x + row.width <= 1.000001 && row.y + row.height <= 1.000001);
export const VerticalCueKindSchema = z.enum(['hand', 'expression', 'prop', 'subtitle']);
export const VerticalCutSideSchema = z.enum(['before', 'after']);
const Cue = z.strictObject({ side: VerticalCutSideSchema, kind: VerticalCueKindSchema, box, note: z.string().trim().min(1).max(120).optional() });
const Side = z.strictObject({
  direction: z.enum(['left', 'right', 'center', 'unverified']).default('unverified'),
  eyeline: z.enum(['left', 'right', 'center', 'unverified']).default('unverified'),
  inOut: z.enum(['enters', 'leaves', 'holds', 'unverified']).default('unverified'),
  stage: z.string().trim().max(80).optional(),
  prop: z.string().trim().max(80).optional(),
});
export const VerticalCutRequestSchema = z.strictObject({
  sourceSequenceId: IdSchema, leftId: IdSchema, rightId: IdSchema, name: NameSchema,
  framing: z.strictObject({ fit: z.enum(['contain', 'cover']), cropPosition: Unit, subtitleAnchorY: z.number().min(.08).max(.92) }),
  intent: z.enum(['ordinary', 'preserve-axis-break', 'preserve-jump-cut']),
  before: Side, after: Side, cues: z.array(Cue).max(32),
});
export const VerticalInsertRequestSchema = z.strictObject({
  sequenceId: IdSchema, shotId: IdSchema, takeId: IdSchema.optional(), sourceInMs: Time, sourceOutMs: Time,
  clarifies: z.string().trim().min(3).max(160), approved: z.literal(true),
}).refine(row => row.sourceOutMs > row.sourceInMs && row.sourceOutMs - row.sourceInMs <= 8000, 'Choose a short, positive insert range (up to 8 s).');
export const VerticalCutReceiptSchema = VerticalCutRequestSchema.omit({ name: true, framing: true }).extend({
  profileId: IdSchema,
  observedAt: z.strictObject({ beforeMs: Time, afterMs: Time, beforeFrame: z.string().regex(/^[a-f0-9]{64}$/).optional(), afterFrame: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
  insert: z.strictObject({ occurrenceId: IdSchema, shotId: IdSchema, takeId: IdSchema.optional(),
    sourceInMs: Time, sourceOutMs: Time, atMs: Time, durationMs: Time, clarifies: z.string().trim().min(3).max(160) }).optional(),
});
export type VerticalCutRequest = z.infer<typeof VerticalCutRequestSchema>;
export type VerticalInsertRequest = z.infer<typeof VerticalInsertRequestSchema>;
