import { z } from 'zod';
import type { AffineMatrix2D } from '../../shared/affine-matrix';
import {
  collectFlaExtractedRegionTransformPaths,
  type FlaGraphicShapeOverrides,
} from '../fla-shape-vector';
import {
  FLA_GRAPHIC_STRUCTURE_MAX_DEPTH,
  FLA_GRAPHIC_STRUCTURE_MAX_NODES,
  FlaStructureMatrixV1Schema,
  isFlaGraphicNodeTransformable,
  resolveFlaGraphicStructureFrame,
  resolveFlaGraphicSymbolChildren,
  type FlaGraphicStructure,
  type FlaGraphicStructureNode,
} from './flaGraphicStructure';

// Missing edits remain attached to their original owner through history,
// recovery, copies and unrelated saves. No paths are accepted here.
export function missingOverrides<const T extends readonly [string, ...string[]]>(...types: T) {
  return z.array(z.strictObject({
    type: z.enum(types), version: z.literal(1), length: z.int().positive().max(128 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })).min(1).max(types.length).refine(items => new Set(items.map(row => row.type)).size === items.length).optional();
}

const FrameOrdinalKeySchema = z.string().regex(/^(0|[1-9]\d*)$/u);
const NodePathKeySchema = z.string().min(3).max(FLA_GRAPHIC_STRUCTURE_MAX_DEPTH * 1_004 + 2);

/**
 * Sparse, per-Layer-instance local transform overrides. The outer key is the
 * frame ordinal and the inner key is the JSON-encoded complete stable node
 * path; values contain only the node-local matrix.
 */
export const FlaGraphicInstanceTransformOverridesV22Schema = z
  .record(
    FrameOrdinalKeySchema,
    z.record(NodePathKeySchema, FlaStructureMatrixV1Schema),
  )
  .superRefine((overrides, context) => {
    if (Object.keys(overrides).length === 0) {
      context.addIssue({
        code: 'custom',
        message: 'Graphic transform overrides must remain sparse.',
      });
    }
    let entryCount = 0;
    for (const [frameKey, frameOverrides] of Object.entries(overrides)) {
      if (!Number.isSafeInteger(Number(frameKey))) {
        context.addIssue({
          code: 'custom',
          path: [frameKey],
          message: 'Graphic override frame ordinals must be safe integers.',
        });
      }
      if (Object.keys(frameOverrides).length === 0) {
        context.addIssue({
          code: 'custom',
          path: [frameKey],
          message: 'Graphic override frames must not be empty.',
        });
      }
      for (const pathKey of Object.keys(frameOverrides)) {
        entryCount += 1;
        if (!parseFlaGraphicNodePathKey(pathKey)) {
          context.addIssue({
            code: 'custom',
            path: [frameKey, pathKey],
            message: 'Graphic overrides require a canonical complete node path.',
          });
        }
      }
    }
    if (entryCount > FLA_GRAPHIC_STRUCTURE_MAX_NODES) {
      context.addIssue({
        code: 'custom',
        message: 'A Layer cannot contain more Graphic overrides than the structure node limit.',
      });
    }
  });

export const FlaGraphicInstanceTransformOverridesSchema = FlaGraphicInstanceTransformOverridesV22Schema;

export type FlaGraphicInstanceTransformOverrides = z.infer<
  typeof FlaGraphicInstanceTransformOverridesSchema
>;

export function flaGraphicInstanceNodePathKey(path: readonly string[]): string {
  return JSON.stringify(path);
}

function parseFlaGraphicNodePathKey(key: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      parsed.length > FLA_GRAPHIC_STRUCTURE_MAX_DEPTH ||
      !parsed.every(
        (part) =>
          typeof part === 'string' &&
          part.trim().length > 0 &&
          part.trim().length <= 1_000 &&
          part === part.trim(),
      ) ||
      JSON.stringify(parsed) !== key
    ) {
      return null;
    }
    return parsed as string[];
  } catch {
    return null;
  }
}

function getFrameOverrides(
  overrides: FlaGraphicInstanceTransformOverrides | undefined,
  frameOrdinal: number,
): Readonly<Record<string, AffineMatrix2D>> | undefined {
  if (!Number.isSafeInteger(frameOrdinal) || frameOrdinal < 0) return undefined;
  return overrides?.[String(frameOrdinal)];
}

export function getFlaGraphicInstanceTransformOverride(
  overrides: FlaGraphicInstanceTransformOverrides | undefined,
  frameOrdinal: number,
  nodePath: readonly string[],
): AffineMatrix2D | undefined {
  if (nodePath.length === 0) return undefined;
  return getFrameOverrides(overrides, frameOrdinal)?.[
    flaGraphicInstanceNodePathKey(nodePath)
  ];
}

/** Pure seam: authored Definition matrix plus this Layer's sparse override. */
export function evaluateFlaGraphicInstanceTransform(
  authoredLocalTransform: AffineMatrix2D,
  overrides: FlaGraphicInstanceTransformOverrides | undefined,
  frameOrdinal: number,
  nodePath: readonly string[],
): AffineMatrix2D {
  return getFlaGraphicInstanceTransformOverride(
    overrides,
    frameOrdinal,
    nodePath,
  ) ?? authoredLocalTransform;
}

export function findFlaGraphicStructureNodeAtPath(
  structure: FlaGraphicStructure,
  frameOrdinal: number,
  nodePath: readonly string[],
): FlaGraphicStructureNode | null {
  if (nodePath.length === 0) return null;
  const frame = resolveFlaGraphicStructureFrame(structure, frameOrdinal)?.frame;
  if (!frame) return null;
  let nodes: readonly FlaGraphicStructureNode[] = frame.layers.flatMap(
    (layer) => layer.nodes,
  );
  let current: FlaGraphicStructureNode | undefined;
  for (const nodeId of nodePath) {
    current = nodes.find((node) => node.id === nodeId);
    if (!current) return null;
    nodes = current.type === 'group'
      ? current.children
      : current.type === 'symbol'
        ? resolveFlaGraphicSymbolChildren(current, structure)
        : [];
  }
  return current ?? null;
}

function matricesEqual(left: AffineMatrix2D, right: AffineMatrix2D): boolean {
  const keys: (keyof AffineMatrix2D)[] = ['a', 'b', 'c', 'd', 'tx', 'ty'];
  return keys.every((key) => Math.abs(left[key] - right[key]) <= 1e-9);
}

function isFiniteMatrix(matrix: AffineMatrix2D): boolean {
  const keys: (keyof AffineMatrix2D)[] = ['a', 'b', 'c', 'd', 'tx', 'ty'];
  return keys.every((key) => Number.isFinite(matrix[key]));
}

function updateNodeTransformInList(
  nodes: readonly FlaGraphicStructureNode[],
  relativePath: readonly string[],
  localTransform: AffineMatrix2D,
): FlaGraphicStructureNode[] | null {
  if (relativePath.length === 0) return null;
  const [head, ...rest] = relativePath;
  const index = nodes.findIndex((node) => node.id === head);
  if (index < 0) return null;
  const target = nodes[index]!;
  if (rest.length === 0) {
    // Imported opaque nodes keep their display in a fallback SVG and are never
    // authored through the structure; authored-native shape nodes own their
    // vector regions and are the only opaque nodes whose transform lives here.
    if (target.type === 'opaque' && target.authored !== 'native') return null;
    if (matricesEqual(target.localTransform, localTransform)) return null;
    const nextNodes = [...nodes];
    nextNodes[index] = { ...target, localTransform: { ...localTransform } };
    return nextNodes;
  }
  if (target.type === 'group') {
    const nextChildren = updateNodeTransformInList(target.children, rest, localTransform);
    if (!nextChildren) return null;
    const nextNodes = [...nodes];
    nextNodes[index] = { ...target, children: nextChildren };
    return nextNodes;
  }
  if (target.type === 'symbol' && !target.nestedDefinitionId && target.children) {
    const nextChildren = updateNodeTransformInList(target.children, rest, localTransform);
    if (!nextChildren) return null;
    const nextNodes = [...nodes];
    nextNodes[index] = { ...target, children: nextChildren };
    return nextNodes;
  }
  return null;
}

/**
 * Updates one non-opaque node's authored parent-local transform inside the
 * owning Definition container (either the specified frame ordinal or the
 * innermost normalized `symbolDefinitions[nestedDefinitionId]`). Returns the
 * original structure unchanged when the target is missing, opaque, stale, or
 * already equal.
 */
export function updateFlaGraphicStructureAuthoredTransform(
  structure: FlaGraphicStructure,
  frameOrdinal: number,
  nodePath: readonly string[],
  localTransform: AffineMatrix2D,
): FlaGraphicStructure {
  if (
    !Number.isSafeInteger(frameOrdinal) ||
    frameOrdinal < 0 ||
    nodePath.length === 0 ||
    nodePath.length > FLA_GRAPHIC_STRUCTURE_MAX_DEPTH ||
    !isFiniteMatrix(localTransform)
  ) {
    return structure;
  }
  // A held exposure cell edits the authored keyframe it exposes; an ordinary
  // frame resolves to itself, so imported shared edits stay unchanged.
  const resolved = resolveFlaGraphicStructureFrame(structure, frameOrdinal);
  if (!resolved) return structure;
  const frameIndex = structure.frames.findIndex(
    (candidate) => candidate.ordinal === resolved.authoredOrdinal,
  );
  if (frameIndex < 0) return structure;
  const frame = structure.frames[frameIndex]!;

  let ownerKind: 'frame' | 'symbol' = 'frame';
  let ownerSymbolDefId: string | null = null;
  let ownerRelativePath: string[] = [];
  let searchNodes: readonly FlaGraphicStructureNode[] = frame.layers.flatMap(
    (layer) => layer.nodes,
  );
  let targetNode: FlaGraphicStructureNode | undefined;

  for (let i = 0; i < nodePath.length; i += 1) {
    const nodeId = nodePath[i]!;
    targetNode = searchNodes.find((node) => node.id === nodeId);
    if (!targetNode) return structure;
    ownerRelativePath.push(nodeId);
    if (i < nodePath.length - 1) {
      if (targetNode.type === 'group') {
        searchNodes = targetNode.children;
      } else if (targetNode.type === 'symbol') {
        if (targetNode.nestedDefinitionId) {
          const def = structure.symbolDefinitions?.[targetNode.nestedDefinitionId];
          if (!def) return structure;
          ownerKind = 'symbol';
          ownerSymbolDefId = targetNode.nestedDefinitionId;
          ownerRelativePath = [];
          searchNodes = def.children;
        } else {
          searchNodes = targetNode.children ?? [];
        }
      } else {
        return structure;
      }
    }
  }

  if (!targetNode || !isFlaGraphicNodeTransformable(targetNode)) return structure;
  if (matricesEqual(targetNode.localTransform, localTransform)) return structure;

  if (ownerKind === 'symbol' && ownerSymbolDefId) {
    const symbolDef = structure.symbolDefinitions?.[ownerSymbolDefId];
    if (!symbolDef) return structure;
    const nextChildren = updateNodeTransformInList(
      symbolDef.children,
      ownerRelativePath,
      localTransform,
    );
    if (!nextChildren) return structure;
    return {
      ...structure,
      symbolDefinitions: {
        ...structure.symbolDefinitions,
        [ownerSymbolDefId]: {
          ...symbolDef,
          children: nextChildren,
        },
      },
    };
  }

  let updatedLayerIndex = -1;
  let updatedLayerNodes: FlaGraphicStructureNode[] | null = null;
  for (let l = 0; l < frame.layers.length; l += 1) {
    const candidateNodes = updateNodeTransformInList(
      frame.layers[l]!.nodes,
      ownerRelativePath,
      localTransform,
    );
    if (candidateNodes) {
      updatedLayerIndex = l;
      updatedLayerNodes = candidateNodes;
      break;
    }
  }
  if (updatedLayerIndex < 0 || !updatedLayerNodes) return structure;

  const nextLayers = [...frame.layers];
  nextLayers[updatedLayerIndex] = {
    ...frame.layers[updatedLayerIndex]!,
    nodes: updatedLayerNodes,
  };
  const nextFrames = [...structure.frames];
  nextFrames[frameIndex] = {
    ...frame,
    layers: nextLayers,
  };
  return {
    ...structure,
    frames: nextFrames,
  };
}

/** Adds or removes one sparse entry, pruning it when it matches authored data. */
export function setFlaGraphicInstanceTransformOverride(
  overrides: FlaGraphicInstanceTransformOverrides | undefined,
  frameOrdinal: number,
  nodePath: readonly string[],
  authoredLocalTransform: AffineMatrix2D,
  localTransform: AffineMatrix2D,
): FlaGraphicInstanceTransformOverrides | undefined {
  if (
    !Number.isSafeInteger(frameOrdinal) ||
    frameOrdinal < 0 ||
    nodePath.length === 0 ||
    nodePath.length > FLA_GRAPHIC_STRUCTURE_MAX_DEPTH
  ) {
    return overrides;
  }
  const frameKey = String(frameOrdinal);
  const pathKey = flaGraphicInstanceNodePathKey(nodePath);
  const existingFrame = overrides?.[frameKey] ?? {};
  const current = existingFrame[pathKey];
  const shouldRemove = matricesEqual(authoredLocalTransform, localTransform);
  if (shouldRemove && current === undefined) return overrides;
  if (!shouldRemove && current && matricesEqual(current, localTransform)) {
    return overrides;
  }

  const nextFrame = { ...existingFrame };
  if (shouldRemove) delete nextFrame[pathKey];
  else nextFrame[pathKey] = { ...localTransform };

  const next = { ...(overrides ?? {}) };
  if (Object.keys(nextFrame).length === 0) delete next[frameKey];
  else next[frameKey] = nextFrame;
  return Object.keys(next).length > 0 ? next : undefined;
}

/** Copies nested records and matrices so duplicated Layers own independent values. */
export function cloneFlaGraphicInstanceTransformOverrides(
  overrides: FlaGraphicInstanceTransformOverrides | undefined,
): FlaGraphicInstanceTransformOverrides | undefined {
  if (!overrides) return undefined;
  return Object.fromEntries(
    Object.entries(overrides).map(([frameOrdinal, frameOverrides]) => [
      frameOrdinal,
      Object.fromEntries(
        Object.entries(frameOverrides).map(([pathKey, matrix]) => [
          pathKey,
          { ...matrix },
        ]),
      ),
    ]),
  );
}

function collectTransformablePaths(
  structure: FlaGraphicStructure,
): ReadonlyMap<string, ReadonlyMap<string, AffineMatrix2D>> {
  const pathsByFrame = new Map<string, Map<string, AffineMatrix2D>>();
  for (const frame of structure.frames) {
    const validPaths = new Map<string, AffineMatrix2D>();
    const visit = (
      nodes: readonly FlaGraphicStructureNode[],
      parentPath: readonly string[],
    ): void => {
      for (const node of nodes) {
        const path = [...parentPath, node.id];
        if (isFlaGraphicNodeTransformable(node)) {
          validPaths.set(flaGraphicInstanceNodePathKey(path), node.localTransform);
        }
        if (node.type === 'group') {
          visit(node.children, path);
        } else if (node.type === 'symbol') {
          visit(resolveFlaGraphicSymbolChildren(node, structure), path);
        }
      }
    };
    for (const layer of frame.layers) visit(layer.nodes, []);
    pathsByFrame.set(String(frame.ordinal), validPaths);
  }
  return pathsByFrame;
}

/** Drops stale, opaque, and authored-equal entries after a structure update. */
export function pruneFlaGraphicInstanceTransformOverrides(
  overrides: FlaGraphicInstanceTransformOverrides | undefined,
  structure: FlaGraphicStructure,
  extraShapeOverrides?: {
    readonly instanceShapeOverrides?: FlaGraphicShapeOverrides;
    readonly sharedShapeOverrides?: FlaGraphicShapeOverrides;
  },
): FlaGraphicInstanceTransformOverrides | undefined {
  if (!overrides) return undefined;
  const validPathsByFrame = collectTransformablePaths(structure);
  const extraValidPathsByFrame = collectFlaExtractedRegionTransformPaths(
    extraShapeOverrides?.sharedShapeOverrides,
    extraShapeOverrides?.instanceShapeOverrides,
  );
  let changed = false;
  const next: FlaGraphicInstanceTransformOverrides = {};
  for (const [frameOrdinal, frameOverrides] of Object.entries(overrides)) {
    const validPaths = validPathsByFrame.get(frameOrdinal);
    const extraPaths = extraValidPathsByFrame.get(frameOrdinal);
    if (!validPaths && !extraPaths) {
      changed = true;
      continue;
    }
    const kept: Record<string, AffineMatrix2D> = {};
    for (const [pathKey, matrix] of Object.entries(frameOverrides)) {
      const authored = validPaths?.get(pathKey) ?? extraPaths?.get(pathKey);
      if (!authored || matricesEqual(authored, matrix)) {
        changed = true;
        continue;
      }
      kept[pathKey] = matrix;
    }
    if (Object.keys(kept).length > 0) next[frameOrdinal] = kept;
    else if (Object.keys(frameOverrides).length > 0) changed = true;
  }
  if (!changed) return overrides;
  return Object.keys(next).length > 0 ? next : undefined;
}
