import { invertAffineMatrix, multiplyAffineMatrices, type AffineMatrix2D } from '../../shared/affine-matrix';
import type { EvaluatedFlaGraphicNode, EvaluatedFlaGraphicVisual } from '../evaluate-fla-graphic';
import { applyFlaGraphicSubtreeViewBox, type FlaGraphicStructureNode } from '../models/flaGraphicStructure';
import type { Project } from '../models/project';
import { findAssetById } from './projectCollectionIndex';

export interface NativeActionFace {
  /** Top-level positions in the supplied frame or evaluated visual's layer arrays. */
  readonly layerIndex: number;
  readonly nodeIndex: number;
  /** Maps a unit face rectangle to raw Graphic coordinates, before subtracting the anchor. */
  readonly matrix: AffineMatrix2D;
  readonly contours?: readonly string[];
  readonly assetId?: string;
}

export function isFaceOccluder(name: string): boolean {
  return /胡[子须鬚]|鬍|刘海|瀏海|前发|头发|发丝|发冠|斗笠|帽|面纱|beard|bangs|hat|fringe|cap|hood|veil|hair/iu.test(name);
}

export function faceLabel(name: string): number {
  const label = name.split(/[\\/]/u).at(-1)?.replace(/[\s_.-]+/gu, '').replace(/\d+$/u, '') ?? '';
  if (/^(?:脸底|脸型|臉底|facebase|faceskin)$/iu.test(label)) return 3;
  if (/^(?:[左右]?[侧側斜正]?面?[脸臉](?:部|底|蛋)?|面部|面庞|面龐|(?:left|right|side)?face|profile)$/iu.test(label)) return 2;
  return /^(?:头|頭|头部|頭部|head)$/iu.test(label) ? 1 : 0;
}

/**
 * Keep the top-level insertion boundary while resolving the actual leaf matrix.
 * An explicit binding restricts the search to its subtree. A later frame may
 * have different ids, labels and fallback files but the same authored paths.
 */
export function nativeActionFace(
  frame: NonNullable<EvaluatedFlaGraphicVisual['structureFrame']>,
  assets: Project['assets'],
  reference?: NativeActionFace,
  nodePath?: readonly string[],
): NativeActionFace | undefined {
  return locateFace(frame.layers, assets, reference, nodePath);
}

export type LocatedFace = NativeActionFace & { readonly path: readonly string[] };
type Node = FlaGraphicStructureNode | EvaluatedFlaGraphicNode;

/** Use the resolved timeline, visibility and symbol hierarchy in actual paint order. */
export function nativeActionFaceFromVisual(
  visual: EvaluatedFlaGraphicVisual,
  assets: Project['assets'],
  reference?: NativeActionFace,
  nodePath?: readonly string[],
): LocatedFace | undefined {
  return locateFace(visual.layers ?? [], assets, reference, nodePath);
}

function locateFace(
  layers: readonly { name: string; nodes: readonly Node[] }[],
  assets: Project['assets'],
  reference?: NativeActionFace,
  nodePath?: readonly string[],
): LocatedFace | undefined {
  let best: LocatedFace | undefined;
  let bestRank = 0;
  let bestArea = 0;
  let ambiguous = false;

  function visit(
    item: Node, layerIndex: number, nodeIndex: number,
    parent: AffineMatrix2D, parentPath: readonly string[], label: number,
  ): void {
    const evaluated = 'source' in item ? item : undefined;
    if (evaluated && !evaluated.renderable) return;
    const node = 'source' in item ? item.source : item;
    const path = evaluated?.path ?? [...parentPath, node.id];
    if (nodePath && path.some((id, i) => i < nodePath.length && id !== nodePath[i])) return;
    const world = evaluated?.worldTransform ?? multiplyAffineMatrices(parent, node.localTransform);
    if (node.type === 'group' || node.type === 'symbol') {
      if (node.opacity === 0) return;
      const rank = node.type === 'symbol' ? Math.max(label, faceLabel(node.symbolRef)) : label;
      for (const child of evaluated?.children ?? node.children ?? []) {
        visit(child, layerIndex, nodeIndex, world, path, rank);
      }
      return;
    }
    if (nodePath && path.length < nodePath.length) return;
    if (node.type === 'opaque' && (node.opaqueKind !== 'shape' || node.fallbackScope !== 'subtree')) return;
    const assetId = node.type === 'bitmap' ? node.assetId : node.fallbackAssetId;
    const contours = node.type === 'opaque' ? node.coveragePathData : undefined;
    const previous = reference?.contours;
    const sameShape = previous && contours?.length && contours.length === previous.length &&
      contours.every((path, index) => path === previous[index]);
    const shared = sameShape || (assetId && assetId === reference?.assetId);
    const leafLabel = faceLabel(node.type === 'bitmap' ? node.bitmapRef : node.sourceRef ?? '');
    const rank = (shared ? 4 : 0) + Math.max(label, leafLabel, nodePath?.length ? 1 : 0);
    if (!rank || rank < bestRank) return;

    const asset = node.type === 'bitmap' ? findAssetById(assets, assetId) : undefined;
    const box = node.type === 'opaque' ? node.fallbackViewBox : asset?.kind === 'image' ? asset : undefined;
    if (!box || !box.width || !box.height) return;
    // Evaluation already composed the isolated SVG's viewBox origin.
    const matrix = multiplyAffineMatrices(evaluated ? world : applyFlaGraphicSubtreeViewBox(node, world), {
      a: box.width, b: 0, c: 0, d: box.height, tx: 0, ty: 0,
    });
    if (!invertAffineMatrix(matrix)) return;
    // Small details and foreground strokes can share the face layer.
    const area = Math.abs(matrix.a * matrix.d - matrix.b * matrix.c);
    if (rank === bestRank) {
      // Repeated instances of the same face are distinct targets, even at
      // different scales. Area alone cannot tell which one is the actor.
      if (shared || area === bestArea) ambiguous = true;
      if (shared || area <= bestArea) return;
    }
    best = { layerIndex, nodeIndex, matrix, contours, assetId, path };
    bestArea = area;
    bestRank = rank;
    ambiguous = false;
  }

  const identity = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
  layers.forEach((layer, layerIndex) => {
    const label = faceLabel(layer.name);
    layer.nodes.forEach((node, nodeIndex) => visit(node, layerIndex, nodeIndex, identity, [], label));
  });
  return ambiguous ? undefined : best;
}
