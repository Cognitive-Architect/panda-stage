import { z } from 'zod';

const layerIds = (limit: number) => z.array(z.uuid()).min(1).max(limit)
  .refine(values => new Set(values).size === values.length);
// Expanding a group freezes its prior scope; this list is not a manual multi-select.
export const MAX_FLATTENED_ADJUSTMENT_TARGETS = 4096;
const exact = layerIds(64), inherited = layerIds(MAX_FLATTENED_ADJUSTMENT_TARGETS);
export const LayerAdjustmentScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('objects'), layerIds: exact }),
  z.strictObject({ kind: z.literal('below'), layerIds: inherited.optional() }),
  z.strictObject({ kind: z.literal('mask'), maskLayerId: z.uuid(), layerIds: inherited.optional() }),
]);
export const LayerAdjustmentSchema = z.strictObject({ enabled: z.boolean(), scope: LayerAdjustmentScopeSchema });
export type LayerAdjustment = z.infer<typeof LayerAdjustmentSchema>;
