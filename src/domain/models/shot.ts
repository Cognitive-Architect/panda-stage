import { ShotStoryboardSchema } from './shotStoryboard';
import { ReviewMarkSchema } from './reviewMark';
import { ShotDirectionSchema } from './directorStyle';
import { EffectCueSchema, TimelineMarkerSchema, normalizeEffectCues } from './effectCue';
import { CreativeIntentSchema, validateCreativeIntents } from './creativeIntent';
import { z } from 'zod';
import { DialogueAnchorSchema, normalizeDialogueAnchors } from './dialogueAnchor';
import { SHOT_MIN_DURATION_MS } from '../constants';
import { AudioClipSchema } from './audio';
import { IdSchema, NameSchema } from './common';
import { DialogueSchema } from './dialogue';
import { LayerSchema, type Layer } from './layer';
import { TimelineEventSchema } from './timeline-event';
import { ShotCameraSchema } from './shotCamera';
import { ShotSharedSceneLinkSchema } from './sharedScene';
import {
  RecurringPerformanceRuleSchema,
  ShotRetainedBeyondDurationSchema,
} from './timelineIntelligence';

export const SHOT_TIMELINE_MARKER_LIMIT = 512;

function validateShotMotionKeyTimes(
  shot: { durationMs: number; layers: readonly Pick<Layer, 'shotMotion'>[] },
  context: z.RefinementCtx,
): void {
  shot.layers.forEach((layer, layerIndex) => {
    layer.shotMotion?.tracks.forEach((track, trackIndex) => {
      track.keys.forEach((key, keyIndex) => {
        if (key.timeMs > shot.durationMs) {
          context.addIssue({
            code: 'custom',
            path: ['layers', layerIndex, 'shotMotion', 'tracks', trackIndex, 'keys', keyIndex, 'timeMs'],
            message: 'Animation key must be within the owning Shot duration.',
          });
        }
      });
    });
  });
}

function validateShotCameraKeyTimes(shot: { camera?: Pick<z.infer<typeof ShotCameraSchema>, 'keys'>; durationMs: number }, context: z.RefinementCtx) {
  shot.camera?.keys.forEach((key, index, keys) => {
    if (key.timeMs > shot.durationMs || (index > 0 && key.timeMs <= keys[index - 1]!.timeMs)) {
      context.addIssue({
        code: 'custom',
        path: ['camera', 'keys', index, 'timeMs'],
        message: 'Camera keys must be ordered, unique and within the Shot duration.',
      });
    }
  });
}

function validateShotDepthKeys(shot: { durationMs: number; layers: readonly Pick<Layer, 'depthKeys'>[] }, context: z.RefinementCtx) {
  shot.layers.forEach((layer, layerIndex) => layer.depthKeys?.forEach((key, index, keys) => {
    if (key.timeMs > shot.durationMs || (index > 0 && key.timeMs <= keys[index - 1]!.timeMs)) {
      context.addIssue({
        code: 'custom',
        path: ['layers', layerIndex, 'depthKeys', index, 'timeMs'],
        message: 'Depth keys must be ordered, unique and within the Shot duration.',
      });
    }
  }));
}

function validateShotCameraOverrides(
  shot: { camera?: z.infer<typeof ShotCameraSchema>; durationMs: number },
  context: z.RefinementCtx,
) {
  const ids = new Set<string>();
  shot.camera?.overrides?.forEach((override, index, overrides) => {
    if (ids.has(override.id)) {
      context.addIssue({
        code: 'custom',
        path: ['camera', 'overrides', index, 'id'],
        message: 'Camera override IDs must be unique within a Shot.',
      });
    }
    ids.add(override.id);
    if (override.startMs < 0 || override.endMs > shot.durationMs) {
      context.addIssue({
        code: 'custom',
        path: ['camera', 'overrides', index],
        message: 'Camera overrides must be within the Shot duration.',
      });
    }
    if (index > 0 && override.startMs < overrides[index - 1]!.endMs) {
      context.addIssue({
        code: 'custom',
        path: ['camera', 'overrides', index, 'startMs'],
        message: 'Camera overrides must be ordered and non-overlapping.',
      });
    }
  });
}

function validateShotParentKeys(
  shot: { durationMs: number; layers: readonly Pick<Layer, 'parentKeys'>[] },
  context: z.RefinementCtx,
) {
  shot.layers.forEach((layer, layerIndex) => layer.parentKeys?.forEach((key, index, keys) => {
    if (key.timeMs > shot.durationMs || (index > 0 && key.timeMs <= keys[index - 1]!.timeMs)) {
      context.addIssue({
        code: 'custom',
        path: ['layers', layerIndex, 'parentKeys', index, 'timeMs'],
        message: 'Parent keys must be ordered, unique and within the Shot duration.',
      });
    }
  }));
}

const ShotDataSchema = z
  .strictObject({
    id: IdSchema,
    name: NameSchema,
    durationMs: z.number().int().min(1),
    /** Transient ordinary-render/editor adapter, never a saved project Shot. */
    projectedCompositionId: IdSchema.optional(),
    direction: ShotDirectionSchema.optional(),
    storyboard: ShotStoryboardSchema.optional(),
    reviewMarks: z.array(ReviewMarkSchema).refine(rows => new Set(rows.map(row => row.id)).size === rows.length).optional(),
    defaultSubtitleStyleId: IdSchema,
    dialogues: z.array(DialogueSchema),
    dialogueAnchors: z.array(DialogueAnchorSchema).optional(),
    audioClips: z.array(AudioClipSchema),
    creativeIntents: z.array(CreativeIntentSchema).optional(),
    timelineEvents: z.array(TimelineEventSchema).default([]),
    timelineMarkers: z.array(TimelineMarkerSchema).max(SHOT_TIMELINE_MARKER_LIMIT).refine(rows => new Set(rows.map(row => row.id)).size === rows.length).optional(),
    effectCues: z.array(EffectCueSchema).max(512).refine(rows => new Set(rows.map(row => row.id)).size === rows.length).optional(),
    layers: z.array(LayerSchema),
    /** The only layer rendered with the background cover contract. */
    backgroundLayerId: IdSchema.nullable(),
    camera: ShotCameraSchema.optional(),
    sharedSceneLink: ShotSharedSceneLinkSchema.optional(),
    recurringRules: z.array(RecurringPerformanceRuleSchema).optional(),
    retainedBeyondDuration: ShotRetainedBeyondDurationSchema.optional(),
  })
  .superRefine(validateShotMotionKeyTimes)
  .superRefine(validateShotCameraKeyTimes)
  .superRefine(validateShotDepthKeys)
  .superRefine(validateShotCameraOverrides)
  .superRefine(validateShotParentKeys)
  .superRefine(validateCreativeIntents);

export type Shot = z.infer<typeof ShotDataSchema>;
const normalizeShot = (shot: Shot) => normalizeEffectCues(normalizeDialogueAnchors(shot));
export const ShotSchema = ShotDataSchema.refine(shot => shot.durationMs >= SHOT_MIN_DURATION_MS || shot.projectedCompositionId !== undefined,
  { path: ['durationMs'], message: `Ordinary Shots must be at least ${SHOT_MIN_DURATION_MS} ms.` }).transform(normalizeShot);
export const CompositionContentSchema = ShotDataSchema.refine(shot => shot.projectedCompositionId === undefined,
  { path: ['projectedCompositionId'], message: 'Composition content cannot be a projection.' }).transform(normalizeShot);

export function projectCompositionShot(content: Shot, id: string, compositionId: string): Shot {
  return { ...content, id, ...(content.durationMs < SHOT_MIN_DURATION_MS ? { projectedCompositionId: compositionId } : {}) };
}
