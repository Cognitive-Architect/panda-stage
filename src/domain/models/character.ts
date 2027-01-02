import { ActorFaceCalibrationProfileSchema } from './face-calibration';
import { ActionReferenceSourceSchema } from './actionReference';
import { CharacterBonePoseValuesSchema } from './characterBonePose';
import {
  CharacterBitmapSkinsSchema,
  type CharacterBitmapSkin,
} from './characterBitmapSkin';
import {
  CharacterSemanticSlotSchema,
  CharacterUniversalMotionMappingSchema,
  type CharacterUniversalMotionMapping,
} from './universalMotion';
import {
  CharacterControllerDefinitionSchema,
} from './characterController';
import {
  CharacterSemanticSlotRoleSchema,
  CharacterStructureMappingSchema,
} from './characterSkin';
import { z } from 'zod';
import { SpeechPerformanceSchema } from './speechPerformance';
import { SubtitleStyleOverrideSchema } from './subtitle';
import {
  CHARACTER_PART_MAX_SCALE,
  CHARACTER_PART_MIN_SCALE,
} from '../constants';
import { FiniteNumberSchema, IdSchema, IsoDateTimeSchema, NameSchema } from './common';
import { AnimationKeySchema, AnimationPropertySchema, TransformAnimationPropertySchema, validatePartAppearanceKey } from './animationKeys';
import {
  cloneFlaEditableShapeRegion,
  FlaEditableShapeRegionSchema,
} from '../fla-shape-vector';
import { missingOverrides, FlaGraphicInstanceTransformOverridesV22Schema, type FlaGraphicInstanceTransformOverrides } from './flaGraphicInstanceOverrides';
import { FLA_GRAPHIC_STRUCTURE_MAX_DEPTH } from './flaGraphicStructure';
import { ResourceImportProvenanceSchema } from './importProvenance';
import { GaitRhythmSchema, MAX_BORROWED_GAIT_RHYTHMS } from './gaitRhythm';

export const CharacterExpressionV19Schema = z
  .object({
    id: IdSchema,
    name: NameSchema,
    assetId: IdSchema,
  })
  .strict();

const CharacterBaseShape = {
  id: IdSchema,
  name: NameSchema,
  baseAssetId: IdSchema,
  defaultVoiceProfileId: IdSchema,
  subtitleStylePreference: SubtitleStyleOverrideSchema.optional(),
  expressions: z.array(CharacterExpressionV19Schema).min(1),
  defaultExpressionId: IdSchema,
  mouthOpenAssetId: IdSchema.optional(),
  defaultScale: FiniteNumberSchema.min(0.1).max(10),
  defaultFlipX: z.boolean(),
};

const CharacterIdentityShape = {
  id: IdSchema,
  name: NameSchema,
  defaultVoiceProfileId: IdSchema,
  subtitleStylePreference: SubtitleStyleOverrideSchema.optional(),
  defaultScale: FiniteNumberSchema.min(0.1).max(10),
  defaultFlipX: z.boolean(),
};

const FacePlacementV22Schema = z
  .object({
    offsetX: FiniteNumberSchema,
    offsetY: FiniteNumberSchema,
    scale: FiniteNumberSchema.positive(),
    rotationDeg: FiniteNumberSchema.min(-180).max(180).default(0),
    flipX: z.boolean().default(false),
  })
  .strict();

/** Body translation and uniform scale in Character-local coordinates. */
const BodyPlacementV22Schema = z
  .object({
    offsetX: FiniteNumberSchema,
    offsetY: FiniteNumberSchema,
    scale: FiniteNumberSchema.min(CHARACTER_PART_MIN_SCALE).max(
      CHARACTER_PART_MAX_SCALE,
    ),
  })
  .strict();

export type BodyPlacement = z.infer<typeof BodyPlacementSchema>;

export const DEFAULT_BODY_PLACEMENT: Readonly<BodyPlacement> = Object.freeze({
  offsetX: 0,
  offsetY: 0,
  scale: 1,
});

/** Head translation, scale, and static transform relative to its Character. */
const HeadPlacementV22Schema = z
  .object({
    offsetX: FiniteNumberSchema,
    offsetY: FiniteNumberSchema,
    scale: FiniteNumberSchema.positive(),
    rotationDeg: FiniteNumberSchema.min(-180).max(180).default(0),
    flipX: z.boolean().default(false),
  })
  .strict();

/** Head pivot point expressed in the owning Character's local coordinates. */
const HeadPivotV22Schema = z
  .object({
    x: FiniteNumberSchema,
    y: FiniteNumberSchema,
  })
  .strict();

const CharacterHeadV22Schema = z
  .object({
    assetId: IdSchema,
    placement: HeadPlacementV22Schema,
    pivot: HeadPivotV22Schema,
  })
  .strict();

const TalkingHeadMotionIntensityPercentV22Schema = z
  .number()
  .int()
  .min(0)
  .max(200)
  .default(100);

const SingleImageCharacterSchema = z
  .object({
    ...CharacterBaseShape,
    mode: z.literal('single-image'),
  })
  .strict();

const CompositeCharacterSchema = z
  .object({
    ...CharacterBaseShape,
    mode: z.literal('composite'),
    bodyAssetId: IdSchema,
    bodyPlacement: BodyPlacementV22Schema.default({ ...DEFAULT_BODY_PLACEMENT }),
    facePlacement: FacePlacementV22Schema,
    head: CharacterHeadV22Schema.optional(),
    talkingHeadMotionIntensityPercent:
      TalkingHeadMotionIntensityPercentV22Schema,
  })
  .strict();

const NonEmptySourceIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine(
    (value) =>
      !/^(?:[a-zA-Z]:[\\/]|[\\/])/.test(value) &&
      !value
        .replaceAll('\\', '/')
        .split('/')
        .some((segment) => segment === '..'),
    { message: 'Part source identifiers must not contain absolute paths.' },
  );

const CharacterPartSourceV22Schema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('source-instance'),
      sourceId: NonEmptySourceIdSchema,
      sourcePoseFrame: z.number().int().nonnegative(),
      effectiveFrame: z.number().int().nonnegative(),
      /** Exact same-source authored occurrence span, never a display-name match. */
      semanticReuseKey: z.hash('sha256').optional(),
      /** Actual isolated raster alpha bounds, not the full transparent stage. */
      semanticBounds: z.strictObject({ x: z.int().nonnegative(), y: z.int().nonnegative(), width: z.int().positive(), height: z.int().positive(), imageSha256: z.hash('sha256') }).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('manual'),
      sourceId: NonEmptySourceIdSchema,
    })
    .strict(),
]);

export const CharacterPartTransformV22Schema = z
  .object({
    a: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
    b: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
    c: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
    d: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
    tx: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
    ty: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
  })
  .strict()
  .superRefine((transform, context) => {
    const determinant = transform.a * transform.d - transform.b * transform.c;
    if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) {
      context.addIssue({
        code: 'custom',
        path: ['a'],
        message: 'Part transform must be invertible.',
      });
    }
  });

/** User-authored static change relative to an immutable source pose. */
const CharacterPartStaticAdjustmentV22Schema = z
  .object({
    offsetX: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
    offsetY: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
    scale: FiniteNumberSchema.min(CHARACTER_PART_MIN_SCALE).max(
      CHARACTER_PART_MAX_SCALE,
    ),
    rotationDeg: FiniteNumberSchema.min(-180).max(180),
  })
  .strict();

export type CharacterPartStaticAdjustment = z.infer<
  typeof CharacterPartStaticAdjustmentSchema
>;

export const DEFAULT_CHARACTER_PART_STATIC_ADJUSTMENT: Readonly<CharacterPartStaticAdjustment> =
  Object.freeze({ offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0 });

const PartCropSchema = z
  .object({
    x: z.number().int().nonnegative(),
    y: z.number().int().nonnegative(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  })
  .strict();

const CharacterPartImageMappingV22Schema = z
  .object({
    sourceWidth: z.number().int().positive(),
    sourceHeight: z.number().int().positive(),
    crop: PartCropSchema,
    /** Asset pixels per source pixel. Crop offsets remain in source pixels. */
    exportScale: FiniteNumberSchema.min(0.0001).max(1000),
  })
  .strict()
  .superRefine((mapping, context) => {
    if (mapping.crop.x + mapping.crop.width > mapping.sourceWidth) {
      context.addIssue({
        code: 'custom',
        path: ['crop', 'width'],
        message: 'Part crop extends beyond the source image width.',
      });
    }
    if (mapping.crop.y + mapping.crop.height > mapping.sourceHeight) {
      context.addIssue({
        code: 'custom',
        path: ['crop', 'height'],
        message: 'Part crop extends beyond the source image height.',
      });
    }
  });

const CharacterPartImageVisualSourceV22Schema = z
  .object({
    kind: z.literal('image'),
    assetId: IdSchema,
    imageMapping: CharacterPartImageMappingV22Schema,
  })
  .strict();

export const CharacterPartFlaGraphicNodePathSchema = z
  .array(z.string().trim().min(1).max(1024))
  .min(1)
  .max(FLA_GRAPHIC_STRUCTURE_MAX_DEPTH);

const CharacterPartFlaGraphicVisualSourceCurrentSchema = z
  .object({
    kind: z.literal('fla-graphic'),
    animationId: IdSchema,
    nodePath: CharacterPartFlaGraphicNodePathSchema.optional(),
    poseFrameOrdinal: z.number().int().nonnegative().optional(),
    regionRef: z.string().trim().min(1).max(128).optional(),
    regionVector: FlaEditableShapeRegionSchema.optional(),
    missingOverrideFiles: missingOverrides('instanceTransformOverrides'),
    instanceTransformOverrides:
      FlaGraphicInstanceTransformOverridesV22Schema.optional(),
  })
  .strict()
  .refine(source => !source.missingOverrideFiles || !source.instanceTransformOverrides,
    { message: '请先补回缺失的角色部件手调。', path: ['missingOverrideFiles'] });

export const CharacterPartVisualSourceCurrentSchema = z.discriminatedUnion('kind', [
  CharacterPartImageVisualSourceV22Schema,
  CharacterPartFlaGraphicVisualSourceCurrentSchema,
]);

const CharacterPartBaseShape = {
  partId: IdSchema,
  source: CharacterPartSourceV22Schema,
  /** Full 2D affine transform from source-local coordinates to Character-local coordinates. */
  restTransform: CharacterPartTransformV22Schema,
  /** Immutable source-pose transform. Optional only for legacy v15 records. */
  sourceRestTransform: CharacterPartTransformV22Schema.optional(),
  /** Static authoring controls relative to sourceRestTransform. */
  staticAdjustment: CharacterPartStaticAdjustmentV22Schema.optional(),
  /** Unique integer order, lower values behind higher values. */
  drawOrder: z.number().int().nonnegative().max(1_000_000),
  visible: z.boolean(),
  displayName: NameSchema.optional(),
};

function validateCharacterPartVisualSource(
  part: {
    assetId?: string;
    imageMapping?: z.infer<typeof CharacterPartImageMappingV22Schema>;
    visualSource?: z.infer<typeof CharacterPartVisualSourceCurrentSchema>;
  },
  context: z.RefinementCtx,
): void {
  if (part.visualSource?.kind === 'fla-graphic') {
    if (part.assetId !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['assetId'],
        message: 'FLA Graphic parts must not specify a bitmap assetId.',
      });
    }
    if (part.imageMapping !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['imageMapping'],
        message: 'FLA Graphic parts must not specify an imageMapping.',
      });
    }
    return;
  }

  if (part.visualSource?.kind === 'image') {
    if (part.assetId !== undefined && part.assetId !== part.visualSource.assetId) {
      context.addIssue({
        code: 'custom',
        path: ['assetId'],
        message: 'Part assetId must match visualSource.assetId.',
      });
    }
    if (
      part.imageMapping !== undefined &&
      JSON.stringify(part.imageMapping) !==
        JSON.stringify(part.visualSource.imageMapping)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['imageMapping'],
        message: 'Part imageMapping must match visualSource.imageMapping.',
      });
    }
    return;
  }

  if (part.assetId === undefined) {
    context.addIssue({
      code: 'custom',
      path: ['assetId'],
      message: 'Image parts require assetId or an explicit visualSource.',
    });
  }
  if (part.imageMapping === undefined) {
    context.addIssue({
      code: 'custom',
      path: ['imageMapping'],
      message: 'Image parts require imageMapping or an explicit visualSource.',
    });
  }
}

export const CharacterPartAutoRigBaselineSchema = z
  .object({
    crop: PartCropSchema,
    restTransform: CharacterPartTransformV22Schema,
    originalCrop: PartCropSchema.optional(),
    originalRestTransform: CharacterPartTransformV22Schema.optional(),
    /** R031: Persisted original committed part image asset ID for exact cross-draft/cold-restart restore. */
    originalAssetId: IdSchema.optional(),
    /** R031+R032: Persisted authentic original imageMapping for the original part asset. */
    originalImageMapping: CharacterPartImageMappingV22Schema.optional(),
    sourceAssetId: IdSchema.optional(),
    slot: CharacterSemanticSlotSchema.optional(),
  })
  .strict();

export type CharacterPartAutoRigBaseline = z.infer<typeof CharacterPartAutoRigBaselineSchema>;

const CharacterPartCurrentSchema = z
  .object({
    ...CharacterPartBaseShape,
    assetId: IdSchema.optional(),
    imageMapping: CharacterPartImageMappingV22Schema.optional(),
    visualSource: CharacterPartVisualSourceCurrentSchema.optional(),
    /** R029: Part-scoped persisted AutoRig split baseline (v63 additive optional; survives restart/new draft/Undo/asset dedup). */
    autoRigBaseline: CharacterPartAutoRigBaselineSchema.optional(),
  })
  .strict()
  .superRefine(validateCharacterPartVisualSource);

const AdaptivePartsCharacterBaseShape = {
  ...CharacterIdentityShape,
  mode: z.literal('adaptive-parts'),
  /** Source container transform; C2 applies it separately from Part-local transforms. */
  sourceRootTransform: CharacterPartTransformV22Schema.default({
    a: 1,
    b: 0,
    c: 0,
    d: 1,
    tx: 0,
    ty: 0,
  }),
};

function validateAdaptivePartsUniqueness(
  character: {
    parts: readonly {
      partId: string;
      drawOrder: number;
      source: { sourceId: string };
    }[];
  },
  context: z.RefinementCtx,
): void {
  const partIds = new Set<string>();
  const drawOrders = new Set<number>();
  const sourceIds = new Set<string>();

  character.parts.forEach((part, index) => {
    if (partIds.has(part.partId)) {
      context.addIssue({
        code: 'custom',
        path: ['parts', index, 'partId'],
        message: `Duplicate Part identity: ${part.partId}`,
      });
    }
    partIds.add(part.partId);

    if (drawOrders.has(part.drawOrder)) {
      context.addIssue({
        code: 'custom',
        path: ['parts', index, 'drawOrder'],
        message: `Duplicate Part draw order: ${part.drawOrder}`,
      });
    }
    if (part.drawOrder !== index) {
      context.addIssue({
        code: 'custom',
        path: ['parts', index, 'drawOrder'],
        message:
          'Parts must be stored in contiguous bottom-to-top draw order.',
      });
    }
    drawOrders.add(part.drawOrder);

    if (sourceIds.has(part.source.sourceId)) {
      context.addIssue({
        code: 'custom',
        path: ['parts', index, 'source', 'sourceId'],
        message: `Source instance is already used by another Part: ${part.source.sourceId}`,
      });
    }
    sourceIds.add(part.source.sourceId);
  });
}

/** A Graphic face is always a frozen instance, never a raster-cache identity. */
const CharacterFaceGraphicSourceV22Schema = z.object({
  kind: z.literal('fla-graphic'),
  animationId: IdSchema,
  firstFrame: z.number().int().nonnegative(),
}).strict();

const CharacterExpressionV22Schema = CharacterExpressionV19Schema.extend({
  /** Relative to the face placement. Mouth drawings have their own direction. */
  flipX: z.boolean().optional(),
  assetId: IdSchema.optional(),
  visualSource: CharacterFaceGraphicSourceV22Schema.optional(),
}).superRefine((expression, context) => {
  if (Boolean(expression.assetId) === Boolean(expression.visualSource)) {
    context.addIssue({ code: 'custom', path: ['visualSource'], message: 'Expression requires exactly one image or Graphic source.' });
  }
});

const AdaptivePartsFaceAnchorRectV24Schema = z
  .object({
    x: FiniteNumberSchema,
    y: FiniteNumberSchema,
    width: FiniteNumberSchema.positive(),
    height: FiniteNumberSchema.positive(),
  })
  .strict();

const AdaptivePartsFaceBindingV24Schema = z
  .object({
    targetPartId: IdSchema,
    replacePartIds: z.array(IdSchema).max(64).default([]),
    /** Overlay transparent features on the original blank face. Older bindings replace it. */
    keepBase: z.boolean().optional(),
    /** Local to this face binding. Untuned expressions retain legacy placement. */
    expressionPlacements: z.record(IdSchema, z.strictObject({
      offsetX: FiniteNumberSchema,
      offsetY: FiniteNumberSchema,
      allowOverflow: z.boolean(),
    })).optional(),
    anchorRect: AdaptivePartsFaceAnchorRectV24Schema,
    placement: FacePlacementV22Schema.default({
      offsetX: 0,
      offsetY: 0,
      scale: 1,
      rotationDeg: 0,
      flipX: false,
    }),
  })
  .strict();

const AdaptivePartsHeadMotionBindingV24Schema = z
  .object({
    partIds: z.array(IdSchema).min(1).max(256),
  })
  .strict();

function validateAdaptivePartsFaceAndHeadBindings(
  character: {
    parts: readonly { partId: string }[];
    faceBinding?: z.infer<typeof AdaptivePartsFaceBindingV24Schema>;
    expressions?: readonly { id: string }[];
    defaultExpressionId?: string;
    mouthOpenAssetId?: string;
    mouthOpenVisualSource?: z.infer<typeof CharacterFaceGraphicSourceV22Schema>;
    headMotionBinding?: z.infer<typeof AdaptivePartsHeadMotionBindingV24Schema>;
  },
  context: z.RefinementCtx,
): void {
  const partIds = new Set(character.parts.map((part) => part.partId));
  if (character.faceBinding) {
    if (!partIds.has(character.faceBinding.targetPartId)) {
      context.addIssue({
        code: 'custom',
        path: ['faceBinding', 'targetPartId'],
        message: `Face binding references unknown Part identity: ${character.faceBinding.targetPartId}`,
      });
    }
    const seenReplace = new Set<string>();
    character.faceBinding.replacePartIds.forEach((partId, index) => {
      if (partId === character.faceBinding!.targetPartId) {
        context.addIssue({
          code: 'custom',
          path: ['faceBinding', 'replacePartIds', index],
          message: 'Face replacePartIds must not duplicate targetPartId.',
        });
      }
      if (seenReplace.has(partId)) {
        context.addIssue({
          code: 'custom',
          path: ['faceBinding', 'replacePartIds', index],
          message: `Duplicate Part identity in faceBinding.replacePartIds: ${partId}`,
        });
      }
      seenReplace.add(partId);
      if (!partIds.has(partId)) {
        context.addIssue({
          code: 'custom',
          path: ['faceBinding', 'replacePartIds', index],
          message: `Face binding references unknown replaced Part identity: ${partId}`,
        });
      }
    });
  }
  if (character.defaultExpressionId !== undefined) {
    if (!character.expressions?.some((expr) => expr.id === character.defaultExpressionId)) {
      context.addIssue({
        code: 'custom',
        path: ['defaultExpressionId'],
        message: `Unknown defaultExpressionId: ${character.defaultExpressionId}`,
      });
    }
  }
  if (character.mouthOpenAssetId && character.mouthOpenVisualSource) {
    context.addIssue({
      code: 'custom',
      path: ['mouthOpenVisualSource'],
      message: 'Mouth requires a single visual source.',
    });
  }
  if (character.headMotionBinding) {
    const seenHead = new Set<string>();
    character.headMotionBinding.partIds.forEach((partId, index) => {
      if (seenHead.has(partId)) {
        context.addIssue({
          code: 'custom',
          path: ['headMotionBinding', 'partIds', index],
          message: `Duplicate Part identity in headMotionBinding.partIds: ${partId}`,
        });
      }
      seenHead.add(partId);
      if (!partIds.has(partId)) {
        context.addIssue({
          code: 'custom',
          path: ['headMotionBinding', 'partIds', index],
          message: `Head motion binding references unknown Part identity: ${partId}`,
        });
      }
    });
  }
}

const AdaptivePartsCharacterV24Schema = z
  .object({
    ...AdaptivePartsCharacterBaseShape,
    parts: z.array(CharacterPartCurrentSchema).min(1),
    faceBinding: AdaptivePartsFaceBindingV24Schema.optional(),
    expressions: z.array(CharacterExpressionV22Schema).optional(),
    defaultExpressionId: IdSchema.optional(),
    mouthOpenAssetId: IdSchema.optional(),
    mouthOpenVisualSource: CharacterFaceGraphicSourceV22Schema.optional(),
    headMotionBinding: AdaptivePartsHeadMotionBindingV24Schema.optional(),
    talkingHeadMotionIntensityPercent:
      z.number().int().min(0).max(200).optional(),
  })
  .strict()
  .superRefine(validateAdaptivePartsUniqueness)
  .superRefine(validateAdaptivePartsFaceAndHeadBindings);

const CharacterFaceV22Shape = {
  baseAssetId: IdSchema.optional(),
  expressions: z.array(CharacterExpressionV22Schema).min(1),
  mouthOpenVisualSource: CharacterFaceGraphicSourceV22Schema.optional(),
};

export const TalkingAnimationPlaybackSchema = z.object({
  firstFrame: z.number().int().nonnegative(),
  lastFrame: z.number().int().nonnegative(),
  mode: z.enum(['loop', 'play once', 'single frame', 'loop reverse', 'play once reverse']),
  restFrame: z.number().int().nonnegative().optional(),
}).strict().refine(value => value.firstFrame <= value.lastFrame, {
  path: ['lastFrame'],
  message: 'End frame must not precede the start frame.',
});
export type TalkingAnimationPlayback = z.infer<typeof TalkingAnimationPlaybackSchema>;

const TalkingAnimationV25Shape = { talkingAnimationId: IdSchema.optional() };
const TalkingAnimationShape = {
  ...TalkingAnimationV25Shape,
  talkingAnimationPlayback: TalkingAnimationPlaybackSchema.optional(),
};

function validateMouthSource(character: { mode: string; mouthOpenAssetId?: string; mouthOpenVisualSource?: unknown },
  context: z.RefinementCtx) {
  if (character.mode === 'adaptive-parts') return;
  if (character.mouthOpenAssetId && character.mouthOpenVisualSource) {
    context.addIssue({ code: 'custom', path: ['mouthOpenVisualSource'], message: 'Mouth requires a single visual source.' });
  }
}

const SingleImageCharacterV26Schema = SingleImageCharacterSchema.extend({ ...CharacterFaceV22Shape, ...TalkingAnimationShape });
const CompositeCharacterV26Schema = CompositeCharacterSchema.extend({ ...CharacterFaceV22Shape, ...TalkingAnimationShape });
const AdaptivePartsCharacterV26Schema = AdaptivePartsCharacterV24Schema.safeExtend(TalkingAnimationShape);

export const MouthPoseCategorySchema = z.enum(['rest', 'open', 'wide', 'round', 'closed']);
export const MouthPoseSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('image'), assetId: IdSchema }).strict(),
  CharacterFaceGraphicSourceV22Schema.extend({ internalTimeMs: z.number().finite().nonnegative().optional() }),
]);
export const MouthPoseSchema = z.object({
  id: IdSchema,
  name: NameSchema,
  source: MouthPoseSourceSchema,
  target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('face') }).strict(),
    z.object({ kind: z.literal('mouth'), partId: IdSchema }).strict(),
  ]),
}).strict();
export const MouthPoseSetSchema = z.object({
  poses: z.array(MouthPoseSchema).min(1).max(64),
  restPoseId: IdSchema,
  analyzerMapping: z.record(MouthPoseCategorySchema, IdSchema),
  driveMode: z.enum(['asset-loop', 'mouth-poses']),
}).strict().superRefine((set, context) => {
  const ids = new Set(set.poses.map((pose) => pose.id));
  const check = (valid: boolean, path: (string | number)[], message: string) => {
    if (!valid) context.addIssue({ code: 'custom', path, message });
  };
  check(ids.size === set.poses.length, ['poses'], 'Mouth pose ids must be unique.');
  check(ids.has(set.restPoseId), ['restPoseId'], 'Unknown rest mouth pose.');
  for (const category of MouthPoseCategorySchema.options) {
    check(ids.has(set.analyzerMapping[category]), ['analyzerMapping', category], 'Unknown mapped mouth pose.');
  }
  check(set.analyzerMapping.rest === set.restPoseId, ['restPoseId'], 'Rest mapping must match the rest mouth pose.');
});
export type MouthPoseCategory = z.infer<typeof MouthPoseCategorySchema>;
export type MouthPoseSource = z.infer<typeof MouthPoseSourceSchema>;
export type MouthPose = z.infer<typeof MouthPoseSchema>;
export type MouthPoseSet = z.infer<typeof MouthPoseSetSchema>;

const MouthPoseShape = { mouthPoseSet: MouthPoseSetSchema.optional() };

export const CharacterActionPlacementSchema = z.object({
  offsetX: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
  offsetY: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
  scale: FiniteNumberSchema.min(CHARACTER_PART_MIN_SCALE).max(CHARACTER_PART_MAX_SCALE),
}).strict();

export const BorrowedActionOccurrenceSchema = z.strictObject({
  seriesId: z.string().min(1).max(128), resourceRecordId: z.string().min(1).max(128),
  shotId: IdSchema, layerId: IdSchema, eventId: IdSchema,
  startMs: z.number().int().nonnegative(), endMs: z.number().int().positive(),
}).refine(row=>row.endMs>row.startMs,'Borrowed occurrence must have positive duration.');
export type BorrowedActionOccurrence = z.infer<typeof BorrowedActionOccurrenceSchema>;

const BorrowedCharacterActionSchema = z.strictObject({
  sourceProjectId: IdSchema, sourceCharacterId: IdSchema, sourceActionId: IdSchema,
  sourceProjectUpdatedAt: IsoDateTimeSchema,
  sourceDefinitionHash: z.string().regex(/^[0-9a-f]{64}$/u),
  sourceOccurrence: BorrowedActionOccurrenceSchema.optional(),
  targetProjectId: IdSchema, targetCharacterId: IdSchema, targetActionId: IdSchema,
  bindingHash: z.string().regex(/^[0-9a-f]{64}$/u),
  importedContentHash: z.string().regex(/^[0-9a-f]{64}$/u),
  gaitRhythms: z.array(GaitRhythmSchema).min(1).max(MAX_BORROWED_GAIT_RHYTHMS).optional(),
});

/** Manual calibration for one selected native Graphic exposure, in unit face coordinates. */
export const NativeFaceFrameOffsetSchema = z.strictObject({
  frameOrdinal: z.number().int().nonnegative(),
  targetPartId: IdSchema,
  targetPath: z.array(z.string().min(1).max(512)).min(1).max(64),
  offsetX: z.number().finite().min(-2).max(2),
  offsetY: z.number().finite().min(-2).max(2),
});
export type NativeFaceFrameOffset = z.infer<typeof NativeFaceFrameOffsetSchema>;

export const BakedCharacterActionSchema = z.object({
  id: IdSchema,
  name: NameSchema,
  animationId: IdSchema,
  placement: CharacterActionPlacementSchema,
  borrowedAction: BorrowedCharacterActionSchema.optional(),
  preserveOriginalFace: z.literal(true).optional(),
  nativeFaceFrameOffsets: z.array(NativeFaceFrameOffsetSchema).max(256)
    .refine(rows => new Set(rows.map(row => JSON.stringify([row.frameOrdinal, row.targetPartId, row.targetPath]))).size === rows.length,
      'Native face calibration must use distinct exposure and binding identities.').optional(),
}).strict();

const ArmPointSchema = z.object({ x: FiniteNumberSchema, y: FiniteNumberSchema }).strict();

export const CharacterBoneActionTrackSchema = z.object({
  boneId: IdSchema,
  property: TransformAnimationPropertySchema,
  keys: z.array(AnimationKeySchema).min(2),
  // Selected source-local offsets must mix before projection into this bone.
  offsetBasis: z.strictObject({ x: ArmPointSchema, y: ArmPointSchema }).optional(),
}).strict().refine(({ property, offsetBasis }) => !offsetBasis ||
  ((property === 'transform.offsetX' || property === 'transform.offsetY') &&
    Math.abs(offsetBasis.x.x * offsetBasis.y.y - offsetBasis.x.y * offsetBasis.y.x) > 1e-12),
{ path: ['offsetBasis'], message: 'An offset basis requires a non-singular bone translation track.' });

const LayeredCharacterActionV37Schema = z.object({
  id: IdSchema,
  name: NameSchema,
  kind: z.literal('layered'),
  tracks: z.array(z.object({
    partId: IdSchema,
    property: AnimationPropertySchema,
    keys: z.array(AnimationKeySchema).min(2),
  }).strict()),
  boneTracks: z.array(CharacterBoneActionTrackSchema).optional(),
  headAnchorPartId: IdSchema.optional(),
}).strict().superRefine(({ tracks, boneTracks, headAnchorPartId }, context) => {
  if (tracks.length === 0 && !(boneTracks?.length)) {
    context.addIssue({ code: 'custom', path: ['tracks'], message: 'A layered character action requires at least one Part or Bone track.' });
  }
  const addresses = new Set<string>();
  tracks.forEach(({ partId, property, keys }, index) => {
    const address = `${partId}:${property}`;
    const scale = property === 'transform.scaleX' || property === 'transform.scaleY';
    if (addresses.has(address) || keys[0]?.timeMs !== 0 || keys.some((key, keyIndex) =>
      (keyIndex > 0 && key.timeMs <= keys[keyIndex - 1]!.timeMs) ||
      (scale && (key.value < CHARACTER_PART_MIN_SCALE || key.value > CHARACTER_PART_MAX_SCALE)) ||
      !validatePartAppearanceKey(property, key))) {
      context.addIssue({ code: 'custom', path: ['tracks', index], message: 'Invalid or duplicate layered action track.' });
    }
    addresses.add(address);
  });
  const boneAddresses = new Set<string>();
  (boneTracks ?? []).forEach(({ boneId, property, keys }, index) => {
    const address = `${boneId}:${property}`;
    const scale = property === 'transform.scaleX' || property === 'transform.scaleY';
    if (boneAddresses.has(address) || keys[0]?.timeMs !== 0 || keys.some((key, keyIndex) =>
      (keyIndex > 0 && key.timeMs <= keys[keyIndex - 1]!.timeMs) ||
      (scale && (key.value < CHARACTER_PART_MIN_SCALE || key.value > CHARACTER_PART_MAX_SCALE)))) {
      context.addIssue({ code: 'custom', path: ['boneTracks', index], message: 'Invalid or duplicate layered action bone track.' });
    }
    boneAddresses.add(address);
  });
  if (headAnchorPartId && !tracks.some(({ partId }) => partId === headAnchorPartId)) {
    context.addIssue({ code: 'custom', path: ['headAnchorPartId'], message: 'The head anchor must have an action track.' });
  }
});

/**
 * Marks a Layered Character action as a per-definition copy bound to one
 * Character Layer instance. Other layers keep referencing the shared action.
 */
export const CharacterActionInstanceScopeSchema = z
  .object({
    layerId: IdSchema,
  })
  .strict();

export const LayeredCharacterActionSchema = LayeredCharacterActionV37Schema.safeExtend({
  borrowedAction: BorrowedCharacterActionSchema.optional(),
  /** Historical origin of a captured action; the source shot may not be in this Project. */
  captureSource: z.strictObject({
    projectId: IdSchema, shotId: IdSchema, layerId: IdSchema,
    mode: z.enum(['range', 'bake']),
    startFrame: z.number().int().nonnegative(),
    endFrame: z.number().int().positive(),
    media: ActionReferenceSourceSchema.optional(),
  }).refine(source => source.endFrame > source.startFrame, 'Capture must span distinct source frames.').optional(),
  partPivotOffsets: z.array(z.object({ partId: IdSchema, offset: ArmPointSchema }).strict()).optional(),
  /** Source shared action this instance copy was cloned from. */
  originActionId: IdSchema.optional(),
  /** Present only on an instance-editable copy; scoped to one Character Layer. */
  instanceScope: CharacterActionInstanceScopeSchema.optional(),
}).superRefine(({ tracks, partPivotOffsets, originActionId, instanceScope }, context) => {
  const seen = new Set<string>();
  partPivotOffsets?.forEach(({ partId }, index) => {
    if (seen.has(partId) || !tracks.some(track => track.partId === partId &&
      (track.property === 'transform.rotationDeg' || track.property === 'transform.scaleX' || track.property === 'transform.scaleY'))) {
      context.addIssue({ code: 'custom', path: ['partPivotOffsets', index], message: 'Pivot calibration requires a mapped rotation or scale.' });
    }
    seen.add(partId);
  });
  if (instanceScope && !originActionId) {
    context.addIssue({ code: 'custom', path: ['instanceScope'], message: 'An instance-scoped action copy requires its origin action.' });
  }
  if (originActionId && !instanceScope) {
    context.addIssue({ code: 'custom', path: ['originActionId'], message: 'An action origin is only valid on an instance-scoped copy.' });
  }
});

const CharacterActionV37Schema = z.union([BakedCharacterActionSchema, LayeredCharacterActionV37Schema]);
export const CharacterActionSchema = z.union([BakedCharacterActionSchema, LayeredCharacterActionSchema]);

const BodyPosePartV39Schema = z.strictObject({
  partId: IdSchema,
  partName: NameSchema.optional(),
  properties: z.partialRecord(TransformAnimationPropertySchema, FiniteNumberSchema),
});
const BodyPosePartSchema = BodyPosePartV39Schema.extend({
  /** Center-local pivot for effective poses; legacy poses without it store relative motion values. */
  referencePivot: ArmPointSchema.optional(),
});

function validateBodyPoseParts(
  { parts }: { parts: readonly z.infer<typeof BodyPosePartV39Schema>[] },
  context: z.RefinementCtx,
): void {
  const ids = new Set<string>();
  parts.forEach(({ partId, properties }, index) => {
    const scales = [properties['transform.scaleX'], properties['transform.scaleY']];
    if (ids.has(partId) || !Object.keys(properties).length || scales.some((scale) =>
      scale !== undefined && (scale < CHARACTER_PART_MIN_SCALE || scale > CHARACTER_PART_MAX_SCALE))) {
      context.addIssue({ code: 'custom', path: ['parts', index], message: 'Invalid or duplicate body pose target.' });
    }
    ids.add(partId);
  });
}

const CharacterBodyPoseV39Schema = z.strictObject({
  id: IdSchema, name: NameSchema, parts: z.array(BodyPosePartV39Schema).min(1),
}).superRefine(validateBodyPoseParts);

export const CharacterBodyPoseSchema = z.strictObject({
  id: IdSchema, name: NameSchema,
  parts: z.array(BodyPosePartSchema),
  bones: z.array(z.strictObject({ boneId: IdSchema, pose: CharacterBonePoseValuesSchema })).min(1).optional(),
}).superRefine(validateBodyPoseParts).superRefine(({ parts, bones }, context) => {
  if (!parts.length && !bones?.length) {
    context.addIssue({ code: 'custom', path: ['parts'], message: 'Body poses need at least one Part or Bone.' });
  }
  if (bones && new Set(bones.map(({ boneId }) => boneId)).size !== bones.length) {
    context.addIssue({ code: 'custom', path: ['bones'], message: 'Body poses cannot repeat a Bone.' });
  }
});

export const CharacterArmChainSchema = z.object({
  segments: z.array(z.object({
    partId: IdSchema,
    joint: ArmPointSchema,
    minDeg: FiniteNumberSchema.min(-360).max(360),
    maxDeg: FiniteNumberSchema.min(-360).max(360),
  }).strict()).min(2).max(3),
  tip: ArmPointSchema,
}).strict().refine(({ segments }) => new Set(segments.map(({ partId }) => partId)).size === segments.length &&
  segments.every(({ minDeg, maxDeg }) => minDeg <= maxDeg), 'Invalid rigid arm joints or limits.');

/** User-facing role of a named rigid chain; purely descriptive metadata. */
export const CHARACTER_ARM_CHAIN_KINDS = [
  'left-arm',
  'right-arm',
  'left-leg',
  'right-leg',
  'custom',
] as const;
export const CharacterArmChainKindSchema = z.enum(CHARACTER_ARM_CHAIN_KINDS);
export type CharacterArmChainKind = z.infer<typeof CharacterArmChainKindSchema>;

/**
 * Stable identity of the implicit chain that wraps a legacy `armChain`. It is a
 * fixed UUID because persisted chain ids share the formal project id contract.
 */
export const DEFAULT_ARM_CHAIN_ID = '00000000-0000-4000-8000-000000000144';
export const DEFAULT_ARM_CHAIN_NAME = '手臂';

/** A named rigid chain. `chain` keeps the exact legacy arm-chain contract. */
export const CharacterArmChainEntrySchema = z.object({
  id: IdSchema,
  name: NameSchema,
  kind: CharacterArmChainKindSchema.optional(),
  chain: CharacterArmChainSchema,
}).strict();
export type CharacterArmChainEntry = z.infer<typeof CharacterArmChainEntrySchema>;

const CharacterArmChainsSchema = z.array(CharacterArmChainEntrySchema).max(8).refine((entries) => {
  const ids = new Set(entries.map(({ id }) => id));
  const names = new Set(entries.map(({ name }) => name.toLocaleLowerCase()));
  return ids.size === entries.length && names.size === entries.length;
}, 'Arm chain ids and names must be unique.');

export const CHARACTER_BONE_MAX_COUNT = 64 as const;

/** Rest translation (parent-bone space) and authored rest rotation of one Bone. */
export const CharacterBoneRestLocalSchema = z
  .object({
    x: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
    y: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
    rotationDeg: FiniteNumberSchema.min(-3_600).max(3_600),
  })
  .strict();

/**
 * One node of the minimal generic FK Bone Tree (#1455). A Bone is an abstract
 * pivot; `partId` optionally binds exactly one existing Part to it. Bone pose
 * tracks reuse the existing Animation Core transform properties, so old Part
 * tracks keep their own local pose under a bone delta exactly once.
 */
export const CharacterBoneRigMetaSchema = z.strictObject({
  origin: z.enum(['auto', 'manual', 'inferred']),
  confidence: FiniteNumberSchema.min(0).max(1).optional(),
});

export const CharacterBoneSchema = z
  .object({
    id: IdSchema,
    name: NameSchema.optional(),
    /** `null` marks a root. Exactly one root is allowed per Character. */
    parentBoneId: IdSchema.nullable(),
    partId: IdSchema.optional(),
    restLocal: CharacterBoneRestLocalSchema,
    length: FiniteNumberSchema.min(0.0001).max(1_000_000).optional(),
    minDeg: FiniteNumberSchema.min(-360).max(360).optional(),
    maxDeg: FiniteNumberSchema.min(-360).max(360).optional(),
    /** Default true; when false the bone ignores its parent's accumulated rotation. */
    inheritRotation: z.boolean().optional(),
    /** Optional canonical AutoRig semantic role (independent of local Bone ID). */
    semanticSlot: CharacterSemanticSlotSchema.optional(),
    /** Optional origin & confidence metadata from AutoRig planning/recognition. */
    rigMeta: CharacterBoneRigMetaSchema.optional(),
  })
  .strict();

const CharacterBonesSchema = z
  .array(CharacterBoneSchema)
  .max(CHARACTER_BONE_MAX_COUNT)
  .optional();

/**
 * Shape-level invariant check only. The pure resolver in
 * `character-bone-pose.ts` repeats these checks and reports a typed failure
 * instead of throwing inside evaluation.
 */
function validateCharacterBoneTree(
  character: {
    bones?: readonly z.infer<typeof CharacterBoneSchema>[];
    parts?: readonly { partId: string }[];
  },
  context: z.RefinementCtx,
): void {
  const bones = character.bones ?? [];
  if (bones.length === 0) return;
  const byId = new Map<string, z.infer<typeof CharacterBoneSchema>>();
  bones.forEach((bone, index) => {
    if (byId.has(bone.id)) {
      context.addIssue({
        code: 'custom',
        path: ['bones', index, 'id'],
        message: `Duplicate Bone identity: ${bone.id}`,
      });
    }
    byId.set(bone.id, bone);
  });
  const partBindings = new Map<string, string>();
  let rootCount = 0;
  bones.forEach((bone, index) => {
    if (bone.parentBoneId === null) {
      rootCount += 1;
    } else if (!byId.has(bone.parentBoneId)) {
      context.addIssue({
        code: 'custom',
        path: ['bones', index, 'parentBoneId'],
        message: `Bone parent references unknown Bone identity: ${bone.parentBoneId}`,
      });
    }
    const visited = new Set<string>([bone.id]);
    let cursor = bone.parentBoneId;
    while (cursor !== null) {
      if (visited.has(cursor)) {
        context.addIssue({
          code: 'custom',
          path: ['bones', index, 'parentBoneId'],
          message: `Bone tree contains a cycle at Bone: ${bone.id}`,
        });
        break;
      }
      visited.add(cursor);
      cursor = byId.get(cursor)?.parentBoneId ?? null;
    }
    if (
      bone.minDeg !== undefined &&
      bone.maxDeg !== undefined &&
      bone.minDeg > bone.maxDeg
    ) {
      context.addIssue({
        code: 'custom',
        path: ['bones', index, 'minDeg'],
        message: 'Bone minimum angle must not exceed its maximum angle.',
      });
    }
    if (bone.partId !== undefined) {
      if (!character.parts?.some((part) => part.partId === bone.partId)) {
        context.addIssue({
          code: 'custom',
          path: ['bones', index, 'partId'],
          message: `Bone references unknown Part identity: ${bone.partId}`,
        });
      } else if (partBindings.has(bone.partId)) {
        context.addIssue({
          code: 'custom',
          path: ['bones', index, 'partId'],
          message: `Part is already bound to another Bone: ${bone.partId}`,
        });
      } else {
        partBindings.set(bone.partId, bone.id);
      }
    }
  });
  if (rootCount > 1) {
    context.addIssue({
      code: 'custom',
      path: ['bones'],
      message: 'A Bone tree requires at most one root Bone.',
    });
  }
}

/** Most two-Bone vector skins one Character may carry (#1459 小样 scope). */
export const CHARACTER_VECTOR_SKIN_MAX_COUNT = 16 as const;
/** Most hand-authored anchor weight overrides per skin. */
export const CHARACTER_VECTOR_SKIN_MAX_ANCHOR_OVERRIDES = 512 as const;
/** Multi-Bone bindings keep four positive influences per anchor. Legacy two-Bone bindings retain their existing result. */
export const CHARACTER_VECTOR_SKIN_MAX_INFLUENCES = 4 as const;
export const CHARACTER_VECTOR_SKIN_MAX_BONES = 8 as const;

const CharacterVectorSkinWeightSchema = z
  .object({
    boneId: IdSchema,
    weight: FiniteNumberSchema.min(0).max(1),
  })
  .strict();

/**
 * Lazy per-anchor override. `anchorKey` is produced by the pure skinning module
 * (`regionIndex:contourIndex:anchorIndex`) so the persisted data never carries a
 * copy of the rest geometry.
 */
export const CharacterVectorSkinAnchorAddressSchema = z.strictObject({
  leafKey: z.string().min(1).max(32),
  lane: z.string().min(1).max(256),
  anchorIndex: z.number().int().nonnegative(),
  laneCount: z.number().int().positive(),
  rest: z.strictObject({ x: FiniteNumberSchema, y: FiniteNumberSchema }),
});
export type CharacterVectorSkinAnchorAddress = z.infer<typeof CharacterVectorSkinAnchorAddressSchema>;

export const CharacterVectorSkinAnchorWeightsSchema = z
  .object({
    anchorKey: z.string().trim().min(1).max(160),
    weights: z.array(CharacterVectorSkinWeightSchema).max(CHARACTER_VECTOR_SKIN_MAX_INFLUENCES),
    address: CharacterVectorSkinAnchorAddressSchema.optional(),
    unbound: z.literal(true).optional(),
  })
  .strict()
  .refine(({ weights }) => new Set(weights.map(({ boneId }) => boneId)).size === weights.length,
    'Anchor overrides must not repeat a Bone.')
  .refine(({ weights, unbound, address }) => unbound === true ? weights.length === 0 && address !== undefined : weights.length > 0,
    'Only a scoped, explicitly unbound anchor may have no influences.')
  .refine(({ weights, unbound }) => {
    if (unbound === true) return weights.length === 0;
    const sum = weights.reduce((total, entry) => total + entry.weight, 0);
    return Math.abs(sum - 1) <= 1e-6;
  }, 'Anchor override weights must sum to 1.');

/**
 * Two-Bone vector path skin (#1459). Rest geometry lives in the FLA Graphic
 * Definition and the Bone tree rest; only the binding is persisted here.
 */
export const CharacterVectorSkinSchema = z
  .object({
    id: IdSchema,
    partId: IdSchema,
    boneIds: z.array(IdSchema).min(2).max(CHARACTER_VECTOR_SKIN_MAX_BONES),
    anchorWeights: z.array(CharacterVectorSkinAnchorWeightsSchema)
      .max(CHARACTER_VECTOR_SKIN_MAX_ANCHOR_OVERRIDES)
      .optional(),
  })
  .strict()
  .refine(({ boneIds }) => new Set(boneIds).size === boneIds.length, 'A vector skin requires at least two distinct Bones and no duplicate ids.');

const CharacterVectorSkinsSchema = z
  .array(CharacterVectorSkinSchema)
  .max(CHARACTER_VECTOR_SKIN_MAX_COUNT)
  .refine((skins) => new Set(skins.map(({ id }) => id)).size === skins.length,
    'Vector skin ids must be unique.')
  .refine((skins) => new Set(skins.map(({ partId }) => partId)).size === skins.length,
    'Each Part may carry at most one vector skin.')
  .optional();

/**
 * Real reference check against the Character's own Part and Bone identities.
 * Vector content is verified again at evaluation time, where the Definition is
 * available; here a missing/absent Part or Bone is a hard schema error.
 */
function validateCharacterVectorSkins(
  character: {
    parts?: readonly {
      partId: string;
      visualSource?: { kind: string; animationId?: string; nodePath?: readonly string[]; regionRef?: string; regionVector?: unknown };
      assetId?: string;
    }[];
    bones?: readonly z.infer<typeof CharacterBoneSchema>[];
    vectorSkins?: readonly z.infer<typeof CharacterVectorSkinSchema>[];
  },
  context: z.RefinementCtx,
): void {
  const skins = character.vectorSkins ?? [];
  if (skins.length === 0) return;
  const bonesById = new Set((character.bones ?? []).map(({ id }) => id));
  skins.forEach((skin, index) => {
    const part = character.parts?.find(({ partId }) => partId === skin.partId);
    if (!part) {
      context.addIssue({
        code: 'custom',
        path: ['vectorSkins', index, 'partId'],
        message: `Vector skin references unknown Part identity: ${skin.partId}`,
      });
    } else if (part.visualSource?.kind !== 'fla-graphic') {
      context.addIssue({
        code: 'custom',
        path: ['vectorSkins', index, 'partId'],
        message: 'Vector skins require an FLA Graphic vector Part.',
      });
    }
    skin.boneIds.forEach((boneId, boneIndex) => {
      if (!bonesById.has(boneId)) {
        context.addIssue({
          code: 'custom',
          path: ['vectorSkins', index, 'boneIds', boneIndex],
          message: `Vector skin references unknown Bone identity: ${boneId}`,
        });
      }
    });
    skin.anchorWeights?.forEach((override, overrideIndex) => {
      override.weights.forEach(({ boneId }, weightIndex) => {
        if (!skin.boneIds.includes(boneId)) {
          context.addIssue({
            code: 'custom',
            path: ['vectorSkins', index, 'anchorWeights', overrideIndex, 'weights', weightIndex, 'boneId'],
            message: `Anchor override references a Bone outside its skin: ${boneId}`,
          });
        }
      });
    });
  });
}

export const CharacterMotionMappingRuleSchema = z.object({
  sourcePartId: IdSchema,
  targetPartId: IdSchema.optional(),
  mirror: z.boolean(),
  translationScale: FiniteNumberSchema.min(0.01).max(100),
  pivotOffset: ArmPointSchema,
  properties: z.array(AnimationPropertySchema).max(AnimationPropertySchema.options.length),
}).strict().refine(({ properties }) => new Set(properties).size === properties.length, 'Duplicate mapped properties.');

export const CharacterBoneMotionMappingRuleSchema = z.object({
  sourceBoneId: IdSchema,
  targetBoneId: IdSchema.optional(),
  mirror: z.boolean(),
  translationScale: FiniteNumberSchema.min(0.01).max(100),
  semanticRole: CharacterSemanticSlotSchema.optional(),
  translationScaleMode: z.enum(['auto-proportion', 'explicit']).optional(),
  properties: z.array(AnimationPropertySchema).max(AnimationPropertySchema.options.length),
}).strict().refine(({ properties }) => new Set(properties).size === properties.length, 'Duplicate mapped properties.');

export const CharacterMotionMappingSchema = z.object({
  sourceCharacterId: IdSchema,
  sourceActionId: IdSchema,
  generatedActionId: IdSchema,
  rules: z.array(CharacterMotionMappingRuleSchema),
  boneRules: z.array(CharacterBoneMotionMappingRuleSchema).optional(),
}).strict().refine(({ rules, boneRules }) =>
  rules.length > 0 || (boneRules?.length ?? 0) > 0,
'A saved mapping must map at least one Part or Bone.').refine(({ rules }) => {
  const targets = rules.flatMap(({ targetPartId }) => targetPartId ? [targetPartId] : []);
  return new Set(rules.map(({ sourcePartId }) => sourcePartId)).size === rules.length && new Set(targets).size === targets.length;
}, 'Each mapped source and selected target part must be unique.').refine(({ boneRules }) => {
  const targets = (boneRules ?? []).flatMap(({ targetBoneId }) => targetBoneId ? [targetBoneId] : []);
  return new Set((boneRules ?? []).map(({ sourceBoneId }) => sourceBoneId)).size === (boneRules?.length ?? 0) &&
    new Set(targets).size === targets.length;
}, 'Each mapped source and selected target Bone must be unique.');

function validateNamedActions(character: { actions?: CharacterAction[] }, context: z.RefinementCtx): void {
  const actions = character.actions ?? [];
  const actionIds = new Set<string>();
  const actionNames = new Set<string>();
  actions.forEach((action, index) => {
    const normalizedName = action.name.trim().toLocaleLowerCase();
    if (actionIds.has(action.id)) {
      context.addIssue({ code: 'custom', path: ['actions', index, 'id'], message: 'Character action ids must be unique.' });
    }
    if (actionNames.has(normalizedName)) {
      context.addIssue({ code: 'custom', path: ['actions', index, 'name'], message: 'Character action names must be unique.' });
    }
    actionIds.add(action.id);
    actionNames.add(normalizedName);
  });
}

const ExpressionTalkingSourceSchema = z.object({
  animationId: IdSchema,
  playback: TalkingAnimationPlaybackSchema,
}).strict();
export type ExpressionTalkingSource = z.infer<typeof ExpressionTalkingSourceSchema>;

const ExpressionTalkingShape = {
  expressionTalkingSources: z.record(IdSchema, ExpressionTalkingSourceSchema).optional(),
};
const CurrentCharacterActionsShape = {
  actions: z.array(CharacterActionV37Schema).max(64).optional(),
};
const CurrentCharacterFields = { defaultSpeechPerformance: SpeechPerformanceSchema.optional(), appearanceStatus: z.literal('placeholder').optional(), ...MouthPoseShape, ...ExpressionTalkingShape, ...CurrentCharacterActionsShape };
const AdaptivePartsCharacterV35Schema = AdaptivePartsCharacterV26Schema.safeExtend(CurrentCharacterFields);
function bodyPoseLibrary<Schema extends typeof CharacterBodyPoseV39Schema>(schema: Schema) {
  return z.array(schema).max(64).refine((poses) =>
    new Set(poses.map(({ id }) => id)).size === poses.length &&
    new Set(poses.map(({ name }) => name.toLocaleLowerCase())).size === poses.length,
  'Body pose names and ids must be unique.').optional();
}
const AdaptivePartsCharacterV36Schema = AdaptivePartsCharacterV35Schema.safeExtend({
  bodyPoses: bodyPoseLibrary(CharacterBodyPoseV39Schema),
});
const AdaptivePartsCharacterV37Schema = AdaptivePartsCharacterV36Schema.safeExtend({
  armChain: CharacterArmChainSchema.optional(),
});
const AdaptivePartsCharacterV39Schema = AdaptivePartsCharacterV37Schema.safeExtend({
  actions: z.array(CharacterActionSchema).max(64).optional(),
  motionMappings: z.array(CharacterMotionMappingSchema).max(64).refine((entries) =>
    new Set(entries.map(({ sourceCharacterId, sourceActionId }) => `${sourceCharacterId}:${sourceActionId}`)).size === entries.length,
  'Each source action may have one reusable mapping.').optional(),
});
export const CharacterPartInstanceVisualSchema = z.strictObject({
  source: CharacterPartVisualSourceCurrentSchema,
  /** Maps replacement source coordinates into the stable original Part source space. */
  alignment: CharacterPartTransformV22Schema,
  /** Explicit downgrade from vector skin to the existing rigid Bone binding. */
  deformation: z.literal('rigid').optional(),
});
export type CharacterPartInstanceVisual = z.infer<typeof CharacterPartInstanceVisualSchema>;

/** Formal whole-image framing preserves the registered default art's viewport. */
export const SingleImageFramingSchema = z.object({
  width: z.number().positive().finite(), height: z.number().positive().finite(),
  scale: z.number().min(0.05).max(8),
  offsetX: z.number().finite(), offsetY: z.number().finite(),
  fit: z.enum(['contain', 'native', 'height', 'width']).optional(),
}).strict();

export const RiglessCharacterAppearanceSchema = z.strictObject({
  assetId: IdSchema,
  framing: SingleImageFramingSchema,
});
export type RiglessCharacterAppearance = z.infer<typeof RiglessCharacterAppearanceSchema>;

/** Q70: Named compatible skin mapping slot/partId -> existing image asset without duplicating rigs/actions. */
export const CharacterSkinSchema = z.strictObject({
  id: IdSchema,
  name: NameSchema,
  whole: z.strictObject({ assetId: IdSchema, framing: SingleImageFramingSchema }).optional(),
  partImages: z.record(IdSchema, z.strictObject({
    kind: z.literal('image'),
    assetId: IdSchema,
    imageMapping: CharacterPartImageMappingV22Schema,
  })).optional(),
  expressionImages: z.record(IdSchema, IdSchema).optional(),
  poseImages: z.record(IdSchema, IdSchema).optional(),
  mouthOpenAssetId: IdSchema.optional(),
});
export type CharacterSkin = z.infer<typeof CharacterSkinSchema>;

/** Raster rig structure used by appearance replacement, without the donor's
 * logical identity, voice, expressions, or performance library. */
export const BorrowedRigSchema = z.strictObject({
  parts: z.array(CharacterPartCurrentSchema).min(1),
  bones: CharacterBonesSchema,
  sourceRootTransform: CharacterPartTransformV22Schema,
  /** Private additive trial: prior visibility of the explicitly hidden original Parts. */
  supplementVisibility: z.record(IdSchema, z.boolean()).optional(),
}).superRefine(validateCharacterBoneTree);
export type BorrowedRig = z.infer<typeof BorrowedRigSchema>;

function validateCharacterBitmapSkins(
  character: {
    parts?: readonly { partId: string }[];
    bones?: readonly z.infer<typeof CharacterBoneSchema>[];
    bitmapSkins?: readonly CharacterBitmapSkin[];
  },
  context: z.RefinementCtx,
): void {
  const skins = character.bitmapSkins ?? [];
  if (skins.length === 0) return;
  const partIds = new Set((character.parts ?? []).map(({ partId }) => partId));
  const boneIds = new Set((character.bones ?? []).map(({ id }) => id));
  skins.forEach((skin, index) => {
    if (!partIds.has(skin.partId)) {
      context.addIssue({
        code: 'custom',
        path: ['bitmapSkins', index, 'partId'],
        message: `Bitmap skin references unknown Part identity: ${skin.partId}`,
      });
    }
    skin.bindBones.forEach((bindBone, bindIndex) => {
      if (!boneIds.has(bindBone.boneId)) {
        context.addIssue({
          code: 'custom',
          path: ['bitmapSkins', index, 'bindBones', bindIndex, 'boneId'],
          message: `Bitmap skin references unknown Bone identity: ${bindBone.boneId}`,
        });
      }
    });
  });
}

const AdaptivePartsCharacterCurrentSchema = AdaptivePartsCharacterV39Schema.safeExtend({
  faceCalibration: ActorFaceCalibrationProfileSchema.extend({
    installedPose: z.string().min(1).max(128).optional(),
  }).optional(),
  riglessAppearance: RiglessCharacterAppearanceSchema.optional(),
  borrowedRig: BorrowedRigSchema.optional(),
  bodyPoses: bodyPoseLibrary(CharacterBodyPoseSchema),
  controllers: z.array(CharacterControllerDefinitionSchema).max(64).refine(
    (entries) => new Set(entries.map(({ id }) => id)).size === entries.length,
    'Character controller IDs must be unique.',
  ).optional(),
  skins: z.array(CharacterSkinSchema).max(64).refine(
    (entries) => new Set(entries.map(({ id }) => id)).size === entries.length,
    'Character skin IDs must be unique.',
  ).optional(),
  defaultSkinId: IdSchema.optional(),
  semanticSlotRoles: z.record(IdSchema, CharacterSemanticSlotRoleSchema).optional(),
  structureMappings: z.array(CharacterStructureMappingSchema).max(64).refine(
    (entries) => new Set(entries.map(({ sourceCharacterId }) => sourceCharacterId)).size === entries.length,
    'Each source character may have one reusable structure mapping.',
  ).optional(),
  importProvenance: ResourceImportProvenanceSchema.optional(),
  armChains: CharacterArmChainsSchema.optional(),
  bones: CharacterBonesSchema,
  /** Saved independent Bind Pose rest-local per Bone for restore-bind-pose (V3.03). */
  bindPose: z.record(IdSchema, CharacterBoneRestLocalSchema).optional(),
  vectorSkins: CharacterVectorSkinsSchema,
  /** Multi-bone bitmap mesh skinning bindings (V3). */
  bitmapSkins: CharacterBitmapSkinsSchema,
  /** Saved universal motion retargeting rules for this Character (V5). */
  /** Provenance for each generated shared action, independent of the latest reusable mapping. */
  universalMotionActionSources: z.array(CharacterUniversalMotionMappingSchema).max(64).refine(
    entries => new Set(entries.map(item => item.generatedActionId)).size === entries.length,
    'Each generated action may have one universal-motion source.',
  ).optional(),
  universalMotionMappings: z.array(CharacterUniversalMotionMappingSchema).max(64).refine(
    (entries) => new Set(entries.map(({ universalMotionId }) => universalMotionId)).size === entries.length,
    'Each universal motion may have one saved mapping per Character.',
  ).optional(),
})
  .superRefine(validateCharacterBoneTree)
  .superRefine(validateCharacterVectorSkins)
  .superRefine(validateCharacterBitmapSkins)
  .superRefine(({ bones, actions }, context) => {
    if (!actions?.length) return;
    const boneIds = new Set((bones ?? []).map((bone) => bone.id));
    actions.forEach((action, actionIndex) => {
      if (!('kind' in action) || !action.boneTracks?.length) return;
      action.boneTracks.forEach((track, trackIndex) => {
        if (!boneIds.has(track.boneId)) {
          context.addIssue({
            code: 'custom',
            path: ['actions', actionIndex, 'boneTracks', trackIndex, 'boneId'],
            message: `Action bone track references unknown Bone identity: ${track.boneId}`,
          });
        }
      });
    });
  })
  .superRefine(({ bones, bodyPoses }, context) => {
    if (!bodyPoses?.some(pose => pose.bones?.length)) return;
    const boneIds = new Set(bones?.map(bone => bone.id));
    for (const [poseIndex, pose] of bodyPoses.entries()) {
      pose.bones?.forEach(({ boneId }, boneIndex) => {
        if (!boneIds.has(boneId)) context.addIssue({
          code: 'custom', path: ['bodyPoses', poseIndex, 'bones', boneIndex, 'boneId'],
          message: 'Body pose references an unknown Bone.',
        });
      });
    }
  });

function validateExpressionTalkingSources(character: {
  expressionTalkingSources?: Record<string, ExpressionTalkingSource>;
  expressions?: readonly { id: string }[];
}, context: z.RefinementCtx): void {
  for (const expressionId of Object.keys(character.expressionTalkingSources ?? {})) {
    if (!(character.expressions ?? []).some((entry) => entry.id === expressionId)) {
      context.addIssue({ code: 'custom', path: ['expressionTalkingSources', expressionId], message: 'Unknown expression.' });
    }
  }
}

const CharacterCurrentSchema = z.discriminatedUnion('mode', [
  SingleImageCharacterV26Schema.safeExtend({
    ...CurrentCharacterFields,
    singleImageFraming: SingleImageFramingSchema.optional(),
    skins: z.array(CharacterSkinSchema).max(64).refine(
      (entries) => new Set(entries.map(({ id }) => id)).size === entries.length,
      'Character skin IDs must be unique.',
    ).optional(),
    defaultSkinId: IdSchema.optional(),
    importProvenance: ResourceImportProvenanceSchema.optional(),
  }),
  CompositeCharacterV26Schema.safeExtend({
    ...CurrentCharacterFields,
    importProvenance: ResourceImportProvenanceSchema.optional(),
  }),
  AdaptivePartsCharacterCurrentSchema,
]).superRefine(validateMouthSource).superRefine(validateNamedActions).superRefine(validateExpressionTalkingSources);

export type CharacterFaceGraphicSource = z.infer<typeof CharacterFaceGraphicSourceSchema>;
export type CharacterFaceSource = { kind: 'image'; assetId: string } | CharacterFaceGraphicSource;
export type CharacterActionPlacement = z.infer<typeof CharacterActionPlacementSchema>;
export type CharacterAction = z.infer<typeof CharacterActionSchema>;
export type BakedCharacterAction = z.infer<typeof BakedCharacterActionSchema>;
export type LayeredCharacterAction = z.infer<typeof LayeredCharacterActionSchema>;
export type CharacterBodyPose = z.infer<typeof CharacterBodyPoseSchema>;
export type CharacterArmChain = z.infer<typeof CharacterArmChainSchema>;
export type CharacterBone = z.infer<typeof CharacterBoneSchema>;
export type CharacterBoneRigMeta = z.infer<typeof CharacterBoneRigMetaSchema>;
export type CharacterBoneRestLocal = z.infer<typeof CharacterBoneRestLocalSchema>;
export type CharacterBoneActionTrack = z.infer<typeof CharacterBoneActionTrackSchema>;
export type CharacterVectorSkin = z.infer<typeof CharacterVectorSkinSchema>;
export type CharacterMotionMappingRule = z.infer<typeof CharacterMotionMappingRuleSchema>;
export type CharacterBoneMotionMappingRule = z.infer<typeof CharacterBoneMotionMappingRuleSchema>;
export type CharacterMotionMapping = z.infer<typeof CharacterMotionMappingSchema>;
export type { CharacterBitmapSkin, CharacterUniversalMotionMapping };

/** Structural input for the migration-free multi-chain resolver. */
export interface CharacterArmChainSource {
  /** Present so every Character union member is structurally acceptable. */
  mode?: string;
  armChain?: CharacterArmChain;
  armChains?: readonly CharacterArmChainEntry[];
  /** Optional so Bone-aware callers can avoid claiming bone-bound Parts. */
  bones?: readonly CharacterBone[];
}

/**
 * Resolves the named rigid chains of a Character. A project that only has the
 * legacy single `armChain` is exposed as one default chain, so callers never
 * need a migration to read multi-chain data.
 */
export function resolveCharacterArmChains(character: CharacterArmChainSource): CharacterArmChainEntry[] {
  const chains = character.armChains ?? [];
  if (chains.length > 0) return [...chains];
  return character.armChain
    ? [{ id: DEFAULT_ARM_CHAIN_ID, name: DEFAULT_ARM_CHAIN_NAME, kind: 'right-arm', chain: character.armChain }]
    : [];
}

/** Resolves one chain by id, defaulting to the default chain or the first chain. */
export function resolveCharacterArmChain(
  character: CharacterArmChainSource,
  chainId?: string,
): CharacterArmChainEntry | undefined {
  const chains = resolveCharacterArmChains(character);
  if (chainId !== undefined) return chains.find(({ id }) => id === chainId);
  return chains.find(({ id }) => id === DEFAULT_ARM_CHAIN_ID) ?? chains[0];
}

/** Replace only the source. In particular, do not carry a stale Graphic
 * reference into a bitmap or discard the expression's own orientation. */
export function withExpressionArtwork(
  expression: CharacterExpression, artwork: Pick<CharacterExpression, 'assetId' | 'visualSource'>,
): CharacterExpression {
  const result = { ...expression };
  delete result.assetId;
  delete result.visualSource;
  if (artwork.visualSource) result.visualSource = artwork.visualSource;
  else if (artwork.assetId) result.assetId = artwork.assetId;
  return result;
}

export function resolveExpressionVisualSource(expression: CharacterExpression): CharacterFaceSource {
  if (expression.visualSource) return expression.visualSource;
  if (expression.assetId) return { kind: 'image', assetId: expression.assetId };
  throw new Error(`Expression ${expression.id} has no visual source.`);
}

export function resolveMouthVisualSource(
  character: Pick<ExpressionCharacter, 'mouthOpenVisualSource' | 'mouthOpenAssetId'>,
): CharacterFaceSource | null {
  return character.mouthOpenVisualSource ?? (character.mouthOpenAssetId ? { kind: 'image', assetId: character.mouthOpenAssetId } : null);
}

export const VoiceProfileV22Schema = z
  .object({
    id: IdSchema,
    name: NameSchema,
    characterId: IdSchema,
    locale: z.string().trim().min(2).max(35),
    rate: z.number().finite().min(0.5).max(2).default(1),
    pitch: z.number().finite().min(-1).max(1).default(0),
  })
  .strict();

// New persisted fields belong on the current exports.
export const FacePlacementSchema = FacePlacementV22Schema;
export const BodyPlacementSchema = BodyPlacementV22Schema;
export const HeadPivotSchema = HeadPivotV22Schema;
export const CharacterHeadSchema = CharacterHeadV22Schema;
export const TalkingHeadMotionIntensityPercentSchema = TalkingHeadMotionIntensityPercentV22Schema;
export const CharacterPartTransformSchema = CharacterPartTransformV22Schema;
export const CharacterPartStaticAdjustmentSchema = CharacterPartStaticAdjustmentV22Schema;
export const CharacterPartImageMappingSchema = CharacterPartImageMappingV22Schema;
export const CharacterPartVisualSourceSchema = CharacterPartVisualSourceCurrentSchema;
export const CharacterPartSchema = CharacterPartCurrentSchema;
export const AdaptivePartsFaceAnchorRectSchema = AdaptivePartsFaceAnchorRectV24Schema;
export const AdaptivePartsFaceBindingSchema = AdaptivePartsFaceBindingV24Schema;
export const AdaptivePartsHeadMotionBindingSchema = AdaptivePartsHeadMotionBindingV24Schema;
export const AdaptivePartsCharacterSchema = AdaptivePartsCharacterCurrentSchema;
export const CharacterFaceGraphicSourceSchema = CharacterFaceGraphicSourceV22Schema;
export const CharacterExpressionSchema = CharacterExpressionV22Schema;
export const CharacterSchema = CharacterCurrentSchema;
/**
 * Legacy rate is a multiplier and pitch is normalized, never Hertz.
 * New source metadata is declarative; it does not imply availability or authorization.
 */
export const VoiceProfileSchema = VoiceProfileV22Schema.extend({
  source: z.strictObject({
    kind: z.enum(['edge', 'system', 'external', 'recording']),
    voiceId: NameSchema,
    version: NameSchema.optional(),
  }).optional(),
  pitchHz: z.number().finite().min(-500).max(500).optional(),
  volume: z.number().finite().min(0).max(2).optional(),
  thoughtDefault: z.literal(true).optional(),
  // An old recording without its own proof cannot identify pre-edit settings.
  settingsEdited: z.literal(true).optional(),
}).refine(profile => profile.pitchHz === undefined || profile.pitch === 0, {
  path: ['pitchHz'], message: 'An explicit Hertz adjustment and legacy normalized pitch cannot both be active.',
});


export type AdaptivePartsFaceAnchorRect = z.infer<typeof AdaptivePartsFaceAnchorRectSchema>;
export type AdaptivePartsFaceBinding = z.infer<typeof AdaptivePartsFaceBindingSchema>;
export type AdaptivePartsHeadMotionBinding = z.infer<typeof AdaptivePartsHeadMotionBindingSchema>;
export type CharacterExpression = z.infer<typeof CharacterExpressionSchema>;
export type FacePlacement = z.infer<typeof FacePlacementSchema>;
export type HeadPivot = z.infer<typeof HeadPivotSchema>;
export type CharacterHead = z.infer<typeof CharacterHeadSchema>;
export type CharacterPartTransform = z.infer<
  typeof CharacterPartTransformSchema
>;
export type CharacterPartImageMapping = z.infer<
  typeof CharacterPartImageMappingSchema
>;
export type CharacterPartVisualSource = z.infer<
  typeof CharacterPartVisualSourceSchema
>;
export type CharacterPart = z.infer<typeof CharacterPartSchema>;
export type Character = z.infer<typeof CharacterSchema>;

/**
 * Resolves the canonical visual source for a `CharacterPart`. Legacy parts
 * without `visualSource` map cleanly to `{ kind: 'image', assetId, imageMapping }`.
 */
export function resolveCharacterPartVisualSource(
  part: Pick<CharacterPart, 'partId' | 'assetId' | 'imageMapping' | 'visualSource'>,
): CharacterPartVisualSource {
  if (part.visualSource) {
    return part.visualSource;
  }
  if (part.assetId !== undefined && part.imageMapping !== undefined) {
    return {
      kind: 'image',
      assetId: part.assetId,
      imageMapping: part.imageMapping,
    };
  }
  throw new Error(
    `CharacterPart ${part.partId} has neither valid image fields nor visualSource.`,
  );
}

function cloneFlaGraphicOverrides(
  overrides: FlaGraphicInstanceTransformOverrides,
): FlaGraphicInstanceTransformOverrides {
  return Object.fromEntries(
    Object.entries(overrides).map(([frameKey, frameMap]) => [
      frameKey,
      Object.fromEntries(
        Object.entries(frameMap).map(([pathKey, matrix]) => [
          pathKey,
          { ...matrix },
        ]),
      ),
    ]),
  );
}

/** Deep-clones a `CharacterPartVisualSource` so draft/session edits remain isolated. */
export function cloneCharacterPartVisualSource(
  visualSource: CharacterPartVisualSource,
): CharacterPartVisualSource {
  if (visualSource.kind === 'image') {
    return {
      kind: 'image',
      assetId: visualSource.assetId,
      imageMapping: {
        ...visualSource.imageMapping,
        crop: { ...visualSource.imageMapping.crop },
      },
    };
  }
  return {
    kind: 'fla-graphic',
    animationId: visualSource.animationId,
    ...(visualSource.nodePath ? { nodePath: [...visualSource.nodePath] } : {}),
    ...(visualSource.poseFrameOrdinal !== undefined
      ? { poseFrameOrdinal: visualSource.poseFrameOrdinal }
      : {}),
    ...(visualSource.regionRef ? { regionRef: visualSource.regionRef } : {}),
    ...(visualSource.regionVector
      ? { regionVector: cloneFlaEditableShapeRegion(visualSource.regionVector) }
      : {}),
    ...(visualSource.missingOverrideFiles
      ? { missingOverrideFiles: visualSource.missingOverrideFiles.map(dep => ({ ...dep })) }
      : {}),
    ...(visualSource.instanceTransformOverrides
      ? {
          instanceTransformOverrides: cloneFlaGraphicOverrides(
            visualSource.instanceTransformOverrides,
          ),
        }
      : {}),
  };
}

/** Deep-clones a `CharacterPart` across image and structured FLA Graphic visual sources. */
export function cloneCharacterPart(part: CharacterPart): CharacterPart {
  return {
    ...part,
    source: { ...part.source },
    restTransform: { ...part.restTransform },
    ...(part.sourceRestTransform
      ? { sourceRestTransform: { ...part.sourceRestTransform } }
      : {}),
    ...(part.staticAdjustment
      ? { staticAdjustment: { ...part.staticAdjustment } }
      : {}),
    ...(part.imageMapping
      ? {
          imageMapping: {
            ...part.imageMapping,
            crop: { ...part.imageMapping.crop },
          },
        }
      : {}),
    ...(part.visualSource
      ? { visualSource: cloneCharacterPartVisualSource(part.visualSource) }
      : {}),
  };
}
export function cloneAdaptivePartsFaceBinding(
  binding: AdaptivePartsFaceBinding,
): AdaptivePartsFaceBinding {
  return {
    targetPartId: binding.targetPartId,
    replacePartIds: [...binding.replacePartIds],
    ...(binding.keepBase ? { keepBase: true } : {}),
    ...(binding.expressionPlacements ? {
      expressionPlacements: Object.fromEntries(
        Object.entries(binding.expressionPlacements).map(([id, entry]) => [id, { ...entry }]),
      ),
    } : {}),
    anchorRect: { ...binding.anchorRect },
    placement: { ...binding.placement },
  };
}

export function cloneAdaptivePartsHeadMotionBinding(
  binding: AdaptivePartsHeadMotionBinding,
): AdaptivePartsHeadMotionBinding {
  return {
    partIds: [...binding.partIds],
  };
}

export type ExpressionCharacter = Extract<
  Character,
  { mode: 'single-image' | 'composite' }
>;
export type AdaptivePartsCharacter = Extract<
  Character,
  { mode: 'adaptive-parts' }
>;
export type VoiceProfile = z.infer<typeof VoiceProfileSchema>;
