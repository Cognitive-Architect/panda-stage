import { CompositionCropSchema } from './compositionCrop';
import { ImportedImageOriginSchema } from './partSourceEvidence';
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

export const GapFinishSchema = z.strictObject({
  feather: z.int().nonnegative(), direction: z.enum(['original', 'mirror-x', 'mirror-y', 'turn']),
  red: z.int().min(-255).max(255), green: z.int().min(-255).max(255), blue: z.int().min(-255).max(255),
  note: z.string().trim().min(1).max(400).optional(),
});
export const GapIntervalSchema = z.strictObject({ startMs: z.int().nonnegative(), endMs: z.int().positive() })
  .refine(row => row.endMs > row.startMs);
export const GapFollowSchema = z.strictObject({ layerId: IdSchema, timeMs: z.int().nonnegative(),
  attachment: z.string().min(1).optional() });
export const GapBorrowRoute = z.enum(['registered-shot','registered-version','similar']);
const GapPatchContext = { projectId: IdSchema, shotId: IdSchema, targetLayerId: IdSchema, targetAssetId: IdSchema,
  finish: GapFinishSchema.optional(), interval: GapIntervalSchema.optional(), follow: GapFollowSchema.optional(),
  priorAssetId: IdSchema.optional(), priorSha256: z.hash('sha256').optional(),
  targetSha256: z.hash('sha256'), sourceSha256: z.hash('sha256'), crop: CompositionCropSchema };
const GapPatchProvenance = z.discriminatedUnion('basis', [
  z.strictObject({ ...GapPatchContext, basis: z.literal('nearby'), sourceX: z.int().nonnegative(), sourceY: z.int().nonnegative() }),
  z.strictObject({ ...GapPatchContext, basis: z.literal('borrowed'), route: GapBorrowRoute, donorShotId: IdSchema,
    takeId: IdSchema.optional(), donorLayerId: IdSchema, sourceX: z.int().nonnegative(), sourceY: z.int().nonnegative() }),
  z.strictObject({ ...GapPatchContext, basis:z.literal('supplement'), candidateId:IdSchema, candidateSha256:z.hash('sha256') }),
  z.strictObject({ ...GapPatchContext, basis: z.literal('registered-hidden'), donorLayerId: IdSchema }),
  z.strictObject({ ...GapPatchContext, basis: z.literal('registered-frame'), donorLayerId: IdSchema,
    animationId: IdSchema, animationSha256: z.hash('sha256'), sourceFrameIndex: z.int().nonnegative() }),
  z.strictObject({ ...GapPatchContext, basis: z.literal('inferred-color'), color: z.string().regex(/^#[0-9a-f]{6}$/iu),
    note: z.string().trim().min(1).max(400) }),
]);

const ImageDerivedSourceSchema = z
  .object({
    sourceAssetId: IdSchema.optional(),
    originalFormat: z.enum(['png', 'jpeg', 'webp', 'svg', 'psd']).optional(),
    origin: z.enum(['format-conversion', 'autorig-split', 'autorig-inpaint', 'autorig-extract', 'psd-layer', 'skin-recolor', 'expression-tone', 'gap-patch']),
    gapPatch: GapPatchProvenance.optional(),
    skinRecolor: z.strictObject({ sourceSha256: z.hash('sha256'), crop: CompositionCropSchema,
      sourceColor: z.string().regex(/^#[0-9a-f]{6}$/iu), targetColor: z.string().regex(/^#[0-9a-f]{6}$/iu),
      tolerance: z.number().min(0).max(45), protectedCrops: z.array(CompositionCropSchema).max(12).optional(),
      reference: z.strictObject({ sha256: z.hash('sha256'), x: z.int().nonnegative(), y: z.int().nonnegative() }).optional(),
    }).optional(), // Legacy recolors keep an unknown old digest; imported portable copies may lack the parent ID.
    expressionTone: z.strictObject({ sourceSha256: z.hash('sha256'), color: z.string().regex(/^#[0-9a-f]{6}$/iu) }).optional(),
    originalBasename: z.string().trim().min(1).max(260).optional(),
    partSlot: z.string().trim().min(1).max(64).optional(),
    psd: z.strictObject({ sha256: z.string().regex(/^[0-9a-f]{64}$/u), layerPath: z.array(z.int().min(0).max(160)).min(1).max(13) }).optional(),
  })
  .strict().refine(source => source.origin === 'expression-tone'
    ? !!source.sourceAssetId && source.originalFormat === 'png' && !!source.expressionTone
    : !source.expressionTone, 'Expression tone must identify its original PNG.')
  .refine(source => source.origin === 'psd-layer'
    ? !!source.psd && source.originalFormat === 'psd'
    : source.psd === undefined && source.originalFormat !== 'psd', 'PSD layer provenance must describe the original PSD and layer index.')
  .refine(source => source.origin === 'gap-patch'
    ? !!source.gapPatch && !!source.sourceAssetId && source.originalFormat === 'png'
    : source.gapPatch === undefined, 'Local gap patch provenance must identify its source and crop.')
  .refine(source => !source.skinRecolor || source.origin === 'skin-recolor' && source.originalFormat === 'png',
    'Recolor provenance belongs only to a PNG skin recolor.');

export const VideoExtractSourceSchema = z.strictObject({
  sourceBasename: z.string().trim().min(1).max(260),
  sourceSha256: z.hash('sha256'),
  startMs: z.number().finite().nonnegative(),
  endMs: z.number().finite().positive(),
}).refine(range => range.endMs > range.startMs, 'Video extract must have a positive duration.');
export type VideoExtractSource = z.infer<typeof VideoExtractSourceSchema>;

const ImageAssetV22Schema = z
  .object({
    ...ImageAssetV16Shape,
    /** Internal vector frame owned by a reusable FLA Graphic Definition. */
    flaGraphicFrame: FlaGraphicFrameSchema.optional(),
    /** Non-destructive provenance for converted (WebP/SVG) or AutoRig split/inpainted PNGs. */
    derivedSource: ImageDerivedSourceSchema.optional(),
    importedImageOrigin: ImportedImageOriginSchema.optional(),
    videoExtract: VideoExtractSourceSchema.optional(),
  })
  .strict()
  .superRefine((asset, context) => {
    const patch = asset.derivedSource?.gapPatch;
    if (patch && (asset.mimeType !== 'image/png' || asset.width !== patch.crop.width || asset.height !== patch.crop.height))
      context.addIssue({ code: 'custom', path: ['derivedSource', 'gapPatch'], message: 'Gap patch dimensions must match the recorded PNG crop.' });
    if (asset.flaGraphicFrame &&
        (asset.mimeType !== 'image/svg+xml' || !asset.sha256)) {
      context.addIssue({
        code: 'custom',
        path: ['mimeType'],
        message: 'FLA Graphic frame assets must be hashed SVG images.',
      });
    }
  });

/** Audio asset with optional persistent author usage & keywords. */
const AudioAssetCurrentSchema = z
  .object({
    ...AssetBaseShape,
    kind: z.literal('audio'),
    durationMs: PositiveMillisecondsSchema.optional(),
    usage: AudioAssetUsageSchema.optional(),
    videoExtract: VideoExtractSourceSchema.optional(),
    keywords: AssetKeywordsV22Schema.optional(),
  })
  .strict();

export const VideoTimingMetadataSchema = z
  .object({
    codec: z.enum(['h264', 'vp9', 'vp8', 'mpeg4', 'gif']),
    alphaMode: z.literal(true).optional(),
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
    rotation: z.number().int().safe().optional(),
    streamStartTick: z.number().int().safe().optional(),
    endTimingSource: z.enum(['frame-duration', 'stream-duration', 'previous-interval', 'estimated-frame', 'selection-end']).optional(),
    referenceRange: z.strictObject({ startMs: z.number().int().nonnegative(), endMs: z.number().int().positive(),
      seekSeconds: z.number().finite() }).optional(),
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

export const ImageAssetUsageSchema = ImageAssetUsageV22Schema;
export const AssetKeywordsSchema = AssetKeywordsV22Schema;
export const ImageAssetSchema = ImageAssetV22Schema;
export const AudioAssetSchema = AudioAssetCurrentSchema;
export const AssetSchema = z.discriminatedUnion('kind', [
  ImageAssetSchema,
  AudioAssetSchema,
  VideoAssetSchema,
]);

export type ImageAsset = z.infer<typeof ImageAssetSchema>;
export type AudioAsset = z.infer<typeof AudioAssetSchema>;
export type VideoAsset = z.infer<typeof VideoAssetSchema>;
export type Asset = z.infer<typeof AssetSchema>;
export type ImageAssetUsage = z.infer<typeof ImageAssetUsageSchema>;
export type AudioAssetUsage = z.infer<typeof AudioAssetUsageSchema>;
