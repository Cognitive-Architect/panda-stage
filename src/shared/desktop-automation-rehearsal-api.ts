import { z } from 'zod';

export const RehearsalSelectorSchema = z.union([z.strictObject({ field: z.string().min(1).max(100)
  .refine(field => !['__proto__', 'constructor', 'prototype'].includes(field)) }),
  z.strictObject({ id: z.string().min(1).max(100) }), z.strictObject({ track: z.string().min(1).max(240) }), z.strictObject({ timeMs: z.number().nonnegative() })]);
const pick = z.strictObject({ candidateId: z.uuid(), paths: z.array(z.array(RehearsalSelectorSchema).min(1).max(32)).min(1).max(256) });
const scope = { session: z.strictObject({ sessionId: z.uuid(), projectId: z.uuid(), instanceId: z.number().int().nonnegative() }) };

export function makeDesktopRehearsalSchema<T extends z.ZodType>(operation: T) {
  const variant = z.strictObject({ label: z.string().trim().min(1).max(120), operations: z.array(operation).min(1).max(32) });
  return z.strictObject({ name: z.literal('rehearsal'), ...scope, action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('start'), expectedRevision: z.number().int().nonnegative(),
      goal: z.string().trim().min(1).max(240), shotIds: z.array(z.uuid()).min(1).max(32), variants: z.array(variant).min(1).max(32) }),
    z.strictObject({ kind: z.literal('derive'), setId: z.uuid(), candidateId: z.uuid(), variant }),
    z.strictObject({ kind: z.literal('compare'), setId: z.uuid(), candidateIds: z.array(z.uuid()).min(1).max(32), includeValues: z.boolean().optional() }),
    z.strictObject({ kind: z.literal('combine'), setId: z.uuid(), label: z.string().trim().min(1).max(120),
      picks: z.array(pick).min(1).max(32) }),
    z.strictObject({ kind: z.literal('preview'), setId: z.uuid(), candidateId: z.uuid(), shotId: z.uuid() }),
    z.strictObject({ kind: z.literal('confirm'), setId: z.uuid(), candidateId: z.uuid(), expectedRevision: z.number().int().nonnegative(), directorNote: z.string().trim().min(1).max(160).optional() }),
    z.strictObject({ kind: z.literal('extract-motion'), setId: z.uuid(), candidateId: z.uuid(),
      expectedRevision: z.number().int().nonnegative(), shotId: z.uuid(), layerId: z.uuid(),
      title: z.string().trim().min(1).max(120), startMs: z.number().int().nonnegative(), endMs: z.number().int().positive() }),
    z.strictObject({ kind: z.literal('release'), setId: z.uuid(), candidateId: z.uuid().optional() }),
  ]) });
}
