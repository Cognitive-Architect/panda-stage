import { missingOverrides } from './flaGraphicInstanceOverrides';
import { z } from 'zod';
import { IdSchema, NameSchema } from './common';
import { AssetKeywordsSchema, ImageAssetUsageSchema } from './asset';
import { FlaGraphicShapeOverridesSchema } from '../fla-shape-vector';
import { FlaGraphicStructureV1Schema } from './flaGraphicStructure';
import { FlaGraphicSourceLayerEvidenceSchema } from './flaGraphicSourceEvidence';
import { ResourceImportProvenanceSchema } from './importProvenance';
import { ANIMATION_MAX_FRAMES } from './animation-limits';
export { ANIMATION_MAX_FRAMES };
export const FLA_GRAPHIC_MAX_FRAMES = 256;

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);

const AnimationFrameV22Schema = z
  .object({
    ordinal: z.number().int().nonnegative(),
    sourceFrameIndex: z.number().int().nonnegative(),
    assetId: IdSchema,
    sha256: Sha256Schema,
    sourceViewport: z
      .object({
        x: z.number().finite(),
        y: z.number().finite(),
        width: z.number().finite().positive(),
        height: z.number().finite().positive(),
      })
      .strict(),
    offset: z
      .object({ x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() })
      .strict(),
    startMs: z.number().finite().nonnegative(),
    durationMs: z.number().finite().positive(),
    createdBySequenceImport: z.boolean(),
  })
  .strict();

export const AnimationMotionOccurrenceSchema = z.strictObject({
  /** Present only when the frame pixels contain just this occurrence. */
  isolated: z.literal(true).optional(),
  symbol: z.string().min(1).max(500), layerName: z.string().min(1).max(500),
  authoredSpanStart: z.int().nonnegative(), sourceAddress: z.string().min(1).max(16_384),
  sourceTimelineIndex: z.int().nonnegative().optional(),
});
export type AnimationMotionOccurrence = z.infer<typeof AnimationMotionOccurrenceSchema>;

const AnimationSourceSchema = z
  .object({
    frameNames: z.array(z.string().min(1).max(260)).max(ANIMATION_MAX_FRAMES).optional(),
    basename: z.string().trim().min(1).max(260),
    sha256: Sha256Schema,
    renderTargetId: z.string().trim().min(1).max(180),
    targetKind: z.enum(['scene', 'timeline', 'graphic-symbol', 'unknown', 'image-sequence', 'video-frames']),
    /** Authored playback count of an animated picture. Zero means unlimited. */
    playCount: z.int().nonnegative().optional(),
    mediaRange: z.strictObject({
      startMs: z.number().finite().nonnegative(),
      endMs: z.number().finite().positive(),
    }).optional(),
    targetName: z.string().trim().min(1).max(500),
    // Exact original library path, distinct from the author-facing display label.
    sourceLibraryItemName: z.string().trim().min(1).max(500).optional(),
    motionOccurrence: AnimationMotionOccurrenceSchema.optional(),
    startFrameIndex: z.number().int().nonnegative(),
    endFrameIndex: z.number().int().nonnegative(),
    sourceFps: z.number().finite().positive().max(1_000),
    canvas: z
      .object({
        width: z.number().finite().positive(),
        height: z.number().finite().positive(),
      })
      .strict(),
    anchor: z
      .object({ x: z.number().finite(), y: z.number().finite() })
      .strict(),
    documentCanvas: z
      .object({
        width: z.number().finite().positive(),
        height: z.number().finite().positive(),
      })
      .strict(),
  })
  .strict();

const AnimationDefinitionShape = {
  id: IdSchema,
  name: NameSchema,
  source: AnimationSourceSchema,
  durationMs: z.number().finite().positive(),
};

function validateAnimationDefinition(
  animation: {
    source: z.infer<typeof AnimationSourceSchema>;
    durationMs: number;
    frames: z.infer<typeof AnimationFrameV22Schema>[];
  },
  context: z.RefinementCtx,
): void {
    if (animation.source.targetKind === 'image-sequence' && animation.source.frameNames?.length !== animation.frames.length) {
      context.addIssue({ code: 'custom', path: ['source', 'frameNames'], message: 'Each sequence frame needs its original basename.' });
    }
    const timed = animation.source.targetKind === 'video-frames';
    const range = animation.source.mediaRange;
    if (timed !== Boolean(range) || (range && Math.abs(range.endMs - range.startMs - animation.durationMs) > 0.001)) {
      context.addIssue({ code: 'custom', path: ['source', 'mediaRange'], message: 'Video frame timing must span the selected clip.' });
    }
    const expectedCount =
      animation.source.endFrameIndex - animation.source.startFrameIndex + 1;
    if (
      animation.source.startFrameIndex > animation.source.endFrameIndex ||
      expectedCount !== animation.frames.length
    ) {
      context.addIssue({
        code: 'custom',
        path: ['frames'],
        message: 'Animation frames must cover the inclusive source range.',
      });
    }

    // Video sequences store the average FPS for display, and the original holds for playback.
    const frameDurationMs = 1_000 / animation.source.sourceFps;
    let nextStartMs = 0;
    animation.frames.forEach((frame, index) => {
      if (frame.ordinal !== index) {
        context.addIssue({
          code: 'custom',
          path: ['frames', index, 'ordinal'],
          message: 'Animation frame ordinals must be contiguous from zero.',
        });
      }
      if (frame.sourceFrameIndex !== animation.source.startFrameIndex + index) {
        context.addIssue({
          code: 'custom',
          path: ['frames', index, 'sourceFrameIndex'],
          message: 'Animation source frame indices must match the inclusive range.',
        });
      }
      if (Math.abs(frame.startMs - (timed ? nextStartMs : index * frameDurationMs)) > 0.001) {
        context.addIssue({
          code: 'custom',
          path: ['frames', index, 'startMs'],
          message: timed ? 'Video frames must be contiguous.' : 'Animation frame start time must follow the source FPS.',
        });
      }
      nextStartMs += frame.durationMs;
      if (!timed && Math.abs(frame.durationMs - frameDurationMs) > 0.001) {
        context.addIssue({
          code: 'custom',
          path: ['frames', index, 'durationMs'],
          message: 'Animation frame timing must follow the source FPS.',
        });
      }
      if (
        Math.abs(frame.offset.x - (frame.sourceViewport.x - animation.source.anchor.x)) > 0.001 ||
        Math.abs(frame.offset.y - (frame.sourceViewport.y - animation.source.anchor.y)) > 0.001 ||
        frame.offset.x + frame.sourceViewport.width > animation.source.canvas.width + 0.001 ||
        frame.offset.y + frame.sourceViewport.height > animation.source.canvas.height + 0.001
      ) {
        context.addIssue({
          code: 'custom',
          path: ['frames', index, 'offset'],
          message: 'Animation frame viewport must fit the common canvas at its trusted offset.',
        });
      }
    });

    if (timed && Math.abs(nextStartMs - animation.durationMs) > 0.001) {
      context.addIssue({ code: 'custom', path: ['durationMs'], message: 'Video frame holds must add up to clip duration.' });
    }
    const expectedDurationMs = animation.frames.length * frameDurationMs;
    if (Math.abs(animation.durationMs - expectedDurationMs) > 0.001) {
      context.addIssue({
        code: 'custom',
        path: ['durationMs'],
        message: 'Animation duration must equal frame count divided by source FPS.',
      });
    }
}

function validateFlaGraphicDefinition(
  definition: {
    source: { targetKind: string };
    frames: { createdBySequenceImport: boolean }[];
  },
  context: z.RefinementCtx,
): void {
  validateAnimationDefinition(
    definition as Parameters<typeof validateAnimationDefinition>[0],
    context,
  );
  if (definition.source.targetKind !== 'graphic-symbol') {
    context.addIssue({
      code: 'custom',
      path: ['source', 'targetKind'],
      message: 'FLA Graphic Definitions must reference a Graphic Symbol target.',
    });
  }
  definition.frames.forEach((frame, index) => {
    if (frame.createdBySequenceImport) {
      context.addIssue({
        code: 'custom',
        path: ['frames', index, 'createdBySequenceImport'],
        message: 'FLA Graphic vector frames are not sequence-import frames.',
      });
    }
  });
}

/**
 * Source contract for every FLA Graphic Definition, including native ones.
 *
 * An external (source-backed) Definition keeps the original mandatory FLA
 * provenance: source basename, archive sha256, and render-target id. A native
 * Definition authored in-app has no external archive, so those three fields are
 * optional at the shape level and are (a) required for every non-native
 * Definition and (b) forbidden for a native one by the refinement below. This
 * never weakens the imported contract; it only widens the accepted shape.
 */
const FlaGraphicSourceSchema = z
  .object({
    /** `native`: authored in Panda; absent: backed by an external FLA archive. */
    origin: z.literal('native').optional(),
    basename: z.string().trim().min(1).max(260).optional(),
    sha256: Sha256Schema.optional(),
    renderTargetId: z.string().trim().min(1).max(180).optional(),
    targetKind: z.enum(['scene', 'timeline', 'graphic-symbol', 'unknown']),
    targetName: z.string().trim().min(1).max(500),
    // Exact original library path, distinct from the author-facing display label.
    sourceLibraryItemName: z.string().trim().min(1).max(500).optional(),
    startFrameIndex: z.number().int().nonnegative(),
    endFrameIndex: z.number().int().nonnegative(),
    sourceFps: z.number().finite().positive().max(1_000),
    canvas: z
      .object({
        width: z.number().finite().positive(),
        height: z.number().finite().positive(),
      })
      .strict(),
    anchor: z
      .object({ x: z.number().finite(), y: z.number().finite() })
      .strict(),
    documentCanvas: z
      .object({
        width: z.number().finite().positive(),
        height: z.number().finite().positive(),
      })
      .strict(),
  })
  .strict();

/**
 * One FLA Graphic Definition frame. Media framing is optional at the shape
 * level so a native Definition can honestly have no baked frame asset; the
 * latest-definition refinement requires it unless a structure owns the frame.
 */
const FlaGraphicFrameSchema = z
  .object({
    ordinal: z.number().int().nonnegative(),
    sourceFrameIndex: z.number().int().nonnegative(),
    drawMode: z.enum(['structure', 'local-fallback', 'cropped']).optional(),
    assetId: IdSchema.optional(),
    sha256: Sha256Schema.optional(),
    sourceViewport: z
      .object({
        x: z.number().finite(),
        y: z.number().finite(),
        width: z.number().finite().positive(),
        height: z.number().finite().positive(),
      })
      .strict(),
    offset: z
      .object({ x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() })
      .strict(),
    startMs: z.number().finite().nonnegative(),
    durationMs: z.number().finite().positive(),
    createdBySequenceImport: z.boolean(),
  })
  .strict()
  .refine(
    (frame) => (frame.assetId === undefined) === (frame.sha256 === undefined),
    'A Graphic frame media reference requires both assetId and sha256.',
  );

const FlaGraphicDefinitionNativeBaseObject = z.object({
  ...AnimationDefinitionShape,
  source: FlaGraphicSourceSchema,
  kind: z.literal('fla-graphic'),
  frames: z.array(FlaGraphicFrameSchema).min(1).max(FLA_GRAPHIC_MAX_FRAMES),
  /** Optional so older SVG-only Definitions keep loading unchanged. */
  structure: FlaGraphicStructureV1Schema.optional(),
  // A missing dependency is not an empty drawable frame. The reference
  // remains immutable until the file can be verified on a subsequent open.
  missingStructureFile: z.strictObject({
    version: z.literal(1), type: z.literal('structure'), length: z.int().positive().max(128 * 1024 * 1024), sha256: Sha256Schema,
  }).optional(),
});

function validateLatestFlaGraphicDefinition(
  definition: z.infer<typeof FlaGraphicDefinitionNativeBaseObject> & {
    flaGraphicSharedShapeOverrides?: unknown;
    sourceFrameLabels?: unknown;
  },
  context: z.RefinementCtx,
): void {
  validateFlaGraphicDefinition(definition, context);
  if (definition.structure && definition.missingStructureFile)
    context.addIssue({ code: 'custom', path: ['structure'], message: 'Conflicting Graphic structure sources.' });
  const native = definition.source.origin === 'native';
  if (!native) {
    if (!definition.source.basename) {
      context.addIssue({
        code: 'custom',
        path: ['source', 'basename'],
        message: 'A source-backed FLA Graphic Definition requires its FLA source basename.',
      });
    }
    if (!definition.source.sha256) {
      context.addIssue({
        code: 'custom',
        path: ['source', 'sha256'],
        message: 'A source-backed FLA Graphic Definition requires its source archive hash.',
      });
    }
    if (!definition.source.renderTargetId) {
      context.addIssue({
        code: 'custom',
        path: ['source', 'renderTargetId'],
        message: 'A source-backed FLA Graphic Definition requires its render target id.',
      });
    }
    definition.frames.forEach((frame, index) => {
      if (frame.drawMode === 'structure' || (frame.drawMode === 'local-fallback' && !frame.assetId)) {
        if (frame.assetId !== undefined || !definition.missingStructureFile && !definition.structure?.frames.some(row => row.ordinal === frame.ordinal)) {
          context.addIssue({ code: 'custom', path: ['frames', index, 'drawMode'],
            message: 'A direct Graphic frame requires its structure ordinal and must omit the media pair.' });
        }
      } else if (!frame.assetId || !frame.sha256) {
        context.addIssue({
          code: 'custom',
          path: ['frames', index, 'assetId'],
          message: 'A source-backed FLA Graphic frame requires its frame image asset.',
        });
      }
    });
    return;
  }

  // Native Definitions must not fabricate an external source or media.
  if (
    definition.source.basename !== undefined ||
    definition.source.sha256 !== undefined ||
    definition.source.renderTargetId !== undefined ||
    definition.source.sourceLibraryItemName !== undefined
  ) {
    context.addIssue({
      code: 'custom',
      path: ['source'],
      message: 'A native FLA Graphic Definition must not claim an external FLA source.',
    });
  }
  if (!definition.structure && !definition.missingStructureFile) {
    context.addIssue({
      code: 'custom',
      path: ['structure'],
      message: 'A native FLA Graphic Definition requires its authored structure.',
    });
    return;
  }
  definition.frames.forEach((frame, index) => {
    if (frame.assetId !== undefined || frame.sha256 !== undefined || (frame.drawMode && frame.drawMode !== 'structure')) {
      context.addIssue({
        code: 'custom',
        path: ['frames', index, 'assetId'],
        message: 'A native FLA Graphic frame must not reference fabricated frame media.',
      });
    }
    if (!definition.missingStructureFile && !definition.structure!.frames.some((candidate) => candidate.ordinal === frame.ordinal)) {
      context.addIssue({
        code: 'custom',
        path: ['frames', index, 'ordinal'],
        message: 'A native FLA Graphic frame requires a matching authored structure frame.',
      });
    }
  });
}

export const AnimationFrameSchema = AnimationFrameV22Schema;
/** Frame-sequence animation definition with optional persistent author usage & keywords. */
export const AnimationDefinitionSchema = z
  .object({
    ...AnimationDefinitionShape,
    frames: z.array(AnimationFrameSchema).min(1).max(ANIMATION_MAX_FRAMES),
    importProvenance: ResourceImportProvenanceSchema.optional(),
    usage: ImageAssetUsageSchema.optional(),
    keywords: AssetKeywordsSchema.optional(),
  })
  .strict()
  .superRefine(validateAnimationDefinition);
/** Latest readable FLA Graphic Definition: native provenance plus optional persistent author usage & keywords. */
export const FlaGraphicDefinitionSchema = FlaGraphicDefinitionNativeBaseObject
  .extend({
    missingOverrideFiles: missingOverrides('flaGraphicSharedShapeOverrides'),
    flaGraphicSharedShapeOverrides: FlaGraphicShapeOverridesSchema.optional(),
    importProvenance: ResourceImportProvenanceSchema.optional(),
    sourceLayerEvidence: FlaGraphicSourceLayerEvidenceSchema.optional(),
    sourceFrameLabels: z.array(z.object({
      sourceFrameIndex: z.number().int().nonnegative(),
      text: z.string().trim().min(1).max(120),
    }).strict()).max(FLA_GRAPHIC_MAX_FRAMES).optional(),
    usage: ImageAssetUsageSchema.optional(),
    keywords: AssetKeywordsSchema.optional(),
  })
  .strict()
  .superRefine((definition, context) => {
    validateLatestFlaGraphicDefinition(definition, context);
    if (definition.missingOverrideFiles && definition.flaGraphicSharedShapeOverrides)
      context.addIssue({ code: 'custom', path: ['missingOverrideFiles'], message: '请先补回缺失的元件覆写。' });
    if (definition.sourceLayerEvidence && (definition.source.origin === 'native' ||
        definition.sourceLayerEvidence.rows.some(row => row.startFrame < definition.source.startFrameIndex ||
          row.endFrameExclusive > definition.source.endFrameIndex + 1))) {
      context.addIssue({ code: 'custom', path: ['sourceLayerEvidence'], message: 'Imported source evidence must belong to the external Graphic frame range.' });
    }
    const seen = new Set<number>();
    for (const [index, label] of (definition.sourceFrameLabels ?? []).entries()) {
      if (seen.has(label.sourceFrameIndex) || label.sourceFrameIndex < definition.source.startFrameIndex ||
          label.sourceFrameIndex > definition.source.endFrameIndex) {
        context.addIssue({ code: 'custom', path: ['sourceFrameLabels', index], message: 'Graphic label must identify a unique source frame.' });
      }
      seen.add(label.sourceFrameIndex);
    }
  });
export const ProjectAnimationDefinitionSchema = z.union([
  AnimationDefinitionSchema,
  FlaGraphicDefinitionSchema,
]);

export type AnimationFrame = z.infer<typeof AnimationFrameSchema>;
export type AnimationDefinition = z.infer<typeof AnimationDefinitionSchema>;
export type FlaGraphicDefinition = z.infer<typeof FlaGraphicDefinitionSchema>;
export type ProjectAnimationDefinition = z.infer<typeof ProjectAnimationDefinitionSchema>;

/** Type guard distinguishing reusable structured FLA Graphic Definitions from standard frame animations. */
export function isFlaGraphicDefinition(
  definition: ProjectAnimationDefinition,
): definition is FlaGraphicDefinition {
  return 'kind' in definition && definition.kind === 'fla-graphic';
}

/** Frame-state switches may also address a registered local still-image sequence.
 * Movie captures and unrelated imported playback retain their existing semantics. */
export function supportsAnimationFrameSwitch(definition: ProjectAnimationDefinition): boolean {
  return isFlaGraphicDefinition(definition) ||
    (definition.source.targetKind === 'image-sequence' && definition.frames.length > 1);
}

/** True when a Definition was authored in-app and has no external FLA source. */
export function isNativeFlaGraphicDefinition(
  definition: ProjectAnimationDefinition,
): definition is FlaGraphicDefinition {
  return isFlaGraphicDefinition(definition) && definition.source.origin === 'native';
}
