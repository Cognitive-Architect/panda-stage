import { ComicGazeOwnershipSchema } from './comicPerfCue';
import { CrowdPilotSchema } from './crowdReaction';
import { SeatSupportInputSchema } from './seatSupport';
import { ArtworkRegistrationSchema } from './artworkRegistration';
import { DoorGripReceiptSchema } from './doorGrip';
import { LocalPropProvenanceSchema } from './localProp';
import { LayerContactMarksSchema } from './layerContactMark';
import { CompositionCropSchema } from './compositionCrop';
import { LayerProceduralControllersSchema } from './layerProceduralMotion';
import { LayerAdjustmentSchema } from './layerAdjustment';
import { LayerEffectStackSchema } from './layerEffectStack';
import { ParticleEmitterSchema, isGeometricParticleAppearance } from './particleEmitter';
import { CompositionPlaybackSchema } from './compositionPlayback';
import { CompositionParameterOverridesSchema } from './compositionParameters';
import { OrdinaryPopShakeRecordSchema } from './ordinaryLayerPerformance';
import { CreativeActionBindingSchema } from './creativeActionBinding';
import { CharacterBonePoseValuesSchema } from './characterBonePose';
import { z } from 'zod';
import { GeneratedPropCatchTimingSchema, PropHandoffTimingSchema } from './propHandoff';
import { LayerVisualEffectsSchema } from './layerVisualEffects';
import { LayerCoverageMaskTargetsSchema } from './layerCoverageMask';
import { FlaInstanceColorSchema } from '../../shared/fla-instance-color';
import { AnimationSourceRangeSchema } from './animationSourceRange';
import { AnimationTrackSchema, ShotMotionSchema, type ShotMotion } from './animationCore';
import { LAYER_ANCHOR } from '../constants';
import { LAYER_DEPTH_MAX, LAYER_DEPTH_MIN } from '../constants';
import { AnimationKeySchema } from './animationKeys';
import { PinWarpSchema } from './pinWarp';
import { FiniteNumberSchema, IdSchema, MillisecondsSchema, NameSchema } from './common';
import { GraphicPaletteRecipeSchema } from '../graphic-palette';
import { FlaGraphicInstanceShapeOverridesSchema } from '../fla-shape-vector';
import { FlaGraphicInstanceTextOverridesSchema } from './flaGraphicInstanceText';
import { FlaGraphicInstanceTransformOverridesSchema, missingOverrides } from './flaGraphicInstanceOverrides';
import { CharacterPartInstanceVisualSchema, CharacterPartImageMappingSchema, SingleImageFramingSchema, RiglessCharacterAppearanceSchema, BorrowedRigSchema } from './character';
import { CHARACTER_PART_MIN_SCALE, CHARACTER_PART_MAX_SCALE } from '../constants';
import { CharacterActionEventSchema, CharacterPartAttachmentEventSchema } from './character-performance-event';
import {
  LayerControllerTrackSchema,
  LayerControllerUnboundRangeSchema,
  LayerControllerValueSchema,
} from './characterController';
import { CharacterSkinEventSchema } from './characterSkin';
export { CharacterPartInstanceVisualSchema };
export type { CharacterPartInstanceVisual } from './character';

export const AssetLayerSourceSchema = z
  .object({
    kind: z.literal('asset'),
    assetId: IdSchema,
    artworkRegistration: ArtworkRegistrationSchema.optional(),
    /** Exact source of a reserved snapshot placement, independent of pixel-asset deduplication. */
    flaSnapshotPlacement: z.strictObject({ sourceSha256: z.hash('sha256'), renderTargetId: z.string().min(1).max(128),
      selectedFrameIndex: z.int().nonnegative(), previewSha256: z.hash('sha256') }).optional(),
  })
  .strict();

/** Adaptive Parts layers may reference a Character without an Expression. */
const CharacterLayerSourceWithOptionalExpressionSchema = z
  .object({
    kind: z.literal('character'),
    characterId: IdSchema,
    expressionId: IdSchema.optional(),
  })
  .strict();

export const AnimationLayerSourceSchema = z
  .object({
    kind: z.literal('animation'),
    animationId: IdSchema,
    flaOccurrence: z
      .object({
        occurrenceId: z.string().regex(/^occ-[a-f0-9]{24,64}$/u),
        sourceAddress: z.string().trim().min(1).max(1_000),
        adapterIdentity: z.string().trim().min(1).max(500),
        drawOrder: z.number().int().nonnegative().max(100_000),
        instanceColor: FlaInstanceColorSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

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

export const LayerSourceSchema = z.discriminatedUnion('kind', [
  AssetLayerSourceSchema,
  CharacterLayerSourceWithOptionalExpressionSchema,
  AnimationLayerSourceSchema,
  VideoLayerSourceSchema,
  z.strictObject({ kind: z.literal('composition'), compositionId: IdSchema }),
  z.strictObject({ kind: z.literal('particle') }),
  z.object({ kind: z.literal('control') }).strict(),
]);

export const AnimationPlaybackSchema = z
  .object({
    mode: z.enum(['once', 'loop', 'single-frame']),
    /** Total plays on a bounded loop. A loop without a count repeats indefinitely. */
    playCount: z.int().min(2).optional(),
    endBehavior: z.enum(['hold', 'hide']),
  })
  .strict();

function validateAnimationLayerFields(
  layer: {
    source: LayerSource;
    startTimeMs?: number;
    animationFirstFrame?: number;
    animationPlayback?: z.infer<typeof AnimationPlaybackSchema>;
  },
  context: z.RefinementCtx,
): void {
  if (layer.source.kind === 'animation') {
    if (layer.startTimeMs === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['startTimeMs'],
        message: 'Animation layers require a persisted start time.',
      });
    }
    if (layer.animationPlayback === undefined) {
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

function validateShotMotionOwnership(
  layer: { id: string; source: { kind: string; animationId?: string }; shotMotion?: ShotMotion },
  context: z.RefinementCtx,
): void {
  const motion = layer.shotMotion;
  if (!motion) return;
  if (motion.graphicBasis && (layer.source.kind !== 'animation' ||
      motion.graphicBasis.animationId !== layer.source.animationId)) {
    context.addIssue({
      code: 'custom', path: ['shotMotion', 'graphicBasis'],
      message: 'Graphic motion basis must match its owning Layer animation Definition.',
    });
  }
  if ((motion.adaptiveBasis || motion.nodeBases) && layer.source.kind !== 'character') {
    context.addIssue({ code: 'custom', path: ['shotMotion'], message: 'Only Character layers may contain frozen Character motion.' });
  }
  const checkOwner = (entry: { target: { layerId: string } }, path: (string | number)[]) => {
    if (entry.target.layerId !== layer.id) {
      context.addIssue({
        code: 'custom', path: ['shotMotion', ...path, 'target', 'layerId'],
        message: 'Animation target must belong to its owning Layer.',
      });
    }
  };
  if (motion.graphicBasis) checkOwner(motion.graphicBasis, ['graphicBasis']);
  motion.adaptiveBasis?.parts.forEach((basis, index) => checkOwner(basis, ['adaptiveBasis', 'parts', index]));
  motion.nodeBases?.forEach((basis, index) => checkOwner(basis, ['nodeBases', index]));
  motion.tracks.forEach((track, index) => checkOwner(track, ['tracks', index]));
}

export const LayerSpaceMatrixSchema = z.object({
  a: FiniteNumberSchema, b: FiniteNumberSchema, c: FiniteNumberSchema,
  d: FiniteNumberSchema, tx: FiniteNumberSchema, ty: FiniteNumberSchema,
}).strict();

const LayerAttachmentPathSchema = z.array(z.string().min(1)).min(1).max(128);

export const LayerDepthSchema = FiniteNumberSchema.min(LAYER_DEPTH_MIN).max(LAYER_DEPTH_MAX);

const GraphicNodeAttachmentTargetSchema = z
  .strictObject({
    kind: z.literal('graphic-node'),
    /** Stable cross-frame identity chain (nested symbol occurrences + target identity). */
    identityPath: LayerAttachmentPathSchema.optional(),
    /** Legacy nodePath retained when a Graphic target cannot prove a stable identity. */
    nodePath: LayerAttachmentPathSchema.optional(),
  })
  .refine(
    (target) => Boolean(target.identityPath?.length || target.nodePath?.length),
    'Graphic attachment target requires a stable identity path or legacy node path.',
  );

export const LeafLayerAttachmentTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('character-part'), partId: z.string().min(1) }),
  GraphicNodeAttachmentTargetSchema,
]);

export const LayerAttachmentTargetSchema = z.discriminatedUnion('kind', [
  ...LeafLayerAttachmentTargetSchema.options,
  z.strictObject({ kind: z.literal('composition-child'), layerId: IdSchema,
    inner: LeafLayerAttachmentTargetSchema.optional(),
    innerFallback: LayerSpaceMatrixSchema.optional(),
  }),
]);

export const LayerParentAttachmentSchema = z.strictObject({
  target: LayerAttachmentTargetSchema,
  ownerLocalFallback: LayerSpaceMatrixSchema,
});

export type LayerSpaceMatrix = z.infer<typeof LayerSpaceMatrixSchema>;
export type LayerAttachmentTarget = z.infer<typeof LayerAttachmentTargetSchema>;
export type LayerParentAttachment = z.infer<typeof LayerParentAttachmentSchema>;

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
    /** Optional editable Shot-time contact trajectory in the lock's own space. */
    targetSamples: z.array(z.strictObject({
      timeMs: MillisecondsSchema, point: CharacterEndEffectorLockTargetSchema,
    })).min(2).max(145).refine(samples => samples.every((sample, i) => !i || sample.timeMs > samples[i - 1]!.timeMs)).optional(),
    /** Optional held foot direction; degrees counter-clockwise from +X in the lock's own space. */
    footRotationDeg: FiniteNumberSchema.min(-360).max(360).optional(),
    /** Solver authority in (0, 1]; missing means a full lock (1). */
    weight: FiniteNumberSchema.gt(0).max(1).optional(),
    /** Half-open Shot-time range where the solver applies; missing means the whole Shot. */
    activeRange: CharacterEndEffectorLockActiveRangeSchema.optional(),
  });

export function endEffectorLockRangesOverlap(
  a: Pick<CharacterEndEffectorLock, 'activeRange'>,
  b: Pick<CharacterEndEffectorLock, 'activeRange'>,
): boolean {
  const aStart = a.activeRange?.startMs ?? -Infinity;
  const aEnd = a.activeRange?.endMs ?? Infinity;
  const bStart = b.activeRange?.startMs ?? -Infinity;
  const bEnd = b.activeRange?.endMs ?? Infinity;
  return aStart < bEnd && bStart < aEnd;
}

export const CharacterEndEffectorLocksSchema = z
  .array(CharacterEndEffectorLockSchema)
  .max(16)
  .refine(
    (locks) => {
      if (new Set(locks.map(({ id }) => id)).size !== locks.length) return false;
      for (let i = 0; i < locks.length; i++) {
        for (let j = i + 1; j < locks.length; j++) {
          if (locks[i]!.boneId === locks[j]!.boneId && endEffectorLockRangesOverlap(locks[i]!, locks[j]!)) {
            return false;
          }
        }
      }
      return true;
    },
    'End-effector lock ids must be unique and intervals on the same Bone must not overlap.',
  );

export type CharacterEndEffectorLock = z.infer<typeof CharacterEndEffectorLockSchema>;

const HandoffLinkSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('editorial'), sequenceId: IdSchema, leftOccurrenceId: IdSchema,
    rightOccurrenceId: IdSchema, rightShotId: IdSchema, rightPropId: IdSchema, frame: z.int().nonnegative(),
    cutSequenceTime: MillisecondsSchema, actorPairs: z.array(z.strictObject({ left: IdSchema, right: IdSchema })).length(2) }),
  z.strictObject({ kind: z.literal('adjacent'), rightShotId: IdSchema, rightPropId: IdSchema, frame: z.int().nonnegative(),
    carriedPosition: z.strictObject({ before: z.strictObject({ x: FiniteNumberSchema, y: FiniteNumberSchema }),
      after: z.strictObject({ x: FiniteNumberSchema, y: FiniteNumberSchema }) }).optional() }),
]);
export type HandoffLink = z.infer<typeof HandoffLinkSchema>;

const ContactPassSchema = z.strictObject({
  kind: z.enum(['seat', 'handoff', 'catch']), shotId: IdSchema, layerId: IdSchema, startMs: MillisecondsSchema, endMs: MillisecondsSchema,
  parents: z.array(z.strictObject({ timeMs: MillisecondsSchema, before: LayerParentKeySchema.optional(),
    after: LayerParentKeySchema.optional() })).max(256),
  positions: z.array(z.strictObject({ property: z.enum(['transform.offsetX', 'transform.offsetY']),
    keys: z.array(z.strictObject({ timeMs: MillisecondsSchema, before: AnimationKeySchema.optional(),
      after: AnimationKeySchema.optional() })).max(320) })).max(2),
  locks: z.array(z.strictObject({ layerId: IdSchema, value: CharacterEndEffectorLockSchema })).max(16),
  lean: z.strictObject({ layerId: IdSchema, createdMotion: z.boolean(),
    tracks: z.array(AnimationTrackSchema).min(1).max(3) }).optional(),
  createdMotion: z.boolean(), seatTiming: SeatSupportInputSchema.omit({ shotId: true, layerId: true }).optional(), handoffLink: HandoffLinkSchema.optional(), handoffTiming: PropHandoffTimingSchema.optional(), catchTiming: GeneratedPropCatchTimingSchema.optional(),
  handoffSource: z.strictObject({ shotId: IdSchema, propId: IdSchema }).optional(),
});
export type ContactPass = z.infer<typeof ContactPassSchema>;

export const CharacterPartInstanceAdjustmentSchema = z.strictObject({
  offsetX: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
  offsetY: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
  rotationDeg: FiniteNumberSchema.min(-180).max(180),
  scaleX: FiniteNumberSchema.min(CHARACTER_PART_MIN_SCALE).max(CHARACTER_PART_MAX_SCALE),
  scaleY: FiniteNumberSchema.min(CHARACTER_PART_MIN_SCALE).max(CHARACTER_PART_MAX_SCALE),
});
export type CharacterPartInstanceAdjustment = z.infer<typeof CharacterPartInstanceAdjustmentSchema>;

export const CharacterPartInstanceOverrideSchema = z.strictObject({
  visual: CharacterPartInstanceVisualSchema.optional(),
  adjustment: CharacterPartInstanceAdjustmentSchema.optional(),
  opacity: FiniteNumberSchema.min(0).max(1).optional(),
  visible: z.boolean().optional(),
}).refine(({ visual, adjustment, opacity, visible }) => !!visual || !!adjustment || opacity !== undefined || visible !== undefined, 'Empty Character Part override.');
export type CharacterPartInstanceOverride = z.infer<typeof CharacterPartInstanceOverrideSchema>;

/** Appearance only: the Layer still targets its existing logical Character. */
const AppearancePartImagesSchema = z.record(IdSchema, z.strictObject({
  kind: z.literal('image'), assetId: IdSchema, imageMapping: CharacterPartImageMappingSchema,
}));
const LayerCharacterAppearanceSchema = z.strictObject({
  /** Q70/Q77: Selected named skin ID on this instance (null = explicitly use base character art, ignoring defaultSkinId). */
  skinId: IdSchema.nullable().optional(),
  whole: z.strictObject({ assetId: IdSchema, framing: SingleImageFramingSchema }).optional(),
  partImages: AppearancePartImagesSchema.optional(),
  expressionImages: z.record(IdSchema, IdSchema).optional(),
  poseImages: z.record(IdSchema, IdSchema).optional(),
  mouthOpenAssetId: IdSchema.optional(),
  /** false explicitly returns this occurrence to its rig while the shared role is rigless. */
  rigless: z.union([RiglessCharacterAppearanceSchema, z.literal(false)]).optional(),
  rig: z.union([BorrowedRigSchema, z.literal(false)]).optional(),
});

export type LayerCharacterAppearance = z.infer<typeof LayerCharacterAppearanceSchema>;

const ParkedExpressionEventSchema = z.strictObject({
  id: IdSchema,
  type: z.literal('expression'),
  layerId: IdSchema,
  startMs: MillisecondsSchema,
  endMs: MillisecondsSchema,
  expressionId: IdSchema,
  localControllerBakeId: IdSchema.optional(),
});

const ParkedRigPerformanceSchema = z.strictObject({
  motion: ShotMotionSchema.optional(),
  overrides: z.record(IdSchema, CharacterPartInstanceOverrideSchema).optional(),
  appearancePartImages: AppearancePartImagesSchema.optional(),
  bonePose: z.record(IdSchema, CharacterBonePoseValuesSchema).optional(),
  locks: CharacterEndEffectorLocksSchema.optional(),
  events: z.array(z.union([CharacterActionEventSchema, CharacterPartAttachmentEventSchema])),
  /** Basis identity by meaningful target, not by a display label. */
  partSemantics: z.record(IdSchema, z.string()),
  partRest: z.record(IdSchema, z.string()),
  registeredPartImages: z.record(IdSchema, IdSchema).optional(),
  boneRest: z.record(IdSchema, z.string()),
  boneParts: z.record(IdSchema, IdSchema),
  boneParents: z.record(IdSchema, IdSchema.nullable()),
  /** R007 (Q74/Q75): Lossless parking of incompatible controllers, expressions, and skins. */
  sourceCharacterId: IdSchema.optional(),
  controllerValues: z.record(IdSchema, LayerControllerValueSchema).optional(),
  controllerTracks: z.array(LayerControllerTrackSchema).optional(),
  controllerUnboundRanges: z.array(LayerControllerUnboundRangeSchema).optional(),
  expressionEvents: z.array(ParkedExpressionEventSchema).optional(),
  skinEvents: z.array(CharacterSkinEventSchema).optional(),
  skinId: IdSchema.optional(),
});
export type ParkedRigPerformance = z.infer<typeof ParkedRigPerformanceSchema>;

export const LayerSchema = z
  .strictObject({
    id: IdSchema,
    name: NameSchema,
    source: LayerSourceSchema,
    compositionOverrides: CompositionParameterOverridesSchema.optional(),
    compositionTiming: CompositionPlaybackSchema.optional(),
    compositionCrop: CompositionCropSchema.optional(),
    compositionVolume: z.number().finite().min(0).max(2).optional(),
    /** Explicit unfinished visual, independent of file availability. */
    localProp: LocalPropProvenanceSchema.optional(),
    visualPlaceholder: z.literal(true).optional(),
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
    locked: z.boolean(),
    flipX: z.boolean(),
    /** Shot-local timeline start; only present on animation instances. */
    startTimeMs: FiniteNumberSchema.nonnegative().optional(),
    /** Authored first frame offset for Graphic or raster animation instances. */
    animationFirstFrame: FiniteNumberSchema.int().nonnegative().optional(),
    animationPlayback: AnimationPlaybackSchema.optional(),
    /** Sparse transforms authored on this Layer instance, never on its Definition. */
    missingOverrideFiles: missingOverrides('flaGraphicInstanceTransformOverrides', 'flaGraphicInstanceShapeOverrides', 'flaGraphicInstanceTextOverrides'),
    flaGraphicInstanceTransformOverrides:
      FlaGraphicInstanceTransformOverridesSchema.optional(),
    flaGraphicInstanceShapeOverrides: FlaGraphicInstanceShapeOverridesSchema.optional(),
    // Reusable instructions only. Playback reads the authored drawings, never reapplies a recipe.
    flaGraphicPaletteSteps: z.array(GraphicPaletteRecipeSchema).optional(),
    flaGraphicHiddenLayers: z.array(z.string()).optional(),
    flaGraphicInstanceTextOverrides: FlaGraphicInstanceTextOverridesSchema.optional(),
    animationSourceRange: AnimationSourceRangeSchema.optional(),
    shotMotion: ShotMotionSchema.optional(),
    comicGazeOwnership: ComicGazeOwnershipSchema.optional(),
    creativeActionBindings: z.array(CreativeActionBindingSchema).optional(),
    ordinaryPopShakes: z.array(OrdinaryPopShakeRecordSchema).refine(rows => new Set(rows.map(row => row.id)).size === rows.length).optional(),
    /** Sparse per-instance authoring data; stable Part ID keys, independent of frozen animation bases. */
    characterAppearance: LayerCharacterAppearanceSchema.optional(),
    crowdPilot: CrowdPilotSchema.optional(),
    parkedRigPerformance: ParkedRigPerformanceSchema.optional(),
    parkedRigBacklog: z.array(ParkedRigPerformanceSchema).optional(),
    parkedRigParents: z.array(z.strictObject({
      parentId: IdSchema, timeMs: MillisecondsSchema.optional(),
      targetSemantic: z.string().optional(), targetRest: z.string().optional(),
      attachment: LayerParentAttachmentSchema, originalOffset: LayerSpaceMatrixSchema.optional(),
      fallbackOffset: LayerSpaceMatrixSchema,
    })).optional(),
    parkedRigActionLink: LayerAnimationTimeLinkSchema.optional(),
    characterPartOverrides: z.record(IdSchema, CharacterPartInstanceOverrideSchema).optional(),
    parentLayerId: IdSchema.optional(),
    /** Maps authored local animation into the current parent's space (or world when detached). */
    parentSpaceOffset: LayerSpaceMatrixSchema.optional(),
    /** Local root motion for layers without a Graphic Layer Clip. */
    /** Absent values inherit the parent's effective depth and camera space. */
    depth: LayerDepthSchema.optional(),
    depthKeys: z.array(AnimationKeySchema.extend({ value: LayerDepthSchema })).nonempty().max(4096).optional(),
    cameraSpace: z.enum(['world', 'screen']).optional(),
    parentAttachment: LayerParentAttachmentSchema.optional(),
    parentKeys: z.array(LayerParentKeySchema).optional(),
    animationTimeLink: LayerAnimationTimeLinkSchema.optional(),
    visualEffects: LayerVisualEffectsSchema.optional(),
    effectStack: LayerEffectStackSchema.optional(),
    adjustment: LayerAdjustmentSchema.optional(),
    particleEmitter: ParticleEmitterSchema.optional(),
    /**
     * Author-level coverage mask targets (#1454). Present (possibly empty) means
     * this Layer is a mask layer: it clips the listed layers and is never drawn as
     * ordinary output content. Additive optional field; no schema version bump.
     */
    maskTargets: LayerCoverageMaskTargetsSchema.optional(),
    /** Per-instance end-effector locks (#1456). Optional so old projects stay byte-identical. */
    endEffectorLocks: CharacterEndEffectorLocksSchema.optional(),
    contactMarks: LayerContactMarksSchema.optional(),
    doorGrip: DoorGripReceiptSchema.optional(),
    contactPasses: z.array(ContactPassSchema).max(24).optional(),
    proceduralMotion: LayerProceduralControllersSchema.optional(),
    /** Sparse instance-only Bone base pose; rest topology belongs to the Character definition. */
    characterBoneBasePose: z.record(IdSchema, CharacterBonePoseValuesSchema).optional(),
    /** Q60/Q61: Per-instance high-level controller base values, keyframed tracks & baked unbound ranges. */
    controllerValues: z.record(IdSchema, LayerControllerValueSchema).optional(),
    controllerTracks: z.array(LayerControllerTrackSchema).optional(),
    controllerUnboundRanges: z.array(LayerControllerUnboundRangeSchema).optional(),
    /**
     * Optional bitmap pin-warp mesh (#1460, R-D / R06 prototype). Additive
     * per-Layer authoring data in layer-local image pixels; schema stays
     * unchanged and no migration is required. A Layer without this field renders
     * exactly as before.
     */
    pinWarp: PinWarpSchema.optional(),
    /** Provenance of the most recent one-time motion borrow (#2142) for selective re-apply & manual-edit preservation. */
    motionBorrowReceipt: z.strictObject({
      sourceLayerId: IdSchema,
      directionX: z.union([z.literal(1), z.literal(-1)]),
      heightScale: FiniteNumberSchema.positive(),
      delayFrames: z.number().int().nonnegative(),
      baseOffsetX: FiniteNumberSchema,
      baseOffsetY: FiniteNumberSchema,
      points: z.array(z.strictObject({
        timeMs: MillisecondsSchema,
        offsetX: FiniteNumberSchema,
        offsetY: FiniteNumberSchema,
        interpX: AnimationKeySchema.shape.interpolationToNext.optional(),
        interpY: AnimationKeySchema.shape.interpolationToNext.optional(),
        curveX: AnimationKeySchema.shape.curveToNext,
        curveY: AnimationKeySchema.shape.curveToNext,
        manual: z.literal(true).optional(),
      })).min(1).max(256),
    }).optional(),
  })
  .superRefine((layer, context) => {
    if (layer.effectStack?.some(effect => effect.settings.kind === 'path-glow') &&
        !supportsLayerPathGlow(layer)) {
      context.addIssue({ code: 'custom', path: ['effectStack'], message: '局部路径光效需要未注册校准、未变形的普通图片图层。' });
    }
    if (layer.particleEmitter && ((layer.source.kind !== 'asset' && layer.source.kind !== 'particle') || layer.pinWarp || layer.maskTargets?.length)) {
      context.addIssue({ code: 'custom', path: ['particleEmitter'], message: '粒子发射器不能兼作网格蒙皮或遮罩来源。' });
    }
    if (layer.source.kind === 'particle' && !isGeometricParticleAppearance(layer.particleEmitter?.appearance)) {
      context.addIssue({ code: 'custom', path: ['particleEmitter'], message: '无图片发射器须使用几何外观。' });
    }
    if (layer.adjustment && layer.source.kind !== 'control') context.addIssue({
      code: 'custom', path: ['adjustment'], message: '调整层必须是不可见的控制图层。',
    });
    validateAnimationLayerFields(layer, context);
    validateShotMotionOwnership(layer, context);
    for (const parked of [layer.parkedRigPerformance, ...(layer.parkedRigBacklog ?? [])]) {
      if (!parked) continue;
      if (layer.source.kind !== 'character' ||
          parked.events.some(event => event.layerId !== layer.id) ||
          parked.motion?.tracks.some(track => track.target.kind === 'layer' || track.target.layerId !== layer.id) ||
          parked.motion?.adaptiveBasis?.parts.some(part => part.target.layerId !== layer.id)) {
        context.addIssue({ code: 'custom', path: ['parkedRigPerformance'], message: 'Parked performance must belong to this Character layer.' });
      }
    }
    if (layer.creativeActionBindings && (layer.source.kind !== 'character' ||
      new Set(layer.creativeActionBindings.map(binding => binding.id)).size !== layer.creativeActionBindings.length)) {
      context.addIssue({ code: 'custom', path: ['creativeActionBindings'], message: 'Binding receipts need a Character layer and distinct arrangement IDs.' });
    }
    if (layer.characterAppearance && layer.source.kind !== 'character') {
      context.addIssue({ code: 'custom', path: ['characterAppearance'], message: 'Appearance requires a Character layer.' });
    }
    if (layer.characterPartOverrides && layer.source.kind !== 'character') {
      context.addIssue({
        code: 'custom', path: ['characterPartOverrides'],
        message: 'Character Part overrides require a Character layer.',
      });
    }
    if (layer.characterBoneBasePose && layer.source.kind !== 'character') {
      context.addIssue({
        code: 'custom', path: ['characterBoneBasePose'],
        message: 'Bone base poses require a Character layer.',
      });
    }
    if (layer.animationSourceRange && layer.source.kind !== 'animation') {
      context.addIssue({
        code: 'custom',
        path: ['animationSourceRange'],
        message: 'Animation source ranges require an animation layer.',
      });
    }
    if (layer.compositionOverrides && layer.source.kind !== 'composition') {
      context.addIssue({ code: 'custom', path: ['compositionOverrides'], message: 'Only a composition instance can override public parameters.' });
    }
    if ((layer.compositionTiming || layer.compositionCrop || layer.compositionVolume !== undefined) && layer.source.kind !== 'composition') {
      context.addIssue({ code: 'custom', path: ['compositionTiming'], message: 'Only a composition instance provides independent playback.' });
    }
    if (layer.animationTimeLink && layer.source.kind !== 'animation') {
      context.addIssue({
        code: 'custom',
        path: ['animationTimeLink'],
        message: 'Animation time links require an animation layer.',
      });
    }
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

/** The path editor uses original bitmap UVs. Registered artwork may rotate the
 * bitmap inside the layer AABB; until that local projection is supported, fail
 * closed rather than silently painting along a different path. */
export function supportsLayerPathGlow(layer: Pick<Layer, 'source' | 'particleEmitter' | 'pinWarp' | 'maskTargets'>): boolean {
  return layer.source.kind === 'asset' &&
    !('artworkRegistration' in layer.source && layer.source.artworkRegistration !== undefined) &&
    !layer.particleEmitter && !layer.pinWarp && !layer.maskTargets;
}
