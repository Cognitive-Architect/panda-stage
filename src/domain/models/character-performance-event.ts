import { ReferencePhaseEvidenceSchema } from './referencePhase';
import { z } from 'zod';
import { CHARACTER_ACTION_SOURCE_MAX_RATE, CHARACTER_ACTION_SOURCE_MIN_RATE } from '../constants';
import { AnimationCurveSchema, AnimationInterpolationSchema, AnimationPropertySchema } from './animationKeys';
import { CharacterPartInstanceVisualSchema } from './character';
import { FiniteNumberSchema, IdSchema, MillisecondsSchema, NameSchema } from './common';

const TimelineEventBaseShape = {
  id: IdSchema,
  layerId: IdSchema,
  startMs: MillisecondsSchema,
  endMs: MillisecondsSchema,
};

export const CharacterActionBlendModeSchema = z.enum(['override', 'additive']);
export type CharacterActionBlendMode = z.infer<typeof CharacterActionBlendModeSchema>;

export const CharacterActionChannelMaskSchema = z.strictObject({
  partIds: z.array(IdSchema).max(128).optional(),
  boneIds: z.array(IdSchema).max(64).optional(),
  includeBoneDescendants: z.boolean().optional(),
  properties: z.array(AnimationPropertySchema).max(AnimationPropertySchema.options.length).optional(),
});
export type CharacterActionChannelMask = z.infer<typeof CharacterActionChannelMaskSchema>;

export const CharacterActionFadeCurveSchema = z.strictObject({
  interpolation: AnimationInterpolationSchema,
  curve: AnimationCurveSchema.optional(),
});

export const CharacterActionEventSchema = z.object({
  ...TimelineEventBaseShape,
  type: z.literal('character-action'),
  actionId: IdSchema,
  /** Optional editorial label retained when an action arrangement is bound. */
  name: NameSchema.optional(),
  /**
   * #1492 additive, optional source-time window inside the referenced layered
   * action. Absent fields keep the historical behaviour where the Shot-relative
   * `shotTimeMs - startMs` clock is the action-local clock.
   */
  sourceStartMs: MillisecondsSchema.optional(),
  /** Exclusive source window end; defaults to the referenced action extent. */
  sourceEndMs: MillisecondsSchema.optional(),
  /** Positive source-to-Shot playback rate (2 = twice as fast). */
  playbackRate: FiniteNumberSchema
    .min(CHARACTER_ACTION_SOURCE_MIN_RATE)
    .max(CHARACTER_ACTION_SOURCE_MAX_RATE)
    .optional(),
  /** Half-open loop over the source window while the event is on screen. */
  loop: z.boolean().optional(),
  /** Source-clock direction, independent of motion directionSign. */
  reverse: z.boolean().optional(),
  sourceEndBehavior: z.enum(['hold', 'release']).optional(),
  /** Q53: Optional finite cycle termination count for rule-based loops. */
  loopCount: z.number().int().positive().max(1_000).optional(),
  /** Q63: Optional instance-level motion amplitude multiplier (never mutates shared source action). */
  amplitudeScale: FiniteNumberSchema.min(0).max(5).optional(),
  /** Q63: Optional instance-level direction sign (+1 forward, -1 mirrored/reversed). */
  directionSign: z.union([z.literal(1), z.literal(-1)]).optional(),
  /** V5 / #1522 NLA stacking priority (ascending order applied; higher wins). */
  priority: z.number().int().min(-1_000).max(1_000).optional(),
  /** V5 / #1522 NLA blend weight in [0, 1]. */
  weight: FiniteNumberSchema.min(0).max(1).optional(),
  /** V5 / #1522 NLA blend mode (`override` or `additive`). */
  blendMode: CharacterActionBlendModeSchema.optional(),
  /** Explicit source pose for additive deltas; absent uses each track's first key. */
  referenceTimeMs: MillisecondsSchema.optional(),
  /** Optional transition fade-in duration inside this event range (ms). */
  fadeInMs: MillisecondsSchema.optional(),
  /** Optional transition fade-out duration inside this event range (ms). */
  fadeOutMs: MillisecondsSchema.optional(),
  fadeInCurve: CharacterActionFadeCurveSchema.optional(),
  fadeOutCurve: CharacterActionFadeCurveSchema.optional(),
  /** V5.03 / #1522 Body-part / Bone channel mask (e.g. upper-body wave + lower-body walk). */
  mask: CharacterActionChannelMaskSchema.optional(),
  referencePhase: ReferencePhaseEvidenceSchema.optional(),
}).strict().superRefine((event, context) => {
  if (event.endMs <= event.startMs) {
    context.addIssue({ code: 'custom', path: ['endMs'], message: 'Character action ranges must have positive duration.' });
  }
  if (event.sourceEndMs !== undefined) {
    const sourceStartMs = event.sourceStartMs ?? 0;
    if (event.sourceEndMs <= sourceStartMs) {
      context.addIssue({
        code: 'custom',
        path: ['sourceEndMs'],
        message: 'Character action source ranges must have positive duration.',
      });
    }
  }
});

/**
 * V4.05 (Q62–Q63): Discrete point event changing one Adaptive Part's runtime
 * drawOrder at `startMs` (`drawOrder: null` restores definition order).
 */
export const CharacterPartOrderEventSchema = z.strictObject({
  ...TimelineEventBaseShape,
  type: z.literal('character-part-order'),
  partId: IdSchema,
  drawOrder: z.number().int().min(-10_000).max(10_000).nullable(),
}).superRefine((event, context) => {
  if (event.startMs !== event.endMs) {
    context.addIssue({ code: 'custom', path: ['endMs'], message: 'Character Part draw-order switches are point events.' });
  }
});


export const CharacterPartAttachmentSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('source'), visual: CharacterPartInstanceVisualSchema }),
  z.strictObject({ kind: z.literal('inherit') }),
]);

export const CharacterPartAttachmentEventSchema = z.strictObject({
  ...TimelineEventBaseShape,
  type: z.literal('character-part-attachment'),
  partId: IdSchema,
  attachment: CharacterPartAttachmentSchema,
}).superRefine((event, context) => {
  if (event.startMs !== event.endMs) {
    context.addIssue({ code: 'custom', path: ['endMs'], message: 'Character Part attachment switches are point events.' });
  }
});

/** The ordinary action editor and Animator patch just these authored mixing settings. */
export const CharacterActionBlendEditSchema = z.strictObject({
  priority: CharacterActionEventSchema.shape.priority,
  blendMode: CharacterActionEventSchema.shape.blendMode,
  mask: CharacterActionChannelMaskSchema.nullable().optional(),
  referenceTimeMs: MillisecondsSchema.nullable().optional(),
  fadeInMs: CharacterActionEventSchema.shape.fadeInMs,
  fadeOutMs: CharacterActionEventSchema.shape.fadeOutMs,
  fadeInCurve: CharacterActionFadeCurveSchema.nullable().optional(),
  fadeOutCurve: CharacterActionFadeCurveSchema.nullable().optional(),
});
export type CharacterActionBlendEdit = z.infer<typeof CharacterActionBlendEditSchema>;
