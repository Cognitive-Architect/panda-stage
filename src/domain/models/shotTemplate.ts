import { CreativeIntentSchema, validateCreativeIntents } from './creativeIntent';
import { z } from 'zod';
import { SHOT_MIN_DURATION_MS } from '../constants';
import { AudioClipSchema } from './audio';
import { IdSchema, IsoDateTimeSchema, NameSchema } from './common';
import { LayerSchema } from './layer';
import { ShotCameraSchema } from './shotCamera';
import { ShotRetainedBeyondDurationSchema } from './timelineIntelligence';
import { TimelineEventSchema } from './timeline-event';

/**
 * Structure-only content captured by a named in-project Shot template.
 *
 * The snapshot is an independent copy: it keeps layer structure, parenting,
 * depth, camera, and independent actions, but never the source Shot's
 * dialogues or their dialogue-bound mouth poses/audio. Instance identities are
 * allocated inside the template, so instantiating always produces new Shot,
 * Layer, Event, and camera-override IDs.
 *
 * Project definitions (characters, animations, media assets, subtitle styles)
 * are shared by reference rather than copied; deleting one of those resources is
 * guarded by the existing reference scanners, which also scan templates.
 */
export const ShotTemplateSnapshotSchema = z
  .strictObject({
    durationMs: z.number().int().min(SHOT_MIN_DURATION_MS),
    defaultSubtitleStyleId: IdSchema,
    layers: z.array(LayerSchema),
    backgroundLayerId: IdSchema.nullable(),
    audioClips: z.array(AudioClipSchema),
    creativeIntents: z.array(CreativeIntentSchema).optional(),
    timelineEvents: z.array(TimelineEventSchema),
    camera: ShotCameraSchema.optional(),
    retainedBeyondDuration: ShotRetainedBeyondDurationSchema.optional(),
  }).superRefine(validateCreativeIntents);

export const ShotTemplateSchema = z
  .strictObject({
    id: IdSchema,
    name: NameSchema,
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
    /** Whether the saved structure retained non-dialogue audio (BGM/SFX). */
    includeNonDialogueAudio: z.boolean(),
    snapshot: ShotTemplateSnapshotSchema,
  });

export type ShotTemplate = z.infer<typeof ShotTemplateSchema>;
export type ShotTemplateSnapshot = z.infer<typeof ShotTemplateSnapshotSchema>;
