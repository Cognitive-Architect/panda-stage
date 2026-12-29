import { z } from 'zod';
import { VideoPictureSchema } from './video-picture';
import { FlaShotPlacementSchema } from './fla-static-snapshot-api';
import { FlaFrameSequenceCommitRequestSchema } from './fla-frame-sequence-api';
import { ANIMATION_MAX_FRAMES } from '../domain/models/animation';

export const SpriteGrid = z.strictObject({
  columns: z.int().positive(), rows: z.int().positive(),
  margin: z.int().nonnegative().optional(), spacing: z.int().nonnegative().optional(),
});
export type SpriteGrid = z.infer<typeof SpriteGrid>;
export const SpriteCell = z.strictObject({
  x: z.int().nonnegative(), y: z.int().nonnegative(), width: z.int().positive(), height: z.int().positive(),
});
export type SpriteCell = z.infer<typeof SpriteCell>;

export const ImageSequenceWindow = z.strictObject({
  sheet: SpriteGrid.optional(),
  atlasAction: z.string().min(1).max(120).optional(),
  offset: z.int().nonnegative().optional(), limit: z.int().positive().max(ANIMATION_MAX_FRAMES).optional(),
}).refine(value => !value.atlasAction || !!value.sheet, 'Atlas actions require a sprite grid.');
export const ImageSequenceSummary = z.strictObject({
  prefix: z.string(), count: z.int().positive(), first: z.int().nonnegative(), last: z.int().nonnegative(),
  missing: z.int().nonnegative(), duplicates: z.int().nonnegative(),
  issues: z.array(z.strictObject({
    kind: z.enum(['gap', 'duplicate']), start: z.int().nonnegative(), end: z.int().nonnegative(),
  })).max(12),
});
export const ImageSequenceFrame = z.strictObject({
  number: z.int().nonnegative(), relativePath: z.string().min(1).max(32_767), sourceVersion: z.string().min(1).max(256),
});
export const ImageSequencePage = ImageSequenceSummary.extend({
  atlas: z.strictObject({
    actions: z.array(z.strictObject({ name: z.string().min(1).max(120), count: z.int().positive(), missing: z.int().nonnegative(), tooLong: z.literal(true).optional() })).max(64),
    selected: z.string().optional(),
    omittedActions: z.int().positive().optional(),
    issue: z.enum(['invalid-action', 'unmatched-table', 'table-unavailable']).optional(),
  }).optional(),
  sheet: z.strictObject({ layout: SpriteGrid, width: z.int().positive(), height: z.int().positive(),
    cells: z.array(SpriteCell).max(ANIMATION_MAX_FRAMES) }).optional(),
  frames: z.array(ImageSequenceFrame).max(ANIMATION_MAX_FRAMES), next: z.int().nonnegative().nullable(),
});
export const ImageSequenceImport = z.strictObject({
  sheet: SpriteGrid.optional(),
  frames: z.array(ImageSequenceFrame).min(1).max(ANIMATION_MAX_FRAMES),
  fps: z.number().positive().max(1000), name: z.string().trim().min(1).max(120).optional(),
  placement: FlaFrameSequenceCommitRequestSchema.shape.placement,
});
export const VideoAudioImport = z.strictObject({
  placement: z.strictObject({ shotId: z.uuid(), startTimeMs: z.int().nonnegative().optional() }).optional(),
});
export type VideoAudioImport = z.infer<typeof VideoAudioImport>;
export const VideoFramesImport = z.union([
  ImageSequenceImport.pick({ name: true, placement: true }).extend({ mode: z.literal('animation').optional(),
    withAudio: z.literal(true).optional(), picture: VideoPictureSchema.optional() }),
  z.strictObject({ mode: z.literal('still'), placement: FlaShotPlacementSchema.optional(), picture: VideoPictureSchema.optional() }),
]);
export type VideoFramesImport = z.infer<typeof VideoFramesImport>;
export type ImageSequenceImport = z.infer<typeof ImageSequenceImport>;
export type ImageSequencePage = z.infer<typeof ImageSequencePage>;
export type ImageSequenceSummary = z.infer<typeof ImageSequenceSummary>;
export type ImageSequenceFrame = z.infer<typeof ImageSequenceFrame>;
export type ImageSequenceWindow = z.infer<typeof ImageSequenceWindow>;
