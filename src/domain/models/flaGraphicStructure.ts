import { z } from 'zod';
import { multiplyAffineMatrices, type AffineMatrix2D } from '../../shared/affine-matrix';
import { FlaSupportedBlendModeSchema, type FlaSupportedBlendMode } from '../../shared/fla-blend-mode';
import { FlaRgbaTransformSchema, type FlaRgbaTransform } from '../../shared/fla-instance-color';
import { FlaGraphicInternalTimelineV1Schema } from './flaGraphicTimelineSchema';
import {
  FLA_SHAPE_TWEEN_MAX_TRACKS,
  FlaShapeTweenTrackSchema,
  flaShapeTweenTargetKey,
} from './flaShapeTween';
import { FlaGraphicEditableTextSchema, type FlaGraphicEditableText } from './flaGraphicInstanceText';

/**
 * Persisted, source-backed object tree of an FLA Graphic Definition (STRUCT-04-E1).
 *
 * The per-frame SVG assets remain the display cache and fallback; this tree is
 * the structural fact. Every transform is parent-local (never a world matrix),
 * sibling order is authored back-to-front draw order, and Symbol instances keep
 * a shared reference to their source library item instead of being copied.
 */
export const FLA_GRAPHIC_STRUCTURE_MAX_NODES = 20_000;
export const FLA_GRAPHIC_STRUCTURE_MAX_DEPTH = 64;
export const FLA_GRAPHIC_STRUCTURE_MAX_MASK_PATH_BYTES = 8 * 1024 * 1024;
export const FLA_GRAPHIC_STRUCTURE_MAX_MASK_PATH_BYTES_PER_PATH = 512 * 1024;
export const FLA_GRAPHIC_STRUCTURE_MAX_MASK_PATHS_PER_SHAPE = 256;
/** Persisted author identity-capability mapping keys are container + node scoped. */
export const FLA_GRAPHIC_STRUCTURE_IDENTITY_CONTAINER_FRAME_PATTERN = /^frame:(?:0|[1-9]\d{0,2})$/u;
export const FLA_GRAPHIC_STRUCTURE_IDENTITY_CONTAINER_SYMBOL_PATTERN = /^sym:[\s\S]{1,1000}$/u;
/** Ids authored by the editor for a stable identity; never source-derived. */
export const FLA_GRAPHIC_IDENTITY_ALIAS_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
export const FLA_GRAPHIC_STRUCTURE_MAX_IDENTITY_ALIAS_ENTRIES = FLA_GRAPHIC_STRUCTURE_MAX_NODES;

export const FLA_GRAPHIC_STRUCTURE_MASK_PATH_PATTERN = /^[MLQCZ0-9.,+\-\s]+$/u;
const maskPathTextEncoder = new TextEncoder();

const FiniteNumber = z.number().finite();

export const FlaStructureMatrixV1Schema = z
  .object({
    a: FiniteNumber,
    b: FiniteNumber,
    c: FiniteNumber,
    d: FiniteNumber,
    tx: FiniteNumber,
    ty: FiniteNumber,
  })
  .strict();

const SourceTextSchema = z.string().trim().min(1).max(1_000);

const BoundedSvgPathDataSchema = z
  .array(
    z
      .string()
      .min(1)
      .max(FLA_GRAPHIC_STRUCTURE_MAX_MASK_PATH_BYTES_PER_PATH)
      .refine(
        (path) => maskPathTextEncoder.encode(path).byteLength <=
          FLA_GRAPHIC_STRUCTURE_MAX_MASK_PATH_BYTES_PER_PATH,
        'Structured Graphic vector path exceeds its byte limit.',
      )
      .regex(FLA_GRAPHIC_STRUCTURE_MASK_PATH_PATTERN),
  )
  .max(FLA_GRAPHIC_STRUCTURE_MAX_MASK_PATHS_PER_SHAPE);

/** One XFL mask dependency: the union of the listed shapes clips the node. */
const FlaStructureClipPathV1Schema = z
  .object({
    shapes: z
      .array(
        z
          .object({
            shapeId: SourceTextSchema,
            /** Mask geometry placement in the Graphic symbol's coordinate space. */
            worldTransform: FlaStructureMatrixV1Schema,
            /** Transform relative to the clipped node's authored parent. */
            parentLocalTransform: FlaStructureMatrixV1Schema.optional(),
            /** Filled mask contours from the trusted FLA shape resolver. */
            pathData: BoundedSvgPathDataSchema.optional(),
          })
          .strict(),
      )
      .max(1_000),
  })
  .strict();

const NodeBase = {
  /** Stable node identity: the source address, or a deterministic path fallback. */
  id: SourceTextSchema,
  sourceAddress: SourceTextSchema.optional(),
  /**
   * Present when this node's content was authored inside Panda (native Graphic
   * Definition) rather than captured from an external FLA archive. Imported
   * nodes never carry it, so imported editability rules stay unchanged.
   */
  authored: z.literal('native').optional(),
  /** Index among siblings in authored back-to-front draw order. */
  drawOrder: z.number().int().nonnegative(),
  localTransform: FlaStructureMatrixV1Schema,
  clipPaths: z.array(FlaStructureClipPathV1Schema).max(64).optional(),
};

const ChannelOffsetSchema = FiniteNumber.min(0).max(255);
const RgbTransformSchema = z
  .object({
    multiplier: FiniteNumber.min(0).max(1),
    offset: ChannelOffsetSchema,
    channelOffsets: z.tuple([ChannelOffsetSchema, ChannelOffsetSchema, ChannelOffsetSchema]).readonly().optional(),
  })
  .strict();

export type FlaGraphicStructureNode =
  | {
      type: 'group';
      id: string;
      sourceAddress?: string;
      authored?: 'native';
      drawOrder: number;
      localTransform: z.infer<typeof FlaStructureMatrixV1Schema>;
      clipPaths?: z.infer<typeof FlaStructureClipPathV1Schema>[];
      groupId: string;
      opacity?: number;
      children: FlaGraphicStructureNode[];
    }
  | {
      type: 'symbol';
      id: string;
      sourceAddress?: string;
      authored?: 'native';
      drawOrder: number;
      localTransform: z.infer<typeof FlaStructureMatrixV1Schema>;
      clipPaths?: z.infer<typeof FlaStructureClipPathV1Schema>[];
      /** Shared Symbol Definition reference (source library item name). */
      symbolRef: string;
      /** Key into `FlaGraphicStructure.symbolDefinitions` when normalized. */
      nestedDefinitionId?: string;
      frameSelectionKey?: string;
      playbackMode?: string;
      firstFrame?: string;
      lastFrame?: string;
      synchronizedFirstFrame?: number;
      /** Containing source keyframe origin, in the parent Symbol timeline. */
      sourceParentFrameSpanStart?: number;
      opacity?: number;
      rgbTransform?: z.infer<typeof RgbTransformSchema>;
      rgbaTransform?: FlaRgbaTransform;
      blendMode?: FlaSupportedBlendMode;
      children?: FlaGraphicStructureNode[];
    }
  | {
      type: 'bitmap';
      id: string;
      sourceAddress?: string;
      authored?: 'native';
      drawOrder: number;
      localTransform: z.infer<typeof FlaStructureMatrixV1Schema>;
      clipPaths?: z.infer<typeof FlaStructureClipPathV1Schema>[];
      /** Source media library item name; bytes stay in the source/media cache. */
      bitmapRef: string;
      /** Project asset ID fallback if bound, e.g. from generated or existing ImageAssets. */
      assetId?: string;
      /** Source provenance identifier in the project/FLA cache. */
      sourceBasename?: string;
    }
  | {
      type: 'opaque';
      id: string;
      sourceAddress?: string;
      authored?: 'native';
      drawOrder: number;
      localTransform: z.infer<typeof FlaStructureMatrixV1Schema>;
      clipPaths?: z.infer<typeof FlaStructureClipPathV1Schema>[];
      /** Why this subtree is read-only: its display comes from the frame SVG fallback. */
      opaqueKind: 'shape' | 'text' | 'filter' | 'symbol' | 'unknown';
      editableText?: FlaGraphicEditableText;
      sourceRef?: string;
      reason?: string;
      /** Runtime blend mode composited against the live stage backdrop when isolated. */
      blendMode?: FlaSupportedBlendMode;
      /** Scope of fallback: 'subtree' (dedicated asset) or 'frame-crop' (shared frame cropped to viewBox). */
      fallbackScope?: 'subtree' | 'frame-crop';
      /** Fallback reference to a project asset (e.g. SVG frame asset ID). */
      fallbackAssetId?: string;
      /** Source-frame crop bounds, or the isolated SVG's tight node-local viewBox. */
      fallbackViewBox?: {
        x: number;
        y: number;
        width: number;
        height: number;
      };
      /** Bounded filled shape contours in node-local space for RGBA positive alphaOffset coverage (E-F09). */
      coveragePathData?: string[];
      /** Source colors for zero-alpha solid fills, in coveragePathData order. */
      coverageZeroAlphaColors?: (string | null)[];
    };

const FlaGraphicStructureNodeV1Schema: z.ZodType<FlaGraphicStructureNode> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z
      .object({
        ...NodeBase,
        type: z.literal('group'),
        groupId: SourceTextSchema,
        opacity: FiniteNumber.min(0).max(1).optional(),
        children: z.array(FlaGraphicStructureNodeV1Schema).max(FLA_GRAPHIC_STRUCTURE_MAX_NODES),
      })
      .strict(),
    z
      .object({
        ...NodeBase,
        type: z.literal('symbol'),
        symbolRef: SourceTextSchema,
        nestedDefinitionId: SourceTextSchema.optional(),
        frameSelectionKey: SourceTextSchema.optional(),
        playbackMode: SourceTextSchema.optional(),
        firstFrame: SourceTextSchema.optional(),
        lastFrame: SourceTextSchema.optional(),
        synchronizedFirstFrame: z.number().int().optional(),
        sourceParentFrameSpanStart: z.number().int().nonnegative().optional(),
        opacity: FiniteNumber.min(0).max(1).optional(),
        rgbTransform: RgbTransformSchema.optional(),
        rgbaTransform: FlaRgbaTransformSchema.optional(),
        blendMode: FlaSupportedBlendModeSchema.optional(),
        children: z.array(FlaGraphicStructureNodeV1Schema).max(FLA_GRAPHIC_STRUCTURE_MAX_NODES).optional(),
      })
      .strict()
      .refine(
        (node) => !(node.rgbaTransform && (node.opacity !== undefined || node.rgbTransform !== undefined)),
        'Symbol node rgbaTransform must not be combined with opacity or rgbTransform.',
      ),
    z
      .object({
        ...NodeBase,
        type: z.literal('bitmap'),
        bitmapRef: SourceTextSchema,
        assetId: SourceTextSchema.optional(),
        sourceBasename: SourceTextSchema.optional(),
      })
      .strict(),
    z
      .object({
        ...NodeBase,
        type: z.literal('opaque'),
        opaqueKind: z.enum(['shape', 'text', 'filter', 'symbol', 'unknown']),
        editableText: FlaGraphicEditableTextSchema.optional(),
        sourceRef: SourceTextSchema.optional(),
        reason: SourceTextSchema.optional(),
        blendMode: FlaSupportedBlendModeSchema.optional(),
        fallbackScope: z.enum(['subtree', 'frame-crop']).optional(),
        fallbackAssetId: SourceTextSchema.optional(),
        fallbackViewBox: z
          .object({
            x: FiniteNumber,
            y: FiniteNumber,
            width: FiniteNumber.positive(),
            height: FiniteNumber.positive(),
          })
          .strict()
          .optional(),
        coveragePathData: BoundedSvgPathDataSchema.optional(),
        coverageZeroAlphaColors: z.array(z.string().regex(/^#[0-9a-f]{6}$/iu).nullable())
          .max(FLA_GRAPHIC_STRUCTURE_MAX_MASK_PATHS_PER_SHAPE).optional(),
      })
      .strict(),
  ]),
);

const FlaGraphicStructureLayerV1Schema = z
  .object({
    name: z.string().max(500),
    nodes: z.array(FlaGraphicStructureNodeV1Schema).max(FLA_GRAPHIC_STRUCTURE_MAX_NODES),
  })
  .strict();

export type FlaGraphicStructureLayer = z.infer<typeof FlaGraphicStructureLayerSchema>;

/** Structure captured for one Definition frame; the shape allows more frames later. */
const FlaGraphicStructureFrameV1Schema = z
  .object({
    ordinal: z.number().int().nonnegative(),
    layers: z.array(FlaGraphicStructureLayerV1Schema).max(1_000),
    /**
     * Exposure hold marker (native Definition authoring only). When present this
     * frame is a held exposure cell of the authored frame at that ordinal: it
     * carries no layer content of its own and the evaluator resolves its
     * content from the referenced authored frame. Additive optional data;
     * source-backed structures never carry it, so imported timing is unchanged.
     */
    holdFromOrdinal: z.number().int().nonnegative().optional(),
  })
  .strict();

export type FlaGraphicStructureFrame = z.infer<typeof FlaGraphicStructureFrameSchema>;

const FlaGraphicNestedSymbolDefinitionV1Schema = z
  .object({
    symbolRef: SourceTextSchema,
    /** Authoritative source timeline span, independent of authored property keys. */
    sourceFrameCount: z.number().int().positive().max(100_000).optional(),
    frameSelectionKey: SourceTextSchema.optional(),
    children: z.array(FlaGraphicStructureNodeV1Schema).max(FLA_GRAPHIC_STRUCTURE_MAX_NODES),
    timeline: FlaGraphicInternalTimelineV1Schema.optional(),
  })
  .strict();

export type FlaGraphicNestedSymbolDefinition = z.infer<typeof FlaGraphicNestedSymbolDefinitionSchema>;

const FlaGraphicIdentityContainerKeySchema = z
  .string()
  .refine(
    (key) =>
      FLA_GRAPHIC_STRUCTURE_IDENTITY_CONTAINER_FRAME_PATTERN.test(key) ||
      FLA_GRAPHIC_STRUCTURE_IDENTITY_CONTAINER_SYMBOL_PATTERN.test(key),
    'Identity alias containers must be a frame ordinal or a shared Symbol definition.',
  );

export const FlaGraphicIdentityAliasIdSchema = z
  .string()
  .regex(FLA_GRAPHIC_IDENTITY_ALIAS_ID_PATTERN);

/**
 * Persisted author association for nodes whose cross-frame identity cannot be
 * proven from the source (`addr:` / `sym:` / `node:`). Keys are scoped by the
 * owning timeline container so a shared Symbol definition and a concrete frame
 * never share aliases. An alias is only consulted when no proven identity
 * exists, so it can never overwrite a source-proven identity.
 */
export const FlaGraphicNodeIdentityAliasesV1Schema = z
  .record(
    FlaGraphicIdentityContainerKeySchema,
    z.record(SourceTextSchema, FlaGraphicIdentityAliasIdSchema),
  )
  .superRefine((aliases, context) => {
    let entryCount = 0;
    for (const [containerKey, assignments] of Object.entries(aliases)) {
      const seenAliasIds = new Set<string>();
      for (const [nodeId, aliasId] of Object.entries(assignments)) {
        entryCount += 1;
        if (seenAliasIds.has(aliasId)) {
          context.addIssue({
            code: 'custom',
            path: [containerKey, nodeId],
            message:
              'Nodes in one Graphic identity container must not share an alias identity.',
          });
        }
        seenAliasIds.add(aliasId);
      }
    }
    if (entryCount > FLA_GRAPHIC_STRUCTURE_MAX_IDENTITY_ALIAS_ENTRIES) {
      context.addIssue({
        code: 'custom',
        message: 'A Graphic structure cannot contain more identity aliases than nodes.',
      });
    }
  });

export const FlaGraphicStructureV1Schema = z
  .object({
    version: z.literal(1),
    symbolDefinitions: z.record(SourceTextSchema, FlaGraphicNestedSymbolDefinitionV1Schema).optional(),
    frames: z.array(FlaGraphicStructureFrameV1Schema).min(1).max(256),
    timeline: FlaGraphicInternalTimelineV1Schema.optional(),
    /**
     * Author-assigned stable identities for otherwise ambiguous nodes. Additive
     * optional data: absent means every node follows the source-proven rules.
     */
    nodeIdentityAliases: FlaGraphicNodeIdentityAliasesV1Schema.optional(),
    /** Author-created native Shape Tweens (#1457); additive so older files load unchanged. */
    shapeTweenTracks: z
      .array(FlaShapeTweenTrackSchema)
      .max(FLA_SHAPE_TWEEN_MAX_TRACKS)
      .optional(),
  })
  .strict()
  .superRefine((structure, context) => {
    const seenTweenIds = new Set<string>();
    const seenTweenTargets = new Set<string>();
    for (const [tweenIndex, track] of (structure.shapeTweenTracks ?? []).entries()) {
      if (seenTweenIds.has(track.tweenId)) {
        context.addIssue({
          code: 'custom',
          path: ['shapeTweenTracks', tweenIndex, 'tweenId'],
          message: 'Shape tween ids must be unique.',
        });
      }
      seenTweenIds.add(track.tweenId);
      const targetKey = flaShapeTweenTargetKey(track.target);
      if (seenTweenTargets.has(targetKey)) {
        context.addIssue({
          code: 'custom',
          path: ['shapeTweenTracks', tweenIndex, 'target'],
          message: 'One region can own only one shape tween.',
        });
      }
      seenTweenTargets.add(targetKey);
    }
    const seenIds = new Set<string>();
    let count = 0;
    let maskPathBytes = 0;
    const walk = (
      nodes: readonly FlaGraphicStructureNode[],
      path: (string | number)[],
      depth: number,
    ): void => {
      if (depth > FLA_GRAPHIC_STRUCTURE_MAX_DEPTH) {
        context.addIssue({ code: 'custom', path, message: 'Structure nesting is too deep.' });
        return;
      }
      nodes.forEach((node, index) => {
        count += 1;
        const nodePath = [...path, index];
        if (count > FLA_GRAPHIC_STRUCTURE_MAX_NODES) {
          if (count === FLA_GRAPHIC_STRUCTURE_MAX_NODES + 1) {
            context.addIssue({ code: 'custom', path: nodePath, message: 'Structure has too many nodes.' });
          }
          return;
        }
        if (node.drawOrder !== index) {
          context.addIssue({ code: 'custom', path: [...nodePath, 'drawOrder'], message: 'Node draw order must match its sibling index.' });
        }
        if (seenIds.has(node.id)) {
          context.addIssue({ code: 'custom', path: [...nodePath, 'id'], message: 'Structure node ids must be unique.' });
        }
        seenIds.add(node.id);
        if (node.type === 'opaque' && node.coverageZeroAlphaColors &&
            (node.opaqueKind !== 'shape' || node.coverageZeroAlphaColors.length !== node.coveragePathData?.length)) {
          context.addIssue({ code: 'custom', path: [...nodePath, 'coverageZeroAlphaColors'],
            message: 'Zero-alpha colors must correspond to the Shape coverage paths.' });
        }
        for (const [clipIndex, clipPath] of (node.clipPaths ?? []).entries()) {
          for (const [shapeIndex, shape] of clipPath.shapes.entries()) {
            for (const [pathIndex, pathData] of (shape.pathData ?? []).entries()) {
              maskPathBytes += maskPathTextEncoder.encode(pathData).byteLength;
              if (maskPathBytes > FLA_GRAPHIC_STRUCTURE_MAX_MASK_PATH_BYTES) {
                context.addIssue({
                  code: 'custom',
                  path: [...nodePath, 'clipPaths', clipIndex, 'shapes', shapeIndex, 'pathData', pathIndex],
                  message: 'Structured Graphic mask geometry exceeds its byte budget.',
                });
                return;
              }
            }
          }
        }
        if (node.type === 'group' || node.type === 'symbol') {
          if (node.children) {
            walk(node.children, [...nodePath, 'children'], depth + 1);
          }
        }
      });
    };
    for (const [defId, def] of Object.entries(structure.symbolDefinitions ?? {})) {
      walk(def.children, ['symbolDefinitions', defId, 'children'], 1);
    }
    const authoredOrdinals = new Set(
      structure.frames
        .filter((frame) => frame.holdFromOrdinal === undefined)
        .map((frame) => frame.ordinal),
    );
    structure.frames.forEach((frame, frameIndex) => {
      if (frame.ordinal !== frameIndex) {
        context.addIssue({ code: 'custom', path: ['frames', frameIndex, 'ordinal'], message: 'Structure frame ordinals must be contiguous from zero.' });
      }
      if (frame.holdFromOrdinal !== undefined) {
        if (frame.holdFromOrdinal >= frame.ordinal) {
          context.addIssue({
            code: 'custom',
            path: ['frames', frameIndex, 'holdFromOrdinal'],
            message: 'A held exposure frame must reference an earlier authored frame.',
          });
        } else if (!authoredOrdinals.has(frame.holdFromOrdinal)) {
          context.addIssue({
            code: 'custom',
            path: ['frames', frameIndex, 'holdFromOrdinal'],
            message: 'A held exposure frame must reference an authored frame, not another hold.',
          });
        }
        if (frame.layers.length > 0) {
          context.addIssue({
            code: 'custom',
            path: ['frames', frameIndex, 'layers'],
            message: 'A held exposure frame must not carry its own layer content.',
          });
        }
      }
      frame.layers.forEach((layer, layerIndex) =>
        walk(layer.nodes, ['frames', frameIndex, 'layers', layerIndex, 'nodes'], 1));
    });
  });

export type FlaGraphicStructure = z.infer<typeof FlaGraphicStructureSchema>;

export const FlaGraphicStructureLayerSchema = FlaGraphicStructureLayerV1Schema;
export const FlaGraphicStructureFrameSchema = FlaGraphicStructureFrameV1Schema;
export const FlaGraphicNestedSymbolDefinitionSchema = FlaGraphicNestedSymbolDefinitionV1Schema;
export const FlaGraphicStructureSchema = FlaGraphicStructureV1Schema;

export interface ReconstructedFlaStructureNode {
  readonly node: FlaGraphicStructureNode;
  readonly layerIndex: number;
  /** Parent id, or null for a top-level node of its layer. */
  readonly parentId: string | null;
  /** Local transform composed through every ancestor. */
  readonly worldTransform: AffineMatrix2D;
}

/** Incomplete fallback images are still referenced for deletion, but have no drawable region to copy or validate. */
export function flaGraphicImageReference(node: FlaGraphicStructureNode) {
  if (node.type === 'bitmap' && node.assetId !== undefined) {
    return { field: 'assetId', id: node.assetId, drawable: true } as const;
  }
  if (node.type === 'opaque' && node.fallbackAssetId !== undefined) {
    return { field: 'fallbackAssetId', id: node.fallbackAssetId, drawable: Boolean(node.fallbackScope && node.fallbackViewBox) } as const;
  }
  return undefined;
}

/**
 * Resolve a symbol node's authored children from `symbolDefinitions` when
 * normalized, falling back to inline `children` for legacy structures or `[]`
 * if the nested definition reference is missing/stale.
 */
export function resolveFlaGraphicSymbolChildren(
  node: Extract<FlaGraphicStructureNode, { type: 'symbol' }>,
  structure?: Pick<FlaGraphicStructure, 'symbolDefinitions'> | null,
): readonly FlaGraphicStructureNode[] {
  if (node.nestedDefinitionId) {
    return structure?.symbolDefinitions?.[node.nestedDefinitionId]?.children ?? node.children ?? [];
  }
  return node.children ?? [];
}

/**
 * The authored frame that supplies content for an exposure cell, plus its
 * authored ordinal. A held exposure frame (native authoring only) resolves to
 * the authored frame it references; every ordinary frame resolves to itself, so
 * source-backed structures keep their exact previous ordinal semantics.
 */
export interface ResolvedFlaGraphicStructureFrame {
  readonly frame: FlaGraphicStructureFrame;
  readonly authoredOrdinal: number;
}

/**
 * Resolve one Definition frame ordinal to the authored frame that owns its
 * content. Exposure hold markers are only persisted by native Definition
 * authoring; their target is validated by the structure schema to be an earlier
 * authored frame, so resolution is deterministic and never loops.
 */
export function resolveFlaGraphicStructureFrame(
  structure: Pick<FlaGraphicStructure, 'frames'>,
  frameOrdinal: number,
): ResolvedFlaGraphicStructureFrame | null {
  if (!Number.isSafeInteger(frameOrdinal) || frameOrdinal < 0) return null;
  const direct = structure.frames.find((candidate) => candidate.ordinal === frameOrdinal);
  if (!direct) return null;
  if (direct.holdFromOrdinal === undefined) {
    return { frame: direct, authoredOrdinal: direct.ordinal };
  }
  const authored = structure.frames.find(
    (candidate) => candidate.ordinal === direct.holdFromOrdinal,
  );
  if (!authored || authored.holdFromOrdinal !== undefined) return null;
  return { frame: authored, authoredOrdinal: authored.ordinal };
}

/**
 * Read a persisted structure back as a flat, ordered (pre-order, back-to-front)
 * list with world matrices recomposed from the stored parent-local matrices.
 */
/** One ghost per neighboring author frame, never one per exposure cell. */
export function resolveFlaGraphicOnionFrames(structure: Pick<FlaGraphicStructure, 'frames'>, frameOrdinal: number) {
  const current = resolveFlaGraphicStructureFrame(structure, frameOrdinal)?.authoredOrdinal ?? frameOrdinal;
  const authored = structure.frames.filter(row => row.holdFromOrdinal === undefined).sort((a, b) => a.ordinal - b.ordinal);
  const previous = authored.filter(row => row.ordinal < current).at(-1)?.ordinal;
  const next = authored.find(row => row.ordinal > current)?.ordinal;
  return { previous, next };
}

export function reconstructFlaGraphicStructure(
  structure: FlaGraphicStructure,
  frameOrdinal = 0,
): ReconstructedFlaStructureNode[] {
  const frame = resolveFlaGraphicStructureFrame(structure, frameOrdinal)?.frame;
  if (!frame) return [];
  const result: ReconstructedFlaStructureNode[] = [];
  const identity: AffineMatrix2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
  const walk = (
    nodes: readonly FlaGraphicStructureNode[],
    layerIndex: number,
    parentId: string | null,
    parentWorld: AffineMatrix2D,
  ): void => {
    for (const node of nodes) {
      const worldTransform = multiplyAffineMatrices(parentWorld, node.localTransform);
      result.push({ node, layerIndex, parentId, worldTransform });
      if (node.type === 'group') {
        walk(node.children, layerIndex, node.id, worldTransform);
      } else if (node.type === 'symbol') {
        walk(resolveFlaGraphicSymbolChildren(node, structure), layerIndex, node.id, worldTransform);
      }
    }
  };
  frame.layers.forEach((layer, layerIndex) => walk(layer.nodes, layerIndex, null, identity));
  return result;
}

function canonicalizeStructureNode(node: FlaGraphicStructureNode): unknown {
  const base = {
    type: node.type,
    drawOrder: node.drawOrder,
    localTransform: {
      a: node.localTransform.a,
      b: node.localTransform.b,
      c: node.localTransform.c,
      d: node.localTransform.d,
      tx: node.localTransform.tx,
      ty: node.localTransform.ty,
    },
    ...(node.sourceAddress ? { sourceAddress: node.sourceAddress } : {}),
    ...(node.authored ? { authored: node.authored } : {}),
    ...(node.clipPaths ? { clipPaths: node.clipPaths } : {}),
  };
  if (node.type === 'group') {
    return {
      ...base,
      groupId: node.groupId,
      ...(node.opacity !== undefined ? { opacity: node.opacity } : {}),
      children: node.children.map(canonicalizeStructureNode),
    };
  }
  if (node.type === 'symbol') {
    return {
      ...base,
      symbolRef: node.symbolRef,
      ...(node.nestedDefinitionId ? { nestedDefinitionId: node.nestedDefinitionId } : {}),
      playbackMode: node.playbackMode,
      firstFrame: node.firstFrame,
      lastFrame: node.lastFrame,
      synchronizedFirstFrame: node.synchronizedFirstFrame,
      sourceParentFrameSpanStart: node.sourceParentFrameSpanStart,
      frameSelectionKey: node.frameSelectionKey,
      opacity: node.opacity,
      rgbTransform: node.rgbTransform,
      rgbaTransform: node.rgbaTransform,
      children: (node.children ?? []).map(canonicalizeStructureNode),
    };
  }
  if (node.type === 'bitmap') {
    return {
      ...base,
      bitmapRef: node.bitmapRef,
      sourceBasename: node.sourceBasename,
    };
  }
  if (node.type === 'opaque') {
    return {
      ...base,
      opaqueKind: node.opaqueKind,
      editableText: node.editableText,
      sourceRef: node.sourceRef,
      reason: node.reason,
      fallbackScope: node.fallbackScope,
      fallbackViewBox: node.fallbackViewBox,
      coveragePathData: node.coveragePathData,
      coverageZeroAlphaColors: node.coverageZeroAlphaColors,
    };
  }
  return base;
}

/**
 * Produce an authored/semantic projection of a structure, stripping out
 * project-bound storage IDs (such as image assetId and fallbackAssetId) and
 * transient runtime IDs so that identical authored definitions can be
 * compared and reused across different occurrences and commit runs.
 *
 * Author node-identity aliases are deliberately NOT part of this projection:
 * they are post-import author metadata rather than a source-authored fact, so
 * re-importing the same source must reuse the existing (aliased) definition
 * instead of treating it as a different structure.
 */
export function canonicalizeFlaGraphicStructure(structure: FlaGraphicStructure): unknown {
  const symbolDefinitions = structure.symbolDefinitions
    ? Object.fromEntries(
        Object.entries(structure.symbolDefinitions)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([defId, def]) => [
            defId,
            {
              symbolRef: def.symbolRef,
              ...(def.sourceFrameCount !== undefined ? { sourceFrameCount: def.sourceFrameCount } : {}),
              ...(def.frameSelectionKey ? { frameSelectionKey: def.frameSelectionKey } : {}),
              children: def.children.map(canonicalizeStructureNode),
              ...(def.timeline ? { timeline: def.timeline } : {}),
            },
          ]),
      )
    : undefined;
  return {
    version: structure.version,
    ...(symbolDefinitions ? { symbolDefinitions } : {}),
    frames: structure.frames.map((frame) => ({
      ordinal: frame.ordinal,
      ...(frame.holdFromOrdinal !== undefined
        ? { holdFromOrdinal: frame.holdFromOrdinal }
        : {}),
      layers: frame.layers.map((layer) => ({
        name: layer.name,
        nodes: layer.nodes.map(canonicalizeStructureNode),
      })),
    })),
    ...(structure.timeline ? { timeline: structure.timeline } : {}),
    ...(structure.shapeTweenTracks?.length
      ? {
          shapeTweenTracks: structure.shapeTweenTracks.map((track) => ({
            tweenId: track.tweenId,
            target: {
              nodeTrackId: track.target.nodeTrackId,
              ownerKind: track.target.ownerKind,
              ...(track.target.ownerSymbolDefId
                ? { ownerSymbolDefId: track.target.ownerSymbolDefId }
                : {}),
              regionRef: track.target.regionRef,
              sourceFrameOrdinal: track.target.sourceFrameOrdinal,
              sourceNodePath: [...track.target.sourceNodePath],
            },
            startTimeMs: track.startTimeMs,
            endTimeMs: track.endTimeMs,
            easing: track.easing,
            from: track.from,
            to: track.to,
            ...(track.hints?.length
              ? {
                  hints: track.hints.map((hint) => ({
                    hintId: hint.hintId,
                    from: hint.from,
                    to: hint.to,
                  })),
                }
              : {}),
          })),
        }
      : {}),
  };
}

/**
 * Compare two Graphic structures for authored/semantic equivalence, ignoring
 * storage-bound asset IDs while strictly preserving topology, transforms,
 * symbol playback semantics, and subtree bounds.
 */
export function sameAuthoredStructure(
  left: FlaGraphicStructure | undefined,
  right: FlaGraphicStructure | undefined,
): boolean {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return (
    JSON.stringify(canonicalizeFlaGraphicStructure(left)) ===
    JSON.stringify(canonicalizeFlaGraphicStructure(right))
  );
}

/**
 * Whether an `opaque` node is an editable isolated Shape that can be safely
 * moved, rotated, and scaled as a whole block without touching sibling/frame-crop
 * nodes. Authored-native Shapes carry their vector regions in the Definition's
 * shape overrides instead of a fallback SVG asset, so they qualify too.
 */
export function isFlaGraphicEditableSubtreeShapeNode(
  node: FlaGraphicStructureNode,
): node is Extract<FlaGraphicStructureNode, { type: 'opaque' }> {
  return (
    node.type === 'opaque' &&
    node.opaqueKind === 'shape' &&
    node.fallbackScope === 'subtree' &&
    Boolean(node.fallbackViewBox) &&
    (node.authored === 'native' || Boolean(node.fallbackAssetId))
  );
}

/** Whether a Structure node supports whole-block transform edits/overrides. */
export function isFlaGraphicNodeTransformable(
  node: FlaGraphicStructureNode,
): boolean {
  return node.type !== 'opaque' || isFlaGraphicEditableSubtreeShapeNode(node);
}

/** Converts an authored Shape local matrix into visual SVG-box local space. */
export function applyFlaGraphicSubtreeViewBox(
  node: FlaGraphicStructureNode,
  matrix: AffineMatrix2D,
): AffineMatrix2D {
  if (
    node.type !== 'opaque' ||
    node.fallbackScope !== 'subtree' ||
    !node.fallbackViewBox
  ) {
    return matrix;
  }
  return multiplyAffineMatrices(matrix, {
    a: 1,
    b: 0,
    c: 0,
    d: 1,
    tx: node.fallbackViewBox.x,
    ty: node.fallbackViewBox.y,
  });
}

/** Strips the isolated SVG viewBox origin offset back to authored local space. */
export function unapplyFlaGraphicSubtreeViewBox(
  node: FlaGraphicStructureNode,
  matrix: AffineMatrix2D,
): AffineMatrix2D {
  if (!isFlaGraphicEditableSubtreeShapeNode(node)) return matrix;
  return multiplyAffineMatrices(matrix, {
    a: 1,
    b: 0,
    c: 0,
    d: 1,
    tx: -node.fallbackViewBox!.x,
    ty: -node.fallbackViewBox!.y,
  });
}
