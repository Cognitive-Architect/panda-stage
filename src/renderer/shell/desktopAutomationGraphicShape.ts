import { evaluateFlaShapeTweenTrack, listFlaShapeTweenHintAnchors, resolveFlaShapeTweenTrajectoryGuide } from '../../domain/models/flaShapeTween';
import { commandsToSvgPathD, decomposeSvgToEditableShapeRegions, resolveInstanceDrawings } from '../../domain/fla-shape-vector';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { LayerService, type Project } from '../../domain';
import { flaGraphicInstanceNodePathKey } from '../../domain/models/flaGraphicInstanceOverrides';
import { isFlaGraphicEditableSubtreeShapeNode, resolveFlaGraphicStructureFrame } from '../../domain/models/flaGraphicStructure';
import { resolveFlaGraphicTimelineTarget } from '../../domain/models/flaGraphicTimeline';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { resolveDesktopGraphicNode } from './desktopAutomationGraphicNodeAuthoring';

type Command = DesktopAutomationRendererRequest['command'];
type Write = Extract<Command, { name: 'graphic.shape.edit' }>;
type Read = Extract<Extract<Command, { name: 'query' }>['target'], { kind: 'graphic-shape-state' }>;

function shapeAt(project: Project, input: Pick<Read, 'shotId' | 'layerId' | 'animationId' | 'frameOrdinal' | 'nodePath' | 'scope'>) {
  const { layer, definition, node, structure } = resolveDesktopGraphicNode(project, input);
  if (!isFlaGraphicEditableSubtreeShapeNode(node)) throw new Error('This node is not an editable Graphic Shape.');
  const frame = String(resolveFlaGraphicStructureFrame(structure, input.frameOrdinal)?.authoredOrdinal ?? input.frameOrdinal);
  const key = flaGraphicInstanceNodePathKey(input.nodePath);
  const shared = definition.flaGraphicSharedShapeOverrides?.[frame]?.[key];
  const geometry = input.scope === 'instance' ? resolveInstanceDrawings(layer.flaGraphicInstanceShapeOverrides)?.[frame]?.[key] ?? shared : shared;
  const target = resolveFlaGraphicTimelineTarget(structure, input.frameOrdinal, input.nodePath);
  const tweens = target?.trackId ? (structure.shapeTweenTracks ?? []).filter(track => track.target.nodeTrackId === target.trackId &&
    track.target.ownerKind === target.ownerKind && (track.target.ownerSymbolDefId ?? null) === target.ownerSymbolDefId) : [];
  return { layer, geometry, tweens, node };
}

function sourceRegions(node: ReturnType<typeof shapeAt>['node'], svgText: string) {
  return decomposeSvgToEditableShapeRegions(svgText, { sourceShapeRef: node.sourceRef, baseViewBox: node.fallbackViewBox });
}

export function readDesktopGraphicShape(project: Project, { offset = 0, limit = 25, search, fromSource, tweenId, sampleTimeMs, ...input }: Read, svgText?: string) {
  const { layer, geometry, tweens, node } = shapeAt(project, input);
  const visibleTweens = tweenId ? tweens.filter(track => track.tweenId === tweenId) : tweens;
  if (tweenId && !visibleTweens.length) throw new Error('The selected Shape has no tween with that identity.');
  const source = !geometry && fromSource && svgText ? sourceRegions(node, svgText) : undefined;
  const term = search?.toLowerCase();
  const regions = (geometry?.regions ?? source?.regions)?.filter(region => !term || region.regionRef.toLowerCase().includes(term)) ?? [];
  return { ...input, locked: layer.locked, timeDomain: 'graphic-internal',
    geometryStatus: geometry ? 'authored' : source ? 'source-drawing' : 'source-drawing-not-prepared',
    items: regions.slice(offset, offset + limit).map(region => ({
      regionRef: region.regionRef, bounds: region.bounds, fillKind: region.fill.kind,
      ...(region.fill.kind === 'solid' ? { color: region.fill.color } : {}), opacity: region.fill.opacity,
      contourCount: region.contours.length, strokeCount: region.strokes.length,
    })),
    offset, total: regions.length, nextOffset: offset + limit < regions.length ? offset + limit : null,
    totalTweens: visibleTweens.length,
    tweens: visibleTweens.slice(offset, offset + limit).map(track => {
      const sample = sampleTimeMs !== undefined ? evaluateFlaShapeTweenTrack(track, sampleTimeMs) : undefined;
      return { tweenId: track.tweenId, regionRef: track.target.regionRef, startTimeMs: track.startTimeMs, endTimeMs: track.endTimeMs,
        easing: track.easing, hints: track.hints ?? [], invalidatedHintIds: track.invalidatedHintIds ?? [],
        trajectory: track.trajectory ?? null, guide: resolveFlaShapeTweenTrajectoryGuide(track),
        endpoints: { from: { bounds: track.from.bounds, anchors: listFlaShapeTweenHintAnchors(track.from).slice(0, 96) },
          to: { bounds: track.to.bounds, anchors: listFlaShapeTweenHintAnchors(track.to).slice(0, 96) } },
        ...(sample ? { sample: sample.ok ? { progress: sample.progress, fill: sample.style?.fill,
          contours: sample.contours.slice(0, 32).map(contour => commandsToSvgPathD(contour.commands.slice(0, 512))),
          truncated: sample.contours.length > 32 || sample.contours.some(contour => contour.commands.length > 512),
        } : sample } : {}),
      };
    }),
  };
}

export function applyDesktopGraphicShape(project: Project, command: Write, svgText?: string) {
  const { shotId, layerId, animationId, frameOrdinal, nodePath, edit } = command;
  const address = { shotId, layerId, animationId, frameOrdinal, nodePath, scope: edit.scope };
  const { geometry, tweens, layer, node } = shapeAt(project, address);
  if (layer.locked) throw new Error('The Graphic instance is locked.');
  const target = { shotId, layerId, frameOrdinal, nodePath, mode: edit.scope, ...(svgText ? { svgText } : {}) };
  if ('regionRef' in edit && !(geometry?.regions ?? (svgText ? sourceRegions(node, svgText).regions : []))
      .some(region => region.regionRef === edit.regionRef)) {
    throw new Error('Choose an exact regionRef from graphic-shape-state with fromSource enabled.');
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
    case 'tween.hint.move': updated = service.updateFlaGraphicShapeTweenHint(project, { ...edit, shotId, layerId }); break;
    case 'tween.hint.remove': updated = service.removeFlaGraphicShapeTweenHint(project, { ...edit, shotId, layerId }); break;
  }
  const state = readDesktopGraphicShape(updated, { ...address, kind: 'graphic-shape-state' });
  const createdTween = edit.kind === 'tween.create' ? shapeAt(updated, address).tweens.find(track =>
    track.target.regionRef === edit.regionRef && track.startTimeMs === edit.startTimeMs) : undefined;
  return { project: updated, value: { editKind: edit.kind, ...state,
    ...(createdTween ? { tweenId: createdTween.tweenId } : {}) } };
}

type ImageReader = Pick<PandaStageBridge['assets'], 'readCanvasImage'>;

export async function runDesktopGraphicShapeSource(
  request: DesktopAutomationRendererRequest,
  target: Write | Read,
  assets: ImageReader,
  commit?: (svgText?: string) => DesktopAutomationResult,
  canCommit?: () => boolean,
): Promise<DesktopAutomationResult> {
  const fail = (code: Extract<DesktopAutomationResult, { ok: false }>['code'], message: string): DesktopAutomationResult =>
    ({ ok: false, code, message });
  const isWrite = 'edit' in target;
  const before = editorProjectStore.getSnapshot();
  const instance = editorProjectStore.getProjectInstanceId();
  if (Date.now() >= request.deadlineMs) return fail('TIMEOUT', 'The Shape request expired.');
  if (!before || instance === null) return fail(isWrite ? 'STALE_SESSION' : 'NO_PROJECT', 'Read the active Project again.');
  if (isWrite && (target.session.sessionId !== request.sessionId || target.session.projectId !== before.project.id ||
      target.session.instanceId !== instance)) return fail('STALE_SESSION', 'Read the active Project again.');
  if (isWrite && target.expectedRevision !== before.revision) return fail('REVISION_CONFLICT', 'Read the current Project revision.');
  try {
    const address = isWrite ? { ...target, scope: target.edit.scope } : target;
    const { node, geometry, layer } = shapeAt(before.project, address);
    if (isWrite && (layer.locked || !commit)) return fail('COMMAND_FAILED', 'The Graphic instance is locked or editing is unavailable.');
    let svgText: string | undefined;
    if (!geometry && (!isWrite || 'regionRef' in target.edit)) {
      if (isWrite) {
        editorProjectStore.assertProjectOperationIdle();
        if (node.fallbackAssetId) editorProjectStore.assertAssetNotDeleting(node.fallbackAssetId);
      }
      const asset = before.project.assets.find(value => value.id === node.fallbackAssetId);
      if (!asset || asset.kind !== 'image' || asset.mimeType !== 'image/svg+xml' || !asset.sha256) {
        return fail('UNAVAILABLE', 'This node has no verified Panda-generated SVG source for region editing.');
      }
      const response = await assets.readCanvasImage({ projectRoot: before.projectRoot, assetId: asset.id, sha256: asset.sha256 });
      if (Date.now() >= request.deadlineMs) return fail('TIMEOUT', 'The Shape request expired.');
      if (editorProjectStore.getProjectInstanceId() !== instance) return fail('STALE_SESSION', 'The active Project was switched.');
      if (editorProjectStore.getSnapshot() !== before) return fail('REVISION_CONFLICT', 'The Project changed while reading the Shape source.');
      if (!response.ok) return fail('COMMAND_FAILED', response.error.message);
      if (response.mimeType !== 'image/svg+xml' || response.assetId !== asset.id) {
        return fail('COMMAND_FAILED', 'The image reader did not return the selected SVG source.');
      }
      svgText = new TextDecoder('utf-8', { fatal: true }).decode(response.bytes);
    }
    if (isWrite) {
      if (!canCommit?.()) return fail('UNAVAILABLE', 'The editor is no longer available for Shape editing.');
      if (svgText && node.fallbackAssetId) editorProjectStore.assertAssetNotDeleting(node.fallbackAssetId);
      return commit!(svgText);
    }
    return { ok: true, data: { ...readDesktopGraphicShape(before.project, target, svgText), revision: before.revision } };
  } catch (error) {
    return fail('COMMAND_FAILED', error instanceof Error ? error.message : 'The Shape operation failed.');
  }
}
