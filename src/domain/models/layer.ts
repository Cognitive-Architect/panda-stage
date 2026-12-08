import { z } from 'zod';
import { LayerVisualEffectsSchema } from './layerVisualEffects';
import { LayerCoverageMaskTargetsSchema } from './layerCoverageMask';
import { FlaInstanceColorSchema } from '../../shared/fla-instance-color';
import { AnimationSourceRangeSchema } from './animationSourceRange';
import { AnimationClipSchema, LayerAnimationTrackSchema, type AnimationClip } from './animationCore';
import { LAYER_ANCHOR } from '../constants';
import { LAYER_DEPTH_MAX, LAYER_DEPTH_MIN } from '../constants';
import { AnimationKeySchema } from './animationKeys';
import { PinWarpSchema } from './pinWarp';
import { FiniteNumberSchema, IdSchema, MillisecondsSchema, NameSchema } from './common';
import { FlaGraphicShapeOverridesSchema } from '../fla-shape-vector';
import { FlaGraphicInstanceTextOverridesSchema } from './flaGraphicInstanceText';
import { FlaGraphicInstanceTransformOverridesSchema } from './flaGraphicInstanceOverrides';

const AssetLayerSourceV22Schema = z
  .object({
    kind: z.literal('asset'),
    assetId: IdSchema,
  })
  .strict();

export const CharacterLayerSourceSchema = z
  .object({
    kind: z.literal('character'),
    characterId: IdSchema,
    expressionId: IdSchema,
  })
  .strict();

/** Adaptive Parts layers may reference a Character without an Expression. */
export const CharacterLayerSourceV15Schema = z
  .object({
    kind: z.literal('character'),
    characterId: IdSchema,
    expressionId: IdSchema.optional(),
  })
  .strict();

/** Source variants accepted by persisted schemas through v14. */
export const LayerSourceV14Schema = z.discriminatedUnion('kind', [
  AssetLayerSourceV22Schema,
  CharacterLayerSourceSchema,
]);

export const AnimationLayerSourceV15Schema = z
  .object({
    kind: z.literal('animation'),
    animationId: IdSchema,
  })
  .strict();

const AnimationLayerSourceV22Schema = z
  .object({
    kind: z.literal('animation'),
    animationId: IdSchema,
    flaOccurrence: z
      .object({
        occurrenceId: z.string().regex(/^occ-[a-f0-9]{24,64}$/u),
        sourceAddress: z.string().trim().min(1).max(1_000),
        adapterIdentity: z.string().trim().min(1).max(500),
        drawOrder: z.number().int().nonnegative().max(100_000),
      })
      .strict()
      .optional(),
  })
  .strict();

/** Strict animation-era v15 source contract from the PR branch. */
export const LayerSourceV15AnimationSchema = z.discriminatedUnion('kind', [
  AssetLayerSourceV22Schema,
  CharacterLayerSourceSchema,
  AnimationLayerSourceV15Schema,
]);

/** Layer source variants persisted in v22. */
const LayerSourceV22Schema = z.discriminatedUnion('kind', [
  AssetLayerSourceV22Schema,
  CharacterLayerSourceV15Schema,
  AnimationLayerSourceV22Schema,
]);

const AnimationPlaybackV22Schema = z
  .object({
    mode: z.enum(['once', 'loop', 'single-frame']),
    endBehavior: z.enum(['hold', 'hide']),
  })
  .strict();

const LayerV3Shape = {
  id: IdSchema,
  name: NameSchema,
  source: LayerSourceV14Schema,
  /** x/y are always the visual center of the layer on the 1920×1080 canvas. */
  anchor: z.literal(LAYER_ANCHOR),
  x: FiniteNumberSchema,
  y: FiniteNumberSchema,
  scaleX: FiniteNumberSchema.positive().default(1),
  scaleY: FiniteNumberSchema.positive().default(1),
  rotationDeg: FiniteNumberSchema.default(0),
  opacity: FiniteNumberSchema.min(0).max(1).default(1),
  visible: z.boolean().default(true),
  zIndex: z.number().int().nonnegative(),
};

const LayerV15AnimationShape = {
  ...LayerV3Shape,
  source: LayerSourceV15AnimationSchema,
  locked: z.boolean(),
  flipX: z.boolean(),
  /** Shot-local timeline start; only present on animation instances. */
  startTimeMs: FiniteNumberSchema.nonnegative().optional(),
};

function validateAnimationLayerFields(
  layer: {
    source: LayerSource;
    startTimeMs?: number;
    animationFirstFrame?: number;
    animationPlayback?: z.infer<typeof AnimationPlaybackV22Schema>;
  },
  context: z.RefinementCtx,
  requiresPlayback: boolean,
): void {
  if (layer.source.kind === 'animation') {
    if (layer.startTimeMs === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['startTimeMs'],
        message: 'Animation layers require a persisted start time.',
      });
    }
    if (requiresPlayback && layer.animationPlayback === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['animationPlayback'],
        message: 'Animation layers require persisted playback settings.',
      });
    }
    if (layer.animationFirstFrame !== undefined &&
        (!Number.isSafeInteger(layer.animationFirstFrame) || layer.animationFirstFrame < 0)) {
      context.addIssue({
        code: 'custom',
        path: ['animationFirstFrame'],
        message: 'Animation first frame must be a nonnegative integer.',
      });
    }
    return;
  }

  if (layer.source.kind === 'video') {
    if (layer.animationPlayback !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['animationPlayback'],
        message: 'Only animation layers may have playback settings.',
      });
    }
    if (layer.animationFirstFrame !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['animationFirstFrame'],
        message: 'Only animation layers may have an animation first frame.',
      });
    }
    return;
  }

  if (layer.startTimeMs !== undefined) {
    context.addIssue({
      code: 'custom',
      path: ['startTimeMs'],
      message: 'Only animation layers may have a start time.',
    });
  }
  if (layer.animationPlayback !== undefined) {
    context.addIssue({
      code: 'custom',
      path: ['animationPlayback'],
      message: 'Only animation layers may have playback settings.',
    });
  }
  if (layer.animationFirstFrame !== undefined) {
    context.addIssue({
      code: 'custom',
      path: ['animationFirstFrame'],
      message: 'Only animation layers may have an animation first frame.',
    });
  }
}

export const AssetLayerSourceSchema = AssetLayerSourceV22Schema;
export const AnimationLayerSourceSchema = AnimationLayerSourceV22Schema.extend({
  flaOccurrence: AnimationLayerSourceV22Schema.shape.flaOccurrence.unwrap().extend({
    instanceColor: FlaInstanceColorSchema.optional(),
  }).optional(),
});
export const VideoLayerSourceSchema = z
  .object({
    kind: z.literal('video'),
    assetId: IdSchema,
    playbackMode: z.enum(['play-once', 'loop', 'single-frame']).optional(),
    trimStartMs: FiniteNumberSchema.nonnegative().optional(),
    trimEndMs: FiniteNumberSchema.positive().optional(),
    heldFrameIndex: FiniteNumberSchema.int().nonnegative().optional(),
    sourceFps: FiniteNumberSchema.positive().max(1_000).optional(),
    audioAssetId: IdSchema.optional(),
  })
  .strict();
const LayerSourceV43Schema = z.discriminatedUnion('kind', [
  AssetLayerSourceSchema,
  CharacterLayerSourceV15Schema,
  AnimationLayerSourceSchema,
  VideoLayerSourceSchema,
]);
export const LayerSourceSchema = z.discriminatedUnion('kind', [
  ...LayerSourceV43Schema.options,
  z.object({ kind: z.literal('control') }).strict(),
]);
export const AnimationPlaybackSchema = AnimationPlaybackV22Schema;

/** Frozen v20 Layer reader, before Animation Core. */
export const LayerV20Schema = z
  .object({
    ...LayerV15AnimationShape,
    source: LayerSourceV22Schema,
    /** Authored first frame offset for Graphic or raster animation instances. */
    animationFirstFrame: FiniteNumberSchema.int().nonnegative().optional(),
    animationPlayback: AnimationPlaybackSchema.optional(),
    /** Sparse transforms authored on this Layer instance, never on its Definition. */
    flaGraphicInstanceTransformOverrides:
      FlaGraphicInstanceTransformOverridesSchema.optional(),
  })
  .strict()
  .superRefine((layer, context) => {
    validateAnimationLayerFields(layer, context, true);
  });

function validateClipOwnership(
  layer: {
    id: string;
    source: { kind: string; animationId?: string };
    animationClip?: AnimationClip;
  },
  context: z.RefinementCtx,
): void {
  const clip = layer.animationClip;
  if (!clip) return;
  if (clip.version === 1 || clip.version === 3) {
    if (layer.source.kind !== 'character') {
      context.addIssue({ code: 'custom', path: ['animationClip'], message: 'Only Character layers may contain a Character animation clip.' });
    }
  } else {
    if (layer.source.kind !== 'animation') {
      context.addIssue({ code: 'custom', path: ['animationClip'], message: 'Layer animation clips require an animation Layer.' });
    }
    if (clip.targetBases.length !== 1) {
      context.addIssue({ code: 'custom', path: ['animationClip', 'targetBases'], message: 'Layer animation clip requires exactly one Layer target basis.' });
    }
    if (layer.source.kind === 'animation') {
      const animationId = layer.source.animationId;
      clip.targetBases.forEach((basis, index) => {
        if (basis.animationId !== animationId) {
          context.addIssue({ code: 'custom', path: ['animationClip', 'targetBases', index, 'animationId'], message: 'Layer animation basis must match its owning Layer animation Definition.' });
        }
      });
    }
  }
  for (const collection of ['targetBases', 'tracks'] as const) {
    clip[collection].forEach((entry, index) => {
      if (entry.target.layerId !== layer.id) {
        context.addIssue({ code: 'custom', path: ['animationClip', collection, index, 'target', 'layerId'], message: 'Animation target must belong to its owning Layer.' });
      }
    });
  }
}

const LayerV42Shape = {
    ...LayerV15AnimationShape,
    source: LayerSourceV43Schema,
    /** Authored first frame offset for Graphic or raster animation instances. */
    animationFirstFrame: FiniteNumberSchema.int().nonnegative().optional(),
    animationPlayback: AnimationPlaybackSchema.optional(),
    /** Sparse transforms authored on this Layer instance, never on its Definition. */
    flaGraphicInstanceTransformOverrides:
      FlaGraphicInstanceTransformOverridesSchema.optional(),
    flaGraphicInstanceShapeOverrides: FlaGraphicShapeOverridesSchema.optional(),
    flaGraphicInstanceTextOverrides: FlaGraphicInstanceTextOverridesSchema.optional(),
    animationSourceRange: AnimationSourceRangeSchema.optional(),
    animationClip: AnimationClipSchema.optional(),
};

function validateModernLayer(layer: Omit<z.output<z.ZodObject<typeof LayerV42Shape>>, 'source'> & { source: LayerSource }, context: z.RefinementCtx) {
    validateAnimationLayerFields(layer, context, true);
    validateClipOwnership(layer, context);
    if (layer.animationSourceRange && layer.source.kind !== 'animation') {
      context.addIssue({
        code: 'custom',
        path: ['animationSourceRange'],
        message: 'Animation source ranges require an animation layer.',
      });
    }
  }

export const LayerSpaceMatrixSchema = z.object({
  a: FiniteNumberSchema, b: FiniteNumberSchema, c: FiniteNumberSchema,
  d: FiniteNumberSchema, tx: FiniteNumberSchema, ty: FiniteNumberSchema,
}).strict();

const LayerV43Shape = {
  ...LayerV42Shape,
  parentLayerId: IdSchema.optional(),
  /** Maps authored local animation into the current parent's space (or world when detached). */
  parentSpaceOffset: LayerSpaceMatrixSchema.optional(),
  /** Local root motion for layers without a Graphic Layer Clip. */
  layerMotionTracks: z.array(LayerAnimationTrackSchema).optional(),
};

function validateLayerRootTracks(
  layer: {
    id: string;
    layerMotionTracks?: readonly z.output<typeof LayerAnimationTrackSchema>[];
    animationClip?: AnimationClip;
  },
  context: z.RefinementCtx,
) {
  const properties = new Set<string>();
  layer.layerMotionTracks?.forEach((track, index) => {
    if (track.target.layerId !== layer.id || properties.has(track.property) || layer.animationClip?.version === 2) {
      context.addIssue({
        code: 'custom', path: ['layerMotionTracks', index],
        message: 'Root motion requires a unique track on its owning layer and cannot duplicate a Layer Clip.',
      });
    }
    properties.add(track.property);
  });
}

export const LayerV43Schema = z.strictObject(LayerV43Shape).superRefine(validateModernLayer).superRefine(validateLayerRootTracks);

const LayerAttachmentPathSchema = z.array(z.string().min(1)).min(1).max(128);

/** Frozen v44 attachment target reader (Graphic attachments stored only `nodePath`). */
export const LayerAttachmentTargetV44Schema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('character-part'), partId: z.string().min(1) }),
  z.strictObject({ kind: z.literal('graphic-node'), nodePath: LayerAttachmentPathSchema }),
]);

const LayerParentAttachmentV44Schema = z.strictObject({
  target: LayerAttachmentTargetV44Schema,
  ownerLocalFallback: LayerSpaceMatrixSchema,
});

export const LayerDepthSchema = FiniteNumberSchema.min(LAYER_DEPTH_MIN).max(LAYER_DEPTH_MAX);

const LayerV44Shape = {
  ...LayerV43Shape,
  source: LayerSourceSchema,
  /** Absent values inherit the parent's effective depth and camera space. */
  depth: LayerDepthSchema.optional(),
  depthKeys: z.array(AnimationKeySchema.extend({ value: LayerDepthSchema })).nonempty().max(4096).optional(),
  cameraSpace: z.enum(['world', 'screen']).optional(),
  parentAttachment: LayerParentAttachmentV44Schema.optional(),
};

const GraphicNodeAttachmentTargetSchema = z
  .strictObject({
    kind: z.literal('graphic-node'),
    /** Stable cross-frame identity chain (nested symbol occurrences + target identity). */
    identityPath: LayerAttachmentPathSchema.optional(),
    /** Legacy v44 nodePath retained only when migration cannot prove a stable identity. */
    nodePath: LayerAttachmentPathSchema.optional(),
  })
  .refine(
    (target) => Boolean(target.identityPath?.length || target.nodePath?.length),
    'Graphic attachment target requires a stable identity path or legacy node path.',
  );

export const LayerAttachmentTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('character-part'), partId: z.string().min(1) }),
  GraphicNodeAttachmentTargetSchema,
]);

export const LayerParentAttachmentSchema = z.strictObject({
  target: LayerAttachmentTargetSchema,
  ownerLocalFallback: LayerSpaceMatrixSchema,
});

export type LayerSpaceMatrix = z.infer<typeof LayerSpaceMatrixSchema>;
export type LayerAttachmentTarget = z.infer<typeof LayerAttachmentTargetSchema>;
export type LayerParentAttachment = z.infer<typeof LayerParentAttachmentSchema>;

const LayerV45Shape = {
  ...LayerV44Shape,
  parentAttachment: LayerParentAttachmentSchema.optional(),
};

export const LayerParentKeyDepthModeSchema = z.enum(['inherit', 'preserve']);

export const LayerParentKeySchema = z.strictObject({
  timeMs: AnimationKeySchema.shape.timeMs,
  parentLayerId: IdSchema.nullable(),
  parentAttachment: LayerParentAttachmentSchema.optional(),
  parentSpaceOffset: LayerSpaceMatrixSchema.optional(),
  depthMode: LayerParentKeyDepthModeSchema.optional(),
  depth: LayerDepthSchema.optional(),
  cameraSpace: z.enum(['world', 'screen']).optional(),
});

export const LayerAnimationTimeLinkSchema = z.strictObject({
  kind: z.literal('character-action'),
  sourceLayerId: IdSchema,
  eventId: IdSchema,
  offsetMs: FiniteNumberSchema.int().optional(),
});

export type LayerParentKeyDepthMode = z.infer<typeof LayerParentKeyDepthModeSchema>;
export type LayerParentKey = z.infer<typeof LayerParentKeySchema>;
export type LayerAnimationTimeLink = z.infer<typeof LayerAnimationTimeLinkSchema>;

export const LayerV46Schema = z.strictObject({
  ...LayerV45Shape,
  parentKeys: z.array(LayerParentKeySchema).optional(),
  animationTimeLink: LayerAnimationTimeLinkSchema.optional(),
}).superRefine(validateModernLayer).superRefine(validateLayerRootTracks).superRefine((layer, context) => {
  if (layer.animationTimeLink && layer.source.kind !== 'animation') {
    context.addIssue({
      code: 'custom',
      path: ['animationTimeLink'],
      message: 'Animation time links require an animation layer.',
    });
  }
});

export const CHARACTER_END_EFFECTOR_LOCK_SPACES = ['character', 'stage'] as const;
export type CharacterEndEffectorLockSpace = (typeof CHARACTER_END_EFFECTOR_LOCK_SPACES)[number];

const CharacterEndEffectorLockTargetSchema = z
  .strictObject({
    x: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
    y: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
  });

const CharacterEndEffectorLockActiveRangeSchema = z
  .strictObject({
    /** Inclusive Shot-time start in milliseconds. */
    startMs: MillisecondsSchema,
    /** Exclusive Shot-time end in milliseconds. */
    endMs: MillisecondsSchema,
  })
  .refine(({ startMs, endMs }) => endMs > startMs, 'End time must be after the start time.');

/**
 * Author-selectable world/character end-effector lock (#1456). It lives on the
 * Layer (a Shot instance of a Character), never on the shared Character
 * definition: a drag target belongs to one instance at one time range.
 *
 * `boneId` is the leaf Bone whose Character-space pivot is the locked end
 * effector. The solver rotates the leaf's nearest 2–3 ancestor Bones; the root
 * Bone is never solved, so a lock never moves the whole body in v1.
 */
export const CharacterEndEffectorLockSchema = z
  .strictObject({
    id: IdSchema,
    boneId: IdSchema,
    space: z.enum(CHARACTER_END_EFFECTOR_LOCK_SPACES),
    target: CharacterEndEffectorLockTargetSchema,
    /** Optional held foot direction; degrees counter-clockwise from +X in the lock's own space. */
    footRotationDeg: FiniteNumberSchema.min(-360).max(360).optional(),
    /** Solver authority in (0, 1]; missing means a full lock (1). */
    weight: FiniteNumberSchema.gt(0).max(1).optional(),
    /** Half-open Shot-time range where the solver applies; missing means the whole Shot. */
    activeRange: CharacterEndEffectorLockActiveRangeSchema.optional(),
  });

export const CharacterEndEffectorLocksSchema = z
  .array(CharacterEndEffectorLockSchema)
  .max(16)
  .refine(
    (locks) =>
      new Set(locks.map(({ id }) => id)).size === locks.length &&
      new Set(locks.map(({ boneId }) => boneId)).size === locks.length,
    'End-effector lock ids and Bones must be unique.',
  );

export type CharacterEndEffectorLock = z.infer<typeof CharacterEndEffectorLockSchema>;

export const LayerSchema = LayerV46Schema.safeExtend({
  visualEffects: LayerVisualEffectsSchema.optional(),
  /**
   * Author-level coverage mask targets (#1454). Present (possibly empty) means
   * this Layer is a mask layer: it clips the listed layers and is never drawn as
   * ordinary output content. Additive optional field; no schema version bump.
   */
  maskTargets: LayerCoverageMaskTargetsSchema.optional(),
  /** Per-instance end-effector locks (#1456). Optional so old projects stay byte-identical. */
  endEffectorLocks: CharacterEndEffectorLocksSchema.optional(),
  /**
   * Optional bitmap pin-warp mesh (#1460, R-D / R06 prototype). Additive
   * per-Layer authoring data in layer-local image pixels; schema v47 stays
   * unchanged and no migration is required. A Layer without this field renders
   * exactly as before.
   */
  pinWarp: PinWarpSchema.optional(),
}).superRefine((layer, context) => {
  if (layer.maskTargets?.includes(layer.id)) {
    context.addIssue({
      code: 'custom',
      path: ['maskTargets'],
      message: '图层不能遮罩自身。',
    });
  }
});

export type LayerSource = z.infer<typeof LayerSourceSchema>;
export type AnimationPlayback = z.infer<typeof AnimationPlaybackSchema>;
export type Layer = z.infer<typeof LayerSchema>;
