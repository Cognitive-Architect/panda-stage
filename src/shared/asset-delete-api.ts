import { z } from 'zod';
import { ProjectSchema } from '../domain/models/project';

const FileSystemPathSchema = z.string().trim().min(1).max(32_767);
const RevisionSchema = z.number().int().nonnegative();

export const AssetReferenceSchema = z
  .object({
    kind: z.enum([
      'character-base',
      'character-body',
      'character-head',
      'character-part',
      'character-part-instance',
      'character-part-attachment',
      'expression-tone-source',
      'character-expression',
      'character-mouth',
      'shot-background',
      'shot-layer',
      'shot-clip-visual',
      'shot-storyboard',
      'editorial-audio',
      'editorial-watermark',
      'shot-template-background',
      'shot-template-layer',
      'shot-template-clip-visual',
      'shot-template-audio',
      'audio-clip',
      'dialogue-audio',
      'animation-frame',
      'animation-structure',
      'shared-scene-member',
    ]),
    path: z.string().trim().min(1).max(500),
    label: z.string().trim().min(1).max(500),
  })
  .strict();

export const AssetDeleteRequestSchema = z
  .object({
    projectRoot: FileSystemPathSchema,
    project: ProjectSchema,
    baseRevision: RevisionSchema,
    assetId: z.uuid(),
  })
  .strict();

export const AssetDeleteErrorCodeSchema = z.enum([
  'ASSET_DELETE_INVALID_REQUEST',
  'ASSET_DELETE_PROJECT_NOT_FOUND',
  'ASSET_DELETE_PROJECT_MISMATCH',
  'ASSET_DELETE_STALE_REVISION',
  'ASSET_DELETE_ASSET_NOT_FOUND',
  'ASSET_DELETE_REFERENCED',
  'ASSET_DELETE_FAILED',
  'ASSET_DELETE_ROLLBACK_FAILED',
]);

export const AssetDeleteResponseSchema = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      project: ProjectSchema,
      baseRevision: RevisionSchema,
      savedRevision: RevisionSchema,
      deletedAssetId: z.uuid(),
      cleanupResidualPaths: z.array(FileSystemPathSchema).max(2),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: z
        .object({
          code: AssetDeleteErrorCodeSchema,
          message: z.string().trim().min(1).max(1_000),
          projectRoot: FileSystemPathSchema,
          assetId: z.string().trim().min(1).max(200),
          references: z.array(AssetReferenceSchema).max(1_000).optional(),
          currentProject: ProjectSchema.optional(),
          currentRevision: RevisionSchema.optional(),
          residualPaths: z.array(FileSystemPathSchema).max(2).optional(),
        })
        .strict(),
    })
    .strict(),
]);

export type AssetDeleteRequest = z.infer<
  typeof AssetDeleteRequestSchema
>;
export type AssetDeleteResponse = z.infer<
  typeof AssetDeleteResponseSchema
>;
export type AssetDeleteErrorCode = z.infer<
  typeof AssetDeleteErrorCodeSchema
>;

export const BatchAssetDeleteRequestSchema = z
  .object({
    projectRoot: FileSystemPathSchema,
    project: ProjectSchema,
    baseRevision: RevisionSchema,
    assetIds: z.array(z.uuid()).max(1_000),
  })
  .strict();

export const BatchAssetDeleteSkipSchema = z
  .object({
    assetId: z.string().trim().min(1).max(200),
    code: z.enum(['not-found', 'referenced', 'shared-file']),
    reason: z.string().trim().min(1).max(1_000),
    references: z.array(AssetReferenceSchema).max(1_000).optional(),
  })
  .strict();

export const BatchAssetDeleteResponseSchema = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      project: ProjectSchema,
      baseRevision: RevisionSchema,
      savedRevision: RevisionSchema,
      deletedAssetIds: z.array(z.uuid()).max(1_000),
      skipped: z.array(BatchAssetDeleteSkipSchema).max(1_000),
      cleanupResidualPaths: z.array(FileSystemPathSchema).max(2_000),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: z
        .object({
          code: AssetDeleteErrorCodeSchema,
          message: z.string().trim().min(1).max(1_000),
          projectRoot: FileSystemPathSchema,
          assetId: z.string().trim().min(1).max(200),
          references: z.array(AssetReferenceSchema).max(1_000).optional(),
          currentProject: ProjectSchema.optional(),
          currentRevision: RevisionSchema.optional(),
          residualPaths: z.array(FileSystemPathSchema).max(2_000).optional(),
        })
        .strict(),
    })
    .strict(),
]);

export type BatchAssetDeleteRequest = z.infer<
  typeof BatchAssetDeleteRequestSchema
>;
export type BatchAssetDeleteSkip = z.infer<typeof BatchAssetDeleteSkipSchema>;
export type BatchAssetDeleteResponse = z.infer<
  typeof BatchAssetDeleteResponseSchema
>;
