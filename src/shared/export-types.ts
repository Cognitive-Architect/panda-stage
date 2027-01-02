import { projectEditorialPresentation } from '../domain/services/EditorialPresentationService';
import { editorialClock, editorialSequence, editorialView } from '../domain/selectors/editorialClock';
import { mapProjectTime } from '../domain/selectors/projectTime';
import { CompositionExportStageSizeSchema } from './composition-export';
import { z } from 'zod';
import type { Layer, Project, Shot } from '../domain';
import { projectDurationMs } from '../domain/selectors/projectDuration';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs } from '../domain/timeline/frame-grid';
import { ExportPreparationCameraModeSchema, type ExportScope, type PngSequenceOptions } from './export-preparation-types';
import { DialogueSilenceSchema } from './dialogue-silence';
import { ExportAudioClipInputSchema } from './audio-mix-types';
import { IdleModeSchema } from './export-idle';
import { ExportSegmentEvidenceSchema, ExportCaptureTimingSchema, ExportRasterCaptureSchema, ExportCaptureWorkSchema, ExportDeliveryTimingSchema, ExportFrameWorkSchema, RasterDecisionsSchema, SegmentRecoveryRangesSchema } from './export-production-check';
import { ExportOutputFpsSchema, ExportRenderSettingsSchema } from './export-output-profile';
import { EXPORT_VIDEO_FRAME_CACHE_LIMIT } from './export-video-frame-cache';
import { ExportObservationRegionSchema, observationRegionFits } from './desktop-frame-observation';

export const EXPORT_FPS = 24 as const;
export const MAX_PENDING_FRAMES = 3 as const;
export const FRAME_FILE_DIGITS = 6 as const;

const JobIdSchema = z.uuid();
const DurationSchema = z.number().int().min(3_000).max(5_000);
const FormalDurationSchema = z.number().int().positive().safe();
const FrameIndexSchema = z.number().int().nonnegative();
const FrameTimeSchema = z.number().int().nonnegative();
export const MAX_FORMAL_EXPORT_FRAMES = 2_000_000 as const;

export const ExportProbeConfigSchema = z
  .object({
    durationMs: DurationSchema,
    fps: z.literal(EXPORT_FPS),
  })
  .strict();

export const ExportLoadProbeRequestSchema = z
  .object({
    jobId: JobIdSchema,
    durationMs: DurationSchema,
    fps: z.literal(EXPORT_FPS),
  })
  .strict();

export const ExportStartFormalRequestSchema = z
  .object({
    snapshotId: JobIdSchema,
    reuseSnapshot: z.boolean().default(false),
  })
  .strict();

export const ExportLoadFormalMediaSchema = z
  .object({
    assetId: z.uuid(),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/svg+xml']),
    bytes: z.instanceof(Uint8Array).refine(
      (bytes) => bytes.byteLength > 0 && bytes.byteLength <= 64 * 1024 * 1024,
      'Formal export image exceeds its media budget.',
    ),
  })
  .strict();

const ExportVideoFrameKeySchema = z.string().regex(/^[0-9a-f-]{36}#frame:\d+$/iu);
export const ExportVideoFrameMediaSchema = z
  .object({
    assetId: ExportVideoFrameKeySchema,
    mimeType: z.literal('image/png'),
    bytes: z.instanceof(Uint8Array).refine(
      (bytes) => bytes.byteLength > 0 && bytes.byteLength <= 64 * 1024 * 1024,
      'Formal export video frame exceeds its single-frame byte budget.',
    ),
  })
  .strict();

// Raw transport covers up to 4K UHD RGBA (3840x2160x4 = 33,177,600 bytes) and
// permits 2-in-flight 1080p pipelining while bounding oversized frames.
export const MAX_RAW_EXPORT_FRAME_BYTES = 3840 * 2160 * 4;

export const ExportLoadFormalRequestSchema = z
  .object({
    jobId: JobIdSchema,
    project: z.unknown(),
    initialSourceTimeMs: FrameTimeSchema.optional(),
    cameraMode: ExportPreparationCameraModeSchema,
    renderSettings: ExportRenderSettingsSchema.optional(),
    stageSize: CompositionExportStageSizeSchema.optional(),
    observationRegion: ExportObservationRegionSchema.optional(),
    followObservation: z.literal(true).optional(),
    preserveAuthorRaster: z.literal(true).optional(),
    actorCrop: ExportObservationRegionSchema.optional(),
    solidClear: z.literal(true).optional(),
    rgbaAttemptId: JobIdSchema.optional(),
    outputLayerId: z.uuid().optional(),
    dialogueSilence: DialogueSilenceSchema.optional(),
    media: z.array(ExportLoadFormalMediaSchema).max(2_048),
  })
  .strict()
  .superRefine((request, context) => {
    if (request.observationRegion && (!request.renderSettings || request.outputLayerId ||
        !observationRegionFits(request.observationRegion, request.renderSettings.width, request.renderSettings.height))) {
      context.addIssue({ code: 'custom', message: 'Observation region must fit the whole composed output.', path: ['observationRegion'] });
    }
    if (request.actorCrop && (request.observationRegion || request.outputLayerId || request.rgbaAttemptId || request.stageSize ||
        request.renderSettings?.width !== request.actorCrop.width || request.renderSettings.height !== request.actorCrop.height ||
        !('format' in request.renderSettings) || request.renderSettings.format !== 'webm' || !('transparent' in request.renderSettings) || !request.renderSettings.transparent)) {
      context.addIssue({ code: 'custom', message: 'Actor crop must match the isolated transparent WebM output.', path: ['actorCrop'] });
    }
    if (request.rgbaAttemptId && (!request.renderSettings ||
        request.renderSettings.width * request.renderSettings.height * 4 > MAX_RAW_EXPORT_FRAME_BYTES ||
        request.observationRegion)) {
      context.addIssue({ code: 'custom', message: 'Unsupported RGBA export load.' });
    }
    const totalBytes = request.media.reduce(
      (total, entry) => total + entry.bytes.byteLength,
      0,
    );
    if (totalBytes > 256 * 1024 * 1024) {
      context.addIssue({
        code: 'custom',
        message: 'Formal export media exceeds its total byte budget.',
        path: ['media'],
      });
    }
  });

// Hidden preload only. Formal callers always submit a full frozen payload;
// Main may elide identical assets in a proven acknowledged render lineage.
export const MAX_RETAINED_FORMAL_MEDIA_BYTES = 4 * 1024 * 1024;
export const MAX_RETAINED_FORMAL_MEDIA_ENTRIES = 128;
const RetainedFormalMediaSchema = z.strictObject({
  fromJobId: JobIdSchema,
  projectId: z.uuid(),
  assets: z.array(z.strictObject({
    assetId: z.uuid(), mimeType: ExportLoadFormalMediaSchema.shape.mimeType,
    byteLength: z.int().positive().max(MAX_RETAINED_FORMAL_MEDIA_BYTES),
  })).min(1).max(MAX_RETAINED_FORMAL_MEDIA_ENTRIES),
}).refine(({ assets }) => assets.reduce((total, asset) => total + asset.byteLength, 0) <= MAX_RETAINED_FORMAL_MEDIA_BYTES,
  'Retained formal media exceeds its byte budget.');

export const HiddenExportLoadFormalRequestSchema = ExportLoadFormalRequestSchema.safeExtend({
  retainedMedia: RetainedFormalMediaSchema.optional(),
  releaseSources: z.literal(true).optional(),
}).superRefine((request, context) => {
  const retained = request.retainedMedia;
  if (!retained) return;
  const ids = [...request.media.map(asset => asset.assetId), ...retained.assets.map(asset => asset.assetId)];
  const bytes = request.media.reduce((total, asset) => total + asset.bytes.byteLength, 0) +
    retained.assets.reduce((total, asset) => total + asset.byteLength, 0);
  if (retained.fromJobId === request.jobId || new Set(ids).size !== ids.length || ids.length > 2_048 || bytes > 256 * 1024 * 1024) {
    context.addIssue({ code: 'custom', message: 'Invalid inherited formal media set.', path: ['retainedMedia'] });
  }
});

export const ExportFormalLoadedSchema = z.discriminatedUnion('acknowledged', [
  z.strictObject({ jobId: JobIdSchema, acknowledged: z.literal(true) }),
  z.strictObject({ jobId: JobIdSchema, acknowledged: z.literal(false), reason: z.literal('INHERITED_MEDIA_UNAVAILABLE') }),
]);

export const ExportProbeLoadedSchema = z
  .object({
    jobId: JobIdSchema,
    acknowledged: z.literal(true),
  })
  .strict();

export const ExportRenderFrameRequestSchema = z
  .object({
    jobId: JobIdSchema,
    frameIndex: FrameIndexSchema,
    timeMs: FrameTimeSchema,
    shotId: z.uuid().optional(),
    shotLocalTimeMs: FrameTimeSchema.optional(),
    compositionSampleTimeMs: z.number().finite().nonnegative().optional(),
    rgbaAttemptId: JobIdSchema.optional(),
    rgbaBaseFrameIndex: FrameIndexSchema.optional(),
    readCanvas: z.union([z.literal(true), z.literal('rgb24')]).optional(),
    videoFrames: z.array(ExportVideoFrameMediaSchema).max(EXPORT_VIDEO_FRAME_CACHE_LIMIT).optional(),
    videoFrameCacheTouches: z.array(ExportVideoFrameKeySchema).max(EXPORT_VIDEO_FRAME_CACHE_LIMIT).optional(),
  })
  .strict()
  .superRefine((frame, context) => {
    if (frame.compositionSampleTimeMs !== undefined && (frame.shotLocalTimeMs === undefined ||
        Math.abs(frame.compositionSampleTimeMs - frame.shotLocalTimeMs) > 1)) {
      context.addIssue({ code: 'custom', message: 'Composition sampling must refine the same Shot-local millisecond.' });
    }
    if ((frame.shotId === undefined) !== (frame.shotLocalTimeMs === undefined)) {
      context.addIssue({
        code: 'custom',
        message: 'Shot identity and Shot-local time must be supplied together.',
      });
    }
    if (frame.readCanvas && (!frame.rgbaAttemptId || !frame.shotId)) {
      context.addIssue({ code: 'custom', message: 'Canvas readback requires a negotiated RGBA shot frame.' });
    }
    if (frame.rgbaBaseFrameIndex !== undefined &&
        (frame.readCanvas === 'rgb24' || !frame.rgbaAttemptId || !frame.shotId || frame.rgbaBaseFrameIndex >= frame.frameIndex)) {
      context.addIssue({ code: 'custom', message: 'Invalid RGBA patch base.' });
    }
    const keys = [...(frame.videoFrameCacheTouches ?? []), ...(frame.videoFrames ?? []).map(({ assetId }) => assetId)];
    if ((keys.length > 0 && frame.shotId === undefined) || keys.length > EXPORT_VIDEO_FRAME_CACHE_LIMIT ||
        new Set(keys).size !== keys.length) {
      context.addIssue({ code: 'custom', message: 'Invalid formal video frame cache update.' });
    }
    if (frame.videoFrames) {
      const totalBytes = frame.videoFrames.reduce((sum, item) => sum + item.bytes.byteLength, 0);
      if (totalBytes > 64 * 1024 * 1024) {
        context.addIssue({
          code: 'custom',
          message: 'Per-frame video payload exceeds 64 MiB budget.',
          path: ['videoFrames'],
        });
      }
    }
  });

const frameReadyShape = {
    captureTiming: ExportCaptureTimingSchema.optional(),
    rasterCapture: ExportRasterCaptureSchema.optional(),
    jobId: JobIdSchema,
    frameIndex: FrameIndexSchema,
    timeMs: FrameTimeSchema,
    shotId: z.uuid().optional(),
    shotLocalTimeMs: FrameTimeSchema.optional(),
    width: z.number().int().min(2).max(8192),
    height: z.number().int().min(2).max(8192),
};
export const ExportFrameReadySchema = z.union([
  z.object({ ...frameReadyShape, pngBytes: z.instanceof(Uint8Array)
    .refine((bytes) => bytes.byteLength > 8, 'PNG payload is empty.') }).strict(),
  z.object({ ...frameReadyShape, rgbaAttemptId: JobIdSchema, rgbBytes: z.instanceof(Uint8Array) }).strict(),
  z.object({ ...frameReadyShape, rgbaAttemptId: JobIdSchema, rgbaBytes: z.instanceof(Uint8Array) }).strict(),
]).superRefine((frame, context) => {
    if ('rgbBytes' in frame && (!frame.shotId || frame.width % 2 || frame.height % 2 ||
        frame.rgbBytes.byteLength !== frame.width * frame.height * 3 ||
        frame.width * frame.height * 4 > MAX_RAW_EXPORT_FRAME_BYTES)) {
      context.addIssue({ code: 'custom', message: 'Invalid packed RGB canvas frame.' });
    }
    if ('rgbaBytes' in frame && (!frame.shotId ||
        frame.rgbaBytes.byteLength !== frame.width * frame.height * 4 ||
        frame.rgbaBytes.byteLength > MAX_RAW_EXPORT_FRAME_BYTES)) {
      context.addIssue({ code: 'custom', message: 'RGBA frame must have tightly packed 8-bit pixels within the byte budget.' });
    }
    if (frame.width * frame.height > 32 * 1024 * 1024 ||
        (!frame.shotId && (frame.width !== 1920 || frame.height !== 1080))) {
      context.addIssue({ code: 'custom', message: 'Frame does not match a supported export resolution.', path: ['width'] });
    }
    if ((frame.shotId === undefined) !== (frame.shotLocalTimeMs === undefined)) {
      context.addIssue({
        code: 'custom',
        message: 'Shot identity and Shot-local time must be supplied together.',
      });
    }
  });

const ExportFramePatchSchema = z.object({
  ...frameReadyShape, shotId: z.uuid(), shotLocalTimeMs: FrameTimeSchema,
  rgbaAttemptId: JobIdSchema, rgbaBaseFrameIndex: FrameIndexSchema,
  rgbaPatch: z.object({
    x: z.number().int().nonnegative(), y: z.number().int().nonnegative(),
    width: z.number().int().positive(), height: z.number().int().positive(),
    bytes: z.instanceof(Uint8Array),
  }).strict().nullable(),
}).strict().superRefine((frame, context) => {
  const patch = frame.rgbaPatch;
  if (frame.rgbaBaseFrameIndex >= frame.frameIndex || frame.width * frame.height * 4 > MAX_RAW_EXPORT_FRAME_BYTES ||
      (patch && (patch.x + patch.width > frame.width || patch.y + patch.height > frame.height ||
        patch.width * patch.height * 4 !== patch.bytes.byteLength || patch.width * patch.height > frame.width * frame.height / 3))) {
    context.addIssue({ code: 'custom', message: 'Invalid bounded RGBA raster patch.' });
  }
});

/** A part belongs to one in-flight canvas capture. Only the complete frame reaches the encoder. */
export const ExportRgbPartSchema = z.object({
  ...frameReadyShape, shotId: z.uuid(), shotLocalTimeMs: FrameTimeSchema, rgbaAttemptId: JobIdSchema,
  rgbOffset: z.number().int().nonnegative(),
  rgbBytes: z.instanceof(Uint8Array),
}).strict().superRefine((part, context) => {
  const size = part.width * part.height * 3;
  if (part.width % 2 || part.height % 2 || part.width * part.height * 4 > MAX_RAW_EXPORT_FRAME_BYTES ||
      !part.rgbBytes.byteLength || part.rgbOffset + part.rgbBytes.byteLength > size) {
    context.addIssue({ code: 'custom', message: 'Invalid RGB frame part.' });
  }
});

/** Only the hidden IPC transport uses partial images. The encoder still consumes complete CFR slots. */
export const ExportFrameCaptureBytesSchema = z.union([ExportFrameReadySchema, ExportFramePatchSchema]);
export const ExportFrameTransportReadySchema = z.union([ExportRgbPartSchema, ExportFrameCaptureBytesSchema]);

export const ExportFrameFailedSchema = z
  .object({
    jobId: JobIdSchema,
    frameIndex: FrameIndexSchema,
    timeMs: FrameTimeSchema,
    shotId: z.uuid().optional(),
    shotLocalTimeMs: FrameTimeSchema.optional(),
    error: z.string().trim().min(1).max(2_000),
  })
  .strict()
  .superRefine((frame, context) => {
    if ((frame.shotId === undefined) !== (frame.shotLocalTimeMs === undefined)) {
      context.addIssue({
        code: 'custom',
        message: 'Shot identity and Shot-local time must be supplied together.',
      });
    }
  });

export const ExportEncodeAacRequestSchema = z
  .object({
    requestId: JobIdSchema,
    sampleRate: z.literal(48_000),
    channels: z.literal(2),
    bitrate: z.number().int().min(32_000).max(512_000),
    pcmBytes: z.instanceof(Uint8Array).refine(
      (b) => b.byteLength > 0 && b.byteLength % 8 === 0 && b.byteLength <= 256 * 1024 * 1024,
      'Invalid stereo Float32 PCM buffer.',
    ),
  })
  .strict();

export const ExportEncodeAacResultSchema = z.discriminatedUnion('ok', [
  z
    .object({
      requestId: JobIdSchema,
      ok: z.literal(true),
      sampleRate: z.literal(48_000),
      channels: z.literal(2),
      audioSpecificConfig: z.instanceof(Uint8Array).refine((b) => b.byteLength >= 2 && b.byteLength <= 64),
      sampleDurations: z.array(z.number().int().positive()).min(1),
      sampleSizes: z.array(z.number().int().positive()).min(1),
      payload: z.instanceof(Uint8Array).refine(
        (b) => b.byteLength > 0 && b.byteLength <= 128 * 1024 * 1024,
        'AAC payload exceeds byte budget.',
      ),
    })
    .strict()
    .superRefine((res, context) => {
      if (res.sampleDurations.length !== res.sampleSizes.length) {
        context.addIssue({
          code: 'custom',
          message: 'AAC sampleDurations and sampleSizes lengths must match.',
          path: ['sampleSizes'],
        });
        return;
      }
      let totalSize = 0;
      for (let i = 0; i < res.sampleSizes.length; i++) totalSize += res.sampleSizes[i]!;
      if (totalSize !== res.payload.byteLength) {
        context.addIssue({
          code: 'custom',
          message: 'AAC sampleSizes sum must equal payload byteLength.',
          path: ['payload'],
        });
      }
    }),
  z
    .object({
      requestId: JobIdSchema,
      ok: z.literal(false),
      error: z.string().min(1).max(2_000),
    })
    .strict(),
]);

export type ExportEncodeAacRequest = z.infer<typeof ExportEncodeAacRequestSchema>;
export type ExportEncodeAacResult = z.infer<typeof ExportEncodeAacResultSchema>;

export const ExportVideoBatchFrameSchema = z
  .object({
    frameIndex: FrameIndexSchema,
    timeMs: FrameTimeSchema,
    shotId: z.uuid(),
    shotLocalTimeMs: FrameTimeSchema,
    compositionSampleTimeMs: z.number().finite().nonnegative().optional(),
  })
  .strict()
  .refine(f => f.compositionSampleTimeMs === undefined || Math.abs(f.compositionSampleTimeMs - f.shotLocalTimeMs) <= 1,
    'Composition sampling must refine the same Shot-local millisecond.');

export const ExportVideoBatchSegmentSpecSchema = z
  .object({
    segmentIndex: z.number().int().nonnegative(),
    frames: z.array(ExportVideoBatchFrameSchema).min(1).max(300),
  })
  .strict();

export const ExportRawFallbackSegmentSchema = z
  .object({
    segmentIndex: z.number().int().nonnegative(),
    width: z.number().int().min(2).max(8192),
    height: z.number().int().min(2).max(8192),
    encoding: z.enum(['rgba', 'png']),
    frames: z.array(z.instanceof(Uint8Array)).min(1).max(300),
  })
  .strict()
  .superRefine((seg, context) => {
    let totalBytes = 0;
    for (let i = 0; i < seg.frames.length; i++) {
      const f = seg.frames[i]!;
      totalBytes += f.byteLength;
      if (seg.encoding === 'rgba' && f.byteLength !== seg.width * seg.height * 4) {
        context.addIssue({
          code: 'custom',
          message: 'Raw RGBA fallback frame byteLength does not match width*height*4.',
          path: ['frames', i],
        });
        break;
      }
      if (seg.encoding === 'png' && f.byteLength <= 8) {
        context.addIssue({
          code: 'custom',
          message: 'PNG fallback frame payload is empty.',
          path: ['frames', i],
        });
        break;
      }
    }
    if (totalBytes > 256 * 1024 * 1024) {
      context.addIssue({
        code: 'custom',
        message: 'Raw fallback segment exceeds 256 MiB byte budget.',
        path: ['frames'],
      });
    }
  });

export const ExportEncodeVideoBatchRequestSchema = z
  .object({
    requestId: JobIdSchema,
    previousRequestId: JobIdSchema.optional(),
    jobId: JobIdSchema,
    project: z.unknown().optional(),
    cameraMode: ExportPreparationCameraModeSchema,
    renderSettings: ExportRenderSettingsSchema,
    dialogueSilence: DialogueSilenceSchema.optional(),
    solidClear: z.literal(true).optional(),
    bitrateKbps: z.number().int().min(200).max(120_000),
    maxWorkers: z.number().int().min(1).max(8).optional(),
    media: z.array(ExportLoadFormalMediaSchema).max(2_048).optional(),
    streamSegments: z.literal(true).optional(),
    segments: z.array(ExportVideoBatchSegmentSpecSchema).min(1).max(2_048),
    rawSegment: ExportRawFallbackSegmentSchema.optional(),
  })
  .strict()
  .superRefine((request, context) => {
    if (request.rawSegment) {
      if (request.segments.length !== 1 || request.segments[0]!.segmentIndex !== request.rawSegment.segmentIndex) {
        context.addIssue({
          code: 'custom',
          message: 'rawSegment must match a single segment spec with the same segmentIndex.',
          path: ['rawSegment'],
        });
      } else if (request.rawSegment.frames.length !== request.segments[0]!.frames.length) {
        context.addIssue({
          code: 'custom',
          message: 'rawSegment frame count must match segment spec frame count.',
          path: ['rawSegment', 'frames'],
        });
      }
      if (request.rawSegment.width !== request.renderSettings.width ||
          request.rawSegment.height !== request.renderSettings.height) {
        context.addIssue({
          code: 'custom',
          message: 'rawSegment dimensions must match renderSettings.',
          path: ['rawSegment', 'width'],
        });
      }
    } else if (!request.previousRequestId && (request.project === undefined || request.media === undefined)) {
      context.addIssue({
        code: 'custom',
        message: 'Initial video batch request must supply project and media.',
        path: ['project'],
      });
    }
    const totalBytes = (request.media ?? []).reduce((total, entry) => total + entry.bytes.byteLength, 0);
    if (totalBytes > 256 * 1024 * 1024) {
      context.addIssue({
        code: 'custom',
        message: 'Formal export media exceeds its total byte budget.',
        path: ['media'],
      });
    }
  });

export const ExportEncodedVideoBatchSegmentSchema = z
  .object({
    segmentIndex: z.number().int().nonnegative(),
    avcC: z.instanceof(Uint8Array).refine((b) => b.byteLength >= 11 && b.byteLength <= 4_096),
    hardwareAccelerated: z.boolean(),
    codec: z.string().min(1).max(64),
    totalFrames: z.number().int().positive(),
    uniqueFrames: z.number().int().positive(),
    paintedFrames: z.number().int().nonnegative(),
    carried: z.literal(true).optional(),
    // Optional work from the rejected P-Skip pass; never count it towards
    // the pictures that reached the delivered segment.
    discardedPass: z.strictObject({
      carried: z.literal(true).optional(),
      paintedFrames: z.number().int().nonnegative(), paintMs: z.number().nonnegative(), encodeMs: z.number().nonnegative(),
    }).optional(),
    chunks: z.instanceof(Uint8Array).refine(
      (b) => b.byteLength > 0 && b.byteLength <= 128 * 1024 * 1024,
      'Encoded video batch segment exceeds byte budget.',
    ),
    chunkSizes: z.array(z.number().int().positive()).min(1),
    chunkFlags: z.array(z.number().int().min(0).max(255)).min(1),
    chunkRepeatCounts: z.array(z.number().int().positive()).min(1),
  })
  .strict()
  .superRefine((seg, context) => {
    for (const pass of [seg, seg.discardedPass]) {
      if (pass && (pass.carried ? seg.uniqueFrames !== 1 || pass.paintedFrames !== 0 : !pass.paintedFrames)) {
        context.addIssue({ code: 'custom', message: 'Only a carried single picture may have zero draws.', path: ['paintedFrames'] });
      }
    }
    if (
      seg.chunkSizes.length !== seg.chunkFlags.length ||
      seg.chunkSizes.length !== seg.chunkRepeatCounts.length
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Encoded video batch chunk metadata array lengths must match.',
        path: ['chunkSizes'],
      });
      return;
    }
    let totalBytes = 0;
    let totalRepeats = 0;
    for (let i = 0; i < seg.chunkSizes.length; i++) {
      totalBytes += seg.chunkSizes[i]!;
      totalRepeats += seg.chunkRepeatCounts[i]!;
    }
    if (totalBytes !== seg.chunks.byteLength) {
      context.addIssue({
        code: 'custom',
        message: 'Encoded video batch chunkSizes sum must equal chunks byteLength.',
        path: ['chunks'],
      });
    }
    if (totalRepeats !== seg.totalFrames) {
      context.addIssue({
        code: 'custom',
        message: 'Encoded video batch chunkRepeatCounts sum must equal totalFrames.',
        path: ['totalFrames'],
      });
    }
  });

export const ExportUnsupportedBatchSegmentSchema = z
  .object({
    segmentIndex: z.number().int().nonnegative(),
    reason: z.string().min(1).max(128),
  })
  .strict();

export const ExportVideoSegmentDeliverySchema = z.strictObject({
  jobId: JobIdSchema, requestId: JobIdSchema, segment: ExportEncodedVideoBatchSegmentSchema,
});
export type ExportVideoSegmentDelivery = z.infer<typeof ExportVideoSegmentDeliverySchema>;
export type AcceptVideoSegment = (segment: ExportEncodedVideoBatchSegment) => Promise<boolean>;

export const ExportEncodeVideoBatchResultSchema = z.discriminatedUnion('ok', [
  z
    .object({
      requestId: JobIdSchema,
      jobId: JobIdSchema,
      ok: z.literal(true),
      workerCount: z.number().int().positive(),
      hardwareAccelerated: z.boolean(),
      codec: z.string().min(1).max(64),
      paintMs: z.number().nonnegative(),
      encodeMs: z.number().nonnegative(),
      queueWaitMs: z.number().nonnegative().optional(),
      conversionMs: z.number().nonnegative().optional(),
      backpressureMs: z.number().nonnegative().optional(),
      flushMs: z.number().nonnegative().optional(),
      encoderStarts: z.number().int().nonnegative().optional(),
      tailWaitMs: z.number().nonnegative().optional(),
      streamedCount: z.number().int().min(1).max(2048).optional(),
      segments: z.array(ExportEncodedVideoBatchSegmentSchema),
      unsupportedSegments: z.array(ExportUnsupportedBatchSegmentSchema).optional(),
    })
    .strict()
    .refine(
      (res) => !!res.streamedCount || res.segments.length > 0 || (res.unsupportedSegments?.length ?? 0) > 0,
      'Successful batch result must return at least one encoded or unsupported segment.',
    ),
  z
    .object({
      requestId: JobIdSchema,
      jobId: JobIdSchema,
      ok: z.literal(false),
      fallbackReason: z.string().min(1).max(128).optional(),
      error: z.string().min(1).max(2_000),
    })
    .strict(),
]);

export type ExportVideoBatchSegmentSpec = z.infer<typeof ExportVideoBatchSegmentSpecSchema>;
export type ExportEncodeVideoBatchRequest = Omit<
  z.infer<typeof ExportEncodeVideoBatchRequestSchema>,
  'project'
> & {
  project?: Project;
};
export type ExportEncodedVideoBatchSegment = z.infer<typeof ExportEncodedVideoBatchSegmentSchema>;
export type ExportEncodeVideoBatchResult = z.infer<typeof ExportEncodeVideoBatchResultSchema>;

export const ExportEncodePngBatchRequestSchema = z
  .object({
    requestId: JobIdSchema,
    jobId: JobIdSchema,
    project: z.unknown(),
    cameraMode: ExportPreparationCameraModeSchema,
    renderSettings: ExportRenderSettingsSchema,
    dialogueSilence: DialogueSilenceSchema.optional(),
    solidClear: z.literal(true).optional(),
    media: z.array(ExportLoadFormalMediaSchema).max(2_048),
    frames: z.array(ExportVideoBatchFrameSchema).min(1).max(256),
  })
  .strict()
  .superRefine((request, context) => {
    const totalBytes = request.media.reduce((total, entry) => total + entry.bytes.byteLength, 0);
    if (totalBytes > 256 * 1024 * 1024) {
      context.addIssue({
        code: 'custom',
        message: 'Formal export media exceeds its total byte budget.',
        path: ['media'],
      });
    }
  });

export const ExportEncodePngBatchResultSchema = z.discriminatedUnion('ok', [
  z
    .object({
      requestId: JobIdSchema,
      jobId: JobIdSchema,
      ok: z.literal(true),
      workerCount: z.number().int().positive(),
      paintedFrames: z.number().int().positive(),
      paintMs: z.number().nonnegative(),
      encodeMs: z.number().nonnegative(),
      frameIndices: z.array(FrameIndexSchema).min(1),
      frameUniqueMap: z.array(z.number().int().nonnegative()).min(1),
      uniquePngs: z.instanceof(Uint8Array).refine(
        (b) => b.byteLength > 0 && b.byteLength <= 256 * 1024 * 1024,
        'PNG batch payload exceeds byte budget.',
      ),
      uniquePngSizes: z.array(z.number().int().positive()).min(1),
    })
    .strict()
    .superRefine((res, context) => {
      if (res.frameIndices.length !== res.frameUniqueMap.length) {
        context.addIssue({
          code: 'custom',
          message: 'PNG batch frameIndices and frameUniqueMap lengths must match.',
          path: ['frameUniqueMap'],
        });
        return;
      }
      let totalBytes = 0;
      for (let i = 0; i < res.uniquePngSizes.length; i++) totalBytes += res.uniquePngSizes[i]!;
      if (totalBytes !== res.uniquePngs.byteLength) {
        context.addIssue({
          code: 'custom',
          message: 'PNG batch uniquePngSizes sum must equal uniquePngs byteLength.',
          path: ['uniquePngs'],
        });
      }
      for (let i = 0; i < res.frameUniqueMap.length; i++) {
        if (res.frameUniqueMap[i]! >= res.uniquePngSizes.length) {
          context.addIssue({
            code: 'custom',
            message: 'PNG batch frameUniqueMap index out of range.',
            path: ['frameUniqueMap', i],
          });
          break;
        }
      }
    }),
  z
    .object({
      requestId: JobIdSchema,
      jobId: JobIdSchema,
      ok: z.literal(false),
      fallbackReason: z.string().min(1).max(128).optional(),
      error: z.string().min(1).max(2_000),
    })
    .strict(),
]);

export type ExportEncodePngBatchRequest = Omit<
  z.infer<typeof ExportEncodePngBatchRequestSchema>,
  'project'
> & {
  project: Project;
};
// A continuation carries no asset IDs or paths. Only existing translation
// values may vary. Main compares the reconstructed request before sending.
export const PngOffsetRequestSchema = z.object({
  requestId: JobIdSchema, jobId: JobIdSchema, previousRequestId: JobIdSchema,
  frames: z.array(ExportVideoBatchFrameSchema).length(1),
  offsets: z.array(z.number().finite()).max(4096),
}).strict();
export type PngOffsetRequest = z.infer<typeof PngOffsetRequestSchema>;
export type PngBatchMessage = ExportEncodePngBatchRequest | PngOffsetRequest;

function sameExactValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameExactValue(a[i], b[i])) return false;
    return true;
  }
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const aKeys = Object.keys(aRec);
  const bKeys = Object.keys(bRec);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRec, key)) return false;
    if (!sameExactValue(aRec[key], bRec[key])) return false;
  }
  return true;
}

function sameOffsetTrack(
  aTrack: NonNullable<Project['shots'][number]['layers'][number]['shotMotion']>['tracks'][number],
  bTrack: NonNullable<Project['shots'][number]['layers'][number]['shotMotion']>['tracks'][number],
  layerId: string,
  offsets?: number[],
): boolean {
  const isOffset =
    aTrack.target.kind === 'layer' &&
    aTrack.target.layerId === layerId &&
    (aTrack.property === 'transform.offsetX' || aTrack.property === 'transform.offsetY');
  if (!isOffset) return sameExactValue(aTrack, bTrack);
  if (aTrack === bTrack) {
    if (offsets) for (const key of bTrack.keys) offsets.push(key.value);
    return true;
  }
  const aRec = aTrack as Record<string, unknown>;
  const bRec = bTrack as Record<string, unknown>;
  const aKeys = Object.keys(aRec);
  if (aKeys.length !== Object.keys(bRec).length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRec, key)) return false;
    if (key === 'keys') continue;
    if (!sameExactValue(aRec[key], bRec[key])) return false;
  }
  if (aTrack.keys.length !== bTrack.keys.length) return false;
  for (let i = 0; i < aTrack.keys.length; i++) {
    const aKey = aTrack.keys[i]!;
    const bKey = bTrack.keys[i]!;
    if (typeof bKey.value !== 'number' || !Number.isFinite(bKey.value)) return false;
    if (aKey !== bKey) {
      const ak = aKey as Record<string, unknown>;
      const bk = bKey as Record<string, unknown>;
      const akNames = Object.keys(ak);
      if (akNames.length !== Object.keys(bk).length) return false;
      for (const name of akNames) {
        if (!Object.prototype.hasOwnProperty.call(bk, name)) return false;
        if (name === 'value') continue;
        if (!sameExactValue(ak[name], bk[name])) return false;
      }
    }
    if (offsets) offsets.push(bKey.value);
  }
  return true;
}

function sameLayerExceptOffsets(
  aLayer: Project['shots'][number]['layers'][number],
  bLayer: Project['shots'][number]['layers'][number],
  offsets?: number[],
): boolean {
  if (aLayer === bLayer) {
    if (offsets) {
      const motion = bLayer.shotMotion;
      if (motion && !motion.graphicBasis && !motion.adaptiveBasis) {
        for (const track of motion.tracks) {
          if (track.target.kind === 'layer' && track.target.layerId === bLayer.id &&
              (track.property === 'transform.offsetX' || track.property === 'transform.offsetY')) {
            for (const key of track.keys) offsets.push(key.value);
          }
        }
      }
    }
    return true;
  }
  const aRec = aLayer as Record<string, unknown>;
  const bRec = bLayer as Record<string, unknown>;
  const aKeys = Object.keys(aRec);
  if (aKeys.length !== Object.keys(bRec).length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRec, key)) return false;
    if (key === 'shotMotion') continue;
    if (!sameExactValue(aRec[key], bRec[key])) return false;
  }
  const aMotion = aLayer.shotMotion;
  const bMotion = bLayer.shotMotion;
  if (!aMotion || !bMotion) return aMotion === bMotion;
  if (aMotion.graphicBasis || aMotion.adaptiveBasis || bMotion.graphicBasis || bMotion.adaptiveBasis) {
    return sameExactValue(aMotion, bMotion);
  }
  const amRec = aMotion as Record<string, unknown>;
  const bmRec = bMotion as Record<string, unknown>;
  const amKeys = Object.keys(amRec);
  if (amKeys.length !== Object.keys(bmRec).length) return false;
  for (const key of amKeys) {
    if (!Object.prototype.hasOwnProperty.call(bmRec, key)) return false;
    if (key === 'tracks') continue;
    if (!sameExactValue(amRec[key], bmRec[key])) return false;
  }
  if (aMotion.tracks.length !== bMotion.tracks.length) return false;
  for (let i = 0; i < aMotion.tracks.length; i++) {
    if (!sameOffsetTrack(aMotion.tracks[i]!, bMotion.tracks[i]!, bLayer.id, offsets)) return false;
  }
  return true;
}

export function sameShotExceptOffsets(
  aShot: Project['shots'][number],
  bShot: Project['shots'][number],
  offsets?: number[],
): boolean {
  if (aShot === bShot) {
    if (offsets) {
      for (const layer of bShot.layers) sameLayerExceptOffsets(layer, layer, offsets);
    }
    return true;
  }
  const aRec = aShot as Record<string, unknown>;
  const bRec = bShot as Record<string, unknown>;
  const aKeys = Object.keys(aRec);
  if (aKeys.length !== Object.keys(bRec).length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRec, key)) return false;
    if (key === 'layers') continue;
    if (!sameExactValue(aRec[key], bRec[key])) return false;
  }
  if (aShot.layers.length !== bShot.layers.length) return false;
  for (let i = 0; i < aShot.layers.length; i++) {
    if (!sameLayerExceptOffsets(aShot.layers[i]!, bShot.layers[i]!, offsets)) return false;
  }
  return true;
}

/**
 * Reference-short-circuited structural check matching `mapPngOffsets(..., () => 0)`
 * + deep equality without cloning untouched shots, assets, or layers.
 * When `shotId` is provided, only that shot may differ in offset key values.
 */
export function sameProjectExceptShotOffsets(
  before: Project,
  after: Project,
  shotId?: string,
  offsets?: number[],
): boolean {
  if (before === after) {
    if (offsets) {
      for (const shot of after.shots) {
        if (shotId === undefined || shot.id === shotId) sameShotExceptOffsets(shot, shot, offsets);
      }
    }
    return true;
  }
  const aRec = before as Record<string, unknown>;
  const bRec = after as Record<string, unknown>;
  const aKeys = Object.keys(aRec);
  if (aKeys.length !== Object.keys(bRec).length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRec, key)) return false;
    if (key === 'shots') continue;
    if (!sameExactValue(aRec[key], bRec[key])) return false;
  }
  if (before.shots.length !== after.shots.length) return false;
  for (let i = 0; i < before.shots.length; i++) {
    const aShot = before.shots[i]!;
    const bShot = after.shots[i]!;
    const allowOffsets = shotId === undefined || (aShot.id === shotId && bShot.id === shotId);
    if (allowOffsets) {
      if (!sameShotExceptOffsets(aShot, bShot, offsets)) return false;
    } else if (!sameExactValue(aShot, bShot)) {
      return false;
    }
  }
  return true;
}

export function extractPngOffsetContinuation(
  previous: ExportEncodePngBatchRequest | undefined,
  candidate: Omit<ExportEncodePngBatchRequest, 'requestId'>,
  requestId: string,
  compareBytes: (a: Uint8Array, b: Uint8Array) => number,
): PngOffsetRequest | undefined {
  if (!previous || candidate.frames.length !== 1) return undefined;
  if (
    previous.cameraMode !== candidate.cameraMode ||
    previous.solidClear !== candidate.solidClear ||
    !sameExactValue(previous.renderSettings, candidate.renderSettings) ||
    !sameExactValue(previous.dialogueSilence, candidate.dialogueSilence)
  ) {
    return undefined;
  }
  if (previous.media.length !== candidate.media.length) return undefined;
  for (let i = 0; i < previous.media.length; i++) {
    const a = previous.media[i]!;
    const b = candidate.media[i]!;
    if (a.assetId !== b.assetId || a.mimeType !== b.mimeType || compareBytes(a.bytes, b.bytes) !== 0) {
      return undefined;
    }
  }
  const offsets: number[] = [];
  if (!sameProjectExceptShotOffsets(previous.project, candidate.project, undefined, offsets)) {
    return undefined;
  }
  if (offsets.length > 4096) return undefined;
  const parsed = PngOffsetRequestSchema.safeParse({
    previousRequestId: previous.requestId,
    requestId,
    jobId: candidate.jobId,
    frames: candidate.frames,
    offsets,
  }, { jitless: true });
  return parsed.success ? parsed.data : undefined;
}

export { mapShotOffsets, mapPngOffsets, applyPngOffsets } from './export-png-offsets';

export type ExportEncodePngBatchResult = z.infer<typeof ExportEncodePngBatchResultSchema>;

export function resolveDirectBatchBitrateKbps(settings: {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly quality?: 'standard' | 'high' | 'compact';
  readonly videoBitrateKbps?: number;
}): number {
  if (settings.videoBitrateKbps !== undefined) {
    return Math.max(200, Math.min(120_000, Math.round(settings.videoBitrateKbps)));
  }
  const pixelRateScale = (settings.width * settings.height * settings.fps) / (1920 * 1080 * 24);
  const baseKbps = settings.quality === 'compact' ? 3_200 : settings.quality === 'high' ? 12_000 : 6_000;
  return Math.max(800, Math.min(48_000, Math.round(baseKbps * Math.max(0.25, pixelRateScale))));
}

export function selectH264LevelHex(width: number, height: number, fps: number): string {
  const mbFrame = Math.ceil(width / 16) * Math.ceil(height / 16);
  const mbPerSec = mbFrame * fps;
  if (mbFrame <= 3_600 && mbPerSec <= 108_000) return '1F'; // Level 3.1 (720p30)
  if (mbFrame <= 8_192 && mbPerSec <= 245_760) return '28'; // Level 4.0 (1080p30)
  if (mbFrame <= 8_704 && mbPerSec <= 522_240) return '2A'; // Level 4.2 (1080p60)
  if (mbFrame <= 36_864 && mbPerSec <= 983_040) return '33'; // Level 5.1 (4K30)
  return '34'; // Level 5.2 (4K60)
}

export const ExportCancelRenderRequestSchema = z
  .object({
    jobId: JobIdSchema,
  })
  .strict();

export const ExportJobStatusSchema = z.enum([
  'running',
  'cancelling',
  'completed',
  'failed',
  'cancelled',
]);

export const ExportJobPhaseSchema = z.enum([
  'preparing',
  'rendering',
  'writing',
  'encoding',
  'probing',
  'muxing',
  'cleaning',
  'committing',
  'finished',
]);

const FileSystemPathSchema = z.string().trim().min(1).max(32_767);
const Mp4OutputPathSchema = FileSystemPathSchema.refine(
  (value) => /\.mp4$/iu.test(value),
  '完整导出仅支持 .mp4 输出路径。',
);

export const FullProbeExportRequestSchema = z
  .object({
    projectDirectory: FileSystemPathSchema,
    audioClips: z.array(ExportAudioClipInputSchema),
    outputPath: Mp4OutputPathSchema,
    durationMs: DurationSchema,
    fps: z.literal(EXPORT_FPS),
    overwrite: z.boolean().default(false),
  })
  .strict();

export const ExportStartResponseSchema = z
  .object({
    jobId: JobIdSchema,
    status: z.literal('running'),
  })
  .strict();

export const ExportCancelRequestSchema = z
  .object({
    jobId: JobIdSchema,
  })
  .strict();

export const ExportRevealOutputRequestSchema = z
  .object({ jobId: JobIdSchema, openFile: z.literal(true).optional(), openRecovery: z.literal(true).optional() })
  .strict()
  .refine(request => !(request.openFile && request.openRecovery));

export const ExportRevealOutputResponseSchema = z
  .object({ opened: z.boolean() })
  .strict();

export const ExportCancelResponseSchema = z
  .object({
    jobId: JobIdSchema,
    accepted: z.boolean(),
    status: ExportJobStatusSchema,
  })
  .strict();

export const ExportJobUpdateSchema = z
  .object({
    jobId: JobIdSchema,
    drawing: z.strictObject({ mode: IdleModeSchema, workers: z.int().min(1).max(8), drawn: z.int().nonnegative(),
      fps: z.number().positive().optional(), remainingSeconds: z.int().positive().optional() }).optional(),
    attemptId: z.uuid().optional(),
    snapshotId: z.uuid().optional(),
    status: ExportJobStatusSchema,
    phase: ExportJobPhaseSchema,
    completedFrames: z.number().int().nonnegative(),
    totalFrames: z.number().int().nonnegative(),
    error: z.string().trim().min(1).max(2_000).nullable(),
    originalError: z.string().trim().min(1).max(2_000).nullable().optional(),
    cleanupError: z.string().trim().min(1).max(2_000).nullable().optional(),
    outputPath: FileSystemPathSchema.optional(),
    incomplete: z.boolean().optional(),
    segmentEvidence: ExportSegmentEvidenceSchema.optional(), segmentRecoveryRanges: SegmentRecoveryRangesSchema.optional(),
    rasterDecisions: RasterDecisionsSchema.optional(),
    captureWork: ExportCaptureWorkSchema.optional(),
    deliveryTiming: ExportDeliveryTimingSchema.optional(),
    frameWork: ExportFrameWorkSchema.optional(),
    stageIntervals: z.record(z.string(), z.number().nonnegative()).optional(),
    diagnostics: z.array(z.string().trim().min(1).max(500)).max(32).optional(),
    deliveryWarnings: z.array(z.string().trim().min(1).max(500)).max(32).optional(),
    recoveryPath: FileSystemPathSchema.optional(),
  })
  .strict();

export type ExportProbeConfig = z.infer<typeof ExportProbeConfigSchema>;
export type ExportLoadProbeRequest = z.infer<
  typeof ExportLoadProbeRequestSchema
>;
export type ExportStartFormalRequest = z.infer<
  typeof ExportStartFormalRequestSchema
>;
export type ExportLoadFormalRequest = Omit<
  z.infer<typeof ExportLoadFormalRequestSchema>,
  'project'
> & { project: Project };
export type RetainedFormalMedia = z.infer<typeof RetainedFormalMediaSchema>;
export type HiddenExportLoadFormalRequest = ExportLoadFormalRequest & { retainedMedia?: RetainedFormalMedia; releaseSources?: true };
export type ExportFormalLoaded = z.infer<typeof ExportFormalLoadedSchema>;
export type ExportProbeLoaded = z.infer<typeof ExportProbeLoadedSchema>;
export type ExportRenderFrameRequest = z.infer<
  typeof ExportRenderFrameRequestSchema
>;
export type ExportFrameReady = z.infer<typeof ExportFrameReadySchema>;
export type ExportFrameTransportReady = z.infer<typeof ExportFrameTransportReadySchema>;
// Only the isolated preload sees the canvas. Main still receives validated bytes.
export type ExportFrameCapture<Canvas> = z.infer<typeof ExportFrameCaptureBytesSchema> |
  (Omit<Extract<ExportFrameTransportReady, { rgbaBytes: Uint8Array }>, 'rgbaBytes'> & { rgbaCanvas: Canvas; rgb24?: true });
export type ExportFrameFailed = z.infer<typeof ExportFrameFailedSchema>;
export type ExportJobStatus = z.infer<typeof ExportJobStatusSchema>;
export type ExportJobPhase = z.infer<typeof ExportJobPhaseSchema>;
export type ExportCancelRenderRequest = z.infer<
  typeof ExportCancelRenderRequestSchema
>;
export type FullProbeExportRequest = z.infer<
  typeof FullProbeExportRequestSchema
>;
export type ExportStartResponse = z.infer<typeof ExportStartResponseSchema>;
export type ExportCancelResponse = z.infer<typeof ExportCancelResponseSchema>;
export type ExportJobUpdate = z.infer<typeof ExportJobUpdateSchema>;

export interface FrameScheduleEntry {
  frameIndex: number;
  timeMs: number;
  fileName: string;
}

export interface ProjectFrameScheduleEntry extends FrameScheduleEntry {
  /** Original Project time for scoped exports; timeMs remains relative to the output. */
  sourceTimeMs?: number;
  shotId: string;
  shotIndex: number;
  shotStartMs: number;
  shotLocalTimeMs: number;
  /** Optional exact Shot-local timestamp for an isolated composition. */
  compositionSampleTimeMs?: number;
}

export function frameTimeMs(frameIndex: number, fps: number = EXPORT_FPS): number {
  const parsedFrameIndex = FrameIndexSchema.parse(frameIndex);
  const parsedFps = ExportOutputFpsSchema.parse(fps);
  return exportFrameTimeMs(parsedFrameIndex, parsedFps);
}

export function formatFrameFileName(frameIndex: number): string {
  const parsedFrameIndex = FrameIndexSchema.parse(frameIndex);
  return `frame_${String(parsedFrameIndex).padStart(FRAME_FILE_DIGITS, '0')}.png`;
}

export function createFrameSchedule(
  rawConfig: ExportProbeConfig,
): FrameScheduleEntry[] {
  const config = ExportProbeConfigSchema.parse(rawConfig);
  const totalFrames = Math.ceil((config.durationMs / 1_000) * config.fps);

  return Array.from({ length: totalFrames }, (_, frameIndex) => ({
    frameIndex,
    timeMs: frameTimeMs(frameIndex, config.fps),
    fileName: formatFrameFileName(frameIndex),
  }));
}

export function formalFrameCount(durationMs: number, fps: number = EXPORT_FPS, sampleDurationMs?: number): number {
  const parsedDuration = FormalDurationSchema.parse(durationMs);
  const parsedFps = ExportOutputFpsSchema.parse(fps);
  if (sampleDurationMs !== undefined && (!Number.isFinite(sampleDurationMs) || sampleDurationMs <= 0 ||
      Math.ceil(sampleDurationMs) !== parsedDuration)) throw new Error('Composition sample duration must match its millisecond envelope.');
  const count = sampleDurationMs === undefined ? exportFrameIndexAtOrAfter(parsedDuration, parsedFps)
    : Math.max(1, Math.ceil(sampleDurationMs * parsedFps / 1000 - 1e-10));
  if (!Number.isSafeInteger(count) || count > MAX_FORMAL_EXPORT_FRAMES) {
    throw new Error('Formal export duration exceeds the frame budget.');
  }
  return count;
}

export function* iterateFormalFrameSchedule(
  durationMs: number,
  fps: number = EXPORT_FPS,
): Generator<FrameScheduleEntry> {
  const count = formalFrameCount(durationMs, fps);
  for (let frameIndex = 0; frameIndex < count; frameIndex += 1) {
    yield {
      frameIndex,
      timeMs: frameTimeMs(frameIndex, fps),
      fileName: formatFrameFileName(frameIndex),
    };
  }
}

/**
 * Maps one global formal frame grid to Project order and Shot-local time.
 * The frame count is calculated once from the summed Project duration; no
 * Shot gets a separately rounded frame count or a synthetic terminal frame.
 */
export function* iterateFormalProjectFrameSchedule(
  project: Project,
  fps: number = EXPORT_FPS,
): Generator<ProjectFrameScheduleEntry> {
  const durationMs = projectDurationMs(project);
  const count = formalFrameCount(durationMs, fps);
  for (let frameIndex = 0; frameIndex < count; frameIndex += 1) {
    const timeMs = frameTimeMs(frameIndex, fps);
    const position = mapProjectTime(project, timeMs);
    if (!position.shot || position.shotIndex === null) {
      throw new Error('Formal export Project frame has no owning Shot.');
    }
    yield {
      frameIndex,
      timeMs,
      fileName: formatFrameFileName(frameIndex),
      shotId: position.shot.id,
      shotIndex: position.shotIndex,
      shotStartMs: position.shotStartMs,
      shotLocalTimeMs: position.shotLocalTimeMs,
    };
  }
}

/** Resolve a requested export range on the same clock used by Preview. */
export function resolveExportScope(project: Project, scope: ExportScope) {
  const view = scope.kind === 'sequence' ? scope.profileId ? projectEditorialPresentation(project, scope.sequenceId, scope.profileId).project : editorialView(project, scope.sequenceId)
    : scope.kind === 'shot' ? editorialView(project) : project;
  const clock = editorialClock(view), projectEnd = clock.durationMs;
  let startMs = 0;
  let endMs = projectEnd;
  if (scope.kind === 'shot') {
    const span = clock.spans.find(row => row.shot.id === scope.shotId);
    if (!span) throw new Error('要导出的镜头已不存在。');
    startMs = span.startMs;
    endMs = span.endMs;
  } else if (scope.kind === 'range') {
    ({ startMs, endMs } = scope);
  } else if (scope.kind === 'sequence' && scope.selectedRange) {
    const range = editorialSequence(view)?.range;
    if (!range) throw new Error('所选序列没有保存的导出区间。');
    ({ startMs, endMs } = range);
  }
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 || endMs > projectEnd || endMs <= startMs)
    throw new Error('请选择作品范围内有效的连续导出区间。');
  const spans = clock.spans.filter(span => span.startMs < endMs && span.endMs > startMs);
  const sampleDurationMs = scope.kind === 'range' ? scope.sampleDurationMs : undefined;
  if (sampleDurationMs !== undefined && (spans.length !== 1 || spans[0]?.occurrence ||
      !Number.isFinite(sampleDurationMs) || sampleDurationMs <= 0 || Math.ceil(sampleDurationMs) !== endMs - startMs))
    throw new Error('合成精确取样仅适用于同一镜头内的连续范围。');
  return { startMs, endMs, durationMs: endMs - startMs, sampleDurationMs, shots: spans.map(span => span.shot), spans };
}

export function* iterateScopedExportFrames(project: Project, scope: ExportScope, fps: number, sourceFrameStart?: number): Generator<ProjectFrameScheduleEntry> {
  const { startMs, durationMs, sampleDurationMs } = resolveExportScope(project, scope);
  const clock = scope.kind === 'sequence' ? scope.profileId ? projectEditorialPresentation(project, scope.sequenceId, scope.profileId).project : editorialView(project, scope.sequenceId)
    : scope.kind === 'shot' ? editorialView(project) : project;
  const count = formalFrameCount(durationMs, fps, sampleDurationMs);
  for (let frameIndex = 0; frameIndex < count; frameIndex += 1) {
    const timeMs = exportFrameTimeMs(frameIndex, fps);
    const sourceTime = sourceFrameStart === undefined ? startMs + timeMs : exportFrameTimeMs(sourceFrameStart + frameIndex, fps);
    const position = mapProjectTime(clock, sourceTime);
    if (!position.shot || position.shotIndex === null) throw new Error('导出帧没有对应镜头。');
    yield { frameIndex, timeMs, sourceTimeMs: sourceTime, fileName: formatFrameFileName(frameIndex), shotIndex: position.shotIndex,
      shotId: position.shot.id, shotStartMs: position.shotStartMs, shotLocalTimeMs: position.shotLocalTimeMs,
      ...(sampleDurationMs !== undefined && sourceFrameStart === undefined ? {
        compositionSampleTimeMs: startMs - position.shotStartMs + frameIndex * 1000 / fps,
      } : {}) };
  }
}

export const SPRITE_SHEET_MAX_DIMENSION = 8_192 as const;
export const SPRITE_SHEET_MAX_PIXELS = 32 * 1024 * 1024;

/** Fixed slots reserve the scaled original cell; a trimmed sprite may occupy only part of it. */
export function planFixedAtlasCells(columns: number, width: number, height: number, padding: number, extrusion: number,
  maxDimension: number = SPRITE_SHEET_MAX_DIMENSION, maxPixels: number = SPRITE_SHEET_MAX_PIXELS) {
  const strideX = width + 2 * extrusion + padding;
  const strideY = height + 2 * extrusion + padding;
  const pageWidth = padding + columns * strideX;
  const heightLimit = Math.min(maxDimension, Math.floor(maxPixels / pageWidth));
  const rows = Math.floor((heightLimit - padding) / strideY);
  if (!Number.isSafeInteger(columns) || columns < 1 || pageWidth > maxDimension || rows < 1) {
    throw new Error('固定列数加上留白后超出图集页容量，请减少列数或降低缩放。');
  }
  return { strideX, strideY, pageWidth, rows };
}

export interface SpriteSheetGrid {
  columns: number;
  rows: number;
  width: number;
  height: number;
}

export interface SpriteSheetPagePlan extends SpriteSheetGrid {
  pageIndex: number;
  frameStart: number;
  frameCount: number;
  imageName: string;
}

export interface SpriteSheetPlan {
  totalFrames: number;
  frameWidth: number;
  frameHeight: number;
  maxFramesPerPage: number;
  maxDimension: number;
  maxPixels: number;
  pages: SpriteSheetPagePlan[];
}

export function formatSpriteSheetPageImageName(pageIndex: number, pageCount: number): string {
  if (pageCount <= 1) return 'sprite-sheet.png';
  return `sprite-sheet-${String(pageIndex).padStart(3, '0')}.png`;
}

export function formatSpriteSheetFrameName(frameIndex: number): string {
  const parsedFrameIndex = FrameIndexSchema.parse(frameIndex);
  return `frame_${String(parsedFrameIndex).padStart(FRAME_FILE_DIGITS, '0')}`;
}

/** Shot-local formal frame samples in a half-open interval, with contiguous output names. */
export function planSpriteSheetGrid(
  frameCount: number,
  frameWidth: number,
  frameHeight: number,
  limits?: { maxDimension?: number; maxPixels?: number },
): SpriteSheetGrid {
  const maxDimension = limits?.maxDimension ?? SPRITE_SHEET_MAX_DIMENSION;
  const maxPixels = limits?.maxPixels ?? SPRITE_SHEET_MAX_PIXELS;
  if (![frameCount, frameWidth, frameHeight, maxDimension, maxPixels].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('没有可排入精灵图的有效帧。');
  }
  let best: SpriteSheetGrid | undefined;
  let bestAspect = Infinity;
  for (let columns = 1; columns <= Math.min(frameCount, Math.floor(maxDimension / frameWidth)); columns += 1) {
    const rows = Math.ceil(frameCount / columns);
    const width = frameWidth * columns;
    const height = frameHeight * rows;
    if (height > maxDimension || width * height > maxPixels) continue;
    const aspect = Math.max(width, height) / Math.min(width, height);
    if (aspect < bestAspect) {
      bestAspect = aspect;
      best = { columns, rows, width, height };
    }
  }
  if (!best) throw new Error('这些帧超出单张精灵图的容量。请缩短导出时间段，或改用 PNG 序列。');
  return best;
}

/**
 * Plans single- or multi-page sprite sheet capacity from actual cell dimensions
 * and page budgets (maxDimension and maxPixels), without hardcoding page size.
 */
export function planSpriteSheetPages(
  frameCount: number,
  frameWidth: number,
  frameHeight: number,
  limits?: { maxDimension?: number; maxPixels?: number; columns?: number },
): SpriteSheetPlan {
  const maxDimension = limits?.maxDimension ?? SPRITE_SHEET_MAX_DIMENSION;
  const maxPixels = limits?.maxPixels ?? SPRITE_SHEET_MAX_PIXELS;
  if (![frameCount, frameWidth, frameHeight, maxDimension, maxPixels].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('没有可排入精灵图的有效帧。');
  }
  const maxCols = Math.floor(maxDimension / frameWidth);
  const maxRows = Math.floor(maxDimension / frameHeight);
  const cellPixels = frameWidth * frameHeight;
  let maxFramesPerPage = 0;
  if (limits?.columns !== undefined && (!Number.isSafeInteger(limits.columns) || limits.columns < 1 || limits.columns > maxCols)) {
    throw new Error('指定列数超出单张精灵图宽度限制。');
  }
  for (let cols = limits?.columns ?? 1; cols <= (limits?.columns ?? maxCols); cols += 1) {
    const rows = Math.min(maxRows, Math.floor(maxPixels / (cols * cellPixels)));
    if (rows <= 0) continue;
    const capacity = cols * rows;
    if (capacity > maxFramesPerPage) {
      maxFramesPerPage = capacity;
    }
  }
  if (maxFramesPerPage <= 0) {
    throw new Error('单帧尺寸超出精灵图页容量限制，无法排入精灵图。');
  }
  const pageCount = Math.ceil(frameCount / maxFramesPerPage);
  const pages: SpriteSheetPagePlan[] = [];
  for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
    const frameStart = pageIndex * maxFramesPerPage;
    const pageFrameCount = Math.min(maxFramesPerPage, frameCount - frameStart);
    const columns = limits?.columns;
    const rows = columns ? Math.ceil(pageFrameCount / columns) : 0;
    const grid = columns ? { columns, rows, width: columns * frameWidth, height: rows * frameHeight }
      : planSpriteSheetGrid(pageFrameCount, frameWidth, frameHeight, { maxDimension, maxPixels });
    pages.push({
      pageIndex,
      frameStart,
      frameCount: pageFrameCount,
      ...grid,
      imageName: formatSpriteSheetPageImageName(pageIndex, pageCount),
    });
  }
  return {
    totalFrames: frameCount,
    frameWidth,
    frameHeight,
    maxFramesPerPage,
    maxDimension,
    maxPixels,
    pages,
  };
}

/**
 * Isolates a single visible object Layer (Graphic / animation / character / asset)
 * inside its owning Shot for transparent sprite-sheet export, preserving source clock,
 * instance transform/color/effects and Shot-local time range while excluding background
 * and all unrelated layers.
 */
export function scopeShotForLayerExport(shot: Shot, layerId: string): { shot: Shot; layer: Layer } {
  const layer = shot.layers.find((entry) => entry.id === layerId);
  if (!layer || layer.source.kind === 'control') {
    throw new Error('请选择当前镜头中可导出的对象图层。');
  }
  if (!layer.visible) {
    throw new Error('当前选中对象处于隐藏状态，请先显示后再导出。');
  }
  return {
    layer,
    shot: {
      ...shot,
      backgroundLayerId: null,
      layers: [layer],
      dialogues: [],
      audioClips: [],
    },
  };
}

/**
 * Computes a stable normalized stage-space anchor for an isolated Layer export.
 */
export function computeLayerExportAnchor(
  layer: Layer,
  stageWidth: number,
  stageHeight: number,
): { x: number; y: number } {
  if (stageWidth <= 0 || stageHeight <= 0) return { x: 0.5, y: 0.5 };
  const rawX = layer.x / stageWidth;
  const rawY = layer.y / stageHeight;
  const clamp01 = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 10_000) / 10_000;
  return {
    x: Number.isFinite(rawX) ? clamp01(rawX) : 0.5,
    y: Number.isFinite(rawY) ? clamp01(rawY) : 0.5,
  };
}

export function planPngSequenceFrames(project: Project, settings: PngSequenceOptions,
  scope?: ExportScope, fps: number = EXPORT_FPS) {
  const baseShot = project.shots.find(({ id }) => id === settings.shotId);
  if (!baseShot) throw new Error('请选择一个可导出的镜头。');
  const scoped = settings.layerId ? scopeShotForLayerExport(baseShot, settings.layerId) : null;
  if (scope) {
    const range = resolveExportScope(project, scope);
    if (scoped && (range.shots.length !== 1 || range.shots[0]?.id !== settings.shotId)) {
      throw new Error('对象级导出只能使用所属镜头内的范围。');
    }
    return {
      totalFrames: formalFrameCount(range.durationMs, fps, range.sampleDurationMs),
      firstFrameIndex: 0,
      durationMs: range.durationMs,
      shots: range.shots,
      shot: range.shots[0]!,
      outputShot: scoped?.shot ?? range.shots[0]!,
      selectedLayer: scoped?.layer,
      *frames(): Generator<ProjectFrameScheduleEntry> {
        yield* iterateScopedExportFrames(project, scope!, fps);
      },
    };
  }
  const shot = baseShot;
  const startMs = settings.range?.startMs ?? 0;
  const endMs = settings.range?.endMs ?? shot.durationMs;
  if (startMs < 0 || endMs > shot.durationMs || startMs >= endMs) throw new Error('PNG 时间段须在当前镜头范围内。');
  const first = startMs === 0 ? 0 : formalFrameCount(startMs);
  const lastExclusive = formalFrameCount(endMs);
  const totalFrames = lastExclusive - first;
  if (totalFrames <= 0) throw new Error('该时间段内没有可导出的帧。');
  return {
    totalFrames,
    firstFrameIndex: first,
    durationMs: shot.durationMs,
    shots: [shot],
    shot,
    outputShot: scoped?.shot ?? shot,
    selectedLayer: scoped?.layer,
    *frames(): Generator<ProjectFrameScheduleEntry> {
      for (let frameIndex = 0; frameIndex < totalFrames; frameIndex++) {
        const timeMs = frameTimeMs(first + frameIndex);
        yield { frameIndex, timeMs, shotId: settings.shotId, shotIndex: 0, shotStartMs: 0, shotLocalTimeMs: timeMs,
          fileName: formatFrameFileName(frameIndex) };
      }
    },
  };
}
