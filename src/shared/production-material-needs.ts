import { z } from 'zod';

const base = { blockIndex: z.int().min(1).max(4000), name: z.string().trim().min(1).max(160) };
/** Explicit caller/author declarations, never inferred from a free sentence. */
export const ProductionMaterialNeedSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.enum(['effect', 'sfx', 'bgm']), assetId: z.uuid().optional() }),
  z.strictObject({ ...base, kind: z.literal('action'), castIndex: z.int().min(0).max(31), actionId: z.uuid().optional() }),
]);
export const ProductionMaterialNeedsSchema = z.array(ProductionMaterialNeedSchema).max(64);
export type ProductionMaterialNeed = z.infer<typeof ProductionMaterialNeedSchema>;
