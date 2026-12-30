import { multiplyAffineMatrices } from '../../shared/affine-matrix';
import { isIndependentMouthPart } from '../character-bone-pose';
import { isStrictPrefixPath, measureFlaGraphicSubtreeBounds, sameNodePath, selectFlaGraphicSubtreeVisual } from '../fla-graphic-subtree';
import { transformCommands, type FlaEditableShapeRegion } from '../fla-shape-vector';
import { isFlaGraphicDefinition, resolveCharacterPartVisualSource, type Project } from '../models';
import { updateFlaGraphicStructureAuthoredTransform } from '../models/flaGraphicInstanceOverrides';
import { NativeGraphicDrawingSchema } from '../models/nativeGraphicDrawing';
import { resolveCharacterFaceSource, resolveCharacterFaceSourceOrNull } from '../selectors/characterFaceSource';
import { CharacterService } from './CharacterService';
import { graphicFaceAssemblyChoices } from './GraphicFaceAssemblyService';
import { readImageSourceEvidence } from './PartSourceEvidenceService';
import {
  addNativeGraphicNode, createBlankNativeGraphicDefinition, describeNativeGraphicNodeSource, setNativeGraphicDrawing,
} from './NativeGraphicDefinitionService';

export interface LocalMouthPoseChoice {
  readonly kind: 'part' | 'vector';
  readonly label: string;
  readonly key: string;
}

type Leaf = { animationId: string; frameOrdinal: number; nodePath: readonly string[] };

// Open a closed outline about its centre, or draw a lower lip back to the original stroke's start.
function openedDrawing(region: FlaEditableShapeRegion) {
  const { width, height, y } = region.bounds;
  const contour = region.contours[0];
  if (!contour || region.contours.length !== 1 || width <= 0) return;
  const start = contour.commands[0], end = contour.commands.at(-1);
  const d = Math.max(1.5, width * 0.24 / Math.max(1, height));
  const matrix = { a: 1, b: 0, c: 0, d, tx: 0, ty: (1 - d) * (y + height / 2) };
  const commands = contour.closed ? transformCommands(contour.commands, matrix) :
    start?.type === 'M' && end && end.type !== 'Z' && Math.abs(start.x - end.x) > width / 2
      ? [...contour.commands, { type: 'Q', cx: (start.x + end.x) / 2, cy: y + height + width * 0.45,
        x: start.x, y: start.y }, { type: 'Z' }] : undefined;
  if (!commands) return;
  const result = NativeGraphicDrawingSchema.safeParse({
    geometry: { kind: 'pen', contours: [{ closed: true, commands }] },
    fill: region.fill.color ?? '#000000', stroke: null,
  });
  return result.success ? result.data : undefined;
}

function candidates(project: Project, characterId: string, partId: string) {
  const actor = project.characters.find(row => row.id === characterId);
  if (actor?.mode !== 'adaptive-parts' || !isIndependentMouthPart(actor, partId)) return;
  const part = actor.parts.find(row => row.partId === partId);
  const set = actor.mouthPoseSet;
  const rest = set?.poses.find(pose => pose.id === set.restPoseId);
  if (!part || !set || set.poses.length >= 64 || rest?.target.kind !== 'mouth' || rest.target.partId !== partId) return;
  const options: { choice: LocalMouthPoseChoice; source: Leaf; drawing?: ReturnType<typeof openedDrawing>; standalone: boolean }[] = [];
  const seen = new Set<string>();
  // Supplement receipts have their own origin, version and approval rules. Don't let a
  // nested bitmap bypass that route by presenting it as a detachable mouth.
  const supplements = new Set([
    ...(project.supplementArtwork ?? []).map(row => row.assetId),
    ...(project.supplementPlacements ?? []).flatMap(row => row.slots.map(slot => slot.assetId)),
  ]);
  const face = actor.parts.find(row => row.partId === actor.faceBinding?.targetPartId)?.visualSource;
  function inspect(source: Leaf, label: string, detachable: boolean, standalone = false) {
    const key = JSON.stringify([characterId, partId, rest?.id, source.animationId, source.frameOrdinal, source.nodePath]);
    if (seen.has(key)) return;
    try {
      if (describeNativeGraphicNodeSource(project, source).leafCount !== 1) return;
      if (face?.kind === 'fla-graphic' && face.animationId === source.animationId && face.nodePath) {
        // A group wrapping a single drawing and that drawing are the same artwork.
        // Keep separate mouth leaves selectable inside a multi-part face.
        if (sameNodePath(face.nodePath, source.nodePath) || isStrictPrefixPath(source.nodePath, face.nodePath)) return;
        if (isStrictPrefixPath(face.nodePath, source.nodePath) &&
            describeNativeGraphicNodeSource(project, { ...source, nodePath: face.nodePath }).leafCount === 1) return;
      }
      const frame = resolveCharacterFaceSourceOrNull(project, {
        kind: 'fla-graphic', animationId: source.animationId, firstFrame: source.frameOrdinal,
      })?.flaGraphic;
      if (!frame) return;
      const leaf = selectFlaGraphicSubtreeVisual(frame, source.nodePath);
      if (!measureFlaGraphicSubtreeBounds(leaf, project.assets) || leaf.resourceAssetIds.some(id =>
        supplements.has(id) || readImageSourceEvidence(project, id, 'project-use').status === 'restricted')) return;
      seen.add(key);
      if (detachable) options.push({ choice: { kind: 'part', label, key }, source, standalone });
      const definition = project.animations.find(row => row.id === source.animationId);
      if (!definition || !isFlaGraphicDefinition(definition)) return;
      const shape = definition.flaGraphicSharedShapeOverrides?.[String(source.frameOrdinal)]?.[JSON.stringify(source.nodePath)];
      if (!shape || shape.regions.length !== 1 || shape.extractedRegions.length || shape.residueStrokes?.length ||
          shape.hasUnrenderableResidue || shape.excludedRegionRefs.length) return;
      const drawing = openedDrawing(shape.regions[0]!);
      if (drawing) options.push({ choice: { kind: 'vector', label: label + ' · 矢量张嘴', key: 'v' + key }, source, drawing, standalone });
    } catch {
      // A masked, incomplete or unsupported leaf does not disqualify other drawings.
    }
  }
  const original = resolveCharacterPartVisualSource(part);
  if (original.kind === 'fla-graphic' && original.nodePath?.length && !original.regionRef &&
      !original.regionVector && !original.instanceTransformOverrides) {
    inspect({ animationId: original.animationId, frameOrdinal: original.poseFrameOrdinal ?? 0, nodePath: original.nodePath },
      part.displayName ?? '原嘴部件', true);
  }
  const wholeDrawing = (id: string) => (face?.kind === 'fla-graphic' && face.animationId === id) ||
    actor.expressions?.some(entry => entry.visualSource?.animationId === id) || actor.mouthOpenVisualSource?.animationId === id;
  if (original.kind === 'fla-graphic' && !original.nodePath && !original.instanceTransformOverrides &&
      !wholeDrawing(original.animationId) &&
      (rest.source.kind !== 'fla-graphic' || original.animationId !== rest.source.animationId)) {
    const definition = project.animations.find(row => row.id === original.animationId);
    const frameOrdinal = original.poseFrameOrdinal ?? 0;
    const frame = definition && isFlaGraphicDefinition(definition) &&
      definition.structure?.frames.find(row => row.ordinal === frameOrdinal);
    const nodes = frame ? frame.layers.flatMap(layer => layer.nodes) : [];
    if (nodes.length === 1) inspect({ animationId: original.animationId, frameOrdinal, nodePath: [nodes[0]!.id] },
      part.displayName ?? '原嘴部件', true, true);
  }
  // A standalone, explicitly selected mouth can have several drawings. Never offer the entire actor Graphic.
  if (rest.source.kind === 'fla-graphic' && !rest.source.internalTimeMs && !wholeDrawing(rest.source.animationId) &&
      !(original.kind === 'fla-graphic' && original.nodePath && original.animationId === rest.source.animationId)) {
    const { animationId, firstFrame } = rest.source;
    const definition = project.animations.find(row => row.id === animationId);
    if (definition && isFlaGraphicDefinition(definition) && definition.structure) {
      for (const frame of definition.structure.frames) {
        if (frame.holdFromOrdinal !== undefined) continue;
        const nodes = frame.layers.flatMap(layer => layer.nodes);
        if (nodes.length !== 1) continue;
        inspect({ animationId, frameOrdinal: frame.ordinal, nodePath: [nodes[0]!.id] },
          `${definition.name} · 第 ${frame.ordinal + 1} 帧`, frame.ordinal !== firstFrame, true);
      }
    }
  }
  for (const expression of actor.expressions ?? []) {
    if (!expression.visualSource) continue;
    const assembly = graphicFaceAssemblyChoices(project, actor.id, expression.id);
    if (!assembly || assembly.leaves.length < 2) continue;
    for (const leaf of assembly.leaves) {
      if (/(嘴|mouth|lips?\b)/iu.test(leaf.label)) inspect(leaf.source, expression.name + ' · ' + leaf.label, true);
    }
  }
  return { set, options };
}

export function localMouthPoseChoices(project: Project, characterId: string, partId: string): LocalMouthPoseChoice[] {
  return (candidates(project, characterId, partId)?.options ?? []).map(row => row.choice)
    .sort((a, b) => Number(a.kind === 'vector') - Number(b.kind === 'vector'));
}

/** One ordinary editable Graphic and a new open mapping, only on explicit adoption. */
export function adoptLocalMouthPose(project: Project, characterId: string, partId: string, choice: LocalMouthPoseChoice): Project {
  const available = candidates(project, characterId, partId);
  const option = available?.options.find(row => row.choice.key === choice.key && row.choice.kind === choice.kind);
  if (!available || !option) throw Error('嘴部件或口型已变化，请重新选择。');
  const { source, drawing } = option;
  const original = resolveCharacterFaceSourceOrNull(project, {
    kind: 'fla-graphic', animationId: source.animationId, firstFrame: source.frameOrdinal,
  })?.flaGraphic;
  const bounds = original && measureFlaGraphicSubtreeBounds(selectFlaGraphicSubtreeVisual(original, source.nodePath), project.assets);
  if (!original || !bounds) throw Error('无法取得原嘴的可见范围。');
  // Preserve a mouth drawing's own padding. Cropped leaves need headroom for the open contour.
  const width = Math.ceil(option.standalone ? original.canvas.width : bounds.width);
  const height = Math.ceil(option.standalone ? original.canvas.height :
    drawing ? Math.max(bounds.height * 1.5, bounds.width * 0.3) : bounds.height);
  const name = option.choice.label.slice(0, 200);
  const blank = createBlankNativeGraphicDefinition(project, { name, width, height });
  const { animationId } = blank;
  const added = addNativeGraphicNode(blank.project, { animationId, frameOrdinal: 0, source });
  const edited = drawing ? setNativeGraphicDrawing(added.project, {
    animationId, frameOrdinal: 0, nodePath: added.nodePath, drawing, geometryOnly: true,
  }).project : added.project;
  const mouth = { kind: 'fla-graphic' as const, animationId, firstFrame: 0 };
  const visual = resolveCharacterFaceSource(edited, mouth).flaGraphic!;
  const rect = measureFlaGraphicSubtreeBounds(visual, edited.assets);
  const node = visual.layers?.[0]?.nodes[0];
  if (!rect || !node) throw Error('无法对齐嘴部件。');
  const scale = Math.min(1, width / rect.width, height / rect.height);
  const align = (size: number, start: number, extent: number, anchor: number) => {
    const space = Math.max(0, size - scale * extent);
    const offset = option.standalone ? Math.max(0, Math.min(space, start - anchor)) : space / 2;
    return offset - scale * start;
  };
  const transform = multiplyAffineMatrices({
    a: scale, b: 0, c: 0, d: scale,
    tx: align(width, rect.x, rect.width, original.anchor.x),
    ty: align(height, rect.y, rect.height, original.anchor.y),
  }, node.authoredLocalTransform);
  const animations = edited.animations.map(row => row.id === animationId && isFlaGraphicDefinition(row)
    ? { ...row, structure: updateFlaGraphicStructureAuthoredTransform(row.structure!, 0, added.nodePath, transform) } : row);
  const id = crypto.randomUUID();
  const { set } = available;
  return new CharacterService().setMouthPoseSet({ ...edited, animations }, characterId, {
    ...set, poses: [...set.poses, { id, name, source: mouth, target: { kind: 'mouth', partId } }],
    analyzerMapping: { ...set.analyzerMapping, open: id },
  });
}
