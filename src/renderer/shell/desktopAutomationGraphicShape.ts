import { LayerService, type Project } from '../../domain';
import { flaGraphicInstanceNodePathKey } from '../../domain/models/flaGraphicInstanceOverrides';
import { isFlaGraphicEditableSubtreeShapeNode } from '../../domain/models/flaGraphicStructure';
import { resolveFlaGraphicTimelineTarget } from '../../domain/models/flaGraphicTimeline';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';
import { resolveDesktopGraphicNode } from './desktopAutomationGraphicNodeAuthoring';

type Command = DesktopAutomationRendererRequest['command'];
type Write = Extract<Command, { name: 'graphic.shape.edit' }>;
type Read = Extract<Extract<Command, { name: 'query' }>['target'], { kind: 'graphic-shape-state' }>;

function shapeAt(project: Project, input: Pick<Read, 'shotId' | 'layerId' | 'animationId' | 'frameOrdinal' | 'nodePath' | 'scope'>) {
  const { layer, definition, node, structure } = resolveDesktopGraphicNode(project, input);
  if (!isFlaGraphicEditableSubtreeShapeNode(node)) throw new Error('This node is not an editable Graphic Shape.');
  const frame = String(input.frameOrdinal);
  const key = flaGraphicInstanceNodePathKey(input.nodePath);
  const shared = definition.flaGraphicSharedShapeOverrides?.[frame]?.[key];
  const geometry = input.scope === 'instance' ? layer.flaGraphicInstanceShapeOverrides?.[frame]?.[key] ?? shared : shared;
  const target = resolveFlaGraphicTimelineTarget(structure, input.frameOrdinal, input.nodePath);
  const tweens = target?.trackId ? (structure.shapeTweenTracks ?? []).filter(track => track.target.nodeTrackId === target.trackId &&
    track.target.ownerKind === target.ownerKind && (track.target.ownerSymbolDefId ?? null) === target.ownerSymbolDefId) : [];
  return { layer, geometry, tweens };
}

export function readDesktopGraphicShape(project: Project, { offset = 0, limit = 25, search, ...input }: Read) {
  const { layer, geometry, tweens } = shapeAt(project, input);
  const term = search?.toLowerCase();
  const regions = geometry?.regions.filter(region => !term || region.regionRef.toLowerCase().includes(term)) ?? [];
  return { ...input, locked: layer.locked, timeDomain: 'graphic-internal',
    geometryStatus: geometry ? 'authored' : 'source-drawing-not-prepared',
    items: regions.slice(offset, offset + limit).map(region => ({
      regionRef: region.regionRef, bounds: region.bounds, fillKind: region.fill.kind,
      ...(region.fill.kind === 'solid' ? { color: region.fill.color } : {}), opacity: region.fill.opacity,
      contourCount: region.contours.length, strokeCount: region.strokes.length,
    })),
    offset, total: regions.length, nextOffset: offset + limit < regions.length ? offset + limit : null,
    totalTweens: tweens.length,
    tweens: tweens.slice(offset, offset + limit).map(track => ({ tweenId: track.tweenId, regionRef: track.target.regionRef,
      startTimeMs: track.startTimeMs, endTimeMs: track.endTimeMs, easing: track.easing, hints: track.hints ?? [] })),
  };
}

export function applyDesktopGraphicShape(project: Project, command: Write) {
  const { shotId, layerId, animationId, frameOrdinal, nodePath, edit } = command;
  const address = { shotId, layerId, animationId, frameOrdinal, nodePath, scope: edit.scope };
  const { geometry, tweens, layer } = shapeAt(project, address);
  if (layer.locked) throw new Error('The Graphic instance is locked.');
  const target = { shotId, layerId, frameOrdinal, nodePath, mode: edit.scope };
  if ('regionRef' in edit && !geometry?.regions.some(region => region.regionRef === edit.regionRef)) {
    throw new Error('Choose a previously prepared, authored region. Source-only Shape drawings must first be opened and prepared in the editor.');
  }
  if (edit.scope === 'definition' && (edit.kind === 'fill' || edit.kind === 'opacity' || edit.kind === 'stroke-width' || edit.kind === 'vertex') &&
      edit.internalTimeMs === undefined &&
      tweens.some(track => track.target.regionRef === edit.regionRef)) {
    throw new Error('Choose the exact internal endpoint time before editing a Shape Tween region.');
  }
  if ('tweenId' in edit && !tweens.some(track => track.tweenId === edit.tweenId)) {
    throw new Error('The specified Shape Tween does not belong to this Shape.');
  }

  const service = new LayerService();
  let updated: Project;
  switch (edit.kind) {
    case 'fill': updated = service.updateFlaGraphicShapeRegionFillColor(project, { ...edit, ...target }); break;
    case 'opacity': updated = service.updateFlaGraphicShapeRegionFillOpacity(project, { ...edit, ...target }); break;
    case 'stroke-width': updated = service.updateFlaGraphicShapeRegionStrokeWidth(project, { ...edit, ...target }); break;
    case 'vertex': updated = service.moveFlaGraphicShapeRegionVertex(project, { ...edit, ...target }); break;
    case 'tween.create': updated = service.createFlaGraphicShapeTween(project, { ...edit, ...target }); break;
    case 'tween.update': updated = service.updateFlaGraphicShapeTween(project, { ...edit, shotId, layerId }); break;
    case 'tween.remove': updated = service.deleteFlaGraphicShapeTween(project, { ...edit, shotId, layerId }); break;
    case 'tween.hint.add': updated = service.addFlaGraphicShapeTweenHint(project, { ...edit, shotId, layerId }); break;
    case 'tween.hint.remove': updated = service.removeFlaGraphicShapeTweenHint(project, { ...edit, shotId, layerId }); break;
  }
  const state = readDesktopGraphicShape(updated, { ...address, kind: 'graphic-shape-state' });
  const createdTween = edit.kind === 'tween.create' ? shapeAt(updated, address).tweens.find(track =>
    track.target.regionRef === edit.regionRef && track.startTimeMs === edit.startTimeMs) : undefined;
  return { project: updated, value: { editKind: edit.kind, ...state,
    ...(createdTween ? { tweenId: createdTween.tweenId } : {}) } };
}
