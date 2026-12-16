import { z } from 'zod';

const ids = z.array(z.uuid()).min(1).max(64).refine(values => new Set(values).size === values.length);
export const LayerAdjustmentScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('objects'), layerIds: ids }),
  z.strictObject({ kind: z.literal('below'), layerIds: ids.optional() }),
  z.strictObject({ kind: z.literal('mask'), maskLayerId: z.uuid(), layerIds: ids.optional() }),
]);
export const LayerAdjustmentSchema = z.strictObject({ enabled: z.boolean(), scope: LayerAdjustmentScopeSchema });
export type LayerAdjustment = z.infer<typeof LayerAdjustmentSchema>;
