import { z } from 'zod';
import { IdSchema, NameSchema } from './common';

const Time = z.int().nonnegative().max(86_400_000);
export const SceneAngleSchema = z.enum(['wide', 'reaction', 'hand', 'prop']);
export type SceneAngle = z.infer<typeof SceneAngleSchema>;
export const SceneEditMoodSchema = z.enum(['comedy', 'suspense', 'action']);
const Picks = z.strictObject({
  angle: SceneAngleSchema, takeId: IdSchema.optional(),
});
const Cut = z.strictObject({ angle: SceneAngleSchema, sourceTimeMs: Time });
const SoundNote = z.strictObject({
  kind: z.enum(['sound-first', 'picture-first', 'hold']),
  sourceTimeMs: Time, note: z.string().trim().min(1).max(160),
});
const Recipe = z.strictObject({
  mood: SceneEditMoodSchema, firstAngle: SceneAngleSchema, cuts: z.array(Cut).max(24),
  soundNotes: z.array(SoundNote).max(24).optional(),
});
export const SceneCutRequestSchema = z.strictObject({
  sourceSequenceId: IdSchema, occurrenceId: IdSchema, name: NameSchema,
  angles: z.array(Picks).min(1).max(SceneAngleSchema.options.length).refine(rows => new Set(rows.map(row => row.angle)).size === rows.length),
  variants: z.tuple([Recipe, Recipe, Recipe]).refine(rows => new Set(rows.map(row => row.mood)).size === 3),
});
export const SceneCutReceiptSchema = Recipe.extend({
  cohortId: IdSchema, memberIds: z.tuple([IdSchema, IdSchema, IdSchema]).refine(ids => new Set(ids).size === 3), sourceSequenceId: IdSchema,
  occurrenceId: IdSchema, shotId: IdSchema, takeId: IdSchema, angles: z.array(Picks).min(1).max(SceneAngleSchema.options.length),
  durationMs: Time, cameraDigest: z.string().regex(/^[a-f0-9]{64}$/), sourceCameraDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
export const SceneCutEditSchema = z.strictObject({
  sequenceId: IdSchema, occurrenceId: IdSchema, atMs: Time, angle: SceneAngleSchema, replaceSourceTimeMs: Time.optional(),
});
export type SceneCutRequest = z.infer<typeof SceneCutRequestSchema>;
export type SceneCutReceipt = z.infer<typeof SceneCutReceiptSchema>;
export type SceneCutEdit = z.infer<typeof SceneCutEditSchema>;

/** Director-authored framing constrained to one occurrence's source-frame range. */
export const DirectorCameraRequestSchema = z.strictObject({
  sequenceId: IdSchema, occurrenceId: IdSchema, actorLayerId: IdSchema,
  startMs: Time, endMs: Time, framing: z.enum(['wide', 'medium', 'close']),
  horizontal: z.enum(['left', 'center', 'right']),
  followDelayFrames: z.int().min(0).max(24).optional(),
  focus: z.boolean(),
}).refine(row => row.endMs > row.startMs, '构图出点须晚于入点。');
export type DirectorCameraRequest = z.infer<typeof DirectorCameraRequestSchema>;
