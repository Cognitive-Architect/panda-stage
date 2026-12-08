import { z } from 'zod';
import { SHOT_MIN_DURATION_MS } from '../constants';
import { AudioClipSchema, AudioClipV7Schema } from './audio';
import { IdSchema, NameSchema } from './common';
import { DialogueSchema, DialogueV18Schema } from './dialogue';
import { LayerSchema, LayerV46Schema, LayerV43Schema, LayerV20Schema, type Layer } from './layer';
import { TimelineEventSchema, TimelineEventV22Schema } from './timeline-event';
import { ShotCameraSchema, ShotCameraV45Schema } from './shotCamera';

const ShotIdentityShape = {
  id: IdSchema,
  name: NameSchema,
  durationMs: z.number().int().min(SHOT_MIN_DURATION_MS),
  defaultSubtitleStyleId: IdSchema,
};

const ShotBaseShape = {
  ...ShotIdentityShape,
  dialogues: z.array(DialogueV18Schema),
  audioClips: z.array(AudioClipV7Schema),
  timelineEvents: z.array(TimelineEventV22Schema).default([]),
};

/** Frozen v20 Shot reader. */
export const ShotV20Schema = z
  .object({
    ...ShotBaseShape,
    dialogues: z.array(DialogueSchema),
    audioClips: z.array(AudioClipSchema),
    layers: z.array(LayerV20Schema),
    /** The only layer rendered with the background cover contract. */
    backgroundLayerId: IdSchema.nullable(),
  })
  .strict();

function validateShotClipKeyTimes(
  shot: { durationMs: number; layers: readonly { animationClip?: { tracks: readonly { keys: readonly { timeMs: number }[] }[] } }[] },
  context: z.RefinementCtx,
): void {
  shot.layers.forEach((layer, layerIndex) => {
    layer.animationClip?.tracks.forEach((track, trackIndex) => {
      track.keys.forEach((key, keyIndex) => {
        if (key.timeMs > shot.durationMs) {
          context.addIssue({
            code: 'custom',
            path: ['layers', layerIndex, 'animationClip', 'tracks', trackIndex, 'keys', keyIndex, 'timeMs'],
            message: 'Animation key must be within the owning Shot duration.',
          });
        }
      });
    });
  });
}

const ShotV43Shape = {
  ...ShotV20Schema.shape,
  timelineEvents: z.array(TimelineEventSchema).default([]),
  layers: z.array(LayerV43Schema),
  camera: ShotCameraV45Schema.optional(),
};

function validateShotRootKeyTimes(shot: { camera?: Pick<z.infer<typeof ShotCameraSchema>, 'keys'>; durationMs: number; layers: readonly Pick<Layer, 'layerMotionTracks'>[] }, context: z.RefinementCtx) {
  shot.layers.forEach((layer, layerIndex) => layer.layerMotionTracks?.forEach((track, trackIndex) =>
    track.keys.forEach((key, keyIndex) => {
      if (key.timeMs > shot.durationMs) context.addIssue({
        code: 'custom', path: ['layers', layerIndex, 'layerMotionTracks', trackIndex, 'keys', keyIndex, 'timeMs'],
        message: 'Animation key must be within the owning Shot duration.',
      });
    })));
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

export const ShotV46Schema = z.strictObject({
  ...ShotV43Shape,
  camera: ShotCameraSchema.optional(),
  layers: z.array(LayerV46Schema),
}).superRefine(validateShotClipKeyTimes)
  .superRefine(validateShotRootKeyTimes)
  .superRefine(validateShotDepthKeys)
  .superRefine(validateShotCameraOverrides)
  .superRefine(validateShotParentKeys);

export const ShotSchema = ShotV46Schema.safeExtend({
  layers: z.array(LayerSchema),
});

export type Shot = z.infer<typeof ShotSchema>;
