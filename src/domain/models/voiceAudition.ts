import { z } from 'zod';
import { MillisecondsSchema } from './common';

const label = z.string().trim().min(1).max(32);
const range = z.strictObject({ startMs: MillisecondsSchema, endMs: MillisecondsSchema }).refine(row => row.startMs < row.endMs);
const target = z.strictObject({ dialogueId: z.uuid(), range: range.optional() });
const source = z.strictObject({
  shotId: z.uuid(), dialogueId: z.uuid(), range: range.optional(),
  gain: z.number().finite().min(0.01).max(1).optional(),
});
const pair = z.strictObject({ recordings: z.array(source).min(1).max(2) });
export const VoiceAuditionInputSchema = z.strictObject({
  shotId: z.uuid(), targets: z.array(target).min(1).max(2),
  pairs: z.array(pair).min(2).max(8),
  level: z.enum(['match', 'manual']).optional(),
}).refine(row => new Set(row.targets.map(target => target.dialogueId)).size === row.targets.length &&
  row.pairs.every(pair => pair.recordings.length === row.targets.length), 'Each pair must include one recording per selected line.');
export const VoiceSampleSearchSchema = z.strictObject({
  query: z.string().trim().max(120).optional(),
  voice: label.optional(), pace: label.optional(), accent: label.optional(), performance: label.optional(),
  offset: z.number().int().min(0).max(100000).default(0),
});
export type VoiceAuditionInput = z.infer<typeof VoiceAuditionInputSchema>;
export type VoiceSampleSearch = z.infer<typeof VoiceSampleSearchSchema>;
