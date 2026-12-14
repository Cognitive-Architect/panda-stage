import { isFlaGraphicDefinition, LayerService, type Project } from '../../domain';
import { findFlaGraphicStructureNodeAtPath, flaGraphicInstanceNodePathKey, getFlaGraphicInstanceTransformOverride } from '../../domain/models/flaGraphicInstanceOverrides';
import { isFlaGraphicNodeTransformable } from '../../domain/models/flaGraphicStructure';
import { resolveFlaGraphicTimelineTarget } from '../../domain/models/flaGraphicTimeline';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Command = DesktopAutomationRendererRequest['command'];
type Write = Extract<Command, { name: 'graphic.node.author' }>;
type Read = Extract<Extract<Command, { name: 'query' }>['target'], { kind: 'graphic-node-state' }>;

export function resolveDesktopGraphicNode(project: Project, address: Pick<Read, 'shotId' | 'layerId' | 'animationId' | 'frameOrdinal' | 'nodePath'>) {
  const { shotId, layerId, animationId, frameOrdinal, nodePath } = address;
  const layer = project.shots.find(item => item.id === shotId)?.layers.find(item => item.id === layerId);
  const definition = project.animations.find(item => item.id === animationId);
  if (layer?.source.kind !== 'animation' || layer.source.animationId !== animationId ||
      !definition || !isFlaGraphicDefinition(definition) || !definition.structure) {
    throw new Error('The specified layer is not an instance of the addressed structured Graphic.');
  }
  const node = findFlaGraphicStructureNodeAtPath(definition.structure, frameOrdinal, nodePath);
  if (!node) throw new Error('The node path does not resolve in this Graphic frame.');
  return { layer, definition, structure: definition.structure, node };
}

export function readDesktopGraphicNodeState(project: Project, input: Read) {
  const { shotId, layerId, animationId, frameOrdinal, nodePath, keyOffset = 0, keyLimit = 25 } = input;
  const { node, layer, structure } = resolveDesktopGraphicNode(project, input);
  const target = resolveFlaGraphicTimelineTarget(structure, frameOrdinal, nodePath);
  const keys = target?.timeline?.tracks.find(track => track.trackId === target.trackId)?.keyframes ?? [];
  const text = node.type === 'opaque' && node.opaqueKind === 'text' ? node.editableText?.runs[0].characters : undefined;
  return { shotId, layerId, animationId, frameOrdinal, nodePath, nodeType: node.type, locked: layer.locked, timeDomain: 'graphic-internal',
    definitionMatrix: node.localTransform, instanceMatrix: getFlaGraphicInstanceTransformOverride(
      layer.flaGraphicInstanceTransformOverrides, frameOrdinal, nodePath,
    ) ?? null,
    ...(text === undefined ? {} : { definitionText: text,
      instanceText: layer.flaGraphicInstanceTextOverrides?.[String(frameOrdinal)]?.[flaGraphicInstanceNodePathKey(nodePath)] ?? null }),
    timeline: { trackId: target?.trackId ?? null, ownerKind: target?.ownerKind ?? null,
      capability: target?.authoringCapability ?? null, totalKeys: keys.length, keyframes: keys.slice(keyOffset, keyOffset + keyLimit),
      nextKeyOffset: keyOffset + keyLimit < keys.length ? keyOffset + keyLimit : null },
  };
}

export function applyDesktopGraphicNodeAuthoring(project: Project, command: Write) {
  const { shotId, layerId, animationId, frameOrdinal, nodePath, edit } = command;
  const { layer, node, structure } = resolveDesktopGraphicNode(project, command);
  if (layer.locked) throw new Error('The Graphic instance is locked.');
  const service = new LayerService();
  const address = [shotId, layerId, frameOrdinal, nodePath] as const;
  let updated: Project;
  if (edit.kind === 'transform') {
    if (!isFlaGraphicNodeTransformable(node)) throw new Error('This Graphic node has no editable transform.');
    updated = edit.scope === 'instance'
      ? service.updateFlaGraphicInstanceTransform(project, ...address, edit.matrix)
      : service.updateFlaGraphicSharedDefinitionTransform(project, ...address, edit.matrix);
  } else if (edit.kind === 'text') {
    if (node.type !== 'opaque' || node.opaqueKind !== 'text' || !node.editableText) throw new Error('This Graphic text node is read-only.');
    updated = service.updateFlaGraphicInstanceText(project, ...address, edit.characters);
  } else {
    const target = resolveFlaGraphicTimelineTarget(structure, frameOrdinal, nodePath);
    if (!target?.trackId || target.authoringCapability !== 'editable') {
      throw new Error(`This internal track is not editable (${target?.authoringCapability ?? 'no stable target'}).`);
    }
    switch (edit.kind) {
      case 'key.add':
        updated = service.addFlaGraphicTimelineKeyframe(project, ...address, edit.internalTimeMs, edit.easing);
        break;
      case 'key.transform':
        updated = service.updateFlaGraphicTimelineKeyframeTransform(project, ...address, edit.internalTimeMs, edit.matrix);
        break;
      case 'key.easing':
        updated = service.setFlaGraphicTimelineKeyframeEasing(project, ...address, edit.internalTimeMs, edit.easing);
        break;
      case 'key.remove':
        updated = service.deleteFlaGraphicTimelineKeyframe(project, ...address, edit.internalTimeMs);
        break;
      case 'key.move':
        updated = service.moveFlaGraphicTimelineKeyframe(project, ...address, edit.fromInternalTimeMs, edit.toInternalTimeMs);
        break;
      case 'key.copy':
        updated = service.duplicateFlaGraphicTimelineKeyframe(project, ...address, edit.fromInternalTimeMs, edit.toInternalTimeMs);
        break;
    }
  }
  return { project: updated, value: { scope: edit.scope, editKind: edit.kind, ...readDesktopGraphicNodeState(updated, {
    kind: 'graphic-node-state', shotId, layerId, animationId, frameOrdinal, nodePath,
  }) } };
}
