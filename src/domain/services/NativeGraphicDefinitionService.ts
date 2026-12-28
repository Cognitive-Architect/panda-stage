import type { NativeSvgPlan } from '../native-graphic-svg';
import type { computeNativeGraphicBoolean, NativeGraphicBooleanOperation } from '../native-graphic-boolean';
import { NativeGraphicDrawingSchema, type NativeGraphicDrawing, type NativeGraphicPaintEdit } from '../models/nativeGraphicDrawing';
import { editNativeGraphicRegion, nativeGraphicContours } from '../native-graphic-drawing';
import { CharacterService } from './CharacterService';
import { mapProjectShotLayers } from './mapProjectShotLayers';
import type { AffineMatrix2D } from '../../shared/affine-matrix';
import { invertAffineMatrix, multiplyAffineMatrices } from '../../shared/affine-matrix';
import type { FlaSupportedBlendMode } from '../../shared/fla-blend-mode';
import {
  evaluateFlaGraphicNodeCompositePlan,
  evaluateFlaGraphicVisual,
  type EvaluatedFlaGraphicClipPath,
  type EvaluatedFlaGraphicNode,
} from '../evaluate-fla-graphic';
import {
  cloneFlaEditableShapeRegion,
  storeEditedInstanceDrawings,
  resolveInstanceDrawings,
  computeFlaShapeRegionBounds,
  transformCommands,
  unionFlaShapeRegionBounds,
  type FlaEditableShapeRegion,
  type FlaEditableStroke,
  type FlaGraphicShapeNodeOverride,
  type FlaShapeBounds,
} from '../fla-shape-vector';
import {
  FLA_GRAPHIC_MAX_FRAMES,
  FlaGraphicDefinitionSchema,
  isFlaGraphicDefinition,
  isNativeFlaGraphicDefinition,
  ProjectSchema,
  rebindFlaShapeTweenForReplacedRegion,
  resolveFlaGraphicStableNodeIdentity,
  resolveFlaGraphicTimelineTarget,
  type FlaGraphicDefinition,
  type Project,
} from '../models';
import {
  FlaGraphicStructureSchema,
  isFlaGraphicEditableSubtreeShapeNode,
  resolveFlaGraphicStructureFrame,
  unapplyFlaGraphicSubtreeViewBox,
  type FlaGraphicStructure,
  type FlaGraphicStructureFrame,
  type FlaGraphicStructureLayer,
  type FlaGraphicStructureNode,
} from '../models/flaGraphicStructure';
import { scanAnimationDefinitionReferences, scanAssetReferences } from '../validators/referenceScanner';
import { LayerServiceError } from './LayerService';
import { doFlaGraphicNodePathsOverlap, flaGraphicNodePathsEqual } from './flaGraphicSubtreeParts';

/** Native Definitions follow the same common canvas/timing contract as source-backed ones. */
export const NATIVE_GRAPHIC_SOURCE_FPS = 24;
export const NATIVE_GRAPHIC_LAYER_NAME = '原生内容';
const NATIVE_GRAPHIC_DEFAULT_NAME = '原生元件';
const NAME_MAX_LENGTH = 200;
const IDENTITY_MATRIX: AffineMatrix2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

/** One supported static clip Shape, in the source Definition's world space. */
interface ResolvedLeafClipShape {
  readonly shapeId: string;
  readonly pathData: readonly string[];
  readonly worldTransform: AffineMatrix2D;
}

interface ResolvedLeafClipPath {
  readonly shapes: readonly ResolvedLeafClipShape[];
}

type StructureClipPaths = NonNullable<FlaGraphicStructureNode['clipPaths']>;

interface ResolvedVectorLeaf {
  readonly kind: 'vector';
  readonly label: string;
  readonly worldTransform: AffineMatrix2D;
  readonly baseViewBox: FlaShapeBounds;
  readonly regions: readonly FlaEditableShapeRegion[];
  readonly residueStrokes: readonly FlaEditableStroke[];
  readonly defsSvg?: string;
  readonly clipPaths: readonly ResolvedLeafClipPath[];
  readonly blendMode?: FlaSupportedBlendMode;
}

interface ResolvedBitmapLeaf {
  readonly kind: 'bitmap';
  readonly label: string;
  readonly worldTransform: AffineMatrix2D;
  readonly assetId: string;
  readonly assetName: string;
  readonly width: number;
  readonly height: number;
  readonly clipPaths: readonly ResolvedLeafClipPath[];
}

// An imported, untouched Shape already has an independent vector drawing.
// Retain that drawing until the creator edits it, just like the source instance.
interface ResolvedSvgLeaf extends Omit<ResolvedVectorLeaf, 'regions' | 'residueStrokes' | 'defsSvg'> {
  readonly fallbackAssetId: string;
  readonly coveragePathData?: string[];
  readonly coverageZeroAlphaColors?: (string | null)[];
}

type ResolvedContentLeaf = ResolvedVectorLeaf | ResolvedSvgLeaf | ResolvedBitmapLeaf;

export interface CreateNativeGraphicInput {
  /** Shot that owns the Layer instance the selection was made on. */
  readonly shotId: string;
  readonly layerId: string;
  /** Frame ordinal the source selection was resolved against. */
  readonly frameOrdinal: number;
  readonly nodePaths: readonly (readonly string[])[];
  readonly name?: string;
  readonly createId?: () => string;
}

export interface CreateNativeGraphicResult {
  readonly project: Project;
  readonly animationId: string;
  readonly name: string;
}

export interface DuplicateNativeGraphicInput {
  readonly animationId: string;
  readonly name?: string;
  readonly createId?: () => string;
}

export interface DeleteNativeGraphicInput {
  readonly animationId: string;
}

export interface ReleasedNativeGraphicAsset {
  readonly assetId: string;
  readonly name: string;
}

export interface DeleteNativeGraphicResult {
  readonly project: Project;
  /** Media that is no longer referenced anywhere after deletion (it is kept in the library). */
  readonly releasedAssets: readonly ReleasedNativeGraphicAsset[];
}

export interface NativeGraphicNodeTarget {
  readonly animationId: string;
  readonly frameOrdinal: number;
  readonly nodePath: readonly string[];
}

/**
 * A legal content source accepted by the native Definition authoring service.
 *
 * - `graphic-node`: a real node address inside an existing structured Graphic
 *   Definition (editable vector Shape or already-bound media node).
 * - `media-asset`: an existing project image asset, used as already-bound media.
 *   It is never turned into a fabricated FLA archive or an empty placeholder.
 *
 * The node source stays address-based (`animationId` / `frameOrdinal` /
 * `nodePath`); the target is re-resolved from the live Project when the write
 * runs, so a cancelled or stale picker selection never writes elsewhere.
 */
export type NativeGraphicNodeSource =
  | {
      /** Historical node source shape; omitted `kind` keeps old callers working. */
      readonly kind?: 'graphic-node';
      readonly animationId: string;
      readonly frameOrdinal: number;
      readonly nodePath: readonly string[];
    }
  | {
      readonly kind: 'media-asset';
      readonly assetId: string;
    };

export interface NativeGraphicNodeSourceSummary {
  /** Number of editable leaves the source resolves to (a Group may resolve many). */
  readonly leafCount: number;
  readonly kinds: readonly ('vector' | 'bitmap')[];
}

export interface AddNativeGraphicNodeInput {
  readonly animationId: string;
  /** Played/exposure cell or authored frame ordinal; writes hit the authored frame. */
  readonly frameOrdinal: number;
  /**
   * Target content layer inside the authoritative authored frame. Omitted keeps
   * the historical first-layer default; the value is re-validated on write.
   */
  readonly layerIndex?: number;
  /** Source editable node/media to copy into the native Definition. */
  readonly source: NativeGraphicNodeSource;
  /** Insert after this sibling node path; omitted appends to the end. */
  readonly afterNodePath?: readonly string[];
  readonly createId?: () => string;
}

export interface AddNativeGraphicNodeResult {
  readonly project: Project;
  readonly nodePath: readonly string[];
  /** Layer that received the new content (validated authored-frame layer). */
  readonly layerIndex: number;
  /** Authored keyframe ordinal that actually owns the new content. */
  readonly authoredFrameOrdinal: number;
}

export interface ReplaceNativeGraphicNodeInput extends NativeGraphicNodeTarget {
  readonly source: NativeGraphicNodeSource;
}

export interface MoveNativeGraphicNodeInput extends NativeGraphicNodeTarget {
  /** +1 draws the node in front of its next sibling; -1 behind its previous sibling. */
  readonly direction: 1 | -1;
}

function uniqueDefinitionName(project: Project, baseName: string): string {
  const base = baseName.trim().slice(0, NAME_MAX_LENGTH) || NATIVE_GRAPHIC_DEFAULT_NAME;
  const existing = new Set(project.animations.map((animation) => animation.name.toLocaleLowerCase()));
  if (!existing.has(base.toLocaleLowerCase())) return base;
  for (let counter = 2; counter <= 10_000; counter += 1) {
    const suffix = ` (${counter})`;
    const candidate = `${base.slice(0, NAME_MAX_LENGTH - suffix.length)}${suffix}`;
    if (!existing.has(candidate.toLocaleLowerCase())) return candidate;
  }
  throw new LayerServiceError('NATIVE_GRAPHIC_NAME_CONFLICT', '无法生成唯一的元件名称。');
}

function matrixTranslation(matrix: AffineMatrix2D, x: number, y: number): AffineMatrix2D {
  return { ...matrix, tx: matrix.tx - x, ty: matrix.ty - y };
}

function finiteMatrix(matrix: AffineMatrix2D): AffineMatrix2D {
  return {
    a: matrix.a,
    b: matrix.b,
    c: matrix.c,
    d: matrix.d,
    tx: matrix.tx,
    ty: matrix.ty,
  };
}

function cloneStroke(stroke: FlaEditableStroke): FlaEditableStroke {
  return { ...stroke, commands: stroke.commands.map((command) => ({ ...command })) };
}

function cloneRegion(region: FlaEditableShapeRegion): FlaEditableShapeRegion {
  return cloneFlaEditableShapeRegion(region);
}

interface ContentAabb {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

function expandAabb(
  aabb: ContentAabb | null,
  matrix: AffineMatrix2D,
  rect: { x: number; y: number; width: number; height: number },
): ContentAabb {
  const corners: readonly [number, number][] = [
    [rect.x, rect.y],
    [rect.x + rect.width, rect.y],
    [rect.x, rect.y + rect.height],
    [rect.x + rect.width, rect.y + rect.height],
  ];
  let { minX, minY, maxX, maxY } = aabb ?? {
    minX: Number.POSITIVE_INFINITY,
    minY: Number.POSITIVE_INFINITY,
    maxX: Number.NEGATIVE_INFINITY,
    maxY: Number.NEGATIVE_INFINITY,
  };
  for (const [x, y] of corners) {
    const worldX = matrix.a * x + matrix.c * y + matrix.tx;
    const worldY = matrix.b * x + matrix.d * y + matrix.ty;
    if (!Number.isFinite(worldX) || !Number.isFinite(worldY)) continue;
    if (worldX < minX) minX = worldX;
    if (worldY < minY) minY = worldY;
    if (worldX > maxX) maxX = worldX;
    if (worldY > maxY) maxY = worldY;
  }
  return { minX, minY, maxX, maxY };
}

function leafContentRect(leaf: ResolvedContentLeaf): { x: number; y: number; width: number; height: number } | null {
  if (leaf.kind === 'bitmap') {
    if (leaf.width <= 0 || leaf.height <= 0) return null;
    return { x: 0, y: 0, width: leaf.width, height: leaf.height };
  }
  if ('fallbackAssetId' in leaf) return leaf.baseViewBox;
  const bounds = unionFlaShapeRegionBounds(leaf.regions, leaf.residueStrokes);
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return null;
  // `leaf.worldTransform` is already the content's visual matrix (the viewBox
  // origin was removed when the leaf was captured), so region path coordinates
  // are measured without subtracting `baseViewBox` a second time (#1510 U1).
  return {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
  };
}

/**
 * Converts an evaluated leaf's visible matrix into the authored matrix a new
 * native node stores (#1510 U1).
 *
 * The evaluator composes a subtree Shape's `fallbackViewBox` origin into
 * `worldTransform`, and a native leaf re-applies its own viewBox through
 * `applyFlaGraphicSubtreeViewBox`. Removing that origin exactly once here keeps
 * the copied/created content at the same visible position and bounds instead of
 * drifting by the origin on every extraction. Replacement entry points keep the
 * target's authored placement and must not use this conversion.
 */
function authoredLeafTransform(node: EvaluatedFlaGraphicNode): AffineMatrix2D {
  // Extracted region siblings are evaluated from the same subtree contract with
  // a synthetic source node that the exported helper's editable-Shape guard does
  // not cover, so mirror `applyFlaGraphicSubtreeViewBox`'s own condition.
  const appliedViewBox =
    node.source.type === 'opaque' && node.source.fallbackScope === 'subtree'
      ? node.source.fallbackViewBox
      : undefined;
  if (appliedViewBox && isFlaGraphicEditableSubtreeShapeNode(node.source)) {
    return finiteMatrix(unapplyFlaGraphicSubtreeViewBox(node.source, node.worldTransform));
  }
  if (!appliedViewBox) return finiteMatrix(node.worldTransform);
  return finiteMatrix(
    multiplyAffineMatrices(node.worldTransform, {
      a: 1,
      b: 0,
      c: 0,
      d: 1,
      tx: -appliedViewBox.x,
      ty: -appliedViewBox.y,
    }),
  );
}

function collectEvaluatedNodes(
  layers: readonly { readonly nodes: readonly EvaluatedFlaGraphicNode[] }[],
): EvaluatedFlaGraphicNode[] {
  const nodes: EvaluatedFlaGraphicNode[] = [];
  const walk = (node: EvaluatedFlaGraphicNode): void => {
    nodes.push(node);
    node.children.forEach(walk);
  };
  for (const layer of layers) layer.nodes.forEach(walk);
  return nodes;
}

function findEvaluatedNodeByPath(
  nodes: readonly EvaluatedFlaGraphicNode[],
  path: readonly string[],
): EvaluatedFlaGraphicNode | null {
  return nodes.find((node) => flaGraphicNodePathsEqual(node.path, path)) ?? null;
}

function labelOfNode(node: EvaluatedFlaGraphicNode): string {
  return node.displayName?.trim() || node.regionRef?.trim() || node.source.id;
}

function cloneLeafClipPath(clipPath: EvaluatedFlaGraphicClipPath): ResolvedLeafClipPath {
  return {
    shapes: clipPath.shapes.map((shape) => ({
      shapeId: shape.shapeId,
      pathData: [...shape.pathData],
      worldTransform: finiteMatrix(shape.worldTransform),
    })),
  };
}

/**
 * Supported static clips that a collected leaf must carry into the native
 * Definition: every visual clip path on the leaf plus the ones authored on its
 * (already flattened) ancestors. The innermost/extracted sibling already owns
 * its source node's evaluated clips, so the immediate extracted-region parent is
 * not inherited twice (#1510 U2).
 */
function inheritedLeafClipPaths(input: {
  readonly nodesByPath: ReadonlyMap<string, EvaluatedFlaGraphicNode>;
  readonly node: EvaluatedFlaGraphicNode;
}): ResolvedLeafClipPath[] {
  const own = input.node.clipPaths.map(cloneLeafClipPath);
  const extractedFromKey = input.node.extractedFromNodePath
    ? JSON.stringify(input.node.extractedFromNodePath)
    : null;
  const inherited: ResolvedLeafClipPath[] = [];
  const leafBlend = evaluateFlaGraphicNodeCompositePlan(input.node).blendMode;
  for (let depth = 1; depth < input.node.path.length; depth += 1) {
    const ancestorPath = input.node.path.slice(0, depth);
    const ancestor = input.nodesByPath.get(JSON.stringify(ancestorPath));
    if (!ancestor) continue;
    if (ancestor.source.type === 'symbol') {
      assertAncestorCompositeFlattenable(ancestor);
    }
    if (JSON.stringify(ancestorPath) === extractedFromKey) continue;
    // The renderer composites a clipped ancestor into a separate scratch
    // canvas. Flattening its blended child would change the blend backdrop,
    // even if the ancestor itself has normal opacity/color/blend settings.
    if (ancestor.clipPaths.length > 0 && leafBlend !== 'normal') {
      throw new LayerServiceError(
        'NATIVE_GRAPHIC_COMPOSITE_UNSUPPORTED',
        `所选内容位于带裁剪的分组或元件“${labelOfNode(ancestor)}”内，展平会改变混合模式的合成范围和外观；请改选不受其影响的内容。`,
      );
    }
    inherited.push(...ancestor.clipPaths.map(cloneLeafClipPath));
  }
  return [...inherited, ...own];
}

/**
 * Native leaf nodes can carry their own paint and an opaque node can keep its
 * own blend mode, but the structure has no opacity/RGB/RGBA/blend owner for a
 * flattened ancestor composite. Silently dropping it would change the visible
 * appearance, so the source is refused locally with an explicit reason while
 * healthy sources stay editable (#1510 U2).
 */
function assertAncestorCompositeFlattenable(ancestor: EvaluatedFlaGraphicNode): void {
  const plan = evaluateFlaGraphicNodeCompositePlan(ancestor);
  const flattened: string[] = [];
  if (plan.opacity !== 1) flattened.push('不透明度');
  if (plan.rgbTransform || plan.rgbaTransform) flattened.push('颜色变换');
  if (plan.blendMode !== 'normal') flattened.push('混合模式');
  if (flattened.length === 0) return;
  throw new LayerServiceError(
    'NATIVE_GRAPHIC_COMPOSITE_UNSUPPORTED',
    `所选内容位于带${flattened.join('、')}合成的元件“${labelOfNode(ancestor)}”内，展平为原生内容会改变外观；请先解除该合成，或改选不受其影响的内容。`,
  );
}

function collectContentLeaves(input: {
  readonly project: Project;
  readonly evaluatedNodes: readonly EvaluatedFlaGraphicNode[];
  readonly nodePath: readonly string[];
}): ResolvedContentLeaf[] {
  const selected = findEvaluatedNodeByPath(input.evaluatedNodes, input.nodePath);
  if (!selected) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_SELECTION_INVALID',
      '所选节点在当前元件结构中不存在，请重新选择后再试。',
    );
  }
  const nodesByPath = new Map<string, EvaluatedFlaGraphicNode>();
  for (const candidate of input.evaluatedNodes) {
    nodesByPath.set(JSON.stringify(candidate.path), candidate);
  }
  const leaves: ResolvedContentLeaf[] = [];
  const visited = new Set<string>();
  const collect = (node: EvaluatedFlaGraphicNode): void => {
    const key = JSON.stringify(node.path);
    if (visited.has(key)) return;
    visited.add(key);
    const source = node.source;
    if (node.vectorVisual) {
      const hasVectorContent =
        node.vectorVisual.regions.length > 0 ||
        (node.vectorVisual.residueStrokes?.length ?? 0) > 0;
      if (!hasVectorContent) return;
      leaves.push({
        kind: 'vector',
        label: labelOfNode(node),
        worldTransform: authoredLeafTransform(node),
        baseViewBox: { ...node.vectorVisual.baseViewBox },
        regions: node.vectorVisual.regions.map(cloneRegion),
        residueStrokes: (node.vectorVisual.residueStrokes ?? []).map(cloneStroke),
        ...(node.vectorVisual.defsSvg ? { defsSvg: node.vectorVisual.defsSvg } : {}),
        clipPaths: inheritedLeafClipPaths({ nodesByPath, node }),
        // Opaque nodes own a supported blend mode, so a source Shape's own
        // blend is preserved losslessly instead of being dropped.
        ...(source.type === 'opaque' && source.blendMode
          ? { blendMode: source.blendMode }
          : {}),
      });
      return;
    }
    if (isFlaGraphicEditableSubtreeShapeNode(source) && source.fallbackAssetId && source.fallbackViewBox &&
        input.project.assets.some(asset => asset.id === source.fallbackAssetId &&
          asset.kind === 'image' && asset.mimeType === 'image/svg+xml')) {
      leaves.push({
        kind: 'vector',
        label: labelOfNode(node),
        worldTransform: authoredLeafTransform(node),
        baseViewBox: { ...source.fallbackViewBox },
        fallbackAssetId: source.fallbackAssetId,
        ...(source.coveragePathData ? { coveragePathData: source.coveragePathData } : {}),
        ...(source.coverageZeroAlphaColors ? { coverageZeroAlphaColors: source.coverageZeroAlphaColors } : {}),
        clipPaths: inheritedLeafClipPaths({ nodesByPath, node }),
        ...(source.blendMode ? { blendMode: source.blendMode } : {}),
      });
      return;
    }
    if (source.type === 'bitmap') {
      if (!source.assetId) {
        throw new LayerServiceError(
          'NATIVE_GRAPHIC_MEDIA_UNRESOLVED',
          `所选媒体“${source.bitmapRef}”尚未绑定项目素材，无法创建原生元件。`,
        );
      }
      const asset = input.project.assets.find(
        (candidate) => candidate.id === source.assetId && candidate.kind === 'image',
      );
      if (!asset || asset.kind !== 'image') {
        throw new LayerServiceError(
          'NATIVE_GRAPHIC_MEDIA_UNRESOLVED',
          `所选媒体“${source.bitmapRef}”对应的项目素材缺失，无法创建原生元件。`,
        );
      }
      leaves.push({
        kind: 'bitmap',
        label: asset.name || source.bitmapRef,
        worldTransform: authoredLeafTransform(node),
        assetId: asset.id,
        assetName: asset.name,
        width: asset.width ?? 0,
        height: asset.height ?? 0,
        clipPaths: inheritedLeafClipPaths({ nodesByPath, node }),
      });
      return;
    }
    if (source.type === 'group' || source.type === 'symbol') {
      for (const child of node.children) collect(child);
      return;
    }
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_SOURCE_NODE_NOT_EDITABLE',
      `所选内容“${labelOfNode(node)}”不是可编辑的矢量形状或已绑定媒体，无法创建原生元件。`,
    );
  };
  collect(selected);
  // Extracted shape-region siblings belong to the selected shape node but are
  // flattened next to it in the evaluated tree.
  for (const candidate of input.evaluatedNodes) {
    if (
      candidate.extractedFromNodePath &&
      flaGraphicNodePathsEqual(candidate.extractedFromNodePath, input.nodePath)
    ) {
      collect(candidate);
    }
  }
  if (leaves.length === 0) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_SELECTION_INVALID',
      `所选内容“${labelOfNode(selected)}”没有可复制的矢量绘制内容或已绑定媒体。`,
    );
  }
  return leaves;
}

function resolveNativeDefinition(project: Project, animationId: string): {
  readonly index: number;
  readonly definition: FlaGraphicDefinition;
} {
  const index = project.animations.findIndex((candidate) => candidate.id === animationId);
  if (index < 0) {
    throw new LayerServiceError('NATIVE_GRAPHIC_DEFINITION_NOT_FOUND', '找不到指定的元件定义。');
  }
  const definition = project.animations[index]!;
  if (!isFlaGraphicDefinition(definition) || !definition.structure) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_SOURCE_REQUIRED',
      '当前元件没有可编辑的结构数据。',
    );
  }
  return { index, definition };
}

function resolveNativeEditableDefinition(project: Project, animationId: string): {
  readonly index: number;
  readonly definition: FlaGraphicDefinition;
} {
  const resolved = resolveNativeDefinition(project, animationId);
  if (!isNativeFlaGraphicDefinition(resolved.definition)) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_NOT_NATIVE',
      '该操作只支持原生元件；来源型 FLA 元件保持只读结构。',
    );
  }
  return resolved;
}

function requireFrame(definition: FlaGraphicDefinition, frameOrdinal: number): void {
  if (!definition.structure?.frames.some((frame) => frame.ordinal === frameOrdinal)) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_FRAME_REQUIRED',
      '所选元件帧不存在，请重新选择后再试。',
    );
  }
}

/**
 * Re-expresses a leaf's supported static clips for the new/replaced native node
 * (#1510 U2). `leaf.worldTransform` is the source content's visible matrix, so
 * `targetLocalMatrix * inverse(leaf.worldTransform)` is exactly the rigid
 * mapping that carries the clip with the content to its new authored placement.
 * Storing the parent-local form keeps the clip attached to the new node's
 * parent (including Group ancestors) instead of a stale Definition position.
 */
function mapLeafClipPaths(input: {
  readonly leaf: ResolvedContentLeaf;
  readonly targetLocalMatrix: AffineMatrix2D;
  readonly parentAuthoredWorld: AffineMatrix2D;
}): StructureClipPaths | undefined {
  if (input.leaf.clipPaths.length === 0) return undefined;
  const inverseSource = invertAffineMatrix(input.leaf.worldTransform);
  if (!inverseSource) return undefined;
  const contentMapping = multiplyAffineMatrices(input.targetLocalMatrix, inverseSource);
  return input.leaf.clipPaths.map((clipPath) => ({
    shapes: clipPath.shapes.map((shape) => {
      const parentLocalTransform = multiplyAffineMatrices(
        contentMapping,
        shape.worldTransform,
      );
      return {
        shapeId: shape.shapeId,
        worldTransform: finiteMatrix(
          multiplyAffineMatrices(input.parentAuthoredWorld, parentLocalTransform),
        ),
        parentLocalTransform: finiteMatrix(parentLocalTransform),
        pathData: [...shape.pathData],
      };
    }),
  }));
}

function buildNativeNodeFromLeaf(
  leaf: ResolvedContentLeaf,
  id: string,
  drawOrder: number,
  localTransform: AffineMatrix2D,
  parentAuthoredWorld: AffineMatrix2D,
): { readonly node: FlaGraphicStructureNode; readonly shapeOverride?: FlaGraphicShapeNodeOverride } {
  const clipPaths = mapLeafClipPaths({
    leaf,
    targetLocalMatrix: localTransform,
    parentAuthoredWorld,
  });
  if (leaf.kind === 'bitmap') {
    return {
      node: {
        type: 'bitmap',
        id,
        authored: 'native',
        drawOrder,
        localTransform: finiteMatrix(localTransform),
        bitmapRef: leaf.assetName.trim().slice(0, 1_000) || '原生媒体',
        assetId: leaf.assetId,
        ...(clipPaths ? { clipPaths } : {}),
      },
    };
  }
  const node: FlaGraphicStructureNode = {
    type: 'opaque',
    id,
    authored: 'native',
    drawOrder,
    localTransform: finiteMatrix(localTransform),
    opaqueKind: 'shape',
    fallbackScope: 'subtree',
    fallbackViewBox: { ...leaf.baseViewBox },
    ...(clipPaths ? { clipPaths } : {}),
    ...(leaf.blendMode ? { blendMode: leaf.blendMode } : {}),
  };
  if ('fallbackAssetId' in leaf) {
    return { node: {
      ...node, fallbackAssetId: leaf.fallbackAssetId,
      ...(leaf.coveragePathData ? { coveragePathData: [...leaf.coveragePathData] } : {}),
      ...(leaf.coverageZeroAlphaColors ? { coverageZeroAlphaColors: [...leaf.coverageZeroAlphaColors] } : {}),
    } };
  }
  return {
    node,
    shapeOverride: {
      baseViewBox: { ...leaf.baseViewBox },
      regions: leaf.regions.map(cloneRegion),
      excludedRegionRefs: [],
      extractedRegions: [],
      ...(leaf.residueStrokes.length > 0
        ? { residueStrokes: leaf.residueStrokes.map(cloneStroke) }
        : {}),
      ...(leaf.defsSvg ? { sourceDefsSvg: leaf.defsSvg } : {}),
    } satisfies FlaGraphicShapeNodeOverride,
  };
}

function newNativeNodeId(createId: () => string): string {
  return `native-${createId()}`.slice(0, 1_000);
}

function requireEditableFlaGraphicSource(
  layer: Project['shots'][number]['layers'][number],
  project: Project,
): FlaGraphicDefinition {
  if (layer.source.kind !== 'animation') {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_SOURCE_REQUIRED',
      '请选择一个 FLA Graphic 动画图层的可编辑结构节点。',
    );
  }
  const animationId = layer.source.animationId;
  const definition = project.animations.find(
    (candidate) => candidate.id === animationId,
  );
  if (!definition || !isFlaGraphicDefinition(definition) || !definition.structure) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_SOURCE_REQUIRED',
      '当前图层未关联可编辑的结构化 Graphic，无法创建原生元件。',
    );
  }
  return definition;
}

function resolvedLeavesForNode(input: {
  readonly project: Project;
  readonly definition: FlaGraphicDefinition;
  readonly frameOrdinal: number;
  readonly nodePath: readonly string[];
  readonly instanceTransformOverrides?: Parameters<typeof evaluateFlaGraphicVisual>[0]['instanceTransformOverrides'];
  readonly instanceShapeOverrides?: Parameters<typeof evaluateFlaGraphicVisual>[0]['instanceShapeOverrides'];
}): ResolvedContentLeaf[] {
  requireFrame(input.definition, input.frameOrdinal);
  const evaluated = evaluateFlaGraphicVisual({
    definition: input.definition,
    frameOrdinal: input.frameOrdinal,
    mode: 'instance',
    ...(input.instanceTransformOverrides
      ? { instanceTransformOverrides: input.instanceTransformOverrides }
      : {}),
    ...(input.instanceShapeOverrides
      ? { instanceShapeOverrides: input.instanceShapeOverrides }
      : {}),
  });
  if (!evaluated?.layers) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_SELECTION_INVALID',
      '当前元件帧没有可复制的结构内容。',
    );
  }
  return collectContentLeaves({
    project: input.project,
    evaluatedNodes: collectEvaluatedNodes(evaluated.layers),
    nodePath: input.nodePath,
  });
}

function contentBounds(leaves: readonly ResolvedContentLeaf[]): ContentAabb {
  let aabb: ContentAabb | null = null;
  for (const leaf of leaves) {
    const rect = leafContentRect(leaf);
    if (!rect) {
      throw new LayerServiceError(
        'NATIVE_GRAPHIC_SELECTION_INVALID',
        `所选内容“${leaf.label}”没有可测量的绘制范围，无法创建原生元件。`,
      );
    }
    aabb = expandAabb(aabb, leaf.worldTransform, rect);
  }
  if (
    !aabb ||
    !Number.isFinite(aabb.minX) ||
    !Number.isFinite(aabb.minY) ||
    !Number.isFinite(aabb.maxX) ||
    !Number.isFinite(aabb.maxY) ||
    aabb.maxX - aabb.minX <= 0 ||
    aabb.maxY - aabb.minY <= 0
  ) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_SELECTION_INVALID',
      '所选内容的绘制范围无效，无法创建原生元件。',
    );
  }
  return aabb;
}

function insertShapeOverride(
  overrides: Record<string, Record<string, FlaGraphicShapeNodeOverride>>,
  frameOrdinal: number,
  nodePath: readonly string[],
  override: FlaGraphicShapeNodeOverride,
): Record<string, Record<string, FlaGraphicShapeNodeOverride>> {
  const frameKey = String(frameOrdinal);
  const next = { ...overrides };
  next[frameKey] = { ...(next[frameKey] ?? {}), [JSON.stringify(nodePath)]: override };
  return next;
}

function removeShapeOverridePaths(
  overrides: Record<string, Record<string, FlaGraphicShapeNodeOverride>>,
  removedPath: readonly string[],
): Record<string, Record<string, FlaGraphicShapeNodeOverride>> {
  const result: Record<string, Record<string, FlaGraphicShapeNodeOverride>> = {};
  for (const [frameKey, frameMap] of Object.entries(overrides)) {
    const nextFrame: Record<string, FlaGraphicShapeNodeOverride> = {};
    for (const [pathKey, nodeOverride] of Object.entries(frameMap)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(pathKey);
      } catch {
        continue;
      }
      if (!Array.isArray(parsed) || !parsed.every((entry): entry is string => typeof entry === 'string')) {
        continue;
      }
      const underRemoved = parsed.length >= removedPath.length &&
        removedPath.every((id, index) => parsed[index] === id);
      if (!underRemoved) nextFrame[pathKey] = nodeOverride;
    }
    if (Object.keys(nextFrame).length > 0) result[frameKey] = nextFrame;
  }
  return result;
}

interface StructureNodeLocation {
  readonly layerIndex: number;
  readonly parentPath: readonly string[];
  readonly siblings: readonly FlaGraphicStructureNode[];
  readonly index: number;
}

function locateNodeInFrame(
  structure: FlaGraphicStructure,
  frameOrdinal: number,
  nodePath: readonly string[],
): StructureNodeLocation | null {
  const frame = structure.frames.find((candidate) => candidate.ordinal === frameOrdinal);
  if (!frame || nodePath.length === 0) return null;
  const head = nodePath[0]!;
  const rest = nodePath.slice(1);
  for (const [layerIndex, layer] of frame.layers.entries()) {
    const index = layer.nodes.findIndex((node) => node.id === head);
    if (index < 0) continue;
    if (rest.length === 0) {
      return { layerIndex, parentPath: [], siblings: layer.nodes, index };
    }
    let current: FlaGraphicStructureNode = layer.nodes[index]!;
    const parentPath: string[] = [head];
    while (rest.length > 0) {
      const nextId = rest.shift()!;
      if (current.type === 'group') {
        const nextIndex = current.children.findIndex((node) => node.id === nextId);
        if (nextIndex < 0) return null;
        if (rest.length === 0) {
          return {
            layerIndex,
            parentPath: [...parentPath],
            siblings: current.children,
            index: nextIndex,
          };
        }
        parentPath.push(nextId);
        current = current.children[nextIndex]!;
        continue;
      }
      return null;
    }
  }
  return null;
}

/**
 * Authored world matrix of the parent container holding a located node. Native
 * replacement targets are top-level nodes or Group children (`locateNodeInFrame`
 * only descends Groups), so composing authored Group matrices is exact and the
 * carried clips can be stored relative to that parent (#1510 U2).
 */
function authoredParentWorld(
  structure: FlaGraphicStructure,
  frameOrdinal: number,
  parentPath: readonly string[],
): AffineMatrix2D {
  if (parentPath.length === 0) return IDENTITY_MATRIX;
  const frame = structure.frames.find((candidate) => candidate.ordinal === frameOrdinal);
  if (!frame) return IDENTITY_MATRIX;
  let world = IDENTITY_MATRIX;
  let nodes: readonly FlaGraphicStructureNode[] = frame.layers.flatMap((layer) => layer.nodes);
  for (const id of parentPath) {
    const node = nodes.find((candidate) => candidate.id === id);
    if (!node) return IDENTITY_MATRIX;
    world = multiplyAffineMatrices(world, node.localTransform);
    nodes = node.type === 'group' ? node.children : [];
  }
  return world;
}

function replaceSiblingsInStructure(
  structure: FlaGraphicStructure,
  frameOrdinal: number,
  location: StructureNodeLocation,
  nextSiblings: readonly FlaGraphicStructureNode[],
): FlaGraphicStructure {
  const frame = structure.frames.find((candidate) => candidate.ordinal === frameOrdinal);
  if (!frame) return structure;
  const frames = structure.frames.map((candidate) => {
    if (candidate.ordinal !== frameOrdinal) return candidate;
    const layers = [...candidate.layers];
    const layer = layers[location.layerIndex]!;
    if (location.parentPath.length === 0) {
      layers[location.layerIndex] = { ...layer, nodes: [...nextSiblings] };
      return { ...candidate, layers };
    }
    const updateChildren = (
      nodes: readonly FlaGraphicStructureNode[],
      path: readonly string[],
    ): FlaGraphicStructureNode[] | null => {
      if (path.length === 0) return [...nextSiblings];
      const [head, ...rest] = path;
      const index = nodes.findIndex((node) => node.id === head);
      if (index < 0) return null;
      const target = nodes[index]!;
      if (target.type !== 'group') return null;
      const children = updateChildren(target.children, rest);
      if (!children) return null;
      const next = [...nodes];
      next[index] = { ...target, children };
      return next;
    };
    const nextNodes = updateChildren(layer.nodes, location.parentPath);
    if (!nextNodes) return candidate;
    layers[location.layerIndex] = { ...layer, nodes: nextNodes };
    return { ...candidate, layers };
  });
  return { ...structure, frames };
}

function reindexDrawOrder(nodes: readonly FlaGraphicStructureNode[]): FlaGraphicStructureNode[] {
  return nodes.map((node, index) => (node.drawOrder === index ? node : { ...node, drawOrder: index }));
}

/** A true authoring canvas: no external FLA, bitmap, or synthetic file. */
export function createBlankNativeGraphicDefinition(project: Project, input: {
  name?: string; width: number; height: number; createId?: () => string;
}): CreateNativeGraphicResult {
  const createId = input.createId ?? (() => crypto.randomUUID());
  const name = uniqueDefinitionName(project, input.name?.trim() || NATIVE_GRAPHIC_DEFAULT_NAME);
  const { width, height } = input;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width > 8192 || height > 8192)
    throw new Error('画布宽高须为 1–8192 的整数。');
  const canvas = { width, height };
  const durationMs = 1000 / NATIVE_GRAPHIC_SOURCE_FPS;
  const definition = FlaGraphicDefinitionSchema.parse({
    id: createId(), kind: 'fla-graphic', name, durationMs,
    source: { origin: 'native', targetKind: 'graphic-symbol', targetName: name,
      startFrameIndex: 0, endFrameIndex: 0, sourceFps: NATIVE_GRAPHIC_SOURCE_FPS,
      canvas, anchor: { x: 0, y: 0 }, documentCanvas: canvas },
    frames: [{ ordinal: 0, sourceFrameIndex: 0, sourceViewport: { x: 0, y: 0, ...canvas },
      offset: { x: 0, y: 0 }, startMs: 0, durationMs, createdBySequenceImport: false }],
    structure: { version: 1, frames: [{ ordinal: 0, layers: [{ name: NATIVE_GRAPHIC_LAYER_NAME, nodes: [] }] }] },
  });
  return { animationId: definition.id, name, project: ProjectSchema.parse({ ...project, animations: [...project.animations, definition] }) };
}

/** Install a checked SVG plan as one native authoring change. The source file is never retained. */
export function createNativeGraphicFromSvgPlan(project: Project, plan: NativeSvgPlan, input: {
  name?: string; createId?: () => string;
} = {}): CreateNativeGraphicResult {
  if (!plan.shapes.length) throw new Error('没有兼容的 SVG 几何，工程未更改。');
  const created = createBlankNativeGraphicDefinition(project, { ...input, width: plan.width, height: plan.height });
  const { definition } = resolveNativeEditableDefinition(created.project, created.animationId);
  const createId = input.createId ?? (() => crypto.randomUUID());
  const structure = definition.structure!;
  const frame = structure.frames[0]!;
  const byPath: Record<string, FlaGraphicShapeNodeOverride> = {};
  const nodes: FlaGraphicStructureNode[] = [];
  const groups = new Map<number, Extract<FlaGraphicStructureNode, { type: 'group' }>>();
  for (const shape of plan.shapes) {
    const path: string[] = [];
    let siblings = nodes;
    for (const group of shape.groups ?? []) {
      let parent = groups.get(group.key);
      if (!parent) {
        parent = { type: 'group', id: newNativeNodeId(createId), authored: 'native', groupId: group.label,
          localTransform: finiteMatrix(group.matrix), drawOrder: siblings.length, children: [] };
        siblings.push(parent);
        groups.set(group.key, parent);
      }
      path.push(parent.id);
      siblings = parent.children;
    }
    const id = newNativeNodeId(createId);
    const region = shape.region;
    const baseViewBox = { ...region.bounds, width: Math.max(1, region.bounds.width), height: Math.max(1, region.bounds.height) };
    const built = buildNativeNodeFromLeaf({ kind: 'vector', label: shape.label, worldTransform: shape.matrix,
      baseViewBox, regions: [region], residueStrokes: [], clipPaths: [] }, id, siblings.length, shape.localMatrix ?? shape.matrix, IDENTITY_MATRIX);
    byPath[JSON.stringify([...path, id])] = built.shapeOverride!;
    siblings.push(built.node);
  }
  const next = FlaGraphicStructureSchema.parse({ ...structure, frames: [{ ...frame, layers: [{ ...frame.layers[0], nodes }] }] });
  return { ...created, project: commitNativeStructure(created.project, created.animationId, next, { '0': byPath }) };
}

export function setNativeGraphicDrawing(project: Project, input: { animationId: string; frameOrdinal: number; layerIndex?: number;
  nodePath?: readonly string[]; regionRef?: string; drawing: NativeGraphicDrawing;
  geometryOnly?: boolean; paintEdits?: readonly NativeGraphicPaintEdit[]; createId?: () => string }) {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  const { frame, authoredOrdinal } = requireNativeAuthoredFrame(definition, input.frameOrdinal);
  const structure = definition.structure!;
  const layerIndex = input.layerIndex ?? 0;
  const drawing = NativeGraphicDrawingSchema.parse(input.drawing);
  const contours = nativeGraphicContours(drawing.geometry);
  const shapeId = input.nodePath?.at(-1) ?? newNativeNodeId(input.createId ?? (() => crypto.randomUUID()));
  const previous = input.nodePath && locateNodeInFrame(structure, authoredOrdinal, input.nodePath);
  if (input.nodePath && (!previous || previous.siblings[previous.index]?.type !== 'opaque'))
    throw new Error('所选作者帧的形状已不存在。');
  const original = previous ? previous.siblings[previous.index] : undefined;
  const existing = definition.flaGraphicSharedShapeOverrides?.[String(authoredOrdinal)]?.[JSON.stringify(input.nodePath)];
  const authored = input.regionRef ? existing?.regions.find(row => row.regionRef === input.regionRef) :
    existing?.regions.length === 1 ? existing.regions[0] : undefined;
  if (previous && (!authored || existing?.extractedRegions.length))
    throw new Error('此节点不是可直接重画的原生轮廓，请用现有的区域钢笔和顶点工具。');
  if (!previous && (input.regionRef || input.geometryOnly || input.paintEdits !== undefined))
    throw new Error('改点或局部改色前，请先选定现有的样式区。');
  if (!previous && !frame.layers[layerIndex]) throw new Error('找不到当前作者帧的图形图层。');
  const region: FlaEditableShapeRegion = authored && (input.geometryOnly || input.paintEdits !== undefined) ?
    editNativeGraphicRegion(authored, drawing, input.geometryOnly ? [] : input.paintEdits ?? []) : {
    regionRef: authored?.regionRef ?? 'native-outline',
    fill: { kind: 'solid', color: drawing.fill ?? '#000000', opacity: drawing.fill ? drawing.opacity : 0, fillRule: 'nonzero' },
    contours,
    strokes: drawing.stroke ? contours.map(contour => ({ color: drawing.stroke!.color, lineWidth: drawing.stroke!.width,
      opacity: drawing.opacity, lineCap: 'round', lineJoin: 'round', miterLimit: 4, closed: contour.closed, commands: contour.commands })) : [],
    bounds: { x: 0, y: 0, width: 1, height: 1 },
  };
  const calculated = computeFlaShapeRegionBounds(region);
  region.bounds = calculated ? { ...calculated, width: Math.max(1, calculated.width), height: Math.max(1, calculated.height) } : region.bounds;
  const nodePath = input.nodePath ?? [shapeId];
  if (previous && original && existing && authored) {
    const regions = existing.regions.map(row => row.regionRef === authored.regionRef ? region : row);
    const baseViewBox = unionFlaShapeRegionBounds(regions) ?? existing.baseViewBox;
    const next = replaceSiblingsInStructure(structure, authoredOrdinal, previous, previous.siblings.map((row, index) =>
      index === previous.index ? { ...original, fallbackViewBox: baseViewBox } : row));
    const overrides = insertShapeOverride(definition.flaGraphicSharedShapeOverrides ?? {}, authoredOrdinal, nodePath, {
      ...existing, baseViewBox, regions,
    });
    return { animationId: definition.id, authoredFrameOrdinal: authoredOrdinal, nodePath,
      project: commitNativeStructure(project, definition.id, next, overrides) };
  }
  const built = buildNativeNodeFromLeaf({ kind: 'vector', label: '原生轮廓', worldTransform: IDENTITY_MATRIX,
    baseViewBox: region.bounds, regions: [region], residueStrokes: [], clipPaths: [] },
    shapeId, frame.layers[layerIndex]!.nodes.length, IDENTITY_MATRIX, IDENTITY_MATRIX);
  const nextStructure = FlaGraphicStructureSchema.parse({ ...structure, frames: structure.frames.map(row => row.ordinal === authoredOrdinal ? {
      ...row, layers: row.layers.map((layer, i) => i === layerIndex ? { ...layer, nodes: [...layer.nodes, built.node] } : layer),
    } : row) });
  const overrides = insertShapeOverride(definition.flaGraphicSharedShapeOverrides ?? {}, authoredOrdinal, nodePath, built.shapeOverride!);
  return { animationId: definition.id, authoredFrameOrdinal: authoredOrdinal, nodePath, project: commitNativeStructure(project, definition.id, nextStructure, overrides) };
}

export function editNativeGraphicBoolean(compute: typeof computeNativeGraphicBoolean, project: Project,
  input: { animationId: string; frameOrdinal: number;
  leftPath: readonly string[]; rightPath: readonly string[]; operation: NativeGraphicBooleanOperation; apply?: boolean }) {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  const { authoredOrdinal } = requireNativeAuthoredFrame(definition, input.frameOrdinal);
  const structure = definition.structure!;
  if (doFlaGraphicNodePathsOverlap(input.leftPath, input.rightPath)) throw new Error('请选择两条不同的轮廓，不要选择存在包含关系的节点。');
  const operand = (nodePath: readonly string[]) => {
    const location = locateNodeInFrame(structure, authoredOrdinal, nodePath);
    const node = location?.siblings[location.index];
    const shape = definition.flaGraphicSharedShapeOverrides?.[String(authoredOrdinal)]?.[JSON.stringify(nodePath)];
    if (!location || node?.type !== 'opaque' || node.opaqueKind !== 'shape' || !shape?.regions.length ||
      node.clipPaths?.length || shape.extractedRegions.length || shape.excludedRegionRefs.length || shape.residueStrokes?.length) {
      throw new Error('布尔运算只接受同一作者帧内没有遮罩或提取区域的可编辑闭合形状。');
    }
    const world = multiplyAffineMatrices(authoredParentWorld(structure, authoredOrdinal, location.parentPath), node.localTransform);
    return { location, node, shape, world };
  };
  const a = operand(input.leftPath), b = operand(input.rightPath);
  const inverse = invertAffineMatrix(a.world);
  if (!inverse || !invertAffineMatrix(b.world)) throw new Error('所选轮廓的变换不可反算，请使用非零缩放。');
  const inLeft = multiplyAffineMatrices(inverse, b.world);
  const right = b.shape.regions.map(region => {
    const contours = region.contours.map(contour => ({ ...contour, commands: transformCommands(contour.commands, inLeft) }));
    const strokes = region.strokes.map(stroke => ({ ...stroke, commands: transformCommands(stroke.commands, inLeft) }));
    return { ...region, contours, strokes, bounds: computeFlaShapeRegionBounds({ contours, strokes }) };
  });
  const result = compute(a.shape.regions, right, input.operation);
  const bounds = result.length ? unionFlaShapeRegionBounds(result) : undefined;
  const changesLeft = JSON.stringify(result) !== JSON.stringify(a.shape.regions);
  const track = (path: readonly string[]) => resolveFlaGraphicTimelineTarget(structure, authoredOrdinal, path);
  const first = track(input.leftPath), second = track(input.rightPath);
  const invalidated = (structure.shapeTweenTracks ?? []).filter(row => {
    if ((resolveFlaGraphicStructureFrame(structure, row.target.sourceFrameOrdinal)?.authoredOrdinal ??
      row.target.sourceFrameOrdinal) !== authoredOrdinal) return false;
    const matches = (target: typeof first) => target?.trackId === row.target.nodeTrackId &&
      target?.ownerKind === row.target.ownerKind && (target.ownerSymbolDefId ?? undefined) === (row.target.ownerSymbolDefId ?? undefined);
    if (matches(second)) return true;
    if (!matches(first) || !changesLeft) return false;
    const previous = a.shape.regions.find(region => region.regionRef === row.target.regionRef);
    const after = result.find(region => region.regionRef === row.target.regionRef);
    return JSON.stringify(previous?.contours) !== JSON.stringify(after?.contours);
  }).map(row => row.tweenId);
  const report = { authoredFrameOrdinal: authoredOrdinal, leftPath: [...input.leftPath], rightPath: [...input.rightPath],
    regions: result, invalidatedTweenIds: invalidated, empty: result.length === 0 };
  if (!input.apply || !bounds || !result.length) return { ...report, project };
  const nextNode = { ...a.node, fallbackViewBox: bounds };
  let nextStructure = replaceSiblingsInStructure(structure, authoredOrdinal, a.location,
    a.location.siblings.map((node, i) => i === a.location.index ? nextNode : node));
  const nextRight = locateNodeInFrame(nextStructure, authoredOrdinal, input.rightPath);
  if (!nextRight) throw new Error('第二条路径在预演后失效；原图未改。');
  nextStructure = replaceSiblingsInStructure(nextStructure, authoredOrdinal, nextRight,
    reindexDrawOrder(nextRight.siblings.filter((_, i) => i !== nextRight.index)));
  if (invalidated.length && nextStructure.shapeTweenTracks) {
    nextStructure = { ...nextStructure, shapeTweenTracks: nextStructure.shapeTweenTracks.filter(row => !invalidated.includes(row.tweenId)) };
  }
  const previous = definition.flaGraphicSharedShapeOverrides ?? {};
  const withoutRight = removeShapeOverridePathsInFrame(previous, authoredOrdinal, input.rightPath);
  const overrides = insertShapeOverride(withoutRight, authoredOrdinal, input.leftPath, {
    ...a.shape, baseViewBox: bounds, regions: result,
  });
  let clean = pruneReplacedPathInstanceOverrides(project, definition.id, authoredOrdinal, input.rightPath);
  if (changesLeft) clean = pruneReplacedPathInstanceOverrides(clean, definition.id, authoredOrdinal, input.leftPath);
  return { ...report, project: commitNativeStructure(clean, definition.id, nextStructure, overrides) };
}

export function attachNativeGraphicPart(project: Project, input: { animationId: string; characterId: string; partName: string;
  x: number; y: number; partId?: string; createId?: () => string }) {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  const actor = project.characters.find(row => row.id === input.characterId);
  if (actor?.mode !== 'adaptive-parts') throw new Error('请选择已装配的分件角色。');
  if (!definition.structure?.frames.some(frame => frame.layers.some(layer => layer.nodes.length))) {
    throw new Error('请至少画好一个可装配的图形。');
  }
  const service = new CharacterService();
  const authored = service.getAdaptivePartsDefinition(project, actor.id);
  const existing = input.partId ? authored.parts.find(row => row.partId === input.partId) : undefined;
  if (input.partId && !existing) throw new Error('该装配槽不属于所选演员。');
  const id = existing?.partId ?? (input.createId ?? (() => crypto.randomUUID()))();
  const transform = { ...IDENTITY_MATRIX, tx: input.x, ty: input.y };
  const part = {
    ...existing, partId: id, assetId: undefined, imageMapping: undefined,
    source: existing?.source ?? { kind: 'manual' as const, sourceId: 'native-graphic:' + id },
    displayName: input.partName, visualSource: { kind: 'fla-graphic' as const, animationId: definition.id },
    restTransform: existing?.restTransform ?? transform, sourceRestTransform: existing?.sourceRestTransform ?? transform,
    drawOrder: existing?.drawOrder ?? Math.max(-1, ...authored.parts.map(row => row.drawOrder)) + 1,
    visible: existing?.visible ?? true,
  };
  return { partId: id, project: service.applyAdaptivePartsDefinition(project, actor.id, {
    ...authored, parts: existing ? authored.parts.map(row => row.partId === id ? part : row) : [...authored.parts, part],
  }) };
}

/**
 * Creates a reusable native Graphic Definition from editable vector shapes or
 * bound media of an existing FLA Graphic instance. The new Definition is
 * authored content: nodes get fresh author ids, frames carry the common timing
 * contract, and no external FLA path or fabricated media is recorded.
 */
export function createNativeGraphicDefinitionFromNodes(
  project: Project,
  input: CreateNativeGraphicInput,
): CreateNativeGraphicResult {
  const shot = project.shots.find((candidate) => candidate.id === input.shotId);
  if (!shot) {
    throw new LayerServiceError('SHOT_NOT_FOUND', '找不到要编辑的镜头。');
  }
  const layer = shot.layers.find((candidate) => candidate.id === input.layerId);
  if (!layer) {
    throw new LayerServiceError('LAYER_NOT_FOUND', '找不到要编辑的图层。');
  }
  const sourceDefinition = requireEditableFlaGraphicSource(layer, project);
  requireFrame(sourceDefinition, input.frameOrdinal);
  if (input.nodePaths.length === 0) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_SELECTION_EMPTY',
      '请先选择至少一个可编辑的矢量形状或已绑定媒体。',
    );
  }
  for (let left = 0; left < input.nodePaths.length; left += 1) {
    for (let right = left + 1; right < input.nodePaths.length; right += 1) {
      if (doFlaGraphicNodePathsOverlap(input.nodePaths[left]!, input.nodePaths[right]!)) {
        throw new LayerServiceError(
          'NATIVE_GRAPHIC_SELECTION_OVERLAP',
          '所选内容之间存在包含关系，请只保留彼此独立的节点。',
        );
      }
    }
  }

  const leaves = input.nodePaths.flatMap((nodePath) =>
    resolvedLeavesForNode({
      project,
      definition: sourceDefinition,
      frameOrdinal: input.frameOrdinal,
      nodePath,
      ...(layer.flaGraphicInstanceTransformOverrides
        ? { instanceTransformOverrides: layer.flaGraphicInstanceTransformOverrides }
        : {}),
      ...(layer.flaGraphicInstanceShapeOverrides
        ? { instanceShapeOverrides: layer.flaGraphicInstanceShapeOverrides }
        : {}),
    }),
  );
  const bounds = contentBounds(leaves);
  const canvas = {
    width: bounds.maxX - bounds.minX,
    height: bounds.maxY - bounds.minY,
  };

  const createId = input.createId ?? (() => crypto.randomUUID());
  const nodes: FlaGraphicStructureNode[] = [];
  let shapeOverrides: Record<string, Record<string, FlaGraphicShapeNodeOverride>> = {};
  leaves.forEach((leaf, index) => {
    const nodeId = newNativeNodeId(createId);
    const shifted = matrixTranslation(leaf.worldTransform, bounds.minX, bounds.minY);
    const built = buildNativeNodeFromLeaf(leaf, nodeId, index, shifted, IDENTITY_MATRIX);
    nodes.push(built.node);
    if (built.shapeOverride) {
      shapeOverrides = insertShapeOverride(shapeOverrides, 0, [nodeId], built.shapeOverride);
    }
  });

  const frameDurationMs = 1_000 / NATIVE_GRAPHIC_SOURCE_FPS;
  const suggestedName = input.name?.trim() ||
    leaves.map((leaf) => leaf.label).join(' + ').slice(0, NAME_MAX_LENGTH) ||
    NATIVE_GRAPHIC_DEFAULT_NAME;
  const name = uniqueDefinitionName(project, suggestedName);
  const structure = FlaGraphicStructureSchema.parse({
    version: 1,
    frames: [{ ordinal: 0, layers: [{ name: NATIVE_GRAPHIC_LAYER_NAME, nodes }] }],
  });
  const definition = FlaGraphicDefinitionSchema.parse({
    id: createId(),
    name,
    kind: 'fla-graphic',
    source: {
      origin: 'native',
      targetKind: 'graphic-symbol',
      targetName: name,
      startFrameIndex: 0,
      endFrameIndex: 0,
      sourceFps: NATIVE_GRAPHIC_SOURCE_FPS,
      canvas,
      anchor: { x: 0, y: 0 },
      documentCanvas: canvas,
    },
    durationMs: frameDurationMs,
    frames: [{
      ordinal: 0,
      sourceFrameIndex: 0,
      sourceViewport: { x: 0, y: 0, width: canvas.width, height: canvas.height },
      offset: { x: 0, y: 0 },
      startMs: 0,
      durationMs: frameDurationMs,
      createdBySequenceImport: false,
    }],
    structure,
    ...(Object.keys(shapeOverrides).length > 0
      ? { flaGraphicSharedShapeOverrides: shapeOverrides }
      : {}),
  });
  const nextProject = ProjectSchema.parse({
    ...project,
    animations: [...project.animations, definition],
  });
  return { project: nextProject, animationId: definition.id, name };
}

/** Duplicates a native Definition with a new id/name; instances of the copy diverge. */
export function duplicateNativeGraphicDefinition(
  project: Project,
  input: DuplicateNativeGraphicInput,
): CreateNativeGraphicResult {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  const copy = independentDefinition(project, definition, input);
  const nextProject = ProjectSchema.parse({
    ...project,
    animations: [...project.animations, copy],
  });
  return { project: nextProject, animationId: copy.id, name: copy.name };
}

export function canCopyGraphicStructure(definition: FlaGraphicDefinition): boolean {
  const frames = definition.structure?.frames;
  return Boolean(frames && frames.length === definition.frames.length &&
    frames.every((frame, index) => frame.ordinal === index));
}

function independentDefinition(
  project: Project, definition: FlaGraphicDefinition, input: DuplicateNativeGraphicInput,
): FlaGraphicDefinition {
  if (!canCopyGraphicStructure(definition)) {
    throw new LayerServiceError('NATIVE_GRAPHIC_SOURCE_REQUIRED', '有些帧只有原图。请先重新导入完整动作，再建立可编辑副本。');
  }
  const name = uniqueDefinitionName(project, input.name?.trim() || `${definition.name} 副本`);
  const copy = { ...definition, id: input.createId?.() ?? crypto.randomUUID(), name };
  if (definition.source.origin === 'native') return copy;
  delete copy.sourceLayerEvidence;

  // The original owns the FLA and rendered frame media. The private definition
  // plays the same structured parts, registration and timing on every frame.
  const source = { ...definition.source, origin: 'native' as const, targetKind: 'graphic-symbol' as const, targetName: name };
  delete source.basename;
  delete source.sha256;
  delete source.renderTargetId;
  delete source.sourceLibraryItemName;
  const frames = definition.frames.map(frame => {
    const geometry = { ...frame, createdBySequenceImport: false };
    delete geometry.assetId;
    delete geometry.sha256;
    return geometry;
  });
  return { ...copy, source, frames };
}

export interface DuplicateNativeGraphicDefinitionForInstanceInput {
  readonly animationId: string;
  readonly shotId: string;
  readonly layerId: string;
  readonly name?: string;
  readonly createId?: () => string;
}

export interface DuplicateNativeGraphicDefinitionForInstanceResult {
  readonly project: Project;
  readonly animationId: string;
  readonly name: string;
  /** Instance layer whose source was re-pointed to the independent copy. */
  readonly layerId: string;
}

/**
 * Explicit "make this instance independent" operation (#1506 / #1488 entry).
 *
 * Point the instance and its playback keys to a private native copy.
 * Keep the shared definition and the other instances on the original.
 */
export function duplicateNativeGraphicDefinitionForInstance(
  project: Project,
  input: DuplicateNativeGraphicDefinitionForInstanceInput,
): DuplicateNativeGraphicDefinitionForInstanceResult {
  const shot = project.shots.find((candidate) => candidate.id === input.shotId);
  if (!shot) {
    throw new LayerServiceError('SHOT_NOT_FOUND', '找不到目标镜头。');
  }
  const layerIndex = shot.layers.findIndex((candidate) => candidate.id === input.layerId);
  const layer = layerIndex >= 0 ? shot.layers[layerIndex]! : null;
  if (!layer) {
    throw new LayerServiceError('LAYER_NOT_FOUND', '找不到当前图形实例图层。');
  }
  if (layer.source.kind !== 'animation' || layer.source.animationId !== input.animationId) {
    throw new LayerServiceError(
      'ANIMATION_LAYER_REQUIRED',
      '当前图层已不再引用该图形元件，请重新选择实例后再建立独立副本。',
    );
  }
  if (layer.locked) {
    throw new LayerServiceError('LAYER_LOCKED', '当前实例图层已锁定，无法建立独立副本。');
  }
  const { definition } = resolveNativeDefinition(project, input.animationId);
  const copy = independentDefinition(project, definition, input);
  const nextShots = project.shots.map((candidate) =>
    candidate.id !== input.shotId
      ? candidate
      : {
          ...candidate,
          layers: candidate.layers.map((entry, index) =>
            index !== layerIndex
              ? entry
              : {
                  ...entry,
                  source: {
                    ...entry.source,
                    animationId: copy.id,
                  },
                },
          ),
          timelineEvents: candidate.timelineEvents.map(event =>
            event.layerId === input.layerId && (event.type === 'graphic-frame' || event.type === 'graphic-playback') &&
            event.animationId === input.animationId ? { ...event, animationId: copy.id } : event),
        },
  );
  return {
    project: ProjectSchema.parse({
      ...project,
      animations: [...project.animations, copy],
      shots: nextShots,
    }),
    animationId: copy.id,
    name: copy.name,
    layerId: input.layerId,
  };
}

function structuralAssetIds(definition: FlaGraphicDefinition): string[] {
  const ids = new Set<string>();
  const visit = (nodes: readonly FlaGraphicStructureNode[]): void => {
    for (const node of nodes) {
      if (node.type === 'bitmap' && node.assetId) ids.add(node.assetId);
      if (node.type === 'opaque' && node.fallbackAssetId) ids.add(node.fallbackAssetId);
      if (node.type === 'group') visit(node.children);
      if (node.type === 'symbol') visit(node.children ?? []);
    }
  };
  for (const frame of definition.structure?.frames ?? []) {
    for (const layer of frame.layers) visit(layer.nodes);
  }
  for (const frame of definition.frames) {
    if (frame.assetId) ids.add(frame.assetId);
  }
  return [...ids];
}

/**
 * Deletes an unused native Definition. A Definition still referenced by any
 * Layer instance, Character part/face, graphic event, or saved segment is
 * refused with the exact blockers instead of leaving broken references.
 */
export function deleteNativeGraphicDefinition(
  project: Project,
  input: DeleteNativeGraphicInput,
): DeleteNativeGraphicResult {
  const { index, definition } = resolveNativeEditableDefinition(project, input.animationId);
  const references = scanAnimationDefinitionReferences(project, definition.id);
  if (references.length > 0) {
    const listed = references.slice(0, 8).map((reference) => `· ${reference.label}（${reference.path}）`);
    const more = references.length > 8 ? `\n…以及另外 ${references.length - 8} 处引用` : '';
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_IN_USE',
      `元件“${definition.name}”仍被以下内容引用，不能删除：\n${listed.join('\n')}${more}`,
    );
  }
  const candidateAssetIds = structuralAssetIds(definition);
  const nextProject = ProjectSchema.parse({
    ...project,
    animations: project.animations.filter((_candidate, candidateIndex) => candidateIndex !== index),
  });
  const releasedAssets = candidateAssetIds.flatMap((assetId) => {
    if (scanAssetReferences(nextProject, assetId).length > 0) return [];
    const asset = nextProject.assets.find((candidate) => candidate.id === assetId);
    return asset ? [{ assetId, name: asset.name }] : [];
  });
  return { project: nextProject, releasedAssets };
}

function pruneRemovedPathsFromLayers(
  project: Project,
  animationId: string,
  removedPath: readonly string[],
): Project {
  const pathIsUnderRemoved = (candidateKey: string): boolean => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidateKey);
    } catch {
      return false;
    }
    if (!Array.isArray(parsed) || !parsed.every((entry): entry is string => typeof entry === 'string')) {
      return false;
    }
    return parsed.length >= removedPath.length &&
      removedPath.every((id, index) => parsed[index] === id);
  };
  return mapProjectShotLayers(project, (layer) => {
    if (layer.source.kind !== 'animation' || layer.source.animationId !== animationId) return layer;
    let layerChanged = false;
    const nextLayer = { ...layer };
    if (layer.flaGraphicInstanceTransformOverrides) {
      const nextOverrides: typeof layer.flaGraphicInstanceTransformOverrides = {};
      for (const [frameKey, frameOverrides] of Object.entries(layer.flaGraphicInstanceTransformOverrides)) {
        const kept: typeof frameOverrides = {};
        for (const [overrideKey, matrix] of Object.entries(frameOverrides)) {
          if (!pathIsUnderRemoved(overrideKey)) kept[overrideKey] = matrix;
          else layerChanged = true;
        }
        if (Object.keys(kept).length > 0) nextOverrides[frameKey] = kept;
      }
      if (layerChanged) {
        if (Object.keys(nextOverrides).length > 0) nextLayer.flaGraphicInstanceTransformOverrides = nextOverrides;
        else delete nextLayer.flaGraphicInstanceTransformOverrides;
      }
    }
    const drawings = resolveInstanceDrawings(layer.flaGraphicInstanceShapeOverrides);
    if (drawings) {
      let shapeChanged = false;
      const nextShape: NonNullable<typeof layer.flaGraphicInstanceShapeOverrides> = {};
      for (const [frameKey, frameMap] of Object.entries(drawings)) {
        const kept: (typeof frameMap) = {};
        for (const [overrideKey, override] of Object.entries(frameMap)) {
          if (!pathIsUnderRemoved(overrideKey)) kept[overrideKey] = override;
          else shapeChanged = true;
        }
        if (Object.keys(kept).length > 0) nextShape[frameKey] = kept;
      }
      if (shapeChanged) {
        layerChanged = true;
        if (Object.keys(nextShape).length > 0) nextLayer.flaGraphicInstanceShapeOverrides = storeEditedInstanceDrawings(layer.flaGraphicInstanceShapeOverrides, nextShape);
        else delete nextLayer.flaGraphicInstanceShapeOverrides;
      }
    }
    if (layer.flaGraphicInstanceTextOverrides) {
      let textChanged = false;
      const nextText: NonNullable<typeof layer.flaGraphicInstanceTextOverrides> = {};
      for (const [frameKey, frameMap] of Object.entries(layer.flaGraphicInstanceTextOverrides)) {
        const kept: (typeof frameMap) = {};
        for (const [overrideKey, value] of Object.entries(frameMap)) {
          if (!pathIsUnderRemoved(overrideKey)) kept[overrideKey] = value;
          else textChanged = true;
        }
        if (Object.keys(kept).length > 0) nextText[frameKey] = kept;
      }
      if (textChanged) {
        layerChanged = true;
        if (Object.keys(nextText).length > 0) nextLayer.flaGraphicInstanceTextOverrides = nextText;
        else delete nextLayer.flaGraphicInstanceTextOverrides;
      }
    }
    return layerChanged ? nextLayer : layer;
  });
}

function commitNativeStructure(
  project: Project,
  animationId: string,
  nextStructure: FlaGraphicStructure,
  nextShapeOverrides?: Record<string, Record<string, FlaGraphicShapeNodeOverride>>,
): Project {
  const { index, definition } = resolveNativeEditableDefinition(project, animationId);
  const nextDefinition: FlaGraphicDefinition = {
    ...definition,
    structure: nextStructure,
  };
  // `undefined` keeps the existing shared overrides (e.g. a pure sibling reorder);
  // an explicit object replaces them (an empty object removes them all).
  const overrides = nextShapeOverrides === undefined
    ? definition.flaGraphicSharedShapeOverrides
    : Object.keys(nextShapeOverrides).length > 0
      ? nextShapeOverrides
      : undefined;
  if (overrides) {
    nextDefinition.flaGraphicSharedShapeOverrides = overrides;
  } else {
    delete nextDefinition.flaGraphicSharedShapeOverrides;
  }
  const nextAnimations = [...project.animations];
  nextAnimations[index] = nextDefinition;
  return ProjectSchema.parse({ ...project, animations: nextAnimations });
}

/**
 * Resolves an existing project image asset into a legal bound-media leaf. The
 * asset stays the single source of truth: no FLA provenance, frame media, or
 * placeholder bitmap is fabricated here.
 */
function mediaLeafFromAsset(project: Project, assetId: string): ResolvedBitmapLeaf {
  const asset = project.assets.find(
    (candidate) => candidate.id === assetId && candidate.kind === 'image',
  );
  if (!asset || asset.kind !== 'image') {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_MEDIA_UNRESOLVED',
      '找不到所选图片素材，请重新从素材库选择。',
    );
  }
  return {
    kind: 'bitmap',
    label: asset.name || '图片素材',
    worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    assetId: asset.id,
    assetName: asset.name,
    width: asset.width ?? 0,
    height: asset.height ?? 0,
    // A library media asset is used as already-bound media; it carries no
    // authored source clip context.
    clipPaths: [],
  };
}

function editableLeavesFromSource(
  project: Project,
  source: NativeGraphicNodeSource,
): ResolvedContentLeaf[] {
  if (source.kind === 'media-asset') {
    return [mediaLeafFromAsset(project, source.assetId)];
  }
  const { definition } = resolveNativeDefinition(project, source.animationId);
  return resolvedLeavesForNode({
    project,
    definition,
    frameOrdinal: source.frameOrdinal,
    nodePath: source.nodePath,
  });
}

/**
 * UI/validation projection of a picked source. It re-uses the exact resolution
 * path the write uses, so a picker can explain why a source is unusable before
 * the creator confirms and without mutating the Project.
 */
export function describeNativeGraphicNodeSource(
  project: Project,
  source: NativeGraphicNodeSource,
): NativeGraphicNodeSourceSummary {
  const leaves = editableLeavesFromSource(project, source);
  const kinds = new Set<'vector' | 'bitmap'>();
  for (const leaf of leaves) kinds.add(leaf.kind);
  return { leafCount: leaves.length, kinds: [...kinds] };
}

/**
 * Places freshly added bound media at the authored canvas center. Definition
 * coordinates are the Definition's own canvas space, so no foreign scene/Layer
 * transform is imported; replacing a node keeps the node's authored matrix.
 */
function centeredMediaTransform(
  definition: FlaGraphicDefinition,
  leaf: ResolvedContentLeaf,
): AffineMatrix2D {
  if (leaf.kind !== 'bitmap' || leaf.width <= 0 || leaf.height <= 0) {
    return { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
  }
  const canvas = definition.source.canvas;
  if (canvas.width <= 0 || canvas.height <= 0) {
    return { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
  }
  return {
    a: 1,
    b: 0,
    c: 0,
    d: 1,
    tx: (canvas.width - leaf.width) / 2,
    ty: (canvas.height - leaf.height) / 2,
  };
}

/** Removes one native node and its children; referencing instance overrides are pruned. */
export function removeNativeGraphicNode(
  project: Project,
  target: NativeGraphicNodeTarget,
): Project {
  const { definition } = resolveNativeEditableDefinition(project, target.animationId);
  requireFrame(definition, target.frameOrdinal);
  const structure = definition.structure!;
  const location = locateNodeInFrame(structure, target.frameOrdinal, target.nodePath);
  if (!location) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_NODE_NOT_FOUND',
      '找不到要删除的节点，请重新选择。',
    );
  }
  const totalTopLevel = structure.frames
    .find((frame) => frame.ordinal === target.frameOrdinal)!
    .layers.reduce((count, layer) => count + layer.nodes.length, 0);
  if (location.parentPath.length === 0 && totalTopLevel <= 1) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_LAST_NODE',
      '原生元件至少需要保留一个节点。',
    );
  }
  const nextSiblings = reindexDrawOrder([
    ...location.siblings.slice(0, location.index),
    ...location.siblings.slice(location.index + 1),
  ]);
  const nextStructure = replaceSiblingsInStructure(
    structure,
    target.frameOrdinal,
    location,
    nextSiblings,
  );
  const nextShapeOverrides = definition.flaGraphicSharedShapeOverrides
    ? removeShapeOverridePaths(definition.flaGraphicSharedShapeOverrides, target.nodePath)
    : undefined;
  const prunedProject = pruneRemovedPathsFromLayers(project, definition.id, target.nodePath);
  return commitNativeStructure(prunedProject, definition.id, nextStructure, nextShapeOverrides);
}

/** Moves one native node within its sibling order (one authored undo step). */
export function moveNativeGraphicNode(
  project: Project,
  target: MoveNativeGraphicNodeInput,
): Project {
  const { definition } = resolveNativeEditableDefinition(project, target.animationId);
  requireFrame(definition, target.frameOrdinal);
  const structure = definition.structure!;
  const location = locateNodeInFrame(structure, target.frameOrdinal, target.nodePath);
  if (!location) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_NODE_NOT_FOUND',
      '找不到要调整顺序的节点，请重新选择。',
    );
  }
  const nextIndex = location.index + target.direction;
  if (nextIndex < 0 || nextIndex >= location.siblings.length) return project;
  const siblings = [...location.siblings];
  const moved = siblings[location.index]!;
  siblings[location.index] = siblings[nextIndex]!;
  siblings[nextIndex] = moved;
  const nextStructure = replaceSiblingsInStructure(
    structure,
    target.frameOrdinal,
    location,
    reindexDrawOrder(siblings),
  );
  return commitNativeStructure(project, definition.id, nextStructure);
}

/** Copies one editable source node/media into the native Definition as a new node. */
export function addNativeGraphicNode(
  project: Project,
  input: AddNativeGraphicNodeInput,
): AddNativeGraphicNodeResult {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  // Exposure cells may be held; the new content is authored on the real
  // authored keyframe that the cell exposes, never on the cell itself.
  const { frame, authoredOrdinal } = requireNativeAuthoredFrame(definition, input.frameOrdinal);
  const leaves = editableLeavesFromSource(project, input.source);
  const structure = definition.structure!;
  // Historical callers append to the first layer; a creator-selected content
  // layer is validated against the authoritative authored frame.
  const layerIndex = input.layerIndex ?? 0;
  if (
    !Number.isSafeInteger(layerIndex) ||
    layerIndex < 0 ||
    layerIndex >= frame.layers.length
  ) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_LAYER_NOT_FOUND',
      '当前作者帧找不到所选内容图层，请重新选择目标层。',
    );
  }
  const layer = frame.layers[layerIndex]!;
  const createId = input.createId ?? (() => crypto.randomUUID());
  let insertIndex = layer.nodes.length;
  if (input.afterNodePath) {
    const location = locateNodeInFrame(structure, authoredOrdinal, input.afterNodePath);
    if (!location) {
      throw new LayerServiceError(
        'NATIVE_GRAPHIC_NODE_NOT_FOUND',
        '找不到要插入位置的节点，请重新选择。',
      );
    }
    if (location.parentPath.length > 0) {
      throw new LayerServiceError(
        'NATIVE_GRAPHIC_SELECTION_INVALID',
        '仅支持在一级节点之后插入新节点。',
      );
    }
    if (location.layerIndex !== layerIndex) {
      throw new LayerServiceError(
        'NATIVE_GRAPHIC_SELECTION_INVALID',
        '插入位置不在所选目标图层，请重新选择。',
      );
    }
    insertIndex = location.index + 1;
  }
  const newNodes: FlaGraphicStructureNode[] = [];
  let shapeOverrides: Record<string, Record<string, FlaGraphicShapeNodeOverride>> =
    (definition.flaGraphicSharedShapeOverrides ?? {}) as Record<
      string,
      Record<string, FlaGraphicShapeNodeOverride>
    >;
  const newPaths: string[][] = [];
  leaves.forEach((leaf, offset) => {
    const nodeId = newNativeNodeId(createId);
    // Bound media is centered in the Definition's own canvas; graphic-node
    // sources keep their already-resolved Definition-space transform.
    const placement =
      input.source.kind === 'media-asset'
        ? centeredMediaTransform(definition, leaf)
        : leaf.worldTransform;
    const built = buildNativeNodeFromLeaf(
      leaf,
      nodeId,
      insertIndex + offset,
      placement,
      IDENTITY_MATRIX,
    );
    newNodes.push(built.node);
    newPaths.push([nodeId]);
    if (built.shapeOverride) {
      shapeOverrides = insertShapeOverride(
        shapeOverrides,
        authoredOrdinal,
        [nodeId],
        built.shapeOverride,
      );
    }
  });
  const nextNodes = reindexDrawOrder([
    ...layer.nodes.slice(0, insertIndex),
    ...newNodes,
    ...layer.nodes.slice(insertIndex),
  ]);
  const location: StructureNodeLocation = {
    layerIndex,
    parentPath: [],
    siblings: layer.nodes,
    index: insertIndex,
  };
  const nextStructure = replaceSiblingsInStructure(
    structure,
    authoredOrdinal,
    location,
    nextNodes,
  );
  return {
    project: commitNativeStructure(project, definition.id, nextStructure, shapeOverrides),
    nodePath: newPaths[0]!,
    layerIndex,
    authoredFrameOrdinal: authoredOrdinal,
  };
}

/**
 * Removes shape overrides for one node path in exactly one authored frame. The
 * same persisted node identity can carry per-frame content, so other frames'
 * overrides must never be cleared by a frame-local replacement.
 */
function removeShapeOverridePathsInFrame(
  overrides: Record<string, Record<string, FlaGraphicShapeNodeOverride>>,
  frameOrdinal: number,
  removedPath: readonly string[],
): Record<string, Record<string, FlaGraphicShapeNodeOverride>> {
  const frameKey = String(frameOrdinal);
  const frameMap = overrides[frameKey];
  if (!frameMap) return overrides;
  const nextFrame: Record<string, FlaGraphicShapeNodeOverride> = {};
  for (const [pathKey, nodeOverride] of Object.entries(frameMap)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(pathKey);
    } catch {
      continue;
    }
    if (
      !Array.isArray(parsed) ||
      !parsed.every((entry): entry is string => typeof entry === 'string')
    ) {
      continue;
    }
    const underRemoved =
      parsed.length >= removedPath.length &&
      removedPath.every((id, index) => parsed[index] === id);
    if (!underRemoved) nextFrame[pathKey] = nodeOverride;
  }
  const next = { ...overrides };
  if (Object.keys(nextFrame).length > 0) next[frameKey] = nextFrame;
  else delete next[frameKey];
  return next;
}

/**
 * Drops stale instance-only content edits for one replaced node path at one
 * authored frame. The instance transform override is kept (the node identity and
 * authored matrix are preserved), while shape/text edits authored against the
 * removed content can never leak onto the new content. Other nodes, frames, and
 * instances are untouched.
 */
function pruneReplacedPathInstanceOverrides(
  project: Project,
  animationId: string,
  authoredOrdinal: number,
  nodePath: readonly string[],
): Project {
  const frameKey = String(authoredOrdinal);
  const pathKey = [...nodePath];
  const matchesPath = (key: string): boolean => {
    let path: unknown;
    try {
      path = JSON.parse(key);
    } catch {
      return false;
    }
    return (
      Array.isArray(path) &&
      path.length === pathKey.length &&
      path.every((entry, index) => entry === pathKey[index])
    );
  };
  return mapProjectShotLayers(project, (layer) => {
    if (layer.source.kind !== 'animation' || layer.source.animationId !== animationId) {
      return layer;
    }
    const drawings = resolveInstanceDrawings(layer.flaGraphicInstanceShapeOverrides);
    const shapeFrame = drawings?.[frameKey];
    const textFrame = layer.flaGraphicInstanceTextOverrides?.[frameKey];
    const hasShapeEdit = Boolean(shapeFrame && Object.keys(shapeFrame).some(matchesPath));
    const hasTextEdit = Boolean(textFrame && Object.keys(textFrame).some(matchesPath));
    if (!hasShapeEdit && !hasTextEdit) return layer;
    const nextLayer = { ...layer };
    if (hasShapeEdit && drawings) {
      const nextFrame = { ...shapeFrame };
      for (const key of Object.keys(shapeFrame!)) {
        if (matchesPath(key)) delete nextFrame[key];
      }
      const nextShape = { ...drawings };
      if (Object.keys(nextFrame).length > 0) nextShape[frameKey] = nextFrame;
      else delete nextShape[frameKey];
      if (Object.keys(nextShape).length > 0) {
        nextLayer.flaGraphicInstanceShapeOverrides = storeEditedInstanceDrawings(layer.flaGraphicInstanceShapeOverrides, nextShape);
      } else {
        delete nextLayer.flaGraphicInstanceShapeOverrides;
      }
    }
    if (hasTextEdit && layer.flaGraphicInstanceTextOverrides) {
      const nextFrame = { ...textFrame };
      for (const key of Object.keys(textFrame!)) {
        if (matchesPath(key)) delete nextFrame[key];
      }
      const nextText = { ...layer.flaGraphicInstanceTextOverrides };
      if (Object.keys(nextFrame).length > 0) nextText[frameKey] = nextFrame;
      else delete nextText[frameKey];
      if (Object.keys(nextText).length > 0) {
        nextLayer.flaGraphicInstanceTextOverrides = nextText;
      } else {
        delete nextLayer.flaGraphicInstanceTextOverrides;
      }
    }
    return nextLayer;
  });
}

/**
 * Reconciles the Shape Tween tracks attached to the replaced authored frame with
 * the replacement content (#1507 G3, #1508 H2).
 *
 * The replace command is the only boundary that can tell an external content
 * replacement apart from a normal Shape Tween endpoint edit: endpoint authoring
 * writes the authored region and the owning pose together, while a replacement
 * rewrites only the authored region. `replacedRegions` carries the region content
 * actually authored before the replacement, so "content unchanged" means
 * byte-identical pre/post content — not "matches one authored tween pose", which
 * would keep the old style track when the replacement merely equals its other
 * endpoint (#1508 H2). Identical content keeps the track byte-for-byte; a
 * same-geometry replacement with different paint explicitly rebinds the affected
 * poses so the new fill/opacity/stroke is what formal evaluation shows; a
 * geometry replacement leaves the track authored (the evaluator's existing
 * content guard already keeps it inert). Only tracks targeting this authored
 * frame/node/region are considered, so other nodes, frames, Definitions and
 * instances' tracks are never touched.
 */
function reconcileShapeTweensForReplacedContent(input: {
  readonly structure: FlaGraphicStructure;
  readonly authoredOrdinal: number;
  readonly nodePath: readonly string[];
  readonly replacementRegions: readonly FlaEditableShapeRegion[];
  readonly replacedRegions: readonly FlaEditableShapeRegion[];
}): FlaGraphicStructure {
  const tracks = input.structure.shapeTweenTracks;
  if (!tracks || tracks.length === 0 || input.replacementRegions.length === 0) {
    return input.structure;
  }
  const target = resolveFlaGraphicTimelineTarget(
    input.structure,
    input.authoredOrdinal,
    input.nodePath,
  );
  if (!target?.trackId) return input.structure;
  const targetOwnerSymbolDefId = target.ownerSymbolDefId ?? undefined;
  let changed = false;
  const nextTracks = tracks.map((track) => {
    if (track.target.nodeTrackId !== target.trackId) return track;
    if (track.target.ownerKind !== target.ownerKind) return track;
    if ((track.target.ownerSymbolDefId ?? undefined) !== targetOwnerSymbolDefId) return track;
    // A track authored on another exposure cell/frame is out of scope: only the
    // authored frame whose content was actually replaced may be reconciled.
    const authoredFrame = resolveFlaGraphicStructureFrame(
      input.structure,
      track.target.sourceFrameOrdinal,
    );
    const trackAuthoredOrdinal =
      authoredFrame?.authoredOrdinal ?? track.target.sourceFrameOrdinal;
    if (trackAuthoredOrdinal !== input.authoredOrdinal) return track;
    const replacement = input.replacementRegions.find(
      (region) => region.regionRef === track.target.regionRef,
    );
    if (!replacement) return track;
    const replaced = input.replacedRegions.find(
      (region) => region.regionRef === track.target.regionRef,
    );
    const rebound = rebindFlaShapeTweenForReplacedRegion(track, replacement, replaced);
    if (!rebound) return track;
    changed = true;
    return rebound;
  });
  return changed ? { ...input.structure, shapeTweenTracks: nextTracks } : input.structure;
}

/**
 * Reads the region content authored for one node path before a replacement, so
 * the replace command can compare actual pre/post content instead of matching
 * an authored tween pose (#1508 H2).
 */
function authoredShapeRegionsForPath(
  overrides: FlaGraphicDefinition['flaGraphicSharedShapeOverrides'],
  authoredOrdinal: number,
  nodePath: readonly string[],
): readonly FlaEditableShapeRegion[] {
  const override = overrides?.[String(authoredOrdinal)]?.[JSON.stringify(nodePath)];
  return override?.regions ?? [];
}

/**
 * Replaces one native leaf node's content with an editable source shape/media
 * while keeping the node's author identity, draw order, and local matrix.
 *
 * The replaced content registers its own real bounds (`fallbackViewBox` for a
 * Shape, bound media asset for a bitmap) and resource references, so no stale
 * geometry or media of the previous content survives. Only the authored frame's
 * shared Shape override for the replaced path is rewritten; other authored
 * frames, other nodes, other Definitions, and the placement contract stay
 * untouched. Stale instance-only Shape/text edits authored against the removed
 * content are pruned locally; internal-timeline tracks stay identity-based, and
 * Shape Tweens are reconciled at this boundary: an identical/geometry-changed
 * replacement keeps the authored track (the evaluator degrades a geometry
 * mismatch to the authored content instead of silently deleting it), while a
 * same-geometry style replacement explicitly rebinds the affected track's poses
 * to the new paint so the replacement's real fill/opacity/stroke is visible
 * (#1507 G3). "Identical" is decided against the content actually authored before
 * the replacement, never against one authored tween pose, so a replacement that
 * only equals the tween's other endpoint cannot keep its old style track
 * (#1508 H2).
 */
export function replaceNativeGraphicNode(
  project: Project,
  input: ReplaceNativeGraphicNodeInput,
): Project {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  const { authoredOrdinal } = requireNativeAuthoredFrame(definition, input.frameOrdinal);
  const structure = definition.structure!;
  const location = locateNodeInFrame(structure, authoredOrdinal, input.nodePath);
  if (!location) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_NODE_NOT_FOUND',
      '找不到要替换内容的节点，请重新选择。',
    );
  }
  const targetNode = location.siblings[location.index]!;
  if (targetNode.authored !== 'native') {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_NOT_NATIVE',
      '只能替换原生元件内的节点内容。',
    );
  }
  if (targetNode.type === 'group' || targetNode.type === 'symbol') {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_TARGET_NOT_LEAF',
      '只能替换单个形状或媒体叶节点；分组或元件请先解组，避免误删子节点。',
    );
  }
  const leaves = editableLeavesFromSource(project, input.source);
  if (leaves.length !== 1) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_SELECTION_INVALID',
      '替换节点仅支持单个可编辑的矢量形状或已绑定媒体。',
    );
  }
  const leaf = leaves[0]!;
  const built = buildNativeNodeFromLeaf(
    leaf,
    targetNode.id,
    targetNode.drawOrder,
    targetNode.localTransform,
    authoredParentWorld(structure, authoredOrdinal, location.parentPath),
  );
  let shapeOverrides: Record<string, Record<string, FlaGraphicShapeNodeOverride>> =
    removeShapeOverridePathsInFrame(
      (definition.flaGraphicSharedShapeOverrides ?? {}) as Record<
        string,
        Record<string, FlaGraphicShapeNodeOverride>
      >,
      authoredOrdinal,
      input.nodePath,
    );
  // The evaluator reads overrides by the complete path from the frame root,
  // including any Group ancestors, so the new content must be keyed the same way.
  const completePath = [...location.parentPath, targetNode.id];
  if (built.shapeOverride) {
    shapeOverrides = insertShapeOverride(
      shapeOverrides,
      authoredOrdinal,
      completePath,
      built.shapeOverride,
    );
  }
  const siblings = [...location.siblings];
  siblings[location.index] = built.node;
  let nextStructure = replaceSiblingsInStructure(
    structure,
    authoredOrdinal,
    location,
    siblings,
  );
  if (built.shapeOverride) {
    nextStructure = reconcileShapeTweensForReplacedContent({
      structure: nextStructure,
      authoredOrdinal,
      nodePath: completePath,
      replacementRegions: built.shapeOverride.regions,
      // The real pre-replacement content is what proves "content unchanged"
      // (#1508 H2): matching an authored tween pose is not sufficient.
      replacedRegions: authoredShapeRegionsForPath(
        definition.flaGraphicSharedShapeOverrides,
        authoredOrdinal,
        completePath,
      ),
    });
  }
  const prunedProject = pruneReplacedPathInstanceOverrides(
    project,
    definition.id,
    authoredOrdinal,
    input.nodePath,
  );
  return commitNativeStructure(prunedProject, definition.id, nextStructure, shapeOverrides);
}

/* ------------------------------------------------------------------------- *
 * Issue #1453 — native Definition exposure and frame authoring.
 *
 * Exposure is expressed with the existing Definition frame contract: each
 * played frame ordinal is one exposure cell. An authored keyframe owns its
 * layer content; a held cell stores `holdFromOrdinal` and no layers, and the
 * evaluator resolves it to that earlier authored frame. No parallel playhead or
 * second animation container is introduced, and source-backed Definitions never
 * carry hold markers (every operation below refuses them).
 *
 * Reference lifecycle: removing content prunes the referencing instance
 * transform/shape/text overrides, definition shared shape overrides, and node
 * identity aliases (a stale override can therefore never resurrect removed
 * nodes). Internal-timeline tracks are deliberately left inert instead of being
 * rewritten: their identity resolves through a live node, so a track for a
 * removed node is never consulted by the evaluator and stays harmless data
 * until the creator deletes it.
 * ------------------------------------------------------------------------- */

export type NativeGraphicFrameGeometry = Pick<
  FlaGraphicDefinition['frames'][number],
  'sourceViewport' | 'offset'
>;

export interface NativeGraphicExposureFrameInfo {
  readonly ordinal: number;
  /** Authored keyframe supplying this cell's content. */
  readonly authoredOrdinal: number;
  readonly held: boolean;
  /** Authored keyframe with no layer content (e.g. an inserted blank frame). */
  readonly blank: boolean;
  readonly layerCount: number;
}

/** UI projection of the authored exposure cells of a native Definition. */
export function listNativeGraphicExposureFrames(
  definition: FlaGraphicDefinition,
): NativeGraphicExposureFrameInfo[] {
  if (!definition.structure) return [];
  return definition.structure.frames.map((frame) => {
    const resolved = resolveFlaGraphicStructureFrame(definition.structure!, frame.ordinal);
    const authored = resolved?.frame ?? frame;
    return {
      ordinal: frame.ordinal,
      authoredOrdinal: resolved?.authoredOrdinal ?? frame.ordinal,
      held: frame.holdFromOrdinal !== undefined,
      blank: authored.layers.every((layer) => layer.nodes.length === 0),
      layerCount: authored.layers.length,
    };
  });
}

function nativeFrameDurationMs(definition: FlaGraphicDefinition): number {
  return 1_000 / definition.source.sourceFps;
}

/**
 * Rebuild the Definition frame list (and its shared timing contract) from one
 * geometry per played exposure cell. Only native Definitions use this: they
 * never own baked frame media or source frame labels.
 */
function withNativeFrameGeometries(
  definition: FlaGraphicDefinition,
  geometries: readonly NativeGraphicFrameGeometry[],
): FlaGraphicDefinition {
  const frameDurationMs = nativeFrameDurationMs(definition);
  const startFrameIndex = definition.source.startFrameIndex;
  const frames = geometries.map((geometry, index) => ({
    ordinal: index,
    sourceFrameIndex: startFrameIndex + index,
    sourceViewport: { ...geometry.sourceViewport },
    offset: { ...geometry.offset },
    startMs: index * frameDurationMs,
    durationMs: frameDurationMs,
    createdBySequenceImport: false,
  }));
  const next: FlaGraphicDefinition = {
    ...definition,
    source: {
      ...definition.source,
      endFrameIndex: startFrameIndex + geometries.length - 1,
    },
    durationMs: geometries.length * frameDurationMs,
    frames,
  };
  delete next.sourceFrameLabels;
  return next;
}

function frameGeometries(definition: FlaGraphicDefinition): NativeGraphicFrameGeometry[] {
  return definition.frames.map((frame) => ({
    sourceViewport: { ...frame.sourceViewport },
    offset: { ...frame.offset },
  }));
}

function requireNativeAuthoredFrame(
  definition: FlaGraphicDefinition,
  frameOrdinal: number,
): { readonly frame: FlaGraphicStructureFrame; readonly authoredOrdinal: number } {
  if (!definition.structure) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_SOURCE_REQUIRED',
      '当前元件没有可编辑的结构数据。',
    );
  }
  const resolved = resolveFlaGraphicStructureFrame(definition.structure, frameOrdinal);
  if (!resolved) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_FRAME_REQUIRED',
      '所选元件帧不存在，请重新选择后再试。',
    );
  }
  return { frame: resolved.frame, authoredOrdinal: resolved.authoredOrdinal };
}

function replaceStructureFrameContent(
  structure: FlaGraphicStructure,
  authoredOrdinal: number,
  nextFrame: FlaGraphicStructureFrame,
): FlaGraphicStructure {
  return {
    ...structure,
    frames: structure.frames.map((frame) =>
      frame.ordinal === authoredOrdinal ? nextFrame : frame,
    ),
  };
}

function blankFrameLayers(
  sourceLayers: readonly FlaGraphicStructureLayer[],
): FlaGraphicStructureLayer[] {
  const layers = sourceLayers.length > 0
    ? sourceLayers
    : [{ name: NATIVE_GRAPHIC_LAYER_NAME, nodes: [] }];
  return layers.map((layer) => ({ name: layer.name, nodes: [] }));
}

function collectStructureNodeIds(nodes: readonly FlaGraphicStructureNode[]): string[] {
  const ids: string[] = [];
  const visit = (list: readonly FlaGraphicStructureNode[]): void => {
    for (const node of list) {
      ids.push(node.id);
      if (node.type === 'group') visit(node.children);
      else if (node.type === 'symbol' && node.children) visit(node.children);
    }
  };
  visit(nodes);
  return ids;
}

function removeAliasEntries(
  structure: FlaGraphicStructure,
  containerKey: string,
  nodeIds: readonly string[],
): FlaGraphicStructure {
  const aliases = structure.nodeIdentityAliases;
  const container = aliases?.[containerKey];
  if (!aliases || !container) return structure;
  const nextContainer = { ...container };
  for (const nodeId of nodeIds) delete nextContainer[nodeId];
  const nextAliases = { ...aliases };
  if (Object.keys(nextContainer).length === 0) delete nextAliases[containerKey];
  else nextAliases[containerKey] = nextContainer;
  const nextStructure = { ...structure };
  if (Object.keys(nextAliases).length === 0) delete nextStructure.nodeIdentityAliases;
  else nextStructure.nodeIdentityAliases = nextAliases;
  return nextStructure;
}

function removeAliasContainers(
  structure: FlaGraphicStructure,
  containerKeys: readonly string[],
): FlaGraphicStructure {
  const aliases = structure.nodeIdentityAliases;
  if (!aliases) return structure;
  const nextAliases = { ...aliases };
  let changed = false;
  for (const containerKey of containerKeys) {
    if (containerKey in nextAliases) {
      delete nextAliases[containerKey];
      changed = true;
    }
  }
  if (!changed) return structure;
  const nextStructure = { ...structure };
  if (Object.keys(nextAliases).length === 0) delete nextStructure.nodeIdentityAliases;
  else nextStructure.nodeIdentityAliases = nextAliases;
  return nextStructure;
}

function dropShapeOverrideFrames(
  definition: FlaGraphicDefinition,
  frameOrdinals: readonly number[],
): Record<string, Record<string, FlaGraphicShapeNodeOverride>> | undefined {
  const overrides = definition.flaGraphicSharedShapeOverrides;
  if (!overrides) return undefined;
  const removed = new Set(frameOrdinals.map((ordinal) => String(ordinal)));
  const next = Object.fromEntries(
    Object.entries(overrides).filter(([frameKey]) => !removed.has(frameKey)),
  );
  return Object.keys(next).length > 0 ? next : undefined;
}

/** Removes per-instance frame-keyed overrides for exposure cells being cleared. */
function pruneFrameOrdinalOverridesFromLayers(
  project: Project,
  animationId: string,
  frameOrdinals: readonly number[],
): Project {
  if (frameOrdinals.length === 0) return project;
  const removed = new Set(frameOrdinals.map((ordinal) => String(ordinal)));
  const pruneFrameMap = <T>(map: Record<string, T> | undefined): Record<string, T> | undefined => {
    if (!map || !Object.keys(map).some((frameKey) => removed.has(frameKey))) return map;
    const next = Object.fromEntries(
      Object.entries(map).filter(([frameKey]) => !removed.has(frameKey)),
    );
    return Object.keys(next).length > 0 ? next : undefined;
  };
  return mapProjectShotLayers(project, (layer) => {
    if (layer.source.kind !== 'animation' || layer.source.animationId !== animationId) {
      return layer;
    }
    const nextLayer = { ...layer };
    let layerChanged = false;
    const transform = pruneFrameMap(layer.flaGraphicInstanceTransformOverrides);
    if (transform !== layer.flaGraphicInstanceTransformOverrides) {
      layerChanged = true;
      if (transform) nextLayer.flaGraphicInstanceTransformOverrides = transform;
      else delete nextLayer.flaGraphicInstanceTransformOverrides;
    }
    const drawings = resolveInstanceDrawings(layer.flaGraphicInstanceShapeOverrides);
    const shape = pruneFrameMap(drawings);
    if (shape !== drawings) {
      layerChanged = true;
      if (shape) nextLayer.flaGraphicInstanceShapeOverrides = storeEditedInstanceDrawings(layer.flaGraphicInstanceShapeOverrides, shape);
      else delete nextLayer.flaGraphicInstanceShapeOverrides;
    }
    const text = pruneFrameMap(layer.flaGraphicInstanceTextOverrides);
    if (text !== layer.flaGraphicInstanceTextOverrides) {
      layerChanged = true;
      if (text) nextLayer.flaGraphicInstanceTextOverrides = text;
      else delete nextLayer.flaGraphicInstanceTextOverrides;
    }
    return layerChanged ? nextLayer : layer;
  });
}

function commitNativeDefinition(
  project: Project,
  animationId: string,
  mutate: (definition: FlaGraphicDefinition) => FlaGraphicDefinition,
): Project {
  const { index, definition } = resolveNativeEditableDefinition(project, animationId);
  const nextDefinition = mutate(definition);
  if (nextDefinition === definition) return project;
  const nextAnimations = [...project.animations];
  nextAnimations[index] = nextDefinition;
  return ProjectSchema.parse({ ...project, animations: nextAnimations });
}

export interface AddNativeGraphicBlankKeyframeInput {
  readonly animationId: string;
  /** Existing cell to blank, or `frames.length` to append a new blank frame. */
  readonly frameOrdinal: number;
}

export interface AddNativeGraphicBlankKeyframeResult {
  readonly project: Project;
  readonly frameOrdinal: number;
}

/**
 * Inserts a blank authored keyframe at an exposure cell. An existing cell is
 * blanked in place (no ordinal shifting, other frames keep their exact timing);
 * `frameOrdinal === frames.length` appends a new blank authored frame.
 */
export function addNativeGraphicBlankKeyframe(
  project: Project,
  input: AddNativeGraphicBlankKeyframeInput,
): AddNativeGraphicBlankKeyframeResult {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  const frameCount = definition.frames.length;
  if (
    !Number.isSafeInteger(input.frameOrdinal) ||
    input.frameOrdinal < 0 ||
    input.frameOrdinal > frameCount
  ) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_FRAME_ORDINAL_INVALID',
      `空白关键帧位置超出范围（0–${frameCount}）。`,
    );
  }
  const structure = definition.structure!;
  const sourceLayers =
    frameCount === 0
      ? []
      : requireNativeAuthoredFrame(
          definition,
          Math.min(input.frameOrdinal, frameCount - 1),
        ).frame.layers;
  const blankFrame: FlaGraphicStructureFrame = {
    ordinal: input.frameOrdinal,
    layers: blankFrameLayers(sourceLayers),
  };
  const prunedProject = input.frameOrdinal < frameCount
    ? pruneFrameOrdinalOverridesFromLayers(project, definition.id, [input.frameOrdinal])
    : project;
  const nextStructure = input.frameOrdinal < frameCount
    ? removeAliasContainers(
        replaceStructureFrameContent(structure, input.frameOrdinal, blankFrame),
        [`frame:${input.frameOrdinal}`],
      )
    : { ...structure, frames: [...structure.frames, blankFrame] };
  const geometries = [...frameGeometries(definition)];
  if (input.frameOrdinal === frameCount) {
    geometries.push({ ...geometries[geometries.length - 1]! });
  }
  const nextProject = commitNativeDefinition(
    prunedProject,
    definition.id,
    (current) => {
      const nextDefinition = {
        ...withNativeFrameGeometries(current, geometries),
        structure: nextStructure,
      };
      if (input.frameOrdinal < frameCount) {
        const overrides = dropShapeOverrideFrames(current, [input.frameOrdinal]);
        if (overrides) nextDefinition.flaGraphicSharedShapeOverrides = overrides;
        else delete nextDefinition.flaGraphicSharedShapeOverrides;
      }
      return nextDefinition;
    },
  );
  return { project: nextProject, frameOrdinal: input.frameOrdinal };
}

export interface CopyNativeGraphicFrameInput {
  readonly animationId: string;
  /** Played exposure cell whose displayed content is copied. */
  readonly sourceFrameOrdinal: number;
  readonly createId?: () => string;
}

export interface CopyNativeGraphicFrameResult {
  readonly project: Project;
  /** Appended authored frame ordinal. */
  readonly frameOrdinal: number;
}

interface NativeNodeCopyMove {
  readonly fromPathKey: string;
  readonly toPathKey: string;
}

function cloneNativeNodeForCopy(
  node: FlaGraphicStructureNode,
  id: string,
  oldPath: readonly string[],
  newPath: readonly string[],
  createId: () => string,
  moves: NativeNodeCopyMove[],
): FlaGraphicStructureNode {
  const oldPathKey = JSON.stringify(oldPath);
  const newPathKey = JSON.stringify(newPath);
  moves.push({ fromPathKey: oldPathKey, toPathKey: newPathKey });
  if (node.type === 'group') {
    return {
      ...node,
      id,
      groupId: `native-group-${createId()}`.slice(0, 1_000),
      children: node.children.map((child) => {
        const childId = newNativeNodeId(createId);
        return cloneNativeNodeForCopy(
          child,
          childId,
          [...oldPath, child.id],
          [...newPath, childId],
          createId,
          moves,
        );
      }),
    };
  }
  if (node.type === 'symbol' && node.children) {
    return {
      ...node,
      id,
      children: node.children.map((child) => {
        const childId = newNativeNodeId(createId);
        return cloneNativeNodeForCopy(
          child,
          childId,
          [...oldPath, child.id],
          [...newPath, childId],
          createId,
          moves,
        );
      }),
    };
  }
  return { ...node, id };
}

/**
 * Appends a copy of the content displayed at `sourceFrameOrdinal` as a new
 * authored keyframe. Copied nodes get fresh author ids, so they are distinct
 * and independently editable (and, being authored-native, keep a proven
 * `node:<id>` identity for the internal timeline).
 */
export function copyNativeGraphicFrame(
  project: Project,
  input: CopyNativeGraphicFrameInput,
): CopyNativeGraphicFrameResult {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  if (definition.frames.length >= FLA_GRAPHIC_MAX_FRAMES) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_FRAME_LIMIT',
      `原生元件最多支持 ${FLA_GRAPHIC_MAX_FRAMES} 帧，无法继续复制。`,
    );
  }
  const source = requireNativeAuthoredFrame(definition, input.sourceFrameOrdinal);
  const createId = input.createId ?? (() => crypto.randomUUID());
  const moves: NativeNodeCopyMove[] = [];
  const layers = source.frame.layers.map((layer) => ({
    name: layer.name,
    nodes: layer.nodes.map((node) => {
      const nodeId = newNativeNodeId(createId);
      return cloneNativeNodeForCopy(
        node,
        nodeId,
        [node.id],
        [nodeId],
        createId,
        moves,
      );
    }),
  }));
  const frameOrdinal = definition.frames.length;
  const sourceOverrides =
    definition.flaGraphicSharedShapeOverrides?.[String(source.authoredOrdinal)] ?? {};
  const copiedOverrides: Record<string, FlaGraphicShapeNodeOverride> = {};
  for (const move of moves) {
    const override = sourceOverrides[move.fromPathKey];
    if (override) {
      copiedOverrides[move.toPathKey] = JSON.parse(
        JSON.stringify(override),
      ) as FlaGraphicShapeNodeOverride;
    }
  }
  const geometries = frameGeometries(definition);
  geometries.push({ ...geometries[geometries.length - 1]! });
  const nextProject = commitNativeDefinition(project, definition.id, (current) => {
    const nextStructure: FlaGraphicStructure = {
      ...current.structure!,
      frames: [
        ...current.structure!.frames,
        { ordinal: frameOrdinal, layers },
      ],
    };
    const nextOverrides: Record<string, Record<string, FlaGraphicShapeNodeOverride>> = {
      ...(current.flaGraphicSharedShapeOverrides ?? {}),
    };
    if (Object.keys(copiedOverrides).length > 0) {
      nextOverrides[String(frameOrdinal)] = copiedOverrides;
    } else {
      delete nextOverrides[String(frameOrdinal)];
    }
    const nextDefinition = {
      ...withNativeFrameGeometries(current, geometries),
      structure: nextStructure,
    };
    if (Object.keys(nextOverrides).length > 0) {
      nextDefinition.flaGraphicSharedShapeOverrides = nextOverrides;
    } else {
      delete nextDefinition.flaGraphicSharedShapeOverrides;
    }
    return nextDefinition;
  });
  return { project: nextProject, frameOrdinal };
}

export interface NativeGraphicExposureInput {
  readonly animationId: string;
  readonly count: number;
}

export interface ExtendNativeGraphicExposureResult {
  readonly project: Project;
  readonly addedFrames: number;
  /** Authored keyframe held by the appended exposure frames. */
  readonly authoredOrdinal: number;
}

/**
 * Extends the final displayed content by appending held exposure cells. The
 * held cells reference the authored keyframe currently displayed at the end, so
 * every layer of that keyframe (including its authored edits) stays identical
 * across the extended range without duplicating node content.
 */
export function extendNativeGraphicExposure(
  project: Project,
  input: NativeGraphicExposureInput,
): ExtendNativeGraphicExposureResult {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  const count = input.count;
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_EXPOSURE_COUNT_INVALID',
      '延长曝光的帧数必须为正整数。',
    );
  }
  if (definition.frames.length + count > FLA_GRAPHIC_MAX_FRAMES) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_FRAME_LIMIT',
      `原生元件最多支持 ${FLA_GRAPHIC_MAX_FRAMES} 帧，无法延长曝光。`,
    );
  }
  const lastOrdinal = definition.frames.length - 1;
  const { authoredOrdinal } = requireNativeAuthoredFrame(definition, lastOrdinal);
  const structure = definition.structure!;
  const geometries = frameGeometries(definition);
  const appended: FlaGraphicStructureFrame[] = [];
  for (let index = 1; index <= count; index += 1) {
    appended.push({
      ordinal: lastOrdinal + index,
      layers: [],
      holdFromOrdinal: authoredOrdinal,
    });
    geometries.push({ ...geometries[geometries.length - 1]! });
  }
  const nextProject = commitNativeDefinition(project, definition.id, (current) => ({
    ...withNativeFrameGeometries(current, geometries),
    structure: { ...structure, frames: [...structure.frames, ...appended] },
  }));
  return { project: nextProject, addedFrames: count, authoredOrdinal };
}

export interface ShortenNativeGraphicExposureResult {
  readonly project: Project;
  readonly removedFrames: number;
}

/**
 * Shortens exposure by removing trailing held cells. Authored keyframes are
 * never silently deleted: when the final cell is an authored keyframe the
 * operation refuses with an actionable message.
 */
export function shortenNativeGraphicExposure(
  project: Project,
  input: NativeGraphicExposureInput,
): ShortenNativeGraphicExposureResult {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  const count = input.count;
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_EXPOSURE_COUNT_INVALID',
      '缩短曝光的帧数必须为正整数。',
    );
  }
  const structure = definition.structure!;
  let trailingHeld = 0;
  for (let index = structure.frames.length - 1; index >= 0; index -= 1) {
    if (structure.frames[index]!.holdFromOrdinal === undefined) break;
    trailingHeld += 1;
  }
  if (trailingHeld === 0) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_EXPOSURE_NOT_HELD',
      '元件末帧是作者关键帧，没有可缩短的曝光；请先延长曝光，或改为空白关键帧。',
    );
  }
  const removedFrames = Math.min(count, trailingHeld);
  const nextLength = structure.frames.length - removedFrames;
  const removedOrdinals = Array.from(
    { length: removedFrames },
    (_unused, index) => nextLength + index,
  );
  const geometries = frameGeometries(definition).slice(0, nextLength);
  const prunedProject = pruneFrameOrdinalOverridesFromLayers(
    project,
    definition.id,
    removedOrdinals,
  );
  const nextStructure = removeAliasContainers(
    {
      ...structure,
      frames: structure.frames.slice(0, nextLength),
    },
    removedOrdinals.map((ordinal) => `frame:${ordinal}`),
  );
  const overrides = dropShapeOverrideFrames(definition, removedOrdinals);
  const nextProject = commitNativeDefinition(prunedProject, definition.id, (current) => {
    const nextDefinition = {
      ...withNativeFrameGeometries(current, geometries),
      structure: nextStructure,
    };
    if (overrides) nextDefinition.flaGraphicSharedShapeOverrides = overrides;
    else delete nextDefinition.flaGraphicSharedShapeOverrides;
    return nextDefinition;
  });
  return { project: nextProject, removedFrames };
}

function remapAliasContainersByOrdinal(
  structure: FlaGraphicStructure,
  oldToNewOrdinal: ReadonlyMap<number, number | null>,
): FlaGraphicStructure {
  const aliases = structure.nodeIdentityAliases;
  if (!aliases) return structure;
  const nextAliases: Record<string, Record<string, string>> = {};
  for (const [containerKey, value] of Object.entries(aliases)) {
    const match = /^frame:(\d+)$/.exec(containerKey);
    if (!match) {
      nextAliases[containerKey] = value;
      continue;
    }
    const oldOrdinal = Number(match[1]);
    const mapped = oldToNewOrdinal.has(oldOrdinal)
      ? oldToNewOrdinal.get(oldOrdinal)!
      : oldOrdinal;
    if (mapped !== null) {
      nextAliases[`frame:${mapped}`] = value;
    }
  }
  const nextStructure = { ...structure };
  if (Object.keys(nextAliases).length === 0) delete nextStructure.nodeIdentityAliases;
  else nextStructure.nodeIdentityAliases = nextAliases;
  return nextStructure;
}

function remapShapeOverrideFramesByOrdinal(
  definition: FlaGraphicDefinition,
  oldToNewOrdinal: ReadonlyMap<number, number | null>,
): Record<string, Record<string, FlaGraphicShapeNodeOverride>> | undefined {
  const overrides = definition.flaGraphicSharedShapeOverrides;
  if (!overrides) return undefined;
  const next: Record<string, Record<string, FlaGraphicShapeNodeOverride>> = {};
  for (const [frameKey, value] of Object.entries(overrides)) {
    const oldOrdinal = Number(frameKey);
    if (!Number.isSafeInteger(oldOrdinal)) {
      next[frameKey] = value;
      continue;
    }
    const mapped = oldToNewOrdinal.has(oldOrdinal)
      ? oldToNewOrdinal.get(oldOrdinal)!
      : oldOrdinal;
    if (mapped !== null) {
      next[String(mapped)] = value;
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function remapFrameOrdinalOverridesFromLayers(
  project: Project,
  animationId: string,
  oldToNewOrdinal: ReadonlyMap<number, number | null>,
): Project {
  const remapMap = <T>(map: Record<string, T> | undefined): Record<string, T> | undefined => {
    if (!map) return map;
    let changed = false;
    const next: Record<string, T> = {};
    for (const [frameKey, value] of Object.entries(map)) {
      const oldOrdinal = Number(frameKey);
      if (!Number.isSafeInteger(oldOrdinal)) {
        next[frameKey] = value;
        continue;
      }
      const mapped = oldToNewOrdinal.has(oldOrdinal)
        ? oldToNewOrdinal.get(oldOrdinal)!
        : oldOrdinal;
      if (mapped === null) {
        changed = true;
        continue;
      }
      if (mapped !== oldOrdinal) changed = true;
      next[String(mapped)] = value;
    }
    if (!changed) return map;
    return Object.keys(next).length > 0 ? next : undefined;
  };
  return mapProjectShotLayers(project, (layer) => {
    if (layer.source.kind !== 'animation' || layer.source.animationId !== animationId) {
      return layer;
    }
    const nextLayer = { ...layer };
    let layerChanged = false;
    const transform = remapMap(layer.flaGraphicInstanceTransformOverrides);
    if (transform !== layer.flaGraphicInstanceTransformOverrides) {
      layerChanged = true;
      if (transform) nextLayer.flaGraphicInstanceTransformOverrides = transform;
      else delete nextLayer.flaGraphicInstanceTransformOverrides;
    }
    const drawings = resolveInstanceDrawings(layer.flaGraphicInstanceShapeOverrides);
    const shape = remapMap(drawings);
    if (shape !== drawings) {
      layerChanged = true;
      if (shape) nextLayer.flaGraphicInstanceShapeOverrides = storeEditedInstanceDrawings(layer.flaGraphicInstanceShapeOverrides, shape);
      else delete nextLayer.flaGraphicInstanceShapeOverrides;
    }
    const text = remapMap(layer.flaGraphicInstanceTextOverrides);
    if (text !== layer.flaGraphicInstanceTextOverrides) {
      layerChanged = true;
      if (text) nextLayer.flaGraphicInstanceTextOverrides = text;
      else delete nextLayer.flaGraphicInstanceTextOverrides;
    }
    return layerChanged ? nextLayer : layer;
  });
}

export interface InsertNativeGraphicExposureFramesInput {
  readonly animationId: string;
  /** Exposure ordinal whose displayed content is held by the newly inserted frames. */
  readonly atOrdinal: number;
  readonly count: number;
}

export interface InsertNativeGraphicExposureFramesResult {
  readonly project: Project;
  readonly addedFrames: number;
  readonly authoredOrdinal: number;
  readonly insertedAtOrdinal: number;
}

/**
 * Inserts `count` held exposure frames immediately after `atOrdinal` in ANY
 * span (non-tail or tail) of a native Graphic definition. Subsequent authored
 * keyframes, hold references, geometries, aliases, and per-instance overrides
 * shift cleanly by `+count` without duplicating authored node content.
 */
export function insertNativeGraphicExposureFrames(
  project: Project,
  input: InsertNativeGraphicExposureFramesInput,
): InsertNativeGraphicExposureFramesResult {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  const count = input.count;
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_EXPOSURE_COUNT_INVALID',
      '插入曝光的帧数必须为正整数。',
    );
  }
  const structure = definition.structure!;
  const frameCount = structure.frames.length;
  if (
    !Number.isSafeInteger(input.atOrdinal) ||
    input.atOrdinal < 0 ||
    input.atOrdinal >= frameCount
  ) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_FRAME_ORDINAL_INVALID',
      '目标帧超出原生元件范围，无法插入曝光帧。',
    );
  }
  if (frameCount + count > FLA_GRAPHIC_MAX_FRAMES) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_FRAME_LIMIT',
      `原生元件最多支持 ${FLA_GRAPHIC_MAX_FRAMES} 帧，无法插入曝光帧。`,
    );
  }
  const { authoredOrdinal } = requireNativeAuthoredFrame(definition, input.atOrdinal);
  const oldToNew = new Map<number, number | null>();
  for (let i = 0; i < frameCount; i += 1) {
    oldToNew.set(i, i <= input.atOrdinal ? i : i + count);
  }
  const nextFrames: FlaGraphicStructureFrame[] = [];
  const sourceGeometries = frameGeometries(definition);
  const nextGeometries: ReturnType<typeof frameGeometries> = [];
  for (let i = 0; i < frameCount; i += 1) {
    const existing = structure.frames[i]!;
    if (i <= input.atOrdinal) {
      nextFrames.push({ ...existing, ordinal: i });
      nextGeometries.push({ ...sourceGeometries[i]! });
      if (i === input.atOrdinal) {
        for (let k = 1; k <= count; k += 1) {
          nextFrames.push({
            ordinal: i + k,
            layers: [],
            holdFromOrdinal: authoredOrdinal,
          });
          nextGeometries.push({ ...sourceGeometries[i]! });
        }
      }
    } else {
      const remappedHold =
        existing.holdFromOrdinal !== undefined
          ? existing.holdFromOrdinal > input.atOrdinal
            ? existing.holdFromOrdinal + count
            : existing.holdFromOrdinal
          : undefined;
      const shifted: FlaGraphicStructureFrame = {
        ...existing,
        ordinal: i + count,
      };
      if (remappedHold !== undefined) {
        shifted.holdFromOrdinal = remappedHold;
      } else {
        delete shifted.holdFromOrdinal;
      }
      nextFrames.push(shifted);
      nextGeometries.push({ ...sourceGeometries[i]! });
    }
  }
  const remappedProject = remapFrameOrdinalOverridesFromLayers(project, definition.id, oldToNew);
  const nextStructure = remapAliasContainersByOrdinal(
    { ...structure, frames: nextFrames },
    oldToNew,
  );
  const nextOverrides = remapShapeOverrideFramesByOrdinal(definition, oldToNew);
  const nextProject = commitNativeDefinition(remappedProject, definition.id, (current) => {
    const nextDefinition = {
      ...withNativeFrameGeometries(current, nextGeometries),
      structure: nextStructure,
    };
    if (nextOverrides) nextDefinition.flaGraphicSharedShapeOverrides = nextOverrides;
    else delete nextDefinition.flaGraphicSharedShapeOverrides;
    return nextDefinition;
  });
  return {
    project: nextProject,
    addedFrames: count,
    authoredOrdinal,
    insertedAtOrdinal: input.atOrdinal + 1,
  };
}

export interface RemoveNativeGraphicExposureFramesInput {
  readonly animationId: string;
  readonly startOrdinal: number;
  readonly count: number;
  /**
   * When false (default), refuses if the removal range contains an authored
   * keyframe so authored content is never silently deleted.
   */
  readonly allowDeleteAuthoredKeyframes?: boolean;
}

export interface RemoveNativeGraphicExposureFramesResult {
  readonly project: Project;
  readonly removedFrames: number;
}

/**
 * Removes `count` exposure frames starting at `startOrdinal` in ANY span
 * (non-tail or tail) of a native Graphic definition, keeping at least 1 frame.
 * Subsequent ordinals, hold references, aliases, and overrides shift cleanly.
 */
export function removeNativeGraphicExposureFrames(
  project: Project,
  input: RemoveNativeGraphicExposureFramesInput,
): RemoveNativeGraphicExposureFramesResult {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  const count = input.count;
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_EXPOSURE_COUNT_INVALID',
      '删除曝光的帧数必须为正整数。',
    );
  }
  const structure = definition.structure!;
  const frameCount = structure.frames.length;
  if (
    !Number.isSafeInteger(input.startOrdinal) ||
    input.startOrdinal < 0 ||
    input.startOrdinal >= frameCount
  ) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_FRAME_ORDINAL_INVALID',
      '目标帧超出原生元件范围，无法删除曝光帧。',
    );
  }
  const endExclusive = Math.min(frameCount, input.startOrdinal + count);
  const actualCount = endExclusive - input.startOrdinal;
  if (frameCount - actualCount < 1) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_EXPOSURE_NOT_HELD',
      '原生元件至少需要保留 1 帧，无法删除全部帧。',
    );
  }
  const allowAuthored = input.allowDeleteAuthoredKeyframes === true;
  if (!allowAuthored) {
    for (let i = input.startOrdinal; i < endExclusive; i += 1) {
      if (structure.frames[i]!.holdFromOrdinal === undefined) {
        throw new LayerServiceError(
          'NATIVE_GRAPHIC_EXPOSURE_NOT_HELD',
          '所选范围包含作者关键帧，不能直接缩短曝光；请选择延长曝光帧，或改为空白关键帧。',
        );
      }
    }
  }
  // Track promoted authored frames if an authored keyframe is deleted while later cells still held from it.
  const promotedSourceByOldOrdinal = new Map<number, number>();
  if (allowAuthored) {
    for (let i = input.startOrdinal; i < endExclusive; i += 1) {
      const removedFrame = structure.frames[i]!;
      if (removedFrame.holdFromOrdinal !== undefined) continue;
      // Find first surviving frame after endExclusive that held from `i`.
      for (let j = endExclusive; j < frameCount; j += 1) {
        if (structure.frames[j]!.holdFromOrdinal === i) {
          promotedSourceByOldOrdinal.set(j, i);
          break;
        }
      }
    }
  }
  const oldToNew = new Map<number, number | null>();
  let nextIdx = 0;
  for (let i = 0; i < frameCount; i += 1) {
    if (i >= input.startOrdinal && i < endExclusive) {
      oldToNew.set(i, null);
    } else {
      oldToNew.set(i, nextIdx);
      nextIdx += 1;
    }
  }
  // Map deleted authored ordinal -> promoted surviving new ordinal (if any)
  const deletedAuthoredToNewPromoted = new Map<number, number>();
  for (const [survivingOld, deletedAuthoredOld] of promotedSourceByOldOrdinal.entries()) {
    const newOrdinal = oldToNew.get(survivingOld);
    if (typeof newOrdinal === 'number') {
      deletedAuthoredToNewPromoted.set(deletedAuthoredOld, newOrdinal);
    }
  }
  const sourceGeometries = frameGeometries(definition);
  const nextFrames: FlaGraphicStructureFrame[] = [];
  const nextGeometries: ReturnType<typeof frameGeometries> = [];
  for (let i = 0; i < frameCount; i += 1) {
    const newOrdinal = oldToNew.get(i);
    if (newOrdinal === null || newOrdinal === undefined) continue;
    const existing = structure.frames[i]!;
    const promotedFrom = promotedSourceByOldOrdinal.get(i);
    if (promotedFrom !== undefined) {
      const originalAuthored = structure.frames[promotedFrom]!;
      nextFrames.push({
        ordinal: newOrdinal,
        layers: originalAuthored.layers,
      });
    } else if (existing.holdFromOrdinal !== undefined) {
      const mappedHold =
        oldToNew.get(existing.holdFromOrdinal) ??
        deletedAuthoredToNewPromoted.get(existing.holdFromOrdinal) ??
        null;
      nextFrames.push(
        mappedHold !== null
          ? { ordinal: newOrdinal, layers: [], holdFromOrdinal: mappedHold }
          : { ordinal: newOrdinal, layers: existing.layers },
      );
    } else {
      nextFrames.push({ ...existing, ordinal: newOrdinal });
    }
    nextGeometries.push({ ...sourceGeometries[i]! });
  }
  // The promoted cell still displays the deleted author's drawing. Keep its
  // authored metadata with that drawing, not with the removed exposure index.
  const authoredOldToNew = new Map(oldToNew);
  for (const [authored, promoted] of deletedAuthoredToNewPromoted) {
    authoredOldToNew.set(authored, promoted);
  }
  const remappedProject = remapFrameOrdinalOverridesFromLayers(project, definition.id, authoredOldToNew);
  const nextStructure = remapAliasContainersByOrdinal(
    { ...structure, frames: nextFrames },
    authoredOldToNew,
  );
  const nextOverrides = remapShapeOverrideFramesByOrdinal(definition, authoredOldToNew);
  const nextProject = commitNativeDefinition(remappedProject, definition.id, (current) => {
    const nextDefinition = {
      ...withNativeFrameGeometries(current, nextGeometries),
      structure: nextStructure,
    };
    if (nextOverrides) nextDefinition.flaGraphicSharedShapeOverrides = nextOverrides;
    else delete nextDefinition.flaGraphicSharedShapeOverrides;
    return nextDefinition;
  });
  return { project: nextProject, removedFrames: actualCount };
}

export interface InsertNativeGraphicKeyframeAtInput {
  readonly animationId: string;
  readonly atOrdinal: number;
  readonly mode: 'copy' | 'blank';
  readonly createId?: () => string;
}

export interface InsertNativeGraphicKeyframeAtResult {
  readonly project: Project;
  readonly frameOrdinal: number;
}

/**
 * Inserts or converts a keyframe at `atOrdinal`:
 * - If `atOrdinal` is a held exposure cell: converts it in place into an
 *   independent authored keyframe (either deep-cloned copy with fresh node IDs
 *   or blank), and re-points subsequent held cells in the same span to it.
 * - If `atOrdinal` is already an authored keyframe: inserts a new authored
 *   keyframe immediately after `atOrdinal` (at `atOrdinal + 1`), shifting
 *   subsequent frames by `+1`.
 */
export function insertNativeGraphicKeyframeAt(
  project: Project,
  input: InsertNativeGraphicKeyframeAtInput,
): InsertNativeGraphicKeyframeAtResult {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  const structure = definition.structure!;
  const frameCount = structure.frames.length;
  if (
    !Number.isSafeInteger(input.atOrdinal) ||
    input.atOrdinal < 0 ||
    input.atOrdinal > frameCount
  ) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_FRAME_ORDINAL_INVALID',
      '目标帧超出原生元件范围，无法插入关键帧。',
    );
  }
  if (input.atOrdinal === frameCount) {
    if (input.mode === 'blank') {
      return addNativeGraphicBlankKeyframe(project, {
        animationId: input.animationId,
        frameOrdinal: frameCount,
      });
    }
    return copyNativeGraphicFrame(project, {
      animationId: input.animationId,
      sourceFrameOrdinal: Math.max(0, frameCount - 1),
      createId: input.createId,
    });
  }
  const targetFrame = structure.frames[input.atOrdinal]!;
  const createId = input.createId ?? (() => crypto.randomUUID());

  const buildAuthoredLayers = (
    sourceOrdinal: number,
  ): {
    layers: FlaGraphicStructureFrame['layers'];
    copiedOverrides: Record<string, FlaGraphicShapeNodeOverride>;
  } => {
    if (input.mode === 'blank') {
      return { layers: [{ name: '图层 1', nodes: [] }], copiedOverrides: {} };
    }
    const source = requireNativeAuthoredFrame(definition, sourceOrdinal);
    const moves: NativeNodeCopyMove[] = [];
    const layers = source.frame.layers.map((layer) => ({
      name: layer.name,
      nodes: layer.nodes.map((node) => {
        const nodeId = newNativeNodeId(createId);
        return cloneNativeNodeForCopy(
          node,
          nodeId,
          [node.id],
          [nodeId],
          createId,
          moves,
        );
      }),
    }));
    const sourceOverrides =
      definition.flaGraphicSharedShapeOverrides?.[String(source.authoredOrdinal)] ?? {};
    const copiedOverrides: Record<string, FlaGraphicShapeNodeOverride> = {};
    for (const move of moves) {
      const override = sourceOverrides[move.fromPathKey];
      if (override) {
        copiedOverrides[move.toPathKey] = JSON.parse(
          JSON.stringify(override),
        ) as FlaGraphicShapeNodeOverride;
      }
    }
    return { layers, copiedOverrides };
  };

  // Case 1: Held cell -> convert in place into an independent authored keyframe.
  if (targetFrame.holdFromOrdinal !== undefined) {
    const oldHoldSource = targetFrame.holdFromOrdinal;
    const { layers, copiedOverrides } = buildAuthoredLayers(input.atOrdinal);
    const nextFrames = structure.frames.map((frame, index) => {
      if (index === input.atOrdinal) {
        return { ordinal: index, layers };
      }
      if (index > input.atOrdinal && frame.holdFromOrdinal === oldHoldSource) {
        return { ...frame, holdFromOrdinal: input.atOrdinal };
      }
      return frame;
    });
    const prunedProject = pruneFrameOrdinalOverridesFromLayers(project, definition.id, [
      input.atOrdinal,
    ]);
    const nextStructure = removeAliasContainers(
      { ...structure, frames: nextFrames },
      [`frame:${input.atOrdinal}`],
    );
    const nextProject = commitNativeDefinition(prunedProject, definition.id, (current) => {
      const nextOverrides: Record<string, Record<string, FlaGraphicShapeNodeOverride>> = {
        ...(current.flaGraphicSharedShapeOverrides ?? {}),
      };
      if (Object.keys(copiedOverrides).length > 0) {
        nextOverrides[String(input.atOrdinal)] = copiedOverrides;
      } else {
        delete nextOverrides[String(input.atOrdinal)];
      }
      const nextDefinition = {
        ...current,
        structure: nextStructure,
      };
      if (Object.keys(nextOverrides).length > 0) {
        nextDefinition.flaGraphicSharedShapeOverrides = nextOverrides;
      } else {
        delete nextDefinition.flaGraphicSharedShapeOverrides;
      }
      return nextDefinition;
    });
    return { project: nextProject, frameOrdinal: input.atOrdinal };
  }

  // Case 2: Already an authored keyframe -> insert new authored keyframe right after it.
  if (frameCount >= FLA_GRAPHIC_MAX_FRAMES) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_FRAME_LIMIT',
      `原生元件最多支持 ${FLA_GRAPHIC_MAX_FRAMES} 帧，无法继续插入关键帧。`,
    );
  }
  const insertAt = input.atOrdinal + 1;
  const { layers, copiedOverrides } = buildAuthoredLayers(input.atOrdinal);
  const oldToNew = new Map<number, number | null>();
  for (let i = 0; i < frameCount; i += 1) {
    oldToNew.set(i, i < insertAt ? i : i + 1);
  }
  const sourceGeometries = frameGeometries(definition);
  const nextFrames: FlaGraphicStructureFrame[] = [];
  const nextGeometries: ReturnType<typeof frameGeometries> = [];
  for (let i = 0; i < frameCount; i += 1) {
    const existing = structure.frames[i]!;
    if (i < insertAt) {
      nextFrames.push({ ...existing, ordinal: i });
      nextGeometries.push({ ...sourceGeometries[i]! });
      if (i === input.atOrdinal) {
        nextFrames.push({ ordinal: insertAt, layers });
        nextGeometries.push({ ...sourceGeometries[i]! });
      }
    } else {
      const remappedHold =
        existing.holdFromOrdinal !== undefined
          ? existing.holdFromOrdinal === input.atOrdinal
            ? insertAt
            : existing.holdFromOrdinal >= insertAt
              ? existing.holdFromOrdinal + 1
              : existing.holdFromOrdinal
          : undefined;
      const shifted: FlaGraphicStructureFrame = {
        ...existing,
        ordinal: i + 1,
      };
      if (remappedHold !== undefined) {
        shifted.holdFromOrdinal = remappedHold;
      } else {
        delete shifted.holdFromOrdinal;
      }
      nextFrames.push(shifted);
      nextGeometries.push({ ...sourceGeometries[i]! });
    }
  }
  const remappedProject = remapFrameOrdinalOverridesFromLayers(project, definition.id, oldToNew);
  const nextStructure = remapAliasContainersByOrdinal(
    { ...structure, frames: nextFrames },
    oldToNew,
  );
  const baseOverrides = remapShapeOverrideFramesByOrdinal(definition, oldToNew) ?? {};
  if (Object.keys(copiedOverrides).length > 0) {
    baseOverrides[String(insertAt)] = copiedOverrides;
  }
  const nextProject = commitNativeDefinition(remappedProject, definition.id, (current) => {
    const nextDefinition = {
      ...withNativeFrameGeometries(current, nextGeometries),
      structure: nextStructure,
    };
    if (Object.keys(baseOverrides).length > 0) {
      nextDefinition.flaGraphicSharedShapeOverrides = baseOverrides;
    } else {
      delete nextDefinition.flaGraphicSharedShapeOverrides;
    }
    return nextDefinition;
  });
  return { project: nextProject, frameOrdinal: insertAt };
}

export interface NativeGraphicLayerTarget {
  readonly animationId: string;
  readonly frameOrdinal: number;
}

export interface AddNativeGraphicLayerInput extends NativeGraphicLayerTarget {
  readonly name?: string;
}

/** Adds one empty layer on top of the authored frame's layer stack. */
export function addNativeGraphicLayer(
  project: Project,
  input: AddNativeGraphicLayerInput,
): Project {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  const { frame, authoredOrdinal } = requireNativeAuthoredFrame(definition, input.frameOrdinal);
  const rawName = input.name?.trim().slice(0, 500) ?? '';
  const name = rawName || `图层 ${frame.layers.length + 1}`;
  const nextFrame: FlaGraphicStructureFrame = {
    ...frame,
    layers: [...frame.layers, { name, nodes: [] }],
  };
  const nextStructure = replaceStructureFrameContent(
    definition.structure!,
    authoredOrdinal,
    nextFrame,
  );
  return commitNativeDefinition(project, definition.id, (current) => ({
    ...current,
    structure: nextStructure,
  }));
}

export interface RemoveNativeGraphicLayerInput extends NativeGraphicLayerTarget {
  readonly layerIndex: number;
}

/** Removes one authored layer and prunes the overrides/aliases of its nodes. */
export function removeNativeGraphicLayer(
  project: Project,
  input: RemoveNativeGraphicLayerInput,
): Project {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  const { frame, authoredOrdinal } = requireNativeAuthoredFrame(definition, input.frameOrdinal);
  if (
    !Number.isSafeInteger(input.layerIndex) ||
    input.layerIndex < 0 ||
    input.layerIndex >= frame.layers.length
  ) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_LAYER_NOT_FOUND',
      '找不到要删除的图层，请重新选择。',
    );
  }
  if (frame.layers.length <= 1) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_LAST_LAYER',
      '原生元件帧至少需要保留一个图层。',
    );
  }
  const removedLayer = frame.layers[input.layerIndex]!;
  const removedNodeIds = collectStructureNodeIds(removedLayer.nodes);
  const removedRootPaths = removedLayer.nodes.map((node) => [node.id]);
  let nextStructure = replaceStructureFrameContent(definition.structure!, authoredOrdinal, {
    ...frame,
    layers: frame.layers.filter((_layer, index) => index !== input.layerIndex),
  });
  if (removedNodeIds.length > 0) {
    nextStructure = removeAliasEntries(
      nextStructure,
      `frame:${authoredOrdinal}`,
      removedNodeIds,
    );
  }
  let overrides = definition.flaGraphicSharedShapeOverrides as
    | Record<string, Record<string, FlaGraphicShapeNodeOverride>>
    | undefined;
  for (const rootPath of removedRootPaths) {
    if (overrides) overrides = removeShapeOverridePaths(overrides, rootPath);
  }
  let prunedProject = project;
  for (const rootPath of removedRootPaths) {
    prunedProject = pruneRemovedPathsFromLayers(prunedProject, definition.id, rootPath);
  }
  return commitNativeDefinition(prunedProject, definition.id, (current) => {
    const nextDefinition = { ...current, structure: nextStructure };
    if (overrides && Object.keys(overrides).length > 0) {
      nextDefinition.flaGraphicSharedShapeOverrides = overrides;
    } else {
      delete nextDefinition.flaGraphicSharedShapeOverrides;
    }
    return nextDefinition;
  });
}

export interface MoveNativeGraphicLayerInput extends NativeGraphicLayerTarget {
  readonly layerIndex: number;
  /** +1 moves the layer in front of its next sibling; -1 behind its previous. */
  readonly direction: 1 | -1;
}

/** Reorders one authored layer within its frame (draw order = layer array order). */
export function moveNativeGraphicLayer(
  project: Project,
  input: MoveNativeGraphicLayerInput,
): Project {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  const { frame, authoredOrdinal } = requireNativeAuthoredFrame(definition, input.frameOrdinal);
  if (
    !Number.isSafeInteger(input.layerIndex) ||
    input.layerIndex < 0 ||
    input.layerIndex >= frame.layers.length
  ) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_LAYER_NOT_FOUND',
      '找不到要调整顺序的图层，请重新选择。',
    );
  }
  const nextIndex = input.layerIndex + input.direction;
  if (nextIndex < 0 || nextIndex >= frame.layers.length) return project;
  const layers = [...frame.layers];
  const moved = layers[input.layerIndex]!;
  layers[input.layerIndex] = layers[nextIndex]!;
  layers[nextIndex] = moved;
  const nextStructure = replaceStructureFrameContent(
    definition.structure!,
    authoredOrdinal,
    { ...frame, layers },
  );
  return commitNativeDefinition(project, definition.id, (current) => ({
    ...current,
    structure: nextStructure,
  }));
}

function parsePathKey(pathKey: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(pathKey);
    return Array.isArray(parsed) && parsed.every((entry): entry is string => typeof entry === 'string')
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function prependGroupToPathKey(
  pathKey: string,
  nodeId: string,
  groupId: string,
): string | null | undefined {
  const parsed = parsePathKey(pathKey);
  if (!parsed || parsed[0] !== nodeId) return undefined;
  return JSON.stringify([groupId, ...parsed]);
}

/** Removes the leading group segment; a group's own override entry is dropped. */
function removeFirstPathSegment(
  pathKey: string,
  nodeId: string,
): string | null | undefined {
  const parsed = parsePathKey(pathKey);
  if (!parsed || parsed[0] !== nodeId) return undefined;
  return parsed.length > 1 ? JSON.stringify(parsed.slice(1)) : null;
}

/**
 * Path-key remap contract: `undefined` keeps the key unchanged, `null` drops the
 * entry, a string replaces the key.
 */
type NodePathKeyRemap = (pathKey: string) => string | null | undefined;

function remapPathKeyedRecord<T>(
  record: Record<string, T> | undefined,
  remap: NodePathKeyRemap,
): { readonly next: Record<string, T> | undefined; readonly changed: boolean } {
  if (!record) return { next: undefined, changed: false };
  let changed = false;
  const next: Record<string, T> = {};
  for (const [pathKey, value] of Object.entries(record)) {
    const mapped = remap(pathKey);
    if (mapped === null) {
      changed = true;
      continue;
    }
    if (mapped === undefined) {
      next[pathKey] = value;
      continue;
    }
    if (mapped !== pathKey) changed = true;
    next[mapped] = value;
  }
  return { next: changed ? next : record, changed };
}

/** Remaps definition shared shape overrides (all frames) with a path transform. */
function remapDefinitionShapeOverridePaths(
  definition: FlaGraphicDefinition,
  remap: NodePathKeyRemap,
): Record<string, Record<string, FlaGraphicShapeNodeOverride>> | undefined {
  const overrides = definition.flaGraphicSharedShapeOverrides;
  if (!overrides) return undefined;
  let changed = false;
  const next: Record<string, Record<string, FlaGraphicShapeNodeOverride>> = {};
  for (const [frameKey, frameMap] of Object.entries(overrides)) {
    const result = remapPathKeyedRecord(frameMap, remap);
    if (result.changed) changed = true;
    if (result.next && Object.keys(result.next).length > 0) next[frameKey] = result.next;
    else if (result.next === undefined) next[frameKey] = frameMap;
  }
  return changed ? next : overrides;
}

/**
 * Instance data needed to keep transforms identical when a Group disappears:
 * a promoted direct child's instance override must absorb the group's effective
 * matrix, and instances that only transformed the group itself need an explicit
 * direct-child override because the authored child matrix alone loses that
 * transform. Deeper overrides stay relative to their surviving parent, which
 * already carries the composed matrix.
 */
interface UngroupTransformComposition {
  readonly frameKey: string;
  readonly groupId: string;
  /** The group's own instance transform override for this authored frame. */
  readonly groupInstanceOverride: AffineMatrix2D | undefined;
  /** The group's authored local matrix (definition level). */
  readonly groupAuthoredTransform: AffineMatrix2D;
  readonly childAuthoredTransforms: ReadonlyMap<string, AffineMatrix2D>;
}

function composeFiniteMatrix(
  outer: AffineMatrix2D,
  inner: AffineMatrix2D,
): AffineMatrix2D | null {
  const composed = multiplyAffineMatrices(outer, inner);
  return [
    composed.a,
    composed.b,
    composed.c,
    composed.d,
    composed.tx,
    composed.ty,
  ].every(Number.isFinite)
    ? composed
    : null;
}

function affineMatricesEquivalent(left: AffineMatrix2D, right: AffineMatrix2D): boolean {
  return (['a', 'b', 'c', 'd', 'tx', 'ty'] as const).every(
    (key) => Math.abs(left[key] - right[key]) <= 1e-9,
  );
}

/**
 * Remaps one instance transform-override frame map. When `composition` is
 * present, an override for a child promoted to the removed group's position
 * absorbs the group's effective matrix; deeper overrides are only re-keyed
 * because their surviving parent keeps carrying the composed matrix.
 */
function remapInstanceTransformFrameMaps(
  map: Record<string, Record<string, AffineMatrix2D>> | undefined,
  remap: NodePathKeyRemap,
  composition: UngroupTransformComposition | undefined,
): Record<string, Record<string, AffineMatrix2D>> | undefined {
  if (!map) return undefined;
  let changed = false;
  const nextMap: Record<string, Record<string, AffineMatrix2D>> = {};
  for (const [frameKey, frameMap] of Object.entries(map)) {
    const isComposedFrame = composition !== undefined && frameKey === composition.frameKey;
    const groupEffective = isComposedFrame
      ? composition!.groupInstanceOverride ?? composition!.groupAuthoredTransform
      : undefined;
    let frameChanged = false;
    const nextFrame: Record<string, AffineMatrix2D> = {};
    for (const [pathKey, matrix] of Object.entries(frameMap)) {
      const mapped = remap(pathKey);
      if (mapped === null) {
        changed = true;
        frameChanged = true;
        continue;
      }
      let nextMatrix = matrix;
      if (isComposedFrame && groupEffective) {
        const parsed = parsePathKey(pathKey);
        // Only a direct child (`[groupId, childId]`) is promoted to the
        // removed group's position and must absorb its effective matrix.
        // Deeper paths keep their surviving parent, so composing the group
        // matrix again would apply it twice.
        if (parsed && parsed[0] === composition!.groupId && parsed.length === 2) {
          nextMatrix = composeFiniteMatrix(groupEffective, matrix) ?? matrix;
        }
      }
      const nextKey = mapped ?? pathKey;
      if (nextKey !== pathKey || nextMatrix !== matrix) frameChanged = true;
      nextFrame[nextKey] = nextMatrix;
    }
    // An instance that only overrode the group still has to carry those
    // children's effective matrices; otherwise ungroup would shift them.
    if (
      isComposedFrame &&
      composition!.groupInstanceOverride &&
      !affineMatricesEquivalent(composition!.groupInstanceOverride, composition!.groupAuthoredTransform)
    ) {
      for (const [childId, authored] of composition!.childAuthoredTransforms) {
        const childKey = JSON.stringify([childId]);
        if (nextFrame[childKey] !== undefined) continue;
        nextFrame[childKey] = composeFiniteMatrix(composition!.groupInstanceOverride, authored) ?? authored;
        frameChanged = true;
      }
    }
    if (frameChanged) changed = true;
    if (frameChanged) {
      // An emptied frame map is removed entirely; the override schema rejects
      // empty maps and an empty override set carries no authored data.
      if (Object.keys(nextFrame).length > 0) nextMap[frameKey] = nextFrame;
    } else {
      nextMap[frameKey] = frameMap;
    }
  }
  if (!changed) return map;
  return Object.keys(nextMap).length > 0 ? nextMap : undefined;
}

/** Remaps every instance override map of Layers that reference the Definition. */
function remapInstanceOverridePaths(
  project: Project,
  animationId: string,
  remap: NodePathKeyRemap,
  compositionFor?: (
    layer: Project['shots'][number]['layers'][number],
  ) => UngroupTransformComposition | undefined,
): Project {
  return mapProjectShotLayers(project, (layer) => {
    if (layer.source.kind !== 'animation' || layer.source.animationId !== animationId) {
      return layer;
    }
    const composition = compositionFor?.(layer);
    let layerChanged = false;
    const nextLayer = { ...layer };
    const remapFrameMaps = <T>(map: Record<string, Record<string, T>> | undefined):
      | Record<string, Record<string, T>>
      | undefined => {
      if (!map) return undefined;
      let mapChanged = false;
      const nextMap: Record<string, Record<string, T>> = {};
      for (const [frameKey, frameMap] of Object.entries(map)) {
        const result = remapPathKeyedRecord(frameMap, remap);
        if (result.changed) mapChanged = true;
        if (result.next) nextMap[frameKey] = result.next;
      }
      return mapChanged ? nextMap : map;
    };
    const transform = remapInstanceTransformFrameMaps(
      layer.flaGraphicInstanceTransformOverrides,
      remap,
      composition,
    );
    if (transform !== layer.flaGraphicInstanceTransformOverrides) {
      layerChanged = true;
      if (transform) nextLayer.flaGraphicInstanceTransformOverrides = transform;
      else delete nextLayer.flaGraphicInstanceTransformOverrides;
    }
    const drawings = resolveInstanceDrawings(layer.flaGraphicInstanceShapeOverrides);
    const shape = remapFrameMaps(drawings);
    if (shape !== drawings) {
      layerChanged = true;
      if (shape) nextLayer.flaGraphicInstanceShapeOverrides = storeEditedInstanceDrawings(layer.flaGraphicInstanceShapeOverrides, shape);
      else delete nextLayer.flaGraphicInstanceShapeOverrides;
    }
    const text = remapFrameMaps(layer.flaGraphicInstanceTextOverrides);
    if (text !== layer.flaGraphicInstanceTextOverrides) {
      layerChanged = true;
      if (text) nextLayer.flaGraphicInstanceTextOverrides = text;
      else delete nextLayer.flaGraphicInstanceTextOverrides;
    }
    return layerChanged ? nextLayer : layer;
  });
}

export interface GroupNativeGraphicNodesInput {
  readonly animationId: string;
  readonly frameOrdinal: number;
  /** Top-level node paths of one layer. */
  readonly nodePaths: readonly (readonly string[])[];
  readonly name?: string;
  readonly createId?: () => string;
}

export interface GroupNativeGraphicNodesResult {
  readonly project: Project;
  readonly groupPath: readonly string[];
}

/**
 * Groups selected top-level nodes of one authored layer into a native Group.
 * Node ids, identity aliases and internal-timeline tracks are preserved, so
 * grouping only changes draw grouping and the persisted node paths (which are
 * remapped for shape / instance overrides).
 */
export function groupNativeGraphicNodes(
  project: Project,
  input: GroupNativeGraphicNodesInput,
): GroupNativeGraphicNodesResult {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  const { frame, authoredOrdinal } = requireNativeAuthoredFrame(definition, input.frameOrdinal);
  if (input.nodePaths.length === 0) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_SELECTION_EMPTY',
      '请先选择至少一个节点。',
    );
  }
  const nodeIds: string[] = [];
  for (const nodePath of input.nodePaths) {
    if (nodePath.length !== 1) {
      throw new LayerServiceError(
        'NATIVE_GRAPHIC_GROUP_UNSUPPORTED',
        '组合仅支持同一图层的一级节点。',
      );
    }
    if (nodeIds.includes(nodePath[0]!)) {
      throw new LayerServiceError(
        'NATIVE_GRAPHIC_SELECTION_OVERLAP',
        '所选节点存在重复，请重新选择。',
      );
    }
    nodeIds.push(nodePath[0]!);
  }
  const layerIndex = frame.layers.findIndex((layer) =>
    nodeIds.every((nodeId) => layer.nodes.some((node) => node.id === nodeId)),
  );
  if (layerIndex < 0) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_GROUP_UNSUPPORTED',
      '组合仅支持同一图层的一级节点。',
    );
  }
  const layer = frame.layers[layerIndex]!;
  if (nodeIds.some((nodeId) => !layer.nodes.some((node) => node.id === nodeId))) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_NODE_NOT_FOUND',
      '找不到要组合的节点，请重新选择。',
    );
  }
  const selected = new Set(nodeIds);
  const selectedNodes = layer.nodes
    .filter((node) => selected.has(node.id))
    .sort((left, right) => left.drawOrder - right.drawOrder);
  const createId = input.createId ?? (() => crypto.randomUUID());
  const groupId = `native-group-${createId()}`.slice(0, 1_000);
  const groupNode: FlaGraphicStructureNode = {
    type: 'group',
    id: groupId,
    authored: 'native',
    drawOrder: 0,
    localTransform: { ...IDENTITY_MATRIX },
    groupId: input.name?.trim().slice(0, 1_000) || '分组',
    children: selectedNodes.map((node, index) => ({ ...node, drawOrder: index })),
  };
  const remaining = layer.nodes.filter((node) => !selected.has(node.id));
  const firstIndex = layer.nodes.findIndex((node) => selected.has(node.id));
  const insertIndex = remaining.filter(
    (node) => layer.nodes.indexOf(node) < firstIndex,
  ).length;
  const nextLayerNodes = reindexDrawOrder([
    ...remaining.slice(0, insertIndex),
    groupNode,
    ...remaining.slice(insertIndex),
  ]);
  const nextLayers = [...frame.layers];
  nextLayers[layerIndex] = { ...layer, nodes: nextLayerNodes };
  const nextStructure = replaceStructureFrameContent(
    definition.structure!,
    authoredOrdinal,
    { ...frame, layers: nextLayers },
  );
  const remap = (pathKey: string): string | null | undefined => {
    for (const nodeId of nodeIds) {
      const mapped = prependGroupToPathKey(pathKey, nodeId, groupId);
      if (mapped) return mapped;
    }
    return undefined;
  };
  const remappedProject = remapInstanceOverridePaths(project, definition.id, remap);
  const remappedOverrides = remapDefinitionShapeOverridePaths(definition, remap);
  const nextProject = commitNativeDefinition(remappedProject, definition.id, (current) => {
    const nextDefinition = { ...current, structure: nextStructure };
    if (remappedOverrides && Object.keys(remappedOverrides).length > 0) {
      nextDefinition.flaGraphicSharedShapeOverrides = remappedOverrides;
    } else {
      delete nextDefinition.flaGraphicSharedShapeOverrides;
    }
    return nextDefinition;
  });
  return { project: nextProject, groupPath: [groupId] };
}

export interface UngroupNativeGraphicNodeInput extends NativeGraphicLayerTarget {
  readonly nodePath: readonly string[];
}

export interface UngroupNativeGraphicNodeResult {
  readonly project: Project;
  /** Node paths of the children that replaced the group. */
  readonly nodePaths: readonly (readonly string[])[];
}

/**
 * Ungroups one top-level native Group. The group's authored matrix is composed
 * into each promoted child, and only the promoted direct children's instance
 * overrides absorb the group's effective matrix (its instance override, else the
 * authored matrix); deeper overrides are re-keyed only, because their surviving
 * parent already carries the composed matrix. The evaluated matrix before and
 * after ungroup is therefore identical for every instance.
 */
export function ungroupNativeGraphicNode(
  project: Project,
  input: UngroupNativeGraphicNodeInput,
): UngroupNativeGraphicNodeResult {
  const { definition } = resolveNativeEditableDefinition(project, input.animationId);
  const { frame, authoredOrdinal } = requireNativeAuthoredFrame(definition, input.frameOrdinal);
  if (input.nodePath.length !== 1) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_UNGROUP_UNSUPPORTED',
      '解组仅支持图层一级的分组。',
    );
  }
  const groupId = input.nodePath[0]!;
  const layerIndex = frame.layers.findIndex((layer) =>
    layer.nodes.some((node) => node.id === groupId),
  );
  if (layerIndex < 0) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_NODE_NOT_FOUND',
      '找不到要解组的节点，请重新选择。',
    );
  }
  const layer = frame.layers[layerIndex]!;
  const groupIndex = layer.nodes.findIndex((node) => node.id === groupId);
  const group = layer.nodes[groupIndex]!;
  if (group.type !== 'group') {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_UNGROUP_UNSUPPORTED',
      '所选节点不是分组，无法解组。',
    );
  }
  if (group.clipPaths && group.clipPaths.length > 0) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_UNGROUP_UNSUPPORTED',
      '带遮罩的分组暂不支持解组。',
    );
  }
  const structure = definition.structure!;
  const frameRootNodes = frame.layers.flatMap((candidate) => candidate.nodes);
  const resolveFrameTrackId = (node: FlaGraphicStructureNode): string | null =>
    resolveFlaGraphicStableNodeIdentity(node, structure, 'frame', null, frameRootNodes, authoredOrdinal);
  const ownsTimelineTrack = (node: FlaGraphicStructureNode): boolean => {
    const trackId = resolveFrameTrackId(node);
    return Boolean(
      trackId && structure.timeline?.tracks.some((track) => track.trackId === trackId),
    );
  };
  // A track stores a TRS matrix that replaces the node's authored transform, so
  // the group's matrix cannot be composed into it losslessly. Refuse instead of
  // silently dropping the animation or the group transform.
  if (ownsTimelineTrack(group)) {
    throw new LayerServiceError(
      'NATIVE_GRAPHIC_UNGROUP_UNSUPPORTED',
      '该分组含关键帧动画，暂不支持解组；请先删除分组上的关键帧后再试。',
    );
  }
  const frameKey = String(authoredOrdinal);
  const sharedFrameOverrides = definition.flaGraphicSharedShapeOverrides?.[frameKey];
  for (const child of group.children) {
    if (ownsTimelineTrack(child)) {
      throw new LayerServiceError(
        'NATIVE_GRAPHIC_UNGROUP_UNSUPPORTED',
        '分组内的子节点含关键帧动画，暂不支持解组；请先删除子节点上的关键帧后再试。',
      );
    }
    if (child.clipPaths && child.clipPaths.length > 0) {
      throw new LayerServiceError(
        'NATIVE_GRAPHIC_UNGROUP_UNSUPPORTED',
        '分组内的子节点带遮罩，暂不支持解组；请先移除遮罩后再试。',
      );
    }
    if (child.type === 'opaque' && child.fallbackScope === 'frame-crop') {
      throw new LayerServiceError(
        'NATIVE_GRAPHIC_UNGROUP_UNSUPPORTED',
        '分组内含帧裁剪降级内容，暂不支持解组。',
      );
    }
    const childOverrideKey = JSON.stringify([groupId, child.id]);
    if ((sharedFrameOverrides?.[childOverrideKey]?.extractedRegions.length ?? 0) > 0) {
      throw new LayerServiceError(
        'NATIVE_GRAPHIC_UNGROUP_UNSUPPORTED',
        '分组内含已拆分的独立区域，暂不支持解组；请先合并区域后再试。',
      );
    }
  }
  const shotContents = [
    ...project.shots,
    ...(project.shotTemplates ?? []).map(({ snapshot }) => snapshot),
  ];
  for (const content of shotContents) {
    for (const candidate of content.layers) {
      if (
        candidate.source.kind !== 'animation' ||
        candidate.source.animationId !== definition.id
      ) {
        continue;
      }
      const instanceFrame = resolveInstanceDrawings(candidate.flaGraphicInstanceShapeOverrides)?.[frameKey];
      if (!instanceFrame) continue;
      for (const child of group.children) {
        const childOverrideKey = JSON.stringify([groupId, child.id]);
        if ((instanceFrame[childOverrideKey]?.extractedRegions.length ?? 0) > 0) {
          throw new LayerServiceError(
            'NATIVE_GRAPHIC_UNGROUP_UNSUPPORTED',
            '分组内含已拆分的独立区域，暂不支持解组；请先合并区域后再试。',
          );
        }
      }
    }
  }
  const children = [...group.children]
    .sort((left, right) => left.drawOrder - right.drawOrder)
    .map((child) => ({
      ...child,
      localTransform: multiplyAffineMatrices(group.localTransform, child.localTransform),
      ...(child.clipPaths
        ? {
            clipPaths: child.clipPaths.map((clipPath) => ({
              ...clipPath,
              shapes: clipPath.shapes.map((shape) =>
                shape.parentLocalTransform
                  ? {
                      ...shape,
                      parentLocalTransform: multiplyAffineMatrices(
                        group.localTransform,
                        shape.parentLocalTransform,
                      ),
                    }
                  : shape,
              ),
            })),
          }
        : {}),
    }));
  const nextLayerNodes = reindexDrawOrder([
    ...layer.nodes.slice(0, groupIndex),
    ...children,
    ...layer.nodes.slice(groupIndex + 1),
  ]);
  const nextLayers = [...frame.layers];
  nextLayers[layerIndex] = { ...layer, nodes: nextLayerNodes };
  const nextStructure = removeAliasEntries(
    replaceStructureFrameContent(structure, authoredOrdinal, {
      ...frame,
      layers: nextLayers,
    }),
    `frame:${authoredOrdinal}`,
    [groupId],
  );
  const remap = (pathKey: string): string | null | undefined =>
    removeFirstPathSegment(pathKey, groupId);
  const childAuthoredTransforms = new Map(
    group.children.map((child) => [child.id, child.localTransform] as const),
  );
  const remappedProject = remapInstanceOverridePaths(
    project,
    definition.id,
    remap,
    (candidate) => ({
      frameKey,
      groupId,
      groupInstanceOverride: candidate.flaGraphicInstanceTransformOverrides
        ?.[frameKey]?.[JSON.stringify([groupId])],
      groupAuthoredTransform: group.localTransform,
      childAuthoredTransforms,
    }),
  );
  const remappedOverrides = remapDefinitionShapeOverridePaths(definition, remap);
  const nextProject = commitNativeDefinition(remappedProject, definition.id, (current) => {
    const nextDefinition = { ...current, structure: nextStructure };
    if (remappedOverrides && Object.keys(remappedOverrides).length > 0) {
      nextDefinition.flaGraphicSharedShapeOverrides = remappedOverrides;
    } else {
      delete nextDefinition.flaGraphicSharedShapeOverrides;
    }
    return nextDefinition;
  });
  return {
    project: nextProject,
    nodePaths: children.map((child) => [child.id]),
  };
}
