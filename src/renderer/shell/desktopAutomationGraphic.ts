import { evaluateFlaGraphicVisual, type EvaluatedFlaGraphicNode } from '../../domain/evaluate-fla-graphic';
import {
  isFlaGraphicDefinition,
  isNativeFlaGraphicDefinition,
  type FlaGraphicDefinition,
  type Project,
} from '../../domain/models';
import { resolveFlaGraphicStructureFrame } from '../../domain/models/flaGraphicStructure';
import {
  addNativeGraphicBlankKeyframe,
  addNativeGraphicNode,
  copyNativeGraphicFrame,
  createNativeGraphicDefinitionFromNodes,
  duplicateNativeGraphicDefinition,
  duplicateNativeGraphicDefinitionForInstance,
  extendNativeGraphicExposure,
  insertNativeGraphicExposureFrames,
  moveNativeGraphicNode,
  removeNativeGraphicNode,
  replaceNativeGraphicNode,
} from '../../domain/services/NativeGraphicDefinitionService';
import { flaGraphicNodePathsEqual } from '../../domain/services/flaGraphicSubtreeParts';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';

type Command = DesktopAutomationRendererRequest['command'];
type GraphicCommand = Extract<Command, { name: 'graphic.create' | 'graphic.edit' | 'graphic.instance.detach' }>;
type QueryTarget = Extract<Command, { name: 'query' }>['target'];
type GraphicList = Extract<QueryTarget, { kind: 'graphics' }>;
type GraphicNodes = Extract<QueryTarget, { kind: 'graphic-nodes' }>;

function graphicMetadata(graphic: FlaGraphicDefinition) {
  return {
    animationId: graphic.id, name: graphic.name, origin: isNativeFlaGraphicDefinition(graphic) ? 'native' : 'source-backed',
    structured: Boolean(graphic.structure), frameCount: graphic.frames.length,
    fps: graphic.source.sourceFps, durationMs: graphic.durationMs,
    width: graphic.source.canvas.width, height: graphic.source.canvas.height,
  };
}

export function listDesktopGraphics(project: Project, input: GraphicList) {
  const { offset = 0, limit = 25, search } = input;
  const term = search?.toLowerCase();
  const matching = project.animations.filter(isFlaGraphicDefinition).filter(graphic => !term || graphic.name.toLowerCase().includes(term));
  return { items: matching.slice(offset, offset + limit).map(graphicMetadata), offset, total: matching.length,
    nextOffset: offset + limit < matching.length ? offset + limit : null };
}

function findParent(nodes: readonly EvaluatedFlaGraphicNode[], path: readonly string[]): EvaluatedFlaGraphicNode | undefined {
  let siblings = nodes;
  let current: EvaluatedFlaGraphicNode | undefined;
  for (let index = 0; index < path.length; index++) {
    const prefix = path.slice(0, index + 1);
    current = siblings.find(node => flaGraphicNodePathsEqual(node.path, prefix));
    if (!current) return;
    siblings = current.children;
  }
  return current;
}

/** Read only one page of the frame's authored/evaluated node addresses, never raw SVG/source content. */
export function queryDesktopGraphicNodes(project: Project, input: GraphicNodes): DesktopAutomationResult {
  const definition = project.animations.find(({ id }) => id === input.animationId);
  if (!definition || !isFlaGraphicDefinition(definition)) {
    return { ok: false, code: 'NOT_FOUND', message: 'Graphic definition not found in this Project.' };
  }
  if (!definition.structure) {
    return { ok: false, code: 'UNAVAILABLE', message: 'This Graphic does not have editable structure.' };
  }
  const { frameOrdinal, parentPath, offset = 0, limit = 25, search } = input;
  const frame = resolveFlaGraphicStructureFrame(definition.structure, frameOrdinal);
  const visual = frame ? evaluateFlaGraphicVisual({ definition, frameOrdinal, mode: 'definition' }) : null;
  if (!frame || !visual?.layers) return { ok: false, code: 'NOT_FOUND', message: 'Structured Graphic frame not found.' };
  const rows: { layerIndex: number; node: EvaluatedFlaGraphicNode }[] = [];
  let foundParent = !parentPath;
  visual.layers.forEach(({ nodes }, layerIndex) => {
    const parent = parentPath ? findParent(nodes, parentPath) : undefined;
    if (parent) foundParent = true;
    for (const node of (parentPath ? parent?.children ?? [] : nodes)) rows.push({ layerIndex, node });
  });
  if (!foundParent) return { ok: false, code: 'NOT_FOUND', message: 'Parent node not found in this Graphic frame.' };
  const term = search?.toLowerCase();
  const matching = term ? rows.filter(({ node }) => (node.displayName ?? node.source.id).toLowerCase().includes(term)) : rows;
  return { ok: true, data: {
    graphic: graphicMetadata(definition), frameOrdinal, authoredFrameOrdinal: frame.authoredOrdinal, layerCount: visual.layers.length,
    items: matching.slice(offset, offset + limit).map(({ layerIndex, node }) => ({
      nodePath: node.path, layerIndex, type: node.source.type, name: node.displayName ?? null,
      childCount: node.children.length, renderable: node.renderable,
      ...(node.source.type === 'bitmap' && node.source.assetId ? { assetId: node.source.assetId } : {}),
    })),
    offset, total: matching.length, nextOffset: offset + limit < matching.length ? offset + limit : null,
  } };
}

function resolveAuthoredOrdinal(project: Project, animationId: string, frameOrdinal: number): number {
  const definition = project.animations.find(({ id }) => id === animationId);
  if (!definition || !isNativeFlaGraphicDefinition(definition) || !definition.structure) {
    throw new Error('Node editing requires a native Graphic definition.');
  }
  const frame = resolveFlaGraphicStructureFrame(definition.structure, frameOrdinal);
  if (!frame) throw new Error('Structured Graphic frame not found.');
  return frame.authoredOrdinal;
}

export function applyDesktopGraphicEdit(project: Project, command: GraphicCommand) {
  const change = (nextProject: Project, label: string, value: Record<string, unknown>) => ({ project: nextProject, label, value });
  if (command.name === 'graphic.create') {
    const result = createNativeGraphicDefinitionFromNodes(project, {
      shotId: command.shotId, layerId: command.layerId, frameOrdinal: command.frameOrdinal, nodePaths: command.nodePaths,
      ...(command.title ? { name: command.title } : {}),
    });
    return change(result.project, '创建原生元件', { animationId: result.animationId, name: result.name });
  }
  if (command.name === 'graphic.instance.detach') {
    const result = duplicateNativeGraphicDefinitionForInstance(project, {
      animationId: command.animationId, shotId: command.shotId, layerId: command.layerId,
      ...(command.title ? { name: command.title } : {}),
    });
    return change(result.project, '独立此实例的元件副本', { animationId: result.animationId, name: result.name, layerId: result.layerId });
  }
  const { animationId, edit } = command;
  switch (edit.kind) {
    case 'duplicate': {
      const result = duplicateNativeGraphicDefinition(project, { animationId, ...(edit.title ? { name: edit.title } : {}) });
      return change(result.project, '独立副本', { animationId: result.animationId, name: result.name });
    }
    case 'node.add': {
      const result = addNativeGraphicNode(project, { ...edit, animationId });
      return change(result.project, '添加元件节点', {
        animationId, nodePath: result.nodePath, layerIndex: result.layerIndex, authoredFrameOrdinal: result.authoredFrameOrdinal,
      });
    }
    case 'node.replace':
    case 'node.move':
    case 'node.remove': {
      const authoredFrameOrdinal = resolveAuthoredOrdinal(project, animationId, edit.frameOrdinal);
      const target = { animationId, frameOrdinal: authoredFrameOrdinal, nodePath: edit.nodePath };
      const value = { animationId, nodePath: edit.nodePath, authoredFrameOrdinal };
      if (edit.kind === 'node.replace') {
        return change(replaceNativeGraphicNode(project, { ...target, source: edit.source }), '替换元件节点内容', value);
      }
      if (edit.kind === 'node.move') {
        return change(moveNativeGraphicNode(project, { ...target, direction: edit.direction }), '调整元件节点顺序', value);
      }
      return change(removeNativeGraphicNode(project, target), '删除元件节点', value);
    }
    case 'frame.blank': {
      const result = addNativeGraphicBlankKeyframe(project, { animationId, frameOrdinal: edit.frameOrdinal });
      return change(result.project, '插入空白关键帧', { animationId, frameOrdinal: result.frameOrdinal });
    }
    case 'frame.copy': {
      const result = copyNativeGraphicFrame(project, { animationId, sourceFrameOrdinal: edit.frameOrdinal });
      return change(result.project, '复制元件帧', { animationId, frameOrdinal: result.frameOrdinal });
    }
    case 'frame.extend': {
      const result = extendNativeGraphicExposure(project, { animationId, count: edit.count });
      return change(result.project, '延长曝光', { animationId, addedFrames: result.addedFrames, authoredFrameOrdinal: result.authoredOrdinal });
    }
    case 'frame.insert-hold': {
      const result = insertNativeGraphicExposureFrames(project, { animationId, atOrdinal: edit.frameOrdinal, count: edit.count });
      return change(result.project, '插入停留帧', { animationId, addedFrames: result.addedFrames,
        insertedAtOrdinal: result.insertedAtOrdinal, authoredFrameOrdinal: result.authoredOrdinal });
    }
  }
}
