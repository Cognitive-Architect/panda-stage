import { z } from 'zod';
import { GENESIS_BACKGROUNDS, GENESIS_PROPS } from '../domain/scene/genesisSceneNeeds';
import { ProjectSchema } from '../domain/models/project';
import { AssetImportProjectRequestSchema } from './asset-import-api';

const Color = z.string().regex(/^#[0-9a-f]{6}$/iu);
export const GenesisVisualArtSchema = z.strictObject({
  style: z.enum([...GENESIS_BACKGROUNDS, ...GENESIS_PROPS, 'solid', 'rectangle', 'circle', 'glow']),
  color: Color.optional(),
  size: z.number().int().min(16).max(512).optional(),
});
const Scope = { shotId: z.uuid() };
export const GenesisVisualEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('create'), ...Scope, art: GenesisVisualArtSchema, placeholder: z.boolean() }),
  z.strictObject({ kind: z.literal('restyle'), ...Scope, layerId: z.uuid(), art: GenesisVisualArtSchema }),
  z.strictObject({ kind: z.literal('replace'), ...Scope, layerId: z.uuid(), assetId: z.uuid(), keepPlaceholder: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('finish'), ...Scope, layerId: z.uuid() }),
]);
const Session = AssetImportProjectRequestSchema.extend({ openInstanceId: z.number().int().positive() });
const Failure = z.strictObject({ ok: z.literal(false), message: z.string(), uncertain: z.boolean().optional() });
export const GenesisVisualPlanRequestSchema = Session.extend({ edit: GenesisVisualEditSchema }).strict();
export const GenesisVisualCommitRequestSchema = Session.extend({ token: z.uuid(), checkOnly: z.boolean().optional() }).strict();
export const GenesisVisualPlanResponseSchema = z.discriminatedUnion('ok', [Failure, z.strictObject({
  ok: z.literal(true), token: z.uuid(), shotId: z.uuid(), layerId: z.uuid(), project: ProjectSchema, note: z.string().optional(),
})]);
export const GenesisVisualCommitResponseSchema = z.discriminatedUnion('ok', [Failure, z.strictObject({
  ok: z.literal(true), operationId: z.uuid(), shotId: z.uuid(), visualLayerId: z.uuid(),
  savedRevision: z.number().int().nonnegative(), project: ProjectSchema,
})]);
export type GenesisVisualArt = z.infer<typeof GenesisVisualArtSchema>;
export type GenesisVisualEdit = z.infer<typeof GenesisVisualEditSchema>;
export type GenesisVisualPlanRequest = z.infer<typeof GenesisVisualPlanRequestSchema>;
export type GenesisVisualPlanResponse = z.infer<typeof GenesisVisualPlanResponseSchema>;
export type GenesisVisualCommitRequest = z.infer<typeof GenesisVisualCommitRequestSchema>;
export type GenesisVisualCommitResponse = z.infer<typeof GenesisVisualCommitResponseSchema>;
