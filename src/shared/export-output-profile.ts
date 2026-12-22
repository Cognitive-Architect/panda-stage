import { z } from 'zod';

export const ExportOutputFpsSchema = z.union([z.literal(8), z.literal(12), z.literal(15), z.literal(24), z.literal(25), z.literal(30), z.literal(48), z.literal(50), z.literal(60)]);
export type ExportOutputFps = z.infer<typeof ExportOutputFpsSchema>;
export const ExportVideoFormatSchema = z.enum(['mp4', 'webm', 'gif']);
export type ExportVideoFormat = z.infer<typeof ExportVideoFormatSchema>;

export const ExportVideoOptionsSchema = z.object({
  width: z.union([z.literal(1280), z.literal(1920)]),
  fps: z.union([z.literal(24), z.literal(30), z.literal(60)]),
}).strict();

export type ExportVideoOptions = z.infer<typeof ExportVideoOptionsSchema>;
export const DEFAULT_EXPORT_VIDEO_OPTIONS: Readonly<ExportVideoOptions> = Object.freeze({ width: 1920, fps: 24 });

/** Shared settings for the workbench; old Project preferences remain readable. */
export const ExportOutputConfigurationSchema = z.object({
  width: z.number().int().min(2).max(8192),
  height: z.number().int().min(2).max(8192),
  fps: ExportOutputFpsSchema,
  fit: z.enum(['fit', 'crop']),
  cropPosition: z.number().min(0).max(1).optional(),
  quality: z.enum(['standard', 'high', 'compact']),
  videoBitrateKbps: z.number().int().min(100).max(100_000).optional(),
  background: z.string().regex(/^#[0-9a-f]{6}$/iu).optional(),
  audio: z.boolean(),
  transparent: z.boolean(),
}).strict().refine(({ width, height }) => width * height <= 32 * 1024 * 1024, 'Output exceeds the pixel budget.');
export type ExportOutputConfiguration = z.infer<typeof ExportOutputConfigurationSchema>;
export const DEFAULT_EXPORT_OUTPUT_CONFIGURATION: ExportOutputConfiguration = {
  width: 1920, height: 1080, fps: 24, fit: 'fit', quality: 'standard', audio: true, transparent: false,
};

/** A saved presentation temporarily owns its viewport, not the caller's free export settings. */
export function withPresentationViewport(output: ExportOutputConfiguration,
  profile?: { width: number; height: number; fit: 'contain' | 'cover'; cropPosition?: number }): ExportOutputConfiguration {
  if (!profile) return output;
  return { ...output, width: profile.width, height: profile.height, fit: profile.fit === 'cover' ? 'crop' : 'fit',
    cropPosition: profile.cropPosition ?? 0.5 };
}

const workbenchOutput = ExportOutputConfigurationSchema.shape;
const outputDimensions = [
  z.object({ width: z.literal(1920), height: z.literal(1080) }),
  z.object({ width: z.literal(1280), height: z.literal(720) }),
] as const;

const mp4Codecs = Object.freeze({ format: 'mp4', videoCodec: 'h264', audioCodec: 'aac' } as const);
const webmCodecs = Object.freeze({ format: 'webm', videoCodec: 'vp9', audioCodec: 'opus' } as const);
const gifCodecs = Object.freeze({ format: 'gif', videoCodec: 'gif', audioCodec: null } as const);
const videoSettings = { fps: ExportOutputFpsSchema, format: z.literal('mp4'), videoCodec: z.literal('h264'), audioCodec: z.literal('aac') };
const webmSettings = { fps: ExportOutputFpsSchema, format: z.literal('webm'), videoCodec: z.literal('vp9'), audioCodec: z.literal('opus') };
const gifSettings = {
  fps: z.union([z.literal(24), z.literal(30)]),
  format: z.literal('gif'),
  videoCodec: z.literal('gif'),
  audioCodec: z.null(),
  loop: z.boolean(),
};

export const ExportRenderSettingsSchema = z.union([
  z.object({ ...videoSettings, ...workbenchOutput }).strict(),
  z.object({ ...webmSettings, ...workbenchOutput }).strict(),
  z.object({ ...gifSettings, ...workbenchOutput }).strict(),
  ExportOutputConfigurationSchema,
  outputDimensions[0].extend(videoSettings).strict(),
  outputDimensions[1].extend(videoSettings).strict(),
  outputDimensions[0].extend(webmSettings).strict(),
  outputDimensions[1].extend(webmSettings).strict(),
  outputDimensions[0].extend(gifSettings).strict(),
  outputDimensions[1].extend(gifSettings).strict(),
  outputDimensions[0].extend({ fps: z.literal(24) }).strict(),
]);

export type ExportRenderSettings = z.infer<typeof ExportRenderSettingsSchema>;

export function freezeMp4OutputProfile(rawOptions = DEFAULT_EXPORT_VIDEO_OPTIONS) {
  const { width, fps } = ExportVideoOptionsSchema.parse(rawOptions);
  return width === 1280
    ? { width, height: 720 as const, fps, ...mp4Codecs }
    : { width, height: 1080 as const, fps, ...mp4Codecs };
}

export function freezeVideoOutputProfile(format: ExportVideoFormat, rawOptions = DEFAULT_EXPORT_VIDEO_OPTIONS, loop = true): ExportRenderSettings {
  const base = freezeMp4OutputProfile(rawOptions);
  if (format === 'mp4') return base;
  if (format === 'webm') return { ...base, ...webmCodecs };
  return { ...base, ...gifCodecs, fps: base.fps === 60 ? 30 : base.fps, loop };
}


export function configureFormalOutput(
  output: ExportOutputConfiguration,
  format: ExportVideoFormat | 'images',
  loop = true,
): ExportRenderSettings {
  const config = ExportOutputConfigurationSchema.parse(output);
  if (format === 'images') return config;
  if (format === 'gif') {
    if (config.fps > 30) throw new Error('GIF 帧率须为 30 fps 或更低。');
    return { ...config, ...gifCodecs, loop };
  }
  if (config.width % 2 || config.height % 2) throw new Error('视频编码需要偶数宽度和高度。');
  if (format === 'mp4' && config.transparent) throw new Error('MP4 不支持透明输出，请选择 WebM 或 PNG 序列。');
  return { ...config, ...(format === 'webm' ? webmCodecs : mp4Codecs) };
}

export function fitExportRectangle(sourceWidth: number, sourceHeight: number,
  width: number, height: number, fit: 'fit' | 'crop', cropPosition = 0.5) {
  const scale = (fit === 'crop' ? Math.max : Math.min)(width / sourceWidth, height / sourceHeight);
  const w = sourceWidth * scale;
  const h = sourceHeight * scale;
  // Only the overflowing axis moves. A missing position is the original centered crop.
  const position = fit === 'crop' ? cropPosition : 0.5;
  return { x: (width - w) * position, y: (height - h) * position, width: w, height: h, scale };
}

/** Source-space bounds visible through the same fitted delivery viewport. */
export function visibleExportSourceRectangle(sourceWidth: number, sourceHeight: number,
  width: number, height: number, fit: 'fit' | 'crop', cropPosition?: number) {
  const rect = fitExportRectangle(sourceWidth, sourceHeight, width, height, fit, cropPosition);
  const left = Math.max(0, -rect.x / rect.scale), right = Math.min(sourceWidth, (width - rect.x) / rect.scale);
  const top = Math.max(0, -rect.y / rect.scale), bottom = Math.min(sourceHeight, (height - rect.y) / rect.scale);
  return { left, right, top, bottom };
}
