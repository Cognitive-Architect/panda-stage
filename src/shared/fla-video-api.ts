import { z } from 'zod';
import { AudioAssetSchema, VideoAssetSchema } from '../domain/models/asset';
import { LayerSchema } from '../domain/models/layer';
import { ProjectSchema } from '../domain/models/project';

export const FLA_VIDEO_PREVIEW_MAX_BYTES = 24 * 1024 * 1024;

export const FlaVideoPreviewRequestSchema = z.strictObject({
  sessionId: z.uuid(),
  requestId: z.uuid(),
  videoName: z.string().trim().min(1).max(500),
  mode: z.enum(['video', 'frame']),
});
export const FlaVideoPreviewCancelSchema = FlaVideoPreviewRequestSchema.pick({ sessionId: true, requestId: true });
export const FlaVideoPreviewResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    bytes: z.instanceof(Uint8Array).refine((value) => value.byteLength > 0 && value.byteLength <= FLA_VIDEO_PREVIEW_MAX_BYTES),
    mimeType: z.enum(['video/mp4', 'video/quicktime', 'image/png']),
  }),
  z.strictObject({
    ok: z.literal(false),
    message: z.string().trim().min(1).max(1_000),
  }),
]);
export type FlaVideoPreviewRequest = z.infer<typeof FlaVideoPreviewRequestSchema>;
export type FlaVideoPreviewResponse = z.infer<typeof FlaVideoPreviewResponseSchema>;

export const FlaVideoImportErrorCodeSchema = z.enum([
  'INVALID_REQUEST',
  'SESSION_NOT_FOUND',
  'STALE_PROJECT_REVISION',
  'VIDEO_IMPORT_FAILED',
  'VIDEO_IMPORT_CANCELLED',
]);

export const FlaVideoImportRequestSchema = z
  .object({
    sessionId: z.uuid(),
    videoName: z.string().trim().min(1).max(500),
    projectRoot: z.string().trim().min(1).max(32_767),
    project: ProjectSchema,
    baseRevision: z.number().int().nonnegative(),
    openInstanceId: z.number().int().positive(),
    shotId: z.uuid(),
    playbackMode: z.enum(['play-once', 'loop', 'single-frame']).optional(),
    startTimeMs: z.number().finite().min(0).optional(),
    trimStartMs: z.number().finite().min(0).optional(),
    trimEndMs: z.number().finite().min(0).optional(),
    heldFrameIndex: z.number().int().nonnegative().optional(),
    sourceFps: z.number().finite().positive().optional(),
    includeAudio: z.boolean().optional(),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
  })
  .strict();

export const FlaVideoImportErrorSchema = z
  .object({
    code: FlaVideoImportErrorCodeSchema,
    message: z.string().trim().min(1).max(1_000),
    projectRoot: z.string().trim().min(1).max(32_767),
    currentProject: ProjectSchema.optional(),
    currentRevision: z.number().int().nonnegative().optional(),
    residualPaths: z.array(z.string().trim().min(1).max(32_767)).max(64).optional(),
  })
  .strict();

export const FlaVideoImportResponseSchema = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      status: z.literal('completed'),
      project: ProjectSchema,
      baseRevision: z.number().int().nonnegative(),
      savedRevision: z.number().int().nonnegative(),
      videoAsset: VideoAssetSchema,
      layer: LayerSchema,
      audioAsset: AudioAssetSchema.optional(),
      audioClipId: z.uuid().optional(),
      audioClipIds: z.array(z.uuid()).max(256).optional(),
      diagnostics: z.array(z.string().trim().min(1).max(1_000)).max(32).optional(),
      reusedVideoAsset: z.boolean(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: FlaVideoImportErrorSchema,
    })
    .strict(),
]);

export type FlaVideoImportErrorCode = z.infer<typeof FlaVideoImportErrorCodeSchema>;
export type FlaVideoImportRequest = z.infer<typeof FlaVideoImportRequestSchema>;
export type FlaVideoImportResponse = z.infer<typeof FlaVideoImportResponseSchema>;
