import { z } from 'zod';
import { IdSchema, MillisecondsSchema } from './common';
import { ShotFinalSchema } from './shotFinal';
import { EffectRetimeAudioPolicySchema } from './effectCue';

export const ArsenalNoteCategorySchema = z.enum(['choice', 'rejected', 'repair', 'missing', 'protect', 'next']);
const content = { category: ArsenalNoteCategorySchema, text: z.string().trim().min(1).max(1000) };
const location = { timeMs: MillisecondsSchema, layerId: IdSchema.optional() };
const RepairOutcome = z.enum(['unverified', 'not-improved', 'director-confirmed']);
// An adopted native rework carries exact authored before/after inputs and a
// source-shot locator, not a stored image or proof of visual improvement.
const NativeRework = z.strictObject({
  kind: z.literal('source-cue-retime'), markId: IdSchema, cueId: IdSchema, layerId: IdSchema,
  fromMs: MillisecondsSchema, toMs: MillisecondsSchema, deltaFrames: z.int().min(-240).max(240),
  fps: z.number().positive(), audioPolicy: EffectRetimeAudioPolicySchema.optional(), pictureEvidence: z.literal('locator-only'),
}).refine(row => row.fromMs !== row.toMs && row.deltaFrames !== 0);
const RepairJudgment = z.strictObject({ source: z.enum(['agent', 'director']), outcome: RepairOutcome,
  comment: content.text.optional(),
}).refine(row => row.outcome !== 'director-confirmed' || row.source === 'director');
const RepairAttempt = z.strictObject({ id: IdSchema, source: z.enum(['agent', 'director']),
  problem: content.text, solution: content.text, outcome: RepairOutcome, noteVersionAtAttempt: ShotFinalSchema, before: ShotFinalSchema, after: ShotFinalSchema,
  nativeRework: NativeRework.optional(), judgment: RepairJudgment.optional(),
}).refine(row => row.before.shotId === row.after.shotId && row.noteVersionAtAttempt.shotId === row.before.shotId &&
  (row.outcome !== 'director-confirmed' || row.source === 'director') && (!row.judgment || !!row.nativeRework) && (!row.nativeRework || row.outcome === 'unverified'));
/** Local production notes. A matching version only means that the authored inputs still match. */
export const ArsenalNoteSchema = z.strictObject({
  id: IdSchema, source: z.enum(['agent', 'director']), ...content, ...location, version: ShotFinalSchema,
  repairHistory: z.array(RepairAttempt).min(1).max(16).optional(),
}).refine(note => note.repairHistory?.every(row => row.before.shotId === note.version.shotId) ?? true);
export type ArsenalNote = z.infer<typeof ArsenalNoteSchema>;
export const ArsenalNoteEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('add'), ...content, ...location }),
  z.strictObject({ kind: z.literal('revise'), id: IdSchema, ...content }),
  z.strictObject({ kind: z.literal('record-repair'), id: IdSchema, solution: content.text, outcome: RepairOutcome }),
  z.strictObject({ kind: z.literal('judge-repair'), id: IdSchema, attemptId: IdSchema, outcome: RepairOutcome, comment: content.text.optional() }),
  z.strictObject({ kind: z.literal('recheck'), id: IdSchema }),
  z.strictObject({ kind: z.literal('remove'), id: IdSchema }),
]);
export type ArsenalNoteEdit = z.infer<typeof ArsenalNoteEditSchema>;
