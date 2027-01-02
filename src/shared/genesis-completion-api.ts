import { CharacterAppearanceInputSchema } from './character-appearance-api';
import { CreativeIntentSourceSchema } from './creative-intent-source';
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
  z.strictObject({ kind: z.literal('character'), characterId: z.uuid(), assetId: z.uuid().optional(),
    legacyFaceChoices: z.record(z.uuid(), z.union([z.literal('default'), z.uuid()])).optional(),
    appearance: CharacterAppearanceInputSchema.optional() }),
  z.strictObject({ kind: z.literal('face'), characterId: z.uuid(), sourceAssetId: z.uuid(), assetId: z.uuid() }),
  z.strictObject({ kind: z.literal('voice'), shotId: z.uuid(), dialogueId: z.uuid(), assetId: z.uuid() }),
  z.strictObject({ kind: z.literal('arrangement'), shotId: z.uuid(), intentId: z.uuid(), source: CreativeIntentSourceSchema }),
]);

export const AssetFolderRelinkScopeSchema = z.strictObject({
  projectRoot: z.string().trim().min(1).max(32767), projectId: z.uuid(), openInstanceId: z.int().positive(), revision: z.int().nonnegative(),
});
const relinkCandidate = z.strictObject({ id: z.uuid(), label: z.string().min(1).max(32767) });
const relinkRow = z.strictObject({ actorSource: z.literal(true).optional(), assetId: z.uuid(), name: z.string(),
  status: z.enum(['matched', 'ambiguous', 'conflict', 'missing', 'unverified']),
  candidates: z.array(relinkCandidate), sameNameConflicts: z.int().nonnegative(),
});
export const AssetFolderRelinkRequestSchema = AssetFolderRelinkScopeSchema;
export const AssetFolderRelinkResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(false), message: z.string() }),
  z.strictObject({ ok: z.literal(true), token: z.uuid(), rows: z.array(relinkRow), scanLimited: z.boolean() }),
]);
export const AssetFolderRelinkApplySchema = AssetFolderRelinkScopeSchema.extend({ token: z.uuid(), choices: z.array(z.strictObject({ assetId: z.uuid(), candidateId: z.uuid() })).max(4096) }).strict();
export const AssetFolderRelinkApplyResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(false), message: z.string() }),
  z.strictObject({ ok: z.literal(true), rows: z.array(z.strictObject({ assetId: z.uuid(), status: z.enum(['restored', 'unavailable', 'already-available']) })) }),
]);
export type AssetFolderRelinkScope = z.infer<typeof AssetFolderRelinkScopeSchema>;
export type AssetFolderRelinkResponse = z.infer<typeof AssetFolderRelinkResponseSchema>;
export type AssetFolderRelinkApply = z.infer<typeof AssetFolderRelinkApplySchema>;
export type AssetFolderRelinkApplyResponse = z.infer<typeof AssetFolderRelinkApplyResponseSchema>;
