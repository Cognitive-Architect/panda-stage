import { z } from 'zod';
import { IdSchema, NameSchema } from './common';
import { ShotMixReceiptSchema } from './shotMix';
import { EnvironmentReceiptSchema } from './environmentTake';

export const RehearsalSelectorSchema = z.union([z.strictObject({ field: z.string().min(1).max(100)
  .refine(field => !['__proto__', 'constructor', 'prototype'].includes(field)) }),
  z.strictObject({ id: z.string().min(1).max(100) }), z.strictObject({ track: z.string().min(1).max(240) }), z.strictObject({ timeMs: z.number().nonnegative() })]);

export type RehearsalSelector = z.infer<typeof RehearsalSelectorSchema>;

/** Relative to the current Shot. Omitting value means removal of a field or key.
 * A take never owns the enclosing Shot identity, name or its scene link. */
const Override = z.strictObject({
  path: z.array(RehearsalSelectorSchema).min(1).refine(([first]) => first && 'field' in first &&
    !['id', 'name', 'sharedSceneLink'].includes(first.field)),
  value: z.json().optional(),
});

export const ShotTakeSetSchema = z.strictObject({
  shotId: IdSchema,
  activeId: IdSchema,
  takes: z.array(z.strictObject({ id: IdSchema, name: NameSchema, overrides: z.array(Override),
    mix: ShotMixReceiptSchema.optional(), environment: EnvironmentReceiptSchema.optional() })).min(1),
}).refine(({ activeId, takes }) =>
  takes.some(item => item.id === activeId && !item.overrides.length) &&
  new Set(takes.map(item => item.id)).size === takes.length &&
  new Set(takes.map(item => item.name)).size === takes.length, '镜头方案须有唯一名称和当前方案。');
export type ShotTakeSet = z.infer<typeof ShotTakeSetSchema>;
export type ShotTake = ShotTakeSet['takes'][number];

export const ShotTakeActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('fork'), name: NameSchema }),
  z.strictObject({ kind: z.literal('switch'), takeId: IdSchema }),
  z.strictObject({ kind: z.literal('rename'), takeId: IdSchema, name: NameSchema }),
  z.strictObject({ kind: z.literal('delete'), takeId: IdSchema, confirm: z.literal(true) }),
]);
export type ShotTakeAction = z.infer<typeof ShotTakeActionSchema>;
