import { z } from 'zod';
import { AnimationKeySchema, AnimationPropertySchema, AnimationTargetRefSchema } from './animationCore';
import { AudioClipSchema } from './audio';
import { IdSchema, MillisecondsSchema, NameSchema } from './common';
import { LayerDepthSchema, LayerParentKeySchema } from './layer';
import { ShotCameraKeySchema } from './shotCamera';
import { TimelineEventSchema } from './timeline-event';

/**
 * Q54: Explicit recurring performance rule (e.g., periodic blink / idle expression or action)
 * evaluated or materialized within [startMs, endMs] at `intervalMs` without overwriting
 * existing manual refinements.
 */
export const RecurringPerformanceRuleSchema = z
  .strictObject({
    id: IdSchema,
    name: NameSchema,
    layerId: IdSchema,
    kind: z.enum(['expression', 'action']),
    expressionId: IdSchema.optional(),
    /** Optional return expression after `holdMs` (e.g. open eyes after blink). */
    returnExpressionId: IdSchema.optional(),
    actionId: IdSchema.optional(),
    startMs: MillisecondsSchema,
    endMs: MillisecondsSchema,
    intervalMs: z.number().int().positive(),
    holdMs: z.number().int().positive(),
    enabled: z.boolean().default(true),
  })
  .superRefine((rule, context) => {
    if (rule.endMs <= rule.startMs) {
      context.addIssue({
        code: 'custom',
        path: ['endMs'],
        message: 'Recurring rule endMs must be greater than startMs.',
      });
    }
    if (rule.kind === 'expression' && !rule.expressionId) {
      context.addIssue({
        code: 'custom',
        path: ['expressionId'],
        message: 'Expression recurring rule requires an expressionId.',
      });
    }
    if (rule.kind === 'action' && !rule.actionId) {
      context.addIssue({
        code: 'custom',
        path: ['actionId'],
        message: 'Action recurring rule requires an actionId.',
      });
    }
  });

export type RecurringPerformanceRule = z.infer<typeof RecurringPerformanceRuleSchema>;

const RetainedMotionKeySchema = z.strictObject({
  layerId: IdSchema,
  target: AnimationTargetRefSchema,
  property: AnimationPropertySchema,
  key: AnimationKeySchema,
});

const RetainedDepthKeySchema = z.strictObject({
  layerId: IdSchema,
  key: AnimationKeySchema.extend({ value: LayerDepthSchema }),
});

const RetainedParentKeySchema = z.strictObject({
  layerId: IdSchema,
  key: LayerParentKeySchema,
});

const RetainedControllerKeySchema = z.strictObject({
  layerId: IdSchema,
  controllerId: IdSchema,
  axis: z.enum(['x', 'y']).optional(),
  key: AnimationKeySchema,
});

/**
 * Q55: Non-destructive storage for authored timeline content whose timestamps
 * lie beyond a shortened Shot's current `durationMs`. Re-extending the Shot
 * restores matching entries to their exact original timestamps without creating
 * a second parallel timeline engine or violating active Shot duration invariants.
 */
export const ShotRetainedBeyondDurationSchema = z.strictObject({
  timelineEvents: z.array(TimelineEventSchema).default([]),
  audioClips: z.array(AudioClipSchema).default([]),
  motionKeys: z.array(RetainedMotionKeySchema).default([]),
  cameraKeys: z.array(ShotCameraKeySchema).default([]),
  depthKeys: z.array(RetainedDepthKeySchema).optional(),
  parentKeys: z.array(RetainedParentKeySchema).optional(),
  controllerKeys: z.array(RetainedControllerKeySchema).optional(),
});

export type ShotRetainedBeyondDuration = z.infer<typeof ShotRetainedBeyondDurationSchema>;
