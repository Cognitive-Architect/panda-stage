import { CharacterService } from './CharacterService';
import { addNativeGraphicNode, createBlankNativeGraphicDefinition, describeNativeGraphicNodeSource } from './NativeGraphicDefinitionService';
import { isFlaGraphicDefinition, type CharacterFaceGraphicSource, type Project } from '../models';
import { isFlaGraphicEditableSubtreeShapeNode } from '../models/flaGraphicStructure';
import { updateFlaGraphicStructureAuthoredTransform } from '../models/flaGraphicInstanceOverrides';
import { resolveCharacterFaceSource } from '../selectors/characterFaceSource';
import { multiplyAffineMatrices } from '../../shared/affine-matrix';

export interface GraphicFaceAssemblyEdit {
  targetNodeId: string;
  /** Explicit content from another saved expression of the same actor. */
  choice?: { expressionId: string; nodeId: string };
  /** Scale the selected leaf vertically about its local centre. */
  strength: number;
}

export interface GraphicFaceAssemblyInput {
  characterId: string;
  baseExpressionId: string;
  name: string;
  edits: readonly GraphicFaceAssemblyEdit[];
}

/** Only complete, already registered flat drawings can be copied without
 * guessing a face's alignment or flattening masks/temporal compositing. */
export function graphicFaceAssemblyChoices(project: Project, characterId: string, expressionId: string) {
  const actor = project.characters.find(row => row.id === characterId);
  if (!actor || (actor.mode === 'adaptive-parts' && !actor.faceBinding)) return;
  const expression = actor.expressions?.find(row => row.id === expressionId);
  const source = expression?.visualSource;
  if (!expression || !source) return;
  const definition = project.animations.find(row => row.id === source.animationId);
  if (!definition || !isFlaGraphicDefinition(definition) || !definition.structure) return;
  const { width, height } = definition.source.canvas;
  const frame = definition.frames[source.firstFrame];
  const authored = frame && definition.structure.frames.find(row => row.ordinal === frame.ordinal);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 8192 || height > 8192 ||
      !frame || !authored || authored.holdFromOrdinal !== undefined || definition.structure.timeline || definition.structure.shapeTweenTracks?.length ||
      definition.source.anchor.x !== 0 || definition.source.anchor.y !== 0 || frame.offset.x !== 0 || frame.offset.y !== 0 ||
      frame.sourceViewport.x !== 0 || frame.sourceViewport.y !== 0 || frame.sourceViewport.width !== width || frame.sourceViewport.height !== height) return;
  try {
    const graphic = resolveCharacterFaceSource(project, source).flaGraphic;
    if (!graphic?.layers) return;
    const leaves = graphic.layers.flatMap(layer => layer.nodes.map((node, index) => ({ node, label: layer.name + ' · ' + (index + 1) })));
    // A static flat source must retain its entire authored painter order.
    if (!leaves.length || leaves.length > 32 || leaves.length !== authored.layers.reduce((sum, layer) => sum + layer.nodes.length, 0)) return;
    const choices = leaves.map(({ node, label }) => {
      if (!node.renderable || node.path.length !== 1 || node.children.length || node.clipPaths.length || node.extractedFromNodePath ||
          (node.source.type !== 'bitmap' && !isFlaGraphicEditableSubtreeShapeNode(node.source))) throw Error('不支持的表情部件。');
      const override = definition.flaGraphicSharedShapeOverrides?.[String(frame.ordinal)]?.[JSON.stringify(node.path)];
      if (override && (override.hasUnrenderableResidue || override.bitmapFillRegionRefs?.length || override.extractedRegions.length ||
          override.excludedRegionRefs.length || override.regions.some(region => region.fill.kind === 'preserved'))) throw Error('不支持的表情部件。');
      const sourceAddress = { animationId: source.animationId, frameOrdinal: frame.ordinal, nodePath: node.path };
      if (describeNativeGraphicNodeSource(project, sourceAddress).leafCount !== 1) throw Error('不支持的表情部件。');
      const sourceNode = node.source;
      const asset = sourceNode.type === 'bitmap' ? project.assets.find(row => row.id === sourceNode.assetId && row.kind === 'image') : undefined;
      return { nodeId: node.path[0]!, label: asset?.name ?? label, source: sourceAddress };
    });
    if (new Set(choices.map(row => row.nodeId)).size !== choices.length) return;
    return { expression, source, width, height, leaves: choices };
  } catch { return undefined; }
}

/** Compose an independent ordinary native Graphic + named face expression.
 * The existing renderer, expression events, mouth and character definitions
 * remain the owners; the original Graphic and source assets are untouched. */
export function composeGraphicFaceExpression(project: Project, input: GraphicFaceAssemblyInput, createId = () => crypto.randomUUID()) {
  const base = graphicFaceAssemblyChoices(project, input.characterId, input.baseExpressionId);
  if (!base) throw Error('请选择完整、同一画布的静态分件表情；复杂元件请先在原工具整理。');
  if (!input.name.trim() || !input.edits.length || input.edits.length > base.leaves.length || new Set(input.edits.map(row => row.targetNodeId)).size !== input.edits.length ||
      input.edits.some(row => !base.leaves.some(leaf => leaf.nodeId === row.targetNodeId) || !Number.isFinite(row.strength) || row.strength < .1 || row.strength > 2))
    throw Error('请选择不同的真实表情部件与有效的调整幅度。');
  const edits = new Map(input.edits.map(row => [row.targetNodeId, row]));
  const donors = new Map<string, ReturnType<typeof graphicFaceAssemblyChoices>>();
  const blank = createBlankNativeGraphicDefinition(project, { name: input.name.trim(), width: base.width, height: base.height, createId });
  let next = blank.project;
  for (const leaf of base.leaves) {
    const edit = edits.get(leaf.nodeId);
    let chosen = leaf;
    if (edit?.choice) {
      const { expressionId, nodeId } = edit.choice;
      if (!donors.has(expressionId)) donors.set(expressionId, graphicFaceAssemblyChoices(project, input.characterId, expressionId));
      const donor = donors.get(expressionId);
      const selected = donor?.leaves.find(row => row.nodeId === nodeId);
      if (!donor || !selected || donor.width !== base.width || donor.height !== base.height || Boolean(donor.expression.flipX) !== Boolean(base.expression.flipX))
        throw Error('参考表情的画布、方向或所选部件不匹配。');
      chosen = selected;
    }
    const added = addNativeGraphicNode(next, { animationId: blank.animationId, frameOrdinal: 0, source: chosen.source, createId });
    next = added.project;
    if (!edit || edit.strength === 1) continue;
    const definition = next.animations.find(row => row.id === blank.animationId);
    if (!definition || !isFlaGraphicDefinition(definition) || !definition.structure) throw Error('候选结构已失效。');
    const node = definition.structure.frames[0]!.layers[0]!.nodes.find(row => row.id === added.nodePath[0]);
    if (!node) throw Error('候选部件已失效。');
    const asset = node.type === 'bitmap' ? next.assets.find(row => row.id === node.assetId) : undefined;
    const center = node.type === 'bitmap' && asset?.kind === 'image' ? asset.height / 2
      : node.type === 'opaque' && node.fallbackViewBox ? node.fallbackViewBox.y + node.fallbackViewBox.height / 2 : undefined;
    if (center === undefined) throw Error('无法核对部件的真实尺寸。');
    const matrix = multiplyAffineMatrices(node.localTransform, { a: 1, b: 0, c: 0, d: edit.strength, tx: 0, ty: center * (1 - edit.strength) });
    const structure = updateFlaGraphicStructureAuthoredTransform(definition.structure, 0, added.nodePath, matrix);
    if (structure === definition.structure) throw Error('候选部件不支持此调整。');
    next = { ...next, animations: next.animations.map(row => row.id === definition.id ? { ...definition, structure } : row) };
  }
  const source: CharacterFaceGraphicSource = { kind: 'fla-graphic', animationId: blank.animationId, firstFrame: 0 };
  const service = new CharacterService({ createId });
  next = service.addExpression(next, input.characterId, { name: input.name, visualSource: source });
  const id = next.characters.find(row => row.id === input.characterId)?.expressions?.at(-1)?.id;
  if (!id) throw Error('未生成表情。');
  if (base.expression.flipX) next = service.setExpressionFlipX(next, input.characterId, id, true);
  return { project: next, source, expressionId: id };
}
