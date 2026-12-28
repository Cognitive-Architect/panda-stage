import { z } from 'zod';
import { AssetSchema } from '../domain/models/asset';
import { ProjectSchema } from '../domain/models/project';

const FileSystemPathSchema = z.string().trim().min(1).max(32_767);
const RevisionSchema = z.number().int().nonnegative();
export const SelectedSourceVersionSchema = z.string().min(1).max(256);

export const LibraryPsdSourceSchema = z.strictObject({
  libraryToken: z.uuid(), relativePath: FileSystemPathSchema, sourceVersion: SelectedSourceVersionSchema,
});
export type LibraryPsdSource = z.infer<typeof LibraryPsdSourceSchema>;
export const PsdLayerPathSchema = z.array(z.int().nonnegative()).min(1).max(13);
export const PsdLayerPathsSchema = z.array(PsdLayerPathSchema).min(1).max(48);

export function declaredMimeTypeForAssetPath(
  filePath: string,
): string | null {
  const normalized = filePath.trim().toLowerCase();
  if (normalized.endsWith('.png')) return 'image/png';
  if (
    normalized.endsWith('.jpg') ||
    normalized.endsWith('.jpeg')
  ) {
    return 'image/jpeg';
  }
  if (normalized.endsWith('.webp')) return 'image/webp';
  if (normalized.endsWith('.svg')) return 'image/svg+xml';
  if (normalized.endsWith('.mp3')) return 'audio/mpeg';
  if (normalized.endsWith('.wav')) return 'audio/wav';
  if (normalized.endsWith('.mp4') || normalized.endsWith('.mov')) return 'video/mp4';
  if (normalized.endsWith('.webm')) return 'video/webm';
  if (normalized.endsWith('.gif')) return 'image/gif';
  return null;
}

export const ReferenceMediaRangeSchema = z.strictObject({
  startMs: z.number().int().nonnegative().max(86_400_000),
  endMs: z.number().int().positive().max(86_400_000),
}).refine(({ startMs, endMs }) => endMs > startMs && endMs - startMs <= 60_000,
'Reference interval must be positive and at most 60 seconds.');
export type ReferenceMediaRange = z.infer<typeof ReferenceMediaRangeSchema>;

export const AssetImportCandidateSchema = z
  .object({
    sourcePath: FileSystemPathSchema,
    declaredMimeType: z.string().trim().min(1).max(200),
    expectedSourceVersion: SelectedSourceVersionSchema.optional(),
    referenceRange: ReferenceMediaRangeSchema.optional(),
  })
  .strict();

export const AssetImportProjectRequestSchema = z
  .object({
    projectRoot: FileSystemPathSchema,
    project: ProjectSchema,
    baseRevision: RevisionSchema,
    referenceRange: ReferenceMediaRangeSchema.optional(),
  })
  .strict();

export const AssetImportDroppedRequestSchema =
  AssetImportProjectRequestSchema.extend({
    candidates: z.array(AssetImportCandidateSchema).min(1).max(100),
  }).strict();

export const AssetImportResultStatusSchema = z.enum([
  'imported',
  'duplicate',
  'rejected',
  'failed',
]);

export const AssetImportResultCodeSchema = z.enum([
  'ASSET_IMPORT_UNSUPPORTED_TYPE',
  'ASSET_IMPORT_DECLARED_TYPE_MISMATCH',
  'ASSET_IMPORT_INVALID_CONTENT',
  'ASSET_IMPORT_SOURCE_UNREADABLE',
  'ASSET_IMPORT_SOURCE_CHANGED',
  'ASSET_IMPORT_COPY_FAILED',
  'ASSET_IMPORT_SAVE_FAILED',
]);

export const AssetImportResultSchema = z
  .object({
    sourceName: z.string().trim().min(1).max(260),
    status: AssetImportResultStatusSchema,
    sha256: z.string().regex(/^[0-9a-f]{64}$/u).nullable(),
    asset: AssetSchema.nullable(),
    duplicateOfAssetId: z.uuid().nullable(),
    code: AssetImportResultCodeSchema.nullable(),
    message: z.string().trim().min(1),
  })
  .strict();

export const AssetImportErrorCodeSchema = z.enum([
  'ASSET_IMPORT_PROJECT_MISMATCH',
  'ASSET_IMPORT_PROJECT_INVALID',
  'ASSET_IMPORT_STALE_REVISION',
  'ASSET_IMPORT_ROLLBACK_FAILED',
  'ASSET_IMPORT_OPERATION_FAILED',
]);

export const AssetImportErrorSchema = z
  .object({
    code: AssetImportErrorCodeSchema,
    message: z.string().trim().min(1),
    projectRoot: FileSystemPathSchema,
    currentProject: ProjectSchema.optional(),
    currentRevision: RevisionSchema.optional(),
    residualPaths: z.array(FileSystemPathSchema).max(100).optional(),
  })
  .strict();

export const AssetImportResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      status: z.literal('completed'),
      project: ProjectSchema,
      baseRevision: RevisionSchema,
      savedRevision: RevisionSchema,
      projectChanged: z.boolean(),
      results: z.array(AssetImportResultSchema).min(1),
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      status: z.literal('cancelled'),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: AssetImportErrorSchema,
    })
    .strict(),
]);

export type AssetImportCandidate = z.infer<
  typeof AssetImportCandidateSchema
>;
export type AssetImportProjectRequest = z.infer<
  typeof AssetImportProjectRequestSchema
>;
export type AssetImportDroppedRequest = z.infer<
  typeof AssetImportDroppedRequestSchema
>;
export type AssetImportResult = z.infer<typeof AssetImportResultSchema>;
export type AssetImportResultCode = z.infer<
  typeof AssetImportResultCodeSchema
>;
export type AssetImportResponse = z.infer<typeof AssetImportResponseSchema>;
