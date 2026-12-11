import { z } from 'zod';
import { AssetImportProjectRequestSchema } from './asset-import-api';
import { ExternalAppearanceApplyResponseSchema } from './character-appearance-api';

export const GenesisHealthRequestSchema = z.strictObject({
  projectRoot: z.string().trim().min(1).max(32767), projectId: z.uuid(), openInstanceId: z.number().int().positive(),
  assetIds: z.array(z.uuid()).max(40),
});
export const GenesisHealthResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(false), message: z.string() }),
  z.strictObject({ ok: z.literal(true),
    health: z.record(z.uuid(), z.enum(['ready', 'missing', 'damaged', 'unavailable'])) }),
]);
export const GenesisRestoreRequestSchema = AssetImportProjectRequestSchema.extend({
  assetId: z.uuid(), operationId: z.uuid(), openInstanceId: z.number().int().positive(), checkOnly: z.boolean().optional(),
}).strict();
export const GenesisRestoreResponseSchema = ExternalAppearanceApplyResponseSchema;
export type GenesisRestoreRequest = z.infer<typeof GenesisRestoreRequestSchema>;
export type GenesisRestoreResponse = z.infer<typeof GenesisRestoreResponseSchema>;
export type GenesisHealthRequest = z.infer<typeof GenesisHealthRequestSchema>;
export type GenesisHealthResponse = z.infer<typeof GenesisHealthResponseSchema>;

export const GenesisCompletionChoiceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('visual'), shotId: z.uuid(), layerId: z.uuid(), assetId: z.uuid().optional() }),
  z.strictObject({ kind: z.literal('character'), characterId: z.uuid(), assetId: z.uuid().optional() }),
  z.strictObject({ kind: z.literal('arrangement'), shotId: z.uuid(), intentId: z.uuid(), source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('audio'), assetId: z.uuid(), offsetMs: z.number().int().nonnegative().optional(), shorten: z.boolean().optional() }),
    z.strictObject({ kind: z.literal('action'), actionId: z.uuid() }),
  ]) }),
]);
