import { z } from 'zod';
import { IdSchema } from './common';

export const ActionReferenceRegionSchema = z.strictObject({
  x: z.number().min(0).max(1), y: z.number().min(0).max(1),
  width: z.number().positive().max(1), height: z.number().positive().max(1),
}).refine(region => region.x + region.width <= 1 + 1e-8 && region.y + region.height <= 1 + 1e-8,
'Reference region must lie inside the source image.');
export type ActionReferenceRegion = z.infer<typeof ActionReferenceRegionSchema>;

const ReferenceTime = z.number().finite().nonnegative();

export const ActionReferenceSelectionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('video'), assetId: IdSchema, startMs: ReferenceTime, sampleIndex: z.number().int().nonnegative().optional(), region: ActionReferenceRegionSchema.optional() }),
  z.strictObject({ kind: z.literal('stills'), assetIds: z.array(IdSchema).min(2).max(1200),
    fps: z.number().int().min(1).max(120), startMs: ReferenceTime, sampleIndex: z.number().int().nonnegative().optional(), region: ActionReferenceRegionSchema.optional() }),
]);

export type ActionReferenceSelection = z.infer<typeof ActionReferenceSelectionSchema>;

export const ActionReferenceSourceSchema = z.strictObject({
  selection: ActionReferenceSelectionSchema,
  sourceHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/u)).min(1).max(1200),
  firstFrame: z.number().int().nonnegative(),
  lastFrame: z.number().int().nonnegative(),
}).refine(source => source.firstFrame <= source.lastFrame &&
  source.sourceHashes.length === (source.selection.kind === 'video' ? 1 : source.selection.assetIds.length),
'Reference frame range or verified asset identities are inconsistent.');
