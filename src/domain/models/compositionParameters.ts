import { z } from 'zod';
import { IdSchema, NameSchema } from './common';

const color = z.string().regex(/^#[\da-f]{6}$/iu);
const text = z.string().trim().min(1).max(500);
export const CompositionParameterTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('subtitle-text'), dialogueId: IdSchema }),
  z.strictObject({ kind: z.literal('subtitle-color'), dialogueId: IdSchema }),
  z.strictObject({ kind: z.literal('opacity'), layerId: IdSchema }),
  z.strictObject({ kind: z.literal('actor'), layerId: IdSchema }),
  z.strictObject({ kind: z.literal('audio-offset'), clipId: IdSchema }),
]);
export const CompositionParameterSchema = z.strictObject({ id: IdSchema, name: NameSchema, target: CompositionParameterTargetSchema });
export const CompositionParameterValueSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('subtitle-text'), text }),
  z.strictObject({ kind: z.literal('subtitle-color'), color }),
  z.strictObject({ kind: z.literal('opacity'), opacity: z.number().finite().min(0).max(1) }),
  z.strictObject({ kind: z.literal('actor'), characterId: IdSchema }),
  z.strictObject({ kind: z.literal('audio-offset'), milliseconds: z.number().int().nonnegative().safe() }),
]);
export const CompositionParameterOverridesSchema = z.record(IdSchema, CompositionParameterValueSchema);
export type CompositionParameter = z.infer<typeof CompositionParameterSchema>;
export type CompositionParameterTarget = z.infer<typeof CompositionParameterTargetSchema>;
export type CompositionParameterValue = z.infer<typeof CompositionParameterValueSchema>;
