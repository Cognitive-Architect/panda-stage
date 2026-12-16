import { z } from 'zod';
import { TransformAnimationPropertySchema } from '../domain/models/animationKeys';

const time = z.number().int().min(0).max(86_400_000);
const address = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('shot-title') }),
  z.strictObject({ kind: z.literal('dialogue-text'), dialogueId: z.uuid() }),
  z.strictObject({ kind: z.literal('root-key'), layerId: z.uuid(), timeMs: time, property: TransformAnimationPropertySchema }),
]);

export const DirectorUnitRevisionSchema = z.strictObject({
  goal: z.string().trim().min(1).max(160),
  shotId: z.uuid(),
  target: address,
  candidates: z.array(z.strictObject({ id: z.string().regex(/^[a-zA-Z][\w-]{0,63}$/u),
    value: z.union([z.string().trim().min(1).max(8000), z.number().finite()]) })).min(1).max(5),
  select: z.string().regex(/^[a-zA-Z][\w-]{0,63}$/u),
  budget: z.strictObject({ maxCandidates: z.number().int().min(1).max(5), maxPlanningMs: z.number().int().min(1).max(5000) }),
}).refine(input => new Set(input.candidates.map(candidate => candidate.id)).size === input.candidates.length &&
  input.candidates.some(candidate => candidate.id === input.select) &&
  input.candidates.every(candidate => input.target.kind === 'root-key' ? typeof candidate.value === 'number'
    : typeof candidate.value === 'string' && (input.target.kind !== 'shot-title' || candidate.value.length <= 120)),
'Declare unique applicable candidates and explicitly select one.');

export type DirectorUnitRevision = z.infer<typeof DirectorUnitRevisionSchema>;
