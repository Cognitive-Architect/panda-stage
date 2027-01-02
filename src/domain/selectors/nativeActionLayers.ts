import { invertAffineMatrix, multiplyAffineMatrices as multiply, type AffineMatrix2D } from '../../shared/affine-matrix';
import { collectRetainedResourceIds, isStrictPrefixPath, sameNodePath } from '../fla-graphic-subtree';
import { blendsWithBackdrop, evaluateFlaGraphicVisual, evaluateFlaGraphicNodeCompositePlan, type EvaluatedFlaGraphicNode as Node,
  type EvaluatedFlaGraphicLayer as Row, type EvaluatedFlaGraphicVisual } from '../evaluate-fla-graphic';
import type { AdaptivePartsCharacter, BakedCharacterAction, NativeFaceFrameOffset, Project } from '../models';
import { faceCenterFromAnchor } from '../services/actorFaceCalibration';
import { isFlaGraphicDefinition } from '../models/animation';
import { nativeActionFaceFromVisual } from './nativeActionFace';
import { classifyActorPoseBuckets } from '../fla-shape-ir';
import { nativeFaceRegion } from './nativeFaceRegion';
import type { LayerVisualPart, LayerVisualParts } from './visualParts';

const translation = (tx: number, ty: number): AffineMatrix2D => ({ a: 1, b: 0, c: 0, d: 1, tx, ty });
const idOf = (part: LayerVisualPart) => 'characterPartId' in part.source ? part.source.characterPartId : undefined;

type Graphic = EvaluatedFlaGraphicVisual;
type Split = {
  behind: Graphic[];
  front: Graphic[];
  counts: { backStaticCount: number; dynamicCount: number; frontOccluderCount: number };
};
const splitCache = new WeakMap<Graphic, Map<string, Split>>();


type Path = readonly string[];

function matchingNodes(nodes: readonly Node[], match: (node: Node) => boolean, found: Node[] = []): Node[] {
  for (const node of nodes) {
    if (match(node)) found.push(node);
    if (node.children.length) matchingNodes(node.children, match, found);
  }
  return found;
}

function sliceVisual(graphic: Graphic, layers: Row[]): Graphic {
  const resources = new Set<string>();
  for (const layer of layers) collectRetainedResourceIds(layer.nodes, resources);
  return { ...graphic, layers, resourceAssetIds: [...resources] };
}

// Retain neutral parent transforms on both sides. A mask, opacity group or
// blend that needs its backdrop must never become two independent composites.
export function prepareNativeActionLayers(graphic: Graphic, target: Path, replace = false, hide: Path[] = []): Split | undefined {
  const cache = splitCache.get(graphic);
  const key = JSON.stringify([target, replace, hide]);
  const hit = cache?.get(key);
  if (hit) return hit;
  let found = false;
  let unsafe = false;
  function splitNodes(nodes: readonly Node[]): [Node[], Node[]] {
    const back: Node[] = [], front: Node[] = [];
    for (const node of nodes) {
      if (hide.some(path => sameNodePath(path, node.path))) continue;
      if (sameNodePath(node.path, target)) {
        if (!replace) back.push(node);
        found = true;
      } else if (isStrictPrefixPath(node.path, target) || hide.some(path => isStrictPrefixPath(node.path, path))) {
        const [before, after] = splitNodes(node.children);
        if (before.length && after.length && evaluateFlaGraphicNodeCompositePlan(node).needsComposite) unsafe = true;
        if (before.length) back.push({ ...node, children: before });
        if (after.length) front.push({ ...node, children: after });
      } else {
        (found ? front : back).push(node);
      }
    }
    return [back, front];
  }
  const back: Row[] = [], front: Row[] = [];
  for (const layer of graphic.layers ?? []) {
    const [before, after] = splitNodes(layer.nodes);
    if (before.length) back.push({ ...layer, nodes: before });
    if (after.length) front.push({ ...layer, nodes: after });
  }
  if (!found || unsafe || front.some(row => row.nodes.some(blendsWithBackdrop))) return;
  // Split only contiguous runs. A raised hand may sit between two static
  // foreground layers. Never move it in front of the nearer one.
  const rows = [...back, ...front].map((row, drawOrder) => ({
    row, drawOrder, partId: String(drawOrder), displayName: row.name, visible: true,
  }));
  const buckets = classifyActorPoseBuckets(rows, { facePartId: String(back.length - 1) });
  const dynamic = new Set(buckets.dynamic);
  const runs = (slice: typeof rows) => {
    if (slice.some(({ row }) => row.nodes.some(blendsWithBackdrop))) {
      return [sliceVisual(graphic, slice.map(item => item.row))];
    }
    const groups: { dynamic: boolean; rows: Row[] }[] = [];
    for (const item of slice) {
      const moves = dynamic.has(item);
      if (groups.at(-1)?.dynamic !== moves) groups.push({ dynamic: moves, rows: [] });
      groups.at(-1)!.rows.push(item.row);
    }
    return groups.map(group => sliceVisual(graphic, group.rows));
  };
  const split = {
    behind: runs(rows.slice(0, back.length)), front: runs(rows.slice(back.length)),
    counts: { backStaticCount: buckets.backStatic.length, dynamicCount: buckets.dynamic.length,
      frontOccluderCount: buckets.frontOccluders.length },
  };
  if (cache) cache.set(key, split);
  else splitCache.set(graphic, new Map([[key, split]]));
  return split;
}

/** Carry just the assembled face controls into the current native exposure.
 * The action still owns its placement, authored timing, body and occluders. */
export function projectNativeActionFace(
  project: Project, character: AdaptivePartsCharacter, action: LayerVisualParts,
  assembly: readonly LayerVisualPart[], projected: readonly LayerVisualPart[],
  head?: { ids: readonly string[]; translateX: number; translateY: number },
  bakedAction?: BakedCharacterAction,
): { parts: LayerVisualPart[]; calibrationTarget?: Omit<NativeFaceFrameOffset, 'offsetX' | 'offsetY'> } | undefined {
  const graphic = action.flaGraphic;
  if (!graphic?.structureFrame || bakedAction?.preserveOriginalFace) return;
  const actionSource = action.parts[0]?.source;
  const sameFrame = (part: LayerVisualPart | undefined) =>
    actionSource?.kind === 'animation-frame' && part?.source.kind === 'adaptive-part-fla-graphic' &&
    part.source.animationId === actionSource.animationId &&
    part.flaGraphic?.structureFrame?.ordinal === graphic.structureFrame?.ordinal;
  const binding = character.faceBinding;
  const facePart = character.parts.find(part => part.partId === binding?.targetPartId);
  const bound = facePart?.visualSource;
  const onBase = bound?.kind === 'fla-graphic' && bound.nodePath?.length;
  const path = onBase ? bound.nodePath : undefined;
  const candidates = onBase ? assembly.filter(part => idOf(part) === facePart?.partId) : assembly;
  for (const part of candidates) {
    if (!part.flaGraphic || !part.imageTransform) continue;
    const original = nativeActionFaceFromVisual(part.flaGraphic, project.assets, undefined, path);
    if (!original) continue;
    const reference = part.flaGraphic;
    const current = nativeActionFaceFromVisual(graphic, project.assets, original,
      sameFrame(part) ? path : undefined);
    if (!current) continue;
    // The assembly preview is already fitted. Measure both complete poses,
    // including occluders outside the bound subtree, and apply only the change.
    let sourceMatrix = original.matrix, currentMatrix = current.matrix;
    // An animated fringe within a held pose must not drag the eyes along.
    const heldSkin = onBase && actionSource?.kind === 'animation-frame' &&
      actionSource.animationId === bound.animationId && original.assetId && original.assetId === current.assetId;
    if (!heldSkin && binding?.keepBase && onBase && actionSource?.kind === 'animation-frame') {
      const definition = project.animations.find(item => item.id === bound.animationId);
      const target = project.animations.find(item => item.id === actionSource.animationId);
      if (!definition || !isFlaGraphicDefinition(definition) || !target || !isFlaGraphicDefinition(target)) continue;
      const full = evaluateFlaGraphicVisual({
        definition, mode: 'instance', frameOrdinal: reference.frameOrdinal,
        instanceTransformOverrides: bound.instanceTransformOverrides,
      });
      if (full && full !== graphic) {
        const from = nativeFaceRegion(full, original, definition.structure);
        const to = nativeFaceRegion(graphic, current, target.structure);
        if (from && to && (from.a !== to.a || from.tx !== to.tx || from.ty !== to.ty)) {
          sourceMatrix = multiply(sourceMatrix, from);
          currentMatrix = multiply(currentMatrix, to);
        }
      }
    }
    const calibrationTarget = binding && {
      frameOrdinal: graphic.structureFrame.ordinal,
      targetPartId: binding.targetPartId,
      targetPath: [...current.path],
    };
    const manual = calibrationTarget && bakedAction?.nativeFaceFrameOffsets?.find(row =>
      row.frameOrdinal === calibrationTarget.frameOrdinal && row.targetPartId === calibrationTarget.targetPartId &&
      sameNodePath(row.targetPath, calibrationTarget.targetPath));
    if (manual) currentMatrix = multiply(currentMatrix, translation(manual.offsetX, manual.offsetY));
    const parts = compose(part.imageTransform, reference, sourceMatrix, currentMatrix, current.path, sameFrame(part));
    return parts && { parts, ...(calibrationTarget && { calibrationTarget }) };
  }

  function compose(referenceTransform: AffineMatrix2D, reference: Graphic, sourceMatrix: AffineMatrix2D,
    currentMatrix: AffineMatrix2D, target: Path, samePose: boolean): LayerVisualPart[] | undefined {
    const graphic = action.flaGraphic!;
    // Subtree parts are placed relative to the source canvas top-left. A native
    // action is center anchored. Neither coordinate system includes owner scale.
    const from = multiply(referenceTransform,
      multiply(translation(-reference.anchor.x, -reference.anchor.y), sourceMatrix));
    const inverse = invertAffineMatrix(from);
    if (!inverse) return;
    const origin = translation(-graphic.canvas.width / 2, -graphic.canvas.height / 2);
    const to = multiply(origin, multiply(translation(-graphic.anchor.x, -graphic.anchor.y), currentMatrix));
    let delta = multiply(to, inverse);
    // The stored assembly already includes its initial correction. Apply only
    // the difference at the selected action, keeping eyes and mouth together.
    const profile = character.faceCalibration;
    if (profile && bakedAction && binding) {
      const correction = (name: string) => Object.hasOwn(profile.poseOverrides ?? {}, name)
        ? profile.poseOverrides?.[name] : profile.base;
      const initial = profile.installedPose ? correction(profile.installedPose) : undefined;
      const pose = correction(bakedAction.name);
      const ratio = (pose?.scaleMultiplier ?? 1) / (initial?.scaleMultiplier ?? 1);
      const { x: cx, y: cy } = faceCenterFromAnchor(binding.anchorRect);
      const tx = (pose?.offsetX ?? 0) - (initial?.offsetX ?? 0) + (1 - ratio) * cx;
      const ty = (pose?.offsetY ?? 0) - (initial?.offsetY ?? 0) + (1 - ratio) * cy;
      delta = multiply(delta, { a: ratio, b: 0, c: 0, d: ratio, tx, ty });
    }
    const controls = new Set<string>();
    if (binding) controls.add(binding.targetPartId);
    for (const { target } of character.mouthPoseSet?.poses ?? []) {
      if (target.kind === 'mouth') controls.add(target.partId);
    }
    const overlays = projected.flatMap(part => {
      const id = idOf(part);
      if (!id || !controls.has(id) || part.visible === false || !part.imageTransform ||
        part.partId.endsWith(':base') || (onBase && part.flaGraphic === reference)) return [];
      return [{ ...part, imageTransform: multiply(delta, part.imageTransform) }];
    });
    if (!overlays.length) return;
    const replace = !!onBase && !binding?.keepBase && overlays.some(p => idOf(p) === binding?.targetPartId);
    const hide: Path[] = [];
    for (const part of character.parts) {
      const source = part.visualSource;
      if (source?.kind !== 'fla-graphic' || !source.nodePath?.length || part.partId === binding?.targetPartId) continue;
      if (!controls.has(part.partId) && !binding?.replacePartIds.includes(part.partId)) continue;
      const shown = projected.find(p => idOf(p) === part.partId);
      if (shown?.visible !== false && !overlays.some(p => idOf(p) === part.partId)) continue;
      const original = assembly.find(p => idOf(p) === part.partId);
      // Paths are local to a frame. Another pose can reuse the mouth id
      // for a hat. A dedicated mouth layer includes its own teeth and lips.
      if (sameFrame(original)) {
        hide.push(source.nodePath);
        continue;
      }
      const originalRow = original?.flaGraphic?.layers?.[0];
      const name = originalRow?.name;
      // A profile eye may live between hair drawings. Replace only the
      // explicitly grouped symbol, even when later frames suffix its path.
      const eye = originalRow && matchingNodes(originalRow.nodes, node => sameNodePath(node.path, source.nodePath!))[0]?.source;
      if (binding?.replacePartIds.includes(part.partId) && eye?.type === 'symbol') {
        const matches = graphic.layers?.flatMap(row => matchingNodes(row.nodes, node =>
          node.source.type === 'symbol' && node.source.symbolRef === eye.symbolRef));
        if (matches?.length === 1) {
          hide.push(matches[0]!.path);
          continue;
        }
      }
      if (name && /^(五官|表情|eyes)$/iu.test(name)) {
        const matches = graphic.layers?.filter(row => row.name === name);
        if (matches?.length === 1 && matches[0]!.nodes.length === 1) hide.push(matches[0]!.nodes[0]!.path);
      }
    }
    if ([...controls].some(id => id !== binding?.targetPartId)) {
      const mouths = graphic.layers?.filter(row => /^(嘴|嘴巴|口型|嘴型|mouth)$/iu.test(row.name.trim())) ?? [];
      if (mouths.length > 1) return;
      if (mouths.length) hide.push(...mouths[0]!.nodes.map(node => node.path));
      else if (!samePose &&
        graphic.layers?.some(row => /^(五官|表情)$/u.test(row.name) &&
          row.nodes.some(node => !hide.some(path => sameNodePath(path, node.path))))) return;
    }
    const split = prepareNativeActionLayers(graphic, target, replace, hide);
    if (!split) return;
    const originalPart = action.parts[0]!;
    // A head binding belongs to a particular exposure. Never guess paths in
    // a replacement pose. Keep each foreground drawing at its original depth.
    const paths = head && samePose ? character.parts.flatMap(part => {
      const source = part.visualSource;
      return head.ids.includes(part.partId) && source?.kind === 'fla-graphic' &&
        sameFrame(assembly.find(p => idOf(p) === part.partId)) && source.nodePath?.length === 1 ? [source.nodePath] : [];
    }) : [];
    const moving = (node: Node) => paths.some(path => sameNodePath(node.path, path));
    const move = head && paths.length && path && paths.some(candidate => sameNodePath(candidate, path))
      ? translation(head.translateX, head.translateY) : undefined;
    function nativePart(visual: Graphic, slot: string): LayerVisualPart {
      return {
        ...originalPart, partId: originalPart.partId + ':' + slot,
        assetId: undefined, flaGraphic: visual, imageTransform: origin,
        localRect: { x: 0, y: 0, ...visual.canvas },
      };
    }
    function pieces(visual: Graphic, slot: string) {
      if (!move) return [nativePart(visual, slot)];
      const groups: { moving: boolean; rows: Row[] }[] = [];
      for (const row of visual.layers ?? []) {
        for (const node of row.nodes) {
          const follows = moving(node);
          if (groups.at(-1)?.moving !== follows) groups.push({ moving: follows, rows: [] });
          groups.at(-1)!.rows.push({ ...row, nodes: [node] });
        }
      }
      return groups.map((group, index) => {
        const part = nativePart(sliceVisual(visual, group.rows), slot + index);
        return group.moving ? { ...part, imageTransform: multiply(move, origin) } : part;
      });
    }
    const controlsAtHead = move ? overlays.map(part => ({ ...part, imageTransform: multiply(move, part.imageTransform) })) : overlays;
    const drawRuns = (runs: Graphic[], slot: string) => runs.flatMap((visual, index) =>
      pieces(visual, runs.length === 1 ? slot : slot + index + '-'));
    return [...drawRuns(split.behind, 'back'), ...controlsAtHead, ...drawRuns(split.front, 'front')]
      .map((part, drawOrder) => ({ ...part, drawOrder }));
  }
}
