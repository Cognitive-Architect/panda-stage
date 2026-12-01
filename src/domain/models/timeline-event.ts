import { z } from 'zod';
import {
  CHARACTER_ACTION_SOURCE_MAX_RATE,
  CHARACTER_ACTION_SOURCE_MIN_RATE,
} from '../constants';
import { AnimationCurveSchema, AnimationInterpolationSchema } from './animationCore';
import { AnimationPropertySchema } from './animationKeys';
import { AnimationSourceRangeSchema } from './animationSourceRange';
import { AnimationPlaybackSchema } from './layer';
import {
  FiniteNumberSchema,
  IdSchema,
  MillisecondsSchema,
} from './common';

const TimelineEventBaseShape = {
  id: IdSchema,
  layerId: IdSchema,
  startMs: MillisecondsSchema,
  endMs: MillisecondsSchema,
};

const PointSchema = z
  .object({
    x: FiniteNumberSchema,
    y: FiniteNumberSchema,
  })
  .strict();

const ScaleSchema = z
  .object({
    x: FiniteNumberSchema.positive(),
    y: FiniteNumberSchema.positive(),
  })
  .strict();

const EasingSchema = z.enum(['linear', 'ease-in-out']);

const MoveEventV22Schema = z
  .object({
    ...TimelineEventBaseShape,
    type: z.literal('move'),
    from: PointSchema,
    to: PointSchema,
    easing: EasingSchema.default('linear'),
  })
  .strict();

const ScaleEventV22Schema = z
  .object({
    ...TimelineEventBaseShape,
    type: z.literal('scale'),
    from: ScaleSchema,
    to: ScaleSchema,
    easing: EasingSchema.default('linear'),
  })
  .strict();

const OpacityEventV22Schema = z
  .object({
    ...TimelineEventBaseShape,
    type: z.literal('opacity'),
    from: FiniteNumberSchema.min(0).max(1),
    to: FiniteNumberSchema.min(0).max(1),
    easing: EasingSchema.default('linear'),
  })
  .strict();

const ShakeEventV22Schema = z
  .object({
    ...TimelineEventBaseShape,
    type: z.literal('shake'),
    amplitudeX: FiniteNumberSchema.nonnegative(),
    amplitudeY: FiniteNumberSchema.nonnegative(),
    frequencyHz: FiniteNumberSchema.positive(),
  })
  .strict();

const ExpressionEventV22Schema = z
  .object({
    ...TimelineEventBaseShape,
    type: z.literal('expression'),
    expressionId: IdSchema,
  })
  .strict();

const FlipEventV22Schema = z
  .object({
    ...TimelineEventBaseShape,
    type: z.literal('flip'),
    axis: z.enum(['horizontal', 'vertical']),
    flipped: z.boolean(),
  })
  .strict();

const VisibilityEventV22Schema = z
  .object({
    ...TimelineEventBaseShape,
    type: z.literal('visibility'),
    visible: z.boolean(),
  })
  .strict();

export const MouthCueStateSchema = z.enum(['rest', 'open']);
export type MouthCueState = z.infer<typeof MouthCueStateSchema>;

export const MouthCueEventSchema = z
  .object({
    ...TimelineEventBaseShape,
    type: z.literal('mouth-cue'),
    state: MouthCueStateSchema,
  })
  .strict()
  .superRefine((event, context) => {
    if (event.endMs !== event.startMs) {
      context.addIssue({
        code: 'custom',
        message: 'Mouth cue event requires endMs to equal startMs.',
        path: ['endMs'],
      });
    }
  });

export const TimelineEventV22Schema = z
  .discriminatedUnion('type', [
    MoveEventV22Schema,
    ScaleEventV22Schema,
    OpacityEventV22Schema,
    ShakeEventV22Schema,
    ExpressionEventV22Schema,
    FlipEventV22Schema,
    VisibilityEventV22Schema,
  ])
  .superRefine((event, context) => {
    if (event.endMs < event.startMs) {
      context.addIssue({
        code: 'custom',
        message: 'Timeline event endMs must be greater than or equal to startMs.',
        path: ['endMs'],
      });
    }
  });

export const MoveEventSchema = MoveEventV22Schema;
export const ScaleEventSchema = ScaleEventV22Schema;
export const OpacityEventSchema = OpacityEventV22Schema.extend({
  easing: AnimationInterpolationSchema.default('linear'),
  curveToNext: AnimationCurveSchema.optional(),
});
export const ShakeEventSchema = ShakeEventV22Schema;
export const ExpressionEventSchema = ExpressionEventV22Schema;
export const FlipEventSchema = FlipEventV22Schema;
export const VisibilityEventSchema = VisibilityEventV22Schema;

const timelineEventOptionsBeforeOpacity = [
    MoveEventV22Schema,
    ScaleEventV22Schema,
    ShakeEventV22Schema,
    ExpressionEventV22Schema,
    FlipEventV22Schema,
    VisibilityEventV22Schema,
    MouthCueEventSchema,
] as const;

const TimelineEventV26Options = [...timelineEventOptionsBeforeOpacity, OpacityEventV22Schema] as const;

function validateRange(event: { startMs: number; endMs: number }, context: z.RefinementCtx) {
    if (event.endMs < event.startMs) {
      context.addIssue({
        code: 'custom',
        message: 'Timeline event endMs must be greater than or equal to startMs.',
        path: ['endMs'],
      });
    }
}

export const TimelineEventV26Schema = z.discriminatedUnion('type', TimelineEventV26Options)
  .superRefine(validateRange);

export const MouthPoseEventSchema = z.object({
  ...TimelineEventBaseShape,
  type: z.literal('mouth-pose'),
  poseId: IdSchema,
  origin: z.enum(['manual', 'generated']),
  dialogueId: IdSchema.optional(),
  generationId: IdSchema.optional(),
}).strict().superRefine((event, context) => {
  if (event.endMs <= event.startMs) {
    context.addIssue({ code: 'custom', path: ['endMs'], message: 'Mouth pose ranges must have positive duration.' });
  }
  if (event.origin === 'generated' && (!event.dialogueId || !event.generationId)) {
    context.addIssue({ code: 'custom', path: ['origin'], message: 'Generated mouth poses require dialogue and generation ids.' });
  }
});

const TimelineEventV27Options = [...TimelineEventV26Options, MouthPoseEventSchema] as const;

/** Frozen current-project timeline events before bounded Character actions. */
export const TimelineEventV27Schema = z.discriminatedUnion('type', TimelineEventV27Options)
  .superRefine(validateRange);

/**
 * #1522: the channel scope of one overlapping Character action segment. An
 * absent mask owns every editable Part channel of the action. Part and Bone
 * scopes are unioned; a Bone scope expands to the Parts that Bone (and its
 * descendants) drive, so an author can scope "right arm" without listing Parts.
 */
export const CharacterActionChannelMaskSchema = z
  .object({
    partIds: z.array(IdSchema).max(512).optional(),
    boneIds: z.array(IdSchema).max(512).optional(),
    properties: z.array(AnimationPropertySchema).max(5).optional(),
  })
  .strict()
  .superRefine((mask, context) => {
    if (!mask.partIds?.length && !mask.boneIds?.length && !mask.properties?.length) {
      context.addIssue({
        code: 'custom',
        message: 'A Character action mask requires at least one Part, Bone or property.',
      });
    }
    if (new Set(mask.partIds ?? []).size !== (mask.partIds ?? []).length ||
        new Set(mask.boneIds ?? []).size !== (mask.boneIds ?? []).length ||
        new Set(mask.properties ?? []).size !== (mask.properties ?? []).length) {
      context.addIssue({ code: 'custom', message: 'Character action mask entries must be unique.' });
    }
  });

export type CharacterActionChannelMask = z.infer<typeof CharacterActionChannelMaskSchema>;

export const CHARACTER_ACTION_BLEND_MODES = ['override', 'additive'] as const;
export const CharacterActionBlendModeSchema = z.enum(CHARACTER_ACTION_BLEND_MODES);
export type CharacterActionBlendMode = z.infer<typeof CharacterActionBlendModeSchema>;

/** Upper bound of the authored NLA stacking order; keeps ordering comparable. */
export const CHARACTER_ACTION_PRIORITY_MIN = -32 as const;
export const CHARACTER_ACTION_PRIORITY_MAX = 32 as const;

export const CharacterActionEventSchema = z.object({
  ...TimelineEventBaseShape,
  type: z.literal('character-action'),
  actionId: IdSchema,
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
  /**
   * #1522 NLA blend weight in `[0, 1]`. Absent keeps the historical
   * full-strength single action, so legacy projects evaluate identically.
   */
  weight: FiniteNumberSchema.min(0).max(1).optional(),
  /**
   * #1522 stacking mode. `override` blends towards this action's value,
   * `additive` adds the action's delta from its own reference pose.
   */
  blendMode: CharacterActionBlendModeSchema.optional(),
  /** #1522 stacking order; higher priority is applied later. Absent = 0. */
  priority: z.number().int().min(CHARACTER_ACTION_PRIORITY_MIN).max(CHARACTER_ACTION_PRIORITY_MAX).optional(),
  /** #1522 channel scope of this segment; absent = every Part channel. */
  mask: CharacterActionChannelMaskSchema.optional(),
  /** #1523 linear fade-in weight ramp inside the segment. */
  fadeInMs: MillisecondsSchema.optional(),
  /** #1523 linear fade-out weight ramp before the segment end. */
  fadeOutMs: MillisecondsSchema.optional(),
  /** #1523 sample the source window from its end towards its start. */
  reverse: z.boolean().optional(),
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
  const fadeInMs = event.fadeInMs ?? 0;
  const fadeOutMs = event.fadeOutMs ?? 0;
  if (fadeInMs + fadeOutMs > event.endMs - event.startMs) {
    context.addIssue({
      code: 'custom',
      path: ['fadeOutMs'],
      message: 'Character action fades must fit inside the segment.',
    });
  }
});

const TimelineEventV28Options = [
  ...TimelineEventV27Options,
  CharacterActionEventSchema,
] as const;

export const TimelineEventV28Schema = z.discriminatedUnion('type', TimelineEventV28Options).superRefine(validateRange);

export const GraphicFrameEventSchema = z.object({
  ...TimelineEventBaseShape,
  type: z.literal('graphic-frame'),
  animationId: IdSchema,
  sourceFrameIndex: z.number().int().nonnegative(),
}).strict().superRefine((event, context) => {
  if (event.endMs !== event.startMs) {
    context.addIssue({ code: 'custom', path: ['endMs'], message: 'Graphic frame switches are point events.' });
  }
});

export const TimelineEventV33Schema = z.discriminatedUnion('type', [
  ...TimelineEventV28Options,
  GraphicFrameEventSchema,
]).superRefine(validateRange);

const timelineEventV40Options = [
  ...timelineEventOptionsBeforeOpacity,
  OpacityEventSchema,
  MouthPoseEventSchema,
  CharacterActionEventSchema,
  GraphicFrameEventSchema,
] as const;

export const TimelineEventV40Schema = z.discriminatedUnion('type', timelineEventV40Options).superRefine(validateRange);

export const GraphicPlaybackEventSchema = z.object({
  ...TimelineEventBaseShape,
  type: z.literal('graphic-playback'),
  animationId: IdSchema,
  playbackStartMs: MillisecondsSchema,
  firstFrame: z.number().int().nonnegative(),
  range: AnimationSourceRangeSchema,
  playback: AnimationPlaybackSchema,
}).strict().superRefine((event, context) => {
  if (event.startMs >= event.endMs) {
    context.addIssue({ code: 'custom', path: ['endMs'], message: 'Graphic playback requires a nonempty range.' });
  }
  if (event.playbackStartMs > event.startMs) {
    context.addIssue({ code: 'custom', path: ['playbackStartMs'], message: 'Graphic playback must start by the start of the range.' });
  }
  if (event.firstFrame < event.range.firstFrame || event.firstFrame > event.range.lastFrame) {
    context.addIssue({ code: 'custom', path: ['firstFrame'], message: 'Graphic start frame must be inside its source range.' });
  }
});

export const TimelineEventSchema = z.discriminatedUnion('type', [
  ...timelineEventV40Options,
  GraphicPlaybackEventSchema,
]).superRefine(validateRange);

export type MoveEvent = z.infer<typeof MoveEventSchema>;
export type ScaleEvent = z.infer<typeof ScaleEventSchema>;
export type OpacityEvent = z.infer<typeof OpacityEventSchema>;
export type ShakeEvent = z.infer<typeof ShakeEventSchema>;
export type ExpressionEvent = z.infer<typeof ExpressionEventSchema>;
export type FlipEvent = z.infer<typeof FlipEventSchema>;
export type VisibilityEvent = z.infer<typeof VisibilityEventSchema>;
export type MouthCueEvent = z.infer<typeof MouthCueEventSchema>;
export type MouthPoseEvent = z.infer<typeof MouthPoseEventSchema>;
export type CharacterActionEvent = z.infer<typeof CharacterActionEventSchema>;
export type GraphicFrameEvent = z.infer<typeof GraphicFrameEventSchema>;
export type GraphicPlaybackEvent = z.infer<typeof GraphicPlaybackEventSchema>;
export type TimelineEventV27 = z.infer<typeof TimelineEventV27Schema>;
export type TimelineEvent = z.infer<typeof TimelineEventSchema>;
