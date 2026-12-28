import { z } from 'zod';
import {
  CharacterActionBlendModeSchema,
  CharacterSemanticSlotSchema,
  UniversalMotionCategorySchema,
  UniversalMotionRetargetRuleSchema,
} from '../domain/models';
import { NameSchema } from '../domain/models/common';

const TimeMsSchema = z.number().int().nonnegative();
const PointSchema = z.strictObject({ x: z.number().finite(), y: z.number().finite() });
const RectSchema = z.strictObject({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
});

const BodyMaskSchema = z.union([
  z.enum(['full', 'upperBody', 'lowerBody', 'leftArm', 'rightArm', 'headOnly']),
  z.array(CharacterSemanticSlotSchema).min(1).max(32),
]);

export const AutoRigPrepareOperationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('parts'),
    characterId: z.uuid(),
    mode: z.enum(['supplement', 'rebind']).optional(),
    template: z.enum(['standard-humanoid', 'chibi', 'custom']).optional(),
    facing: z.enum(['front', 'back', 'left', 'right']).optional(),
    partSlotOverrides: z.record(z.uuid(), CharacterSemanticSlotSchema.nullable()).optional(),
  }),
  z.strictObject({
    kind: z.literal('image'),
    sourceAssetId: z.uuid(),
    characterId: z.uuid().optional(),
    personIndex: z.number().int().nonnegative().optional(),
    facing: z.enum(['front', 'back', 'left', 'right']).optional(),
    template: z.enum(['standard-humanoid', 'chibi', 'custom']).optional(),
    alphaThreshold: z.number().int().min(1).max(254).optional(),
    backgroundTolerance: z.number().min(1).max(200).optional(),
    foregroundRect: RectSchema.optional(),
    includeRects: z.array(RectSchema).max(32).optional(),
    excludeRects: z.array(RectSchema).max(32).optional(),
    includeSplitPreview: z.boolean().optional(),
    underlapRadiusPx: z.number().int().min(0).max(48).optional(),
    enableInpainting: z.boolean().optional(),
    asyncJob: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('loose-parts-layout'),
    assetIds: z.array(z.uuid()).min(1).max(64),
    template: z.enum(['standard-humanoid', 'chibi', 'custom']).optional(),
    targetHeight: z.number().positive().max(4000).optional(),
  }),
]);

export const AutoRigInspectOperationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('runtime-status') }),
  z.strictObject({ kind: z.literal('draft'), draftId: z.uuid() }),
  z.strictObject({ kind: z.literal('character-rig'), characterId: z.uuid() }),
]);

export const AutoRigEditOperationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('part-role'), characterId: z.uuid(), partId: z.uuid(), role: CharacterSemanticSlotSchema.nullable() }),
  z.strictObject({
    kind: z.literal('draft'),
    draftId: z.uuid(),
    personIndex: z.number().int().nonnegative().optional(),
    jointEdits: z.array(z.strictObject({
      key: z.string().min(1).max(128),
      worldHead: PointSchema.optional(),
      worldTail: PointSchema.optional(),
      semanticSlot: CharacterSemanticSlotSchema.optional(),
      name: NameSchema.optional(),
      skip: z.boolean().optional(),
    })).max(64).optional(),
    recomputeSplit: z.boolean().optional(),
    underlapRadiusPx: z.number().int().min(0).max(48).optional(),
    enableInpainting: z.boolean().optional(),
    drawOrderOverrides: z.record(z.string(), z.number().int().min(-1000).max(1000)).optional(),
    maskOverrides: z.record(z.string(), z.array(RectSchema).max(32)).optional(),
    maskExcludes: z.record(z.string(), z.array(RectSchema).max(32)).optional(),
    regeneratePartSlot: CharacterSemanticSlotSchema.optional(),
    restorePartSlot: CharacterSemanticSlotSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('job-cancel'),
    jobId: z.uuid(),
  }),
  z.strictObject({
    kind: z.literal('job-retry'),
    draftId: z.uuid(),
  }),
  z.strictObject({
    kind: z.literal('bitmap-skin'),
    characterId: z.uuid(),
    partId: z.uuid(),
    edit: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('move-vertex'), vertexIndex: z.number().int().nonnegative(), x: z.number().finite(), y: z.number().finite(), u: z.number().finite().optional(), v: z.number().finite().optional() }),
      z.strictObject({ kind: z.literal('add-vertex'), triangleIndex: z.number().int().nonnegative(), x: z.number().finite(), y: z.number().finite(), u: z.number().finite(), v: z.number().finite() }),
      z.strictObject({ kind: z.literal('remove-vertex'), vertexIndex: z.number().int().nonnegative() }),
      z.strictObject({ kind: z.literal('paint-weights'), boneId: z.uuid(), mode: z.enum(['add', 'subtract', 'smooth']), center: PointSchema, radius: z.number().positive().max(2000), strength: z.number().positive().max(1) }),
      z.strictObject({ kind: z.literal('set-vertex-weights'), vertexIndex: z.number().int().nonnegative(), influences: z.array(z.strictObject({ boneId: z.uuid(), weight: z.number().finite().positive().max(1) })).min(1).max(8) }),
      z.strictObject({ kind: z.literal('set-rigid-region'), boneId: z.uuid(), center: PointSchema, radius: z.number().positive().max(2000), rigid: z.boolean() }),
      z.strictObject({ kind: z.literal('recompute-region'), vertexIndices: z.array(z.number().int().nonnegative()).min(1).max(2048) }),
      z.strictObject({ kind: z.literal('rebind-to-current-rest') }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('restore-bind-pose'),
    characterId: z.uuid(),
    shotId: z.uuid().optional(),
    layerId: z.uuid().optional(),
  }),
  z.strictObject({
    kind: z.literal('part-draw-order-key'),
    shotId: z.uuid(),
    layerId: z.uuid(),
    partId: z.uuid(),
    timeMs: TimeMsSchema,
    drawOrder: z.number().int().min(-10_000).max(10_000).nullable(),
  }),
]);

export const AutoRigApplyOperationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('parts'),
    characterId: z.uuid(),
    mode: z.enum(['supplement', 'rebind']).optional(),
    template: z.enum(['standard-humanoid', 'chibi', 'custom']).optional(),
    facing: z.enum(['front', 'back', 'left', 'right']).optional(),
    partSlotOverrides: z.record(z.uuid(), CharacterSemanticSlotSchema.nullable()).optional(),
    jointOverrides: z.record(z.string(), z.strictObject({
      head: PointSchema.optional(),
      tail: PointSchema.optional(),
      skip: z.boolean().optional(),
    })).optional(),
  }),
  z.strictObject({
    kind: z.literal('image-rig'),
    draftId: z.uuid(),
    characterName: NameSchema.optional(),
    attachBitmapSkin: z.boolean().optional(),
    bitmapSkinMode: z.enum(['flexible', 'rigid-hybrid']).optional(),
    mode: z.enum(['supplement', 'rebind']).optional(),
    operationId: z.string().trim().min(1).max(128).optional(),
    forceNew: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('image-split'),
    draftId: z.uuid(),
    characterName: NameSchema.optional(),
    extractOnly: z.boolean().optional(),
    bindSkeleton: z.boolean().optional(),
    operationId: z.string().trim().min(1).max(128).optional(),
    forceNew: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('part-replace'),
    draftId: z.uuid(),
    characterId: z.uuid(),
    partId: z.uuid(),
    slot: CharacterSemanticSlotSchema,
    operationId: z.string().trim().min(1).max(128).optional(),
    underlapRadiusPx: z.number().int().min(0).max(48).optional(),
    enableInpainting: z.boolean().optional(),
    maskOverrides: z.record(z.string(), z.array(RectSchema).max(32)).optional(),
    maskExcludes: z.record(z.string(), z.array(RectSchema).max(32)).optional(),
    restoreOriginal: z.boolean().optional(),
  }),
]);

export const AutoRigMeshGenerateOperationSchema = z.strictObject({
  characterId: z.uuid(),
  partId: z.uuid().optional(),
  mode: z.enum(['flexible', 'rigid-hybrid']).optional(),
  gridSpacingPx: z.number().min(6).max(128).optional(),
  jointRefineRadiusPx: z.number().min(8).max(256).optional(),
  rigidBoneIds: z.array(z.uuid()).max(64).optional(),
});

export const UniversalMotionCaptureParamsSchema = z.strictObject({
  name: NameSchema,
  category: UniversalMotionCategorySchema.optional(),
  sourceCharacterId: z.uuid(),
  sourceActionId: z.uuid().optional(),
  shotId: z.uuid().optional(),
  layerId: z.uuid().optional(),
  startMs: TimeMsSchema.optional(),
  endMs: TimeMsSchema.optional(),
  defaultRootMotionMode: z.enum(['preserve', 'in-place']).optional(),
});

export const UniversalMotionRetargetPlanParamsSchema = z.strictObject({
  universalMotionId: z.string().trim().min(1).max(128),
  targetCharacterId: z.uuid(),
  mirror: z.boolean().optional(),
  bodyMask: BodyMaskSchema.optional(),
  rootMotionMode: z.enum(['preserve', 'in-place']).optional(),
  allowExaggeration: z.boolean().optional(),
  amplitudeScale: z.number().finite().min(0).max(5).optional(),
  rules: z.array(UniversalMotionRetargetRuleSchema).max(64).optional(),
});

export const UniversalMotionRetargetApplyParamsSchema = z.strictObject({
  universalMotionId: z.string().trim().min(1).max(128),
  shotId: z.uuid(),
  layerId: z.uuid(),
  startMs: TimeMsSchema,
  endMs: TimeMsSchema.optional(),
  mirror: z.boolean().optional(),
  bodyMask: BodyMaskSchema.optional(),
  rootMotionMode: z.enum(['preserve', 'in-place']).optional(),
  allowExaggeration: z.boolean().optional(),
  amplitudeScale: z.number().finite().min(0).max(5).optional(),
  playbackRate: z.number().finite().min(0.05).max(8).optional(),
  loop: z.boolean().optional(),
  priority: z.number().int().min(-1000).max(1000).optional(),
  weight: z.number().finite().min(0).max(1).optional(),
  blendMode: CharacterActionBlendModeSchema.optional(),
  fadeInMs: TimeMsSchema.optional(),
  fadeOutMs: TimeMsSchema.optional(),
  bakeToKeyframes: z.boolean().optional(),
  stabilizeFeet: z.boolean().optional(),
  rules: z.array(UniversalMotionRetargetRuleSchema).max(64).optional(),
});

export const UniversalMotionBatchParamsSchema = z.strictObject({
  universalMotionId: z.string().trim().min(1).max(128),
  targets: z.array(z.strictObject({
    characterId: z.uuid(),
    shotId: z.uuid().optional(),
    layerId: z.uuid().optional(),
    startMs: TimeMsSchema.optional(),
    mirror: z.boolean().optional(),
    bodyMask: BodyMaskSchema.optional(),
    rootMotionMode: z.enum(['preserve', 'in-place']).optional(),
    allowExaggeration: z.boolean().optional(),
    amplitudeScale: z.number().finite().min(0).max(5).optional(),
  })).min(1).max(32),
});
