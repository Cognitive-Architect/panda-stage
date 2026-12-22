import { CharacterReplacementMappingOverridesSchema, type CharacterReplacementMappingOverrides } from '../domain/models/characterSkin';
import { z } from 'zod';
import { SHOT_MIN_DURATION_MS } from '../domain/constants';
import { AnimationPropertySchema, AnimationTargetRefSchema, CharacterSkinSchema, CharacterControllerDefinitionSchema, type CharacterSkin, type CharacterControllerDefinition } from '../domain/models';
import { NameSchema } from '../domain/models/common';
import {
  ProjectDefaultsSchema,
  ProjectRuleSchema,
  type ProjectDefaults,
  type ProjectRule,
} from '../domain/models/projectRules';
import {
  SharedSceneDefaultCameraSchema,
  SharedSceneOverrideGroupSchema,
  type SharedSceneDefaultCamera,
  type SharedSceneOverrideGroup,
} from '../domain/models/sharedScene';

const TimeMsSchema = z.number().int().nonnegative();

const C02NumericModeSchema = z.enum(['absolute', 'relative', 'factor']);
const C02KeyValueTargetSchema = z.discriminatedUnion('domain', [
  z.strictObject({ domain: z.literal('shot'), shotId: z.uuid(), layerId: z.uuid(), target: AnimationTargetRefSchema,
    property: AnimationPropertySchema, timeMs: TimeMsSchema }),
  z.strictObject({ domain: z.literal('source'), characterId: z.uuid(), actionId: z.uuid(), partId: z.uuid(),
    property: AnimationPropertySchema, timeMs: TimeMsSchema }),
]);
const C02GroupTransformSchema = z.strictObject({
  shotId: z.uuid(), layerIds: z.array(z.uuid()).min(1).max(200), activeLayerId: z.uuid().nullable().optional(),
  pivotMode: z.enum(['selection-center', 'active-layer', 'custom']).optional(),
  customPivot: z.strictObject({ x: z.number().finite(), y: z.number().finite() }).optional(),
  deltaX: z.number().finite().optional(), deltaY: z.number().finite().optional(),
  scaleFactor: z.number().finite().positive().optional(), rotationDeltaDeg: z.number().finite().optional(), timeMs: TimeMsSchema.optional(),
});

const C02PresetParametersSchema = z
  .object({
    startMs: TimeMsSchema.optional(),
    durationMs: z.number().int().positive().optional(),
    targetX: z.number().finite().optional(),
    targetY: z.number().finite().optional(),
    scaleFactor: z.number().finite().optional(),
    amplitudeX: z.number().finite().optional(),
    amplitudeY: z.number().finite().optional(),
    frequencyHz: z.number().finite().optional(),
    expressionId: z.uuid().optional(),
  })
  .strict();

export type DesktopC02BatchOperation =
  | { kind: 'group-transform'; transform: z.infer<typeof C02GroupTransformSchema> }
  | { kind: 'key-values'; keys: z.infer<typeof C02KeyValueTargetSchema>[]; mode: z.infer<typeof C02NumericModeSchema>; value: number }
  | {
      kind: 'scoped-property';
      targets: Array<{ shotId: string; layerId: string }>;
      patch: {
        x?: { mode: 'absolute' | 'relative'; value: number };
        y?: { mode: 'absolute' | 'relative'; value: number };
        scale?: { mode: 'absolute' | 'relative' | 'factor'; value: number };
        rotationDeg?: { mode: 'absolute' | 'relative'; value: number };
        opacity?: { mode: 'absolute' | 'relative' | 'factor'; value: number };
        visible?: boolean;
        flipX?: boolean;
      };
    }
  | {
      kind: 'replace-layer-source';
      targets: Array<{ shotId: string; layerId: string }>;
      replacement:
        | { kind: 'asset'; assetId: string }
        | { kind: 'animation'; animationId: string }
        | { kind: 'video'; assetId: string };
      sizeAdaptation?: 'keep-transform' | 'fit-visual-size';
    }
  | {
      kind: 'replace-audio-source';
      targets: Array<
        | { shotId: string; kind: 'audio-clip'; clipId: string }
        | { shotId: string; kind: 'dialogue'; dialogueId: string }
      >;
      replacementAssetId: string;
    }
  | {
      kind: 'scoped-preset';
      targets: Array<{ shotId: string; layerId: string }>;
      presetId:
        | 'enter-left'
        | 'enter-right'
        | 'move-to'
        | 'scale-emphasis'
        | 'shake'
        | 'expression-switch'
        | 'fade-in'
        | 'fade-out';
      params?: {
        startMs?: number;
        durationMs?: number;
        targetX?: number;
        targetY?: number;
        scaleFactor?: number;
        amplitudeX?: number;
        amplitudeY?: number;
        frequencyHz?: number;
        expressionId?: string;
      };
      staggerMs?: number;
    };

export const DesktopC02BatchOperationSchema: z.ZodType<DesktopC02BatchOperation> =
  z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('group-transform'), transform: C02GroupTransformSchema }),
    z.strictObject({ kind: z.literal('key-values'), keys: z.array(C02KeyValueTargetSchema).min(1).max(500),
      mode: C02NumericModeSchema, value: z.number().finite() }),
    z.strictObject({
      kind: z.literal('scoped-property'),
      targets: z.array(z.strictObject({ shotId: z.uuid(), layerId: z.uuid() })).min(1).max(500),
      patch: z.strictObject({
        x: z.strictObject({ mode: z.enum(['absolute', 'relative']), value: z.number().finite() }).optional(),
        y: z.strictObject({ mode: z.enum(['absolute', 'relative']), value: z.number().finite() }).optional(),
        scale: z.strictObject({ mode: z.enum(['absolute', 'relative', 'factor']), value: z.number().finite() }).optional(),
        rotationDeg: z.strictObject({ mode: z.enum(['absolute', 'relative']), value: z.number().finite() }).optional(),
        opacity: z.strictObject({ mode: z.enum(['absolute', 'relative', 'factor']), value: z.number().finite() }).optional(),
        visible: z.boolean().optional(),
        flipX: z.boolean().optional(),
      }),
    }),
    z.strictObject({
      kind: z.literal('replace-layer-source'),
      targets: z.array(z.strictObject({ shotId: z.uuid(), layerId: z.uuid() })).min(1).max(500),
      replacement: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('asset'), assetId: z.uuid() }),
        z.strictObject({ kind: z.literal('animation'), animationId: z.uuid() }),
        z.strictObject({ kind: z.literal('video'), assetId: z.uuid() }),
      ]),
      sizeAdaptation: z.enum(['keep-transform', 'fit-visual-size']).optional(),
    }),
    z.strictObject({
      kind: z.literal('replace-audio-source'),
      targets: z
        .array(
          z.discriminatedUnion('kind', [
            z.strictObject({ shotId: z.uuid(), kind: z.literal('audio-clip'), clipId: z.uuid() }),
            z.strictObject({ shotId: z.uuid(), kind: z.literal('dialogue'), dialogueId: z.uuid() }),
          ]),
        )
        .min(1)
        .max(500),
      replacementAssetId: z.uuid(),
    }),
    z.strictObject({
      kind: z.literal('scoped-preset'),
      targets: z.array(z.strictObject({ shotId: z.uuid(), layerId: z.uuid() })).min(1).max(500),
      presetId: z.enum([
        'enter-left',
        'enter-right',
        'move-to',
        'scale-emphasis',
        'shake',
        'expression-switch',
        'fade-in',
        'fade-out',
      ]),
      params: C02PresetParametersSchema.optional(),
      staggerMs: TimeMsSchema.optional(),
    }),
  ]);

export type DesktopC02ConfigOperation =
  | { kind: 'update-defaults'; patch: Partial<ProjectDefaults> }
  | { kind: 'upsert-rule'; rule: ProjectRule }
  | { kind: 'remove-rule'; ruleId: string };

export const DesktopC02ConfigOperationSchema: z.ZodType<DesktopC02ConfigOperation> =
  z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('update-defaults'), patch: ProjectDefaultsSchema.partial() }),
    z.strictObject({ kind: z.literal('upsert-rule'), rule: ProjectRuleSchema }),
    z.strictObject({ kind: z.literal('remove-rule'), ruleId: z.uuid() }),
  ]);

export type DesktopC02SharedSceneOperation =
  | {
      kind: 'extract';
      shotId: string;
      name: string;
      layerIds: string[];
      includeDefaultCamera?: boolean;
      linkSourceShot?: boolean;
    }
  | { kind: 'create-shot'; sharedSceneId: string; name: string; durationMs?: number }
  | { kind: 'link'; shotId: string; sharedSceneId: string; memberMapping?: Record<string, string> }
  | {
      kind: 'update-member';
      sharedSceneId: string;
      memberId: string;
      patch: {
        x?: number;
        y?: number;
        scaleX?: number;
        scaleY?: number;
        rotationDeg?: number;
        opacity?: number;
        visible?: boolean;
      };
    }
  | { kind: 'update-camera'; sharedSceneId: string; defaultCamera: SharedSceneDefaultCamera | null }
  | { kind: 'pull'; shotId: string; memberId: string; groups: SharedSceneOverrideGroup[] }
  | { kind: 'pull-camera'; shotId: string }
  | { kind: 'push'; shotId: string; memberId: string; groups: SharedSceneOverrideGroup[] }
  | { kind: 'carry-door'; sourceShotId: string; targetShotId: string; sourceFrame: number; targetFrame: number; memberId: string; hingeMarkId: string }
  | { kind: 'detach'; shotId: string }
  | { kind: 'delete'; sharedSceneId: string };

const DesktopSharedSceneMemberUpdateSchema = z.strictObject({
  kind: z.literal('update-member'),
  sharedSceneId: z.uuid(),
  memberId: z.uuid(),
  patch: z.strictObject({
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    scaleX: z.number().finite().positive().optional(),
    scaleY: z.number().finite().positive().optional(),
    rotationDeg: z.number().finite().optional(),
    opacity: z.number().finite().min(0).max(1).optional(),
    visible: z.boolean().optional(),
  }),
});
const DesktopSharedSceneCameraUpdateSchema = z.strictObject({
  kind: z.literal('update-camera'),
  sharedSceneId: z.uuid(),
  defaultCamera: SharedSceneDefaultCameraSchema.nullable(),
});
const DesktopSharedScenePushSchema = z.strictObject({
  kind: z.literal('push'), shotId: z.uuid(), memberId: z.uuid(),
  groups: z.array(SharedSceneOverrideGroupSchema).min(1).max(6),
});
const sharedViewPair = {
  sourceShotId: z.uuid(), targetShotId: z.uuid(), memberId: z.uuid(),
  sourceFrame: z.number().int().nonnegative(), targetFrame: z.number().int().nonnegative(),
};
const DesktopSharedDoorCarrySchema = z.strictObject({ kind: z.literal('carry-door'), ...sharedViewPair, hingeMarkId: z.uuid() });
export const DesktopSharedSceneImpactOperationSchema = z.discriminatedUnion('kind', [
  DesktopSharedSceneMemberUpdateSchema, DesktopSharedSceneCameraUpdateSchema, DesktopSharedScenePushSchema,
  z.strictObject({ kind: z.literal('compare-views'), ...sharedViewPair }), DesktopSharedDoorCarrySchema,
]);
export const DesktopC02SharedSceneOperationSchema: z.ZodType<DesktopC02SharedSceneOperation> =
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('extract'),
      shotId: z.uuid(),
      name: NameSchema,
      layerIds: z.array(z.uuid()).min(1).max(200),
      includeDefaultCamera: z.boolean().optional(),
      linkSourceShot: z.boolean().optional(),
    }),
    z.strictObject({
      kind: z.literal('create-shot'),
      sharedSceneId: z.uuid(),
      name: NameSchema,
      durationMs: TimeMsSchema.min(SHOT_MIN_DURATION_MS).optional(),
    }),
    z.strictObject({ kind: z.literal('link'), shotId: z.uuid(), sharedSceneId: z.uuid(), memberMapping: z.record(z.uuid(), z.uuid()).optional() }),
    DesktopSharedSceneMemberUpdateSchema,
    DesktopSharedSceneCameraUpdateSchema,
    z.strictObject({
      kind: z.literal('pull'),
      shotId: z.uuid(),
      memberId: z.uuid(),
      groups: z.array(SharedSceneOverrideGroupSchema).min(1).max(6),
    }),
    z.strictObject({ kind: z.literal('pull-camera'), shotId: z.uuid() }),
    DesktopSharedScenePushSchema, DesktopSharedDoorCarrySchema,
    z.strictObject({ kind: z.literal('detach'), shotId: z.uuid() }),
    z.strictObject({ kind: z.literal('delete'), sharedSceneId: z.uuid() }),
  ]);

export type DesktopC02TimelineOperation =
  | {
      kind: 'ripple';
      shotId: string;
      action: 'insert-gap' | 'delete-range' | 'close-gap';
      startMs: number;
      durationMs: number;
      protectBgm?: boolean;
    }
  | {
      kind: 'ripple-dialogue';
      shotId: string;
      dialogueId: string;
      newEndMs: number;
      rippleSubsequent?: boolean;
      protectBgm?: boolean;
    }
  | { kind: 'fill-pattern'; shotId: string; seedEventIds: string[]; mode: 'repeat' | 'ping-pong' | 'alternate' | 'step-hold' | 'interval'; count: number; gapMs?: number; stepHoldMultiplier?: number }
  | { kind: 'stretch'; shotId: string; rangeStartMs: number; rangeEndMs: number; newDurationMs: number; layerIds?: string[] }
  | { kind: 'create-loop'; shotId: string; layerId: string; actionId: string; startMs: number; cycleDurationMs: number; loopCount?: number; endMs?: number }
  | { kind: 'expand-loop'; shotId: string; eventId: string; cycleDurationMs: number }
  | { kind: 'resize-non-destructive'; shotId: string; durationMs: number };

export const DesktopC02TimelineOperationSchema: z.ZodType<DesktopC02TimelineOperation> =
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('ripple'),
      shotId: z.uuid(),
      action: z.enum(['insert-gap', 'delete-range', 'close-gap']),
      startMs: TimeMsSchema,
      durationMs: z.number().int().positive(),
      protectBgm: z.boolean().optional(),
    }),
    z.strictObject({
      kind: z.literal('ripple-dialogue'),
      shotId: z.uuid(),
      dialogueId: z.uuid(),
      newEndMs: z.number().int().positive(),
      rippleSubsequent: z.boolean().optional(),
      protectBgm: z.boolean().optional(),
    }),
    z.strictObject({ kind: z.literal('fill-pattern'), shotId: z.uuid(), seedEventIds: z.array(z.uuid()).min(1).max(100),
      mode: z.enum(['repeat', 'ping-pong', 'alternate', 'step-hold', 'interval']), count: z.number().int().min(1).max(200),
      gapMs: TimeMsSchema.optional(), stepHoldMultiplier: z.number().finite().positive().optional() }),
    z.strictObject({ kind: z.literal('stretch'), shotId: z.uuid(), rangeStartMs: TimeMsSchema,
      rangeEndMs: TimeMsSchema, newDurationMs: TimeMsSchema.positive(), layerIds: z.array(z.uuid()).min(1).max(200).optional() }),
    z.strictObject({ kind: z.literal('create-loop'), shotId: z.uuid(), layerId: z.uuid(), actionId: z.uuid(),
      startMs: TimeMsSchema, cycleDurationMs: TimeMsSchema.positive(), loopCount: z.number().int().min(1).max(500).optional(), endMs: TimeMsSchema.optional() }),
    z.strictObject({ kind: z.literal('expand-loop'), shotId: z.uuid(), eventId: z.uuid(), cycleDurationMs: TimeMsSchema.positive() }),
    z.strictObject({
      kind: z.literal('resize-non-destructive'),
      shotId: z.uuid(),
      durationMs: TimeMsSchema.min(SHOT_MIN_DURATION_MS),
    }),
  ]);

export type DesktopC02ControllerOperation =
  | { kind: 'upsert-definition'; characterId: string; definition: CharacterControllerDefinition }
  | { kind: 'set-value'; shotId: string; layerId: string; controllerId: string; x: number; y?: number }
  | { kind: 'set-key'; shotId: string; layerId: string; controllerId: string; axis: 'x' | 'y'; timeMs: number; value: number }
  | { kind: 'bake-range'; shotId: string; layerId: string; controllerId: string; startMs: number; endMs: number };

export const DesktopC02ControllerOperationSchema: z.ZodType<DesktopC02ControllerOperation> =
  z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('upsert-definition'), characterId: z.uuid(), definition: CharacterControllerDefinitionSchema }),
    z.strictObject({
      kind: z.literal('set-value'),
      shotId: z.uuid(),
      layerId: z.uuid(),
      controllerId: z.uuid(),
      x: z.number().finite(),
      y: z.number().finite().optional(),
    }),
    z.strictObject({
      kind: z.literal('set-key'),
      shotId: z.uuid(),
      layerId: z.uuid(),
      controllerId: z.uuid(),
      axis: z.enum(['x', 'y']),
      timeMs: TimeMsSchema,
      value: z.number().finite(),
    }),
    z.strictObject({
      kind: z.literal('bake-range'),
      shotId: z.uuid(),
      layerId: z.uuid(),
      controllerId: z.uuid(),
      startMs: TimeMsSchema,
      endMs: z.number().int().positive(),
    }),
  ]);

export type DesktopC02SkinOperation =
  | { kind: 'upsert'; characterId: string; skin: CharacterSkin; setAsDefault?: boolean }
  | { kind: 'assign'; targets: Array<{ shotId: string; layerId: string }>; skinId?: string | null }
  | { kind: 'event'; shotId: string; layerId: string; timeMs: number; skinId: string | null }
  | { kind: 'replace-character'; shotId: string; layerId: string; targetCharacterId: string; migrateDialogues?: boolean; targetOverrides?: CharacterReplacementMappingOverrides }
  | { kind: 'restore-parked'; shotId: string; layerId: string };

export const DesktopC02SkinOperationSchema: z.ZodType<DesktopC02SkinOperation> =
  z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('upsert'), characterId: z.uuid(), skin: CharacterSkinSchema, setAsDefault: z.boolean().optional() }),
    z.strictObject({
      kind: z.literal('assign'),
      targets: z.array(z.strictObject({ shotId: z.uuid(), layerId: z.uuid() })).min(1).max(200),
      skinId: z.uuid().nullable().optional(),
    }),
    z.strictObject({
      kind: z.literal('event'),
      shotId: z.uuid(),
      layerId: z.uuid(),
      timeMs: TimeMsSchema,
      skinId: z.uuid().nullable(),
    }),
    z.strictObject({
      kind: z.literal('replace-character'),
      shotId: z.uuid(),
      layerId: z.uuid(),
      targetCharacterId: z.uuid(),
      migrateDialogues: z.boolean().optional(),
      targetOverrides: CharacterReplacementMappingOverridesSchema.optional(),
    }),
    z.strictObject({
      kind: z.literal('restore-parked'),
      shotId: z.uuid(),
      layerId: z.uuid(),
    }),
  ]);
