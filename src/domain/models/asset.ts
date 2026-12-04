import { z } from 'zod';
import {
  IdSchema,
  NameSchema,
  PositiveMillisecondsSchema,
  RelativeProjectPathSchema,
} from './common';

const ImageAssetUsageV22Schema = z.enum([
  'uncategorized',
  'background',
  'character',
  'prop',
  'effect',
]);

export const AudioAssetUsageSchema = z.enum([
  'uncategorized',
  'dialogue',
  'bgm',
  'sfx',
]);

const AssetKeywordsV22Schema = z
  .array(z.string().trim().min(1).max(32))
  .max(8)
  .superRefine((keywords, context) => {
    const seen = new Set<string>();
    keywords.forEach((keyword, index) => {
      const normalized = keyword.toLowerCase();
      if (seen.has(normalized)) {
        context.addIssue({
          code: 'custom',
          message: 'Keywords must be unique, ignoring case.',
          path: [index],
        });
      }
      seen.add(normalized);
    });
  });

const AssetBaseShape = {
  id: IdSchema,
  name: NameSchema,
  relativePath: RelativeProjectPathSchema,
  mimeType: z.string().trim().min(1).max(200),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  metadata: z
    .discriminatedUnion('status', [
      z
        .object({
          status: z.literal('ready'),
          warnings: z
            .array(
              z
                .object({
                  code: z.enum([
                    'ASSET_IMAGE_TOO_LARGE',
                    'ASSET_THUMBNAIL_CACHE_UNAVAILABLE',
                  ]),
                  message: z.string().trim().min(1).max(500),
                })
                .strict(),
            )
            .max(10),
        })
        .strict(),
      z
        .object({
          status: z.literal('error'),
          code: z.enum([
            'ASSET_METADATA_FILE_UNREADABLE',
            'ASSET_METADATA_INVALID_IMAGE',
            'ASSET_METADATA_INVALID_AUDIO',
            'ASSET_METADATA_UNSUPPORTED_KIND',
          ]),
          message: z.string().trim().min(1).max(500),
        })
        .strict(),
    ])
    .optional(),
};

const FlaGraphicFrameSchema = z
  .object({
    definitionId: IdSchema,
    ordinal: z.number().int().nonnegative().max(100_000),
  })
  .strict();

const ImageAssetV16Shape = {
    ...AssetBaseShape,
    kind: z.literal('image'),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    usage: ImageAssetUsageV22Schema,
    keywords: AssetKeywordsV22Schema,
    flaSnapshot: z
      .object({
        sourceBasename: z.string().trim().min(1).max(260),
        sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
        targetName: z.string().trim().min(1).max(500),
        sourceLibraryItemName: z.string().trim().min(1).max(500).optional(),
        renderTargetId: z.string().trim().min(1).max(128),
        selectedFrameIndex: z.number().int().nonnegative(),
        previewSha256: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict()
      .optional(),
};

/** Exact image asset shape persisted by schema v16, before FLA Graphic frames. */
export const ImageAssetV16Schema = z.object(ImageAssetV16Shape).strict();

const ImageAssetV22Schema = z
  .object({
    ...ImageAssetV16Shape,
    /** Internal vector frame owned by a reusable FLA Graphic Definition. */
    flaGraphicFrame: FlaGraphicFrameSchema.optional(),
  })
  .strict()
  .superRefine((asset, context) => {
    if (asset.flaGraphicFrame &&
        (asset.mimeType !== 'image/svg+xml' || !asset.sha256)) {
      context.addIssue({
        code: 'custom',
        path: ['mimeType'],
        message: 'FLA Graphic frame assets must be hashed SVG images.',
      });
    }
  });

/** Strict image shape persisted by schema v12 and earlier. */
export const ImageAssetV12Schema = z
  .object({
    ...AssetBaseShape,
    kind: z.literal('image'),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    flaSnapshot: z
      .object({
        sourceBasename: z.string().trim().min(1).max(260),
        sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
        targetName: z.string().trim().min(1).max(500),
        sourceLibraryItemName: z.string().trim().min(1).max(500).optional(),
        renderTargetId: z.string().trim().min(1).max(128),
        selectedFrameIndex: z.number().int().nonnegative(),
        previewSha256: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict()
      .optional(),
  })
  .strict();

const AudioAssetV22Schema = z
  .object({
    ...AssetBaseShape,
    kind: z.literal('audio'),
    durationMs: PositiveMillisecondsSchema.optional(),
  })
  .strict();

/** v49 audio asset with optional persistent author usage & keywords. */
const AudioAssetV49Schema = z
  .object({
    ...AssetBaseShape,
    kind: z.literal('audio'),
    durationMs: PositiveMillisecondsSchema.optional(),
    usage: AudioAssetUsageSchema.optional(),
    keywords: AssetKeywordsV22Schema.optional(),
  })
  .strict();

export const VideoTimingMetadataSchema = z
  .object({
    codec: z.enum(['h264', 'vp9', 'vp8', 'mpeg4']),
    streamIndex: z.number().int().nonnegative().optional(),
    audioStreamIndex: z.number().int().nonnegative().optional(),
    audioStartOffsetMs: z.number().int().safe().optional(),
    timeBase: z
      .object({
        numerator: z.number().int().positive(),
        denominator: z.number().int().positive(),
      })
      .strict(),
    startTick: z.number().int().safe(),
    endTick: z.number().int().safe(),
    presentationTicks: z.array(z.number().int().safe()).min(1).max(1_200),
    hasAudio: z.boolean(),
  })
  .strict();

export const VideoAssetSchema = z
  .object({
    ...AssetBaseShape,
    kind: z.literal('video'),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    durationMs: PositiveMillisecondsSchema.optional(),
    videoTiming: VideoTimingMetadataSchema,
    flaVideoSource: z
      .object({
        sourceBasename: z.string().trim().min(1).max(260),
        sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
        videoItemName: z.string().trim().min(1).max(500),
        originalEntryName: z.string().trim().min(1).max(500),
      })
      .strict()
      .optional(),
  })
  .strict();

/** Strict audio shape persisted by schema v12 and earlier. */
export const AudioAssetV12Schema = z
  .object({
    ...AssetBaseShape,
    kind: z.literal('audio'),
    durationMs: PositiveMillisecondsSchema.optional(),
  })
  .strict();

export const AssetV12Schema = z.discriminatedUnion('kind', [
  ImageAssetV12Schema,
  AudioAssetV12Schema,
]);

export const AssetV22Schema = z.discriminatedUnion('kind', [
  ImageAssetV22Schema,
  AudioAssetV22Schema,
  VideoAssetSchema,
]);

export const AssetV49Schema = z.discriminatedUnion('kind', [
  ImageAssetV22Schema,
  AudioAssetV49Schema,
  VideoAssetSchema,
]);

export const AssetV16Schema = z.discriminatedUnion('kind', [
  ImageAssetV16Schema,
  AudioAssetV22Schema,
]);

export const ImageAssetUsageSchema = ImageAssetUsageV22Schema;
export const AssetKeywordsSchema = AssetKeywordsV22Schema;
export const ImageAssetSchema = ImageAssetV22Schema;
export const AudioAssetSchema = AudioAssetV49Schema;
export const AssetSchema = AssetV49Schema;

export type ImageAsset = z.infer<typeof ImageAssetSchema>;
export type AudioAsset = z.infer<typeof AudioAssetSchema>;
export type VideoAsset = z.infer<typeof VideoAssetSchema>;
export type Asset = z.infer<typeof AssetSchema>;
export type ImageAssetV12 = z.infer<typeof ImageAssetV12Schema>;
export type AudioAssetV12 = z.infer<typeof AudioAssetV12Schema>;
export type AssetV12 = z.infer<typeof AssetV12Schema>;
export type ImageAssetUsage = z.infer<typeof ImageAssetUsageSchema>;
export type AudioAssetUsage = z.infer<typeof AudioAssetUsageSchema>;
