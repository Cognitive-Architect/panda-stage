import { z } from 'zod';
import { ProjectSchema } from '../domain/models/project';

export const CharacterAppearanceShape = {
  characterId: z.uuid(),
  rigAppearance: z.enum(['whole', 'restore']).optional(),
  rigDonorId: z.uuid().optional(),
  requireCompletePerformance: z.boolean().optional(),
  rigSupplement: z.strictObject({ partIds: z.array(z.uuid()).max(128),
    hidePartIds: z.array(z.uuid()).max(128).optional(), jointIds: z.array(z.uuid()).min(1).max(128).optional() })
    .refine(input => input.jointIds ? !input.partIds.length && !input.hidePartIds?.length : input.partIds.length > 0).optional(),
  recoveryMapping: z.strictObject({ parts: z.record(z.uuid(), z.uuid()).optional(),
    bones: z.record(z.uuid(), z.uuid()).optional() }).optional(),
  scope: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('project') }),
    z.strictObject({ kind: z.literal('shot'), shotId: z.uuid() }),
    z.strictObject({ kind: z.literal('instance'), shotId: z.uuid(), layerId: z.uuid() }),
  ]).optional(),
  choices: z.array(z.object({
    slot: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('whole') }).strict(),
      z.object({ kind: z.literal('part'), partId: z.uuid() }).strict(),
    ]),
    assetId: z.uuid(),
  }).strict()).max(128),
  wholeAdjustment: z.object({
    scale: z.number().min(0.05).max(8),
    offsetX: z.number().finite(),
    offsetY: z.number().finite(),
    fit: z.enum(['contain', 'native', 'height', 'width']).optional(),
  }).strict().optional(),
  promote: z.boolean().optional(),
  legacyFaceChoices: z.record(z.uuid(), z.union([z.literal('default'), z.uuid()])).optional(),
};
export const CharacterAppearanceInputSchema = z.strictObject(CharacterAppearanceShape);

const session = {
  projectRoot: z.string().trim().min(1).max(32767),
  project: ProjectSchema,
  baseRevision: z.number().int().nonnegative(),
  openInstanceId: z.number().int().nonnegative(),
  sourceToken: z.uuid(),
  input: CharacterAppearanceInputSchema,
};

export const ExternalAppearancePlanRequestSchema = z.strictObject(session);
export const ExternalAppearanceApplyRequestSchema = z.strictObject({
  ...session, operationId: z.uuid(), checkOnly: z.boolean().optional(),
});

const failure = z.strictObject({
  ok: z.literal(false), message: z.string(), uncertain: z.boolean().optional(),
});
export const ExternalAppearancePlanResponseSchema = z.union([failure, z.strictObject({
  ok: z.literal(true), shotIds: z.array(z.uuid()), layerIds: z.array(z.uuid()),
  affectedLayers: z.number(), overriddenLayers: z.number(), retainedFrozenLayers: z.number(), templateCount: z.number(),
  legacyFaces: z.array(z.strictObject({ sourceAssetId: z.uuid(), labels: z.array(z.string()), selection: z.string().nullable() })),
  hasChanges: z.boolean(),
  completePerformanceProblems: z.array(z.string()).optional(),
  skippedLayers: z.array(z.strictObject({ layerId: z.uuid(), name: z.string(), reason: z.string() })).optional(),
  performance: z.strictObject({ pausedTracks: z.number(), pausedActions: z.number(), restoredTracks: z.number(),
    restoredActions: z.number(), pausedAttachments: z.number(), retainedAttachments: z.number(),
    mappedParts: z.number(), mappedBones: z.number(), conflicts: z.array(z.string()) }).optional(),
})]);
export const ExternalAppearanceApplyResponseSchema = z.union([failure, z.strictObject({
  ok: z.literal(true), project: ProjectSchema, operationId: z.uuid(), savedRevision: z.number().int().nonnegative(),
})]);

export type ExternalAppearancePlanRequest = z.infer<typeof ExternalAppearancePlanRequestSchema>;
export type ExternalAppearancePlanResponse = z.infer<typeof ExternalAppearancePlanResponseSchema>;
export type ExternalAppearanceApplyRequest = z.infer<typeof ExternalAppearanceApplyRequestSchema>;
export type ExternalAppearanceApplyResponse = z.infer<typeof ExternalAppearanceApplyResponseSchema>;

export const ExternalAppearanceImageRequestSchema = z.strictObject({
  projectRoot: session.projectRoot, sourceToken: session.sourceToken,
  assetId: z.uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type ExternalAppearanceImageRequest = z.infer<typeof ExternalAppearanceImageRequestSchema>;
