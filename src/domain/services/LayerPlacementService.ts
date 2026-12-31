import { LAYER_MAX_SCALE, LAYER_MIN_SCALE } from '../constants';
import type { Project } from '../models/project';
import type { Layer } from '../models/layer';
import type { Point, Size } from '../geometry/viewportTransform';
import { assertShotEditable } from '../models/shotFinal';
import { LayerService, type CreateLayerResult } from './LayerService';
import { PositionProjectService } from './PositionProjectService';

export type LayerPlacementSource = { kind: 'character'; characterId: string; expressionId?: string } |
  { kind: 'image'; assetId: string; asBackground?: boolean; snapshotPlacement?: Extract<Layer['source'], { kind: 'asset' }>['flaSnapshotPlacement'] } |
  { kind: 'animation'; animationId: string; startTimeMs: number } | { kind: 'control' };
export interface LayerPlacementOptions {
  position?: Point;
  initialScale?: number;
  depth?: { side: 'behind' | 'in-front-of'; layerId: string };
  cameraSpace?: 'world' | 'screen';
  /** The director explicitly picked this source as an ordinary image, not automatic selection. */
  explicitImage?: boolean;
}

/** A trial box requests a fit within the layer's supported scale range. */
export function fitLayerScale(canvas: Size, box: Size) {
  return Math.max(LAYER_MIN_SCALE, Math.min(LAYER_MAX_SCALE, box.width / canvas.width, box.height / canvas.height));
}

/** Fit a new import as a whole. Keep small artwork at its natural size and respect authored scales. */
export function fitImportedLayer(project: Pick<Project, 'width' | 'height'>,
  canvas: Size, options: LayerPlacementOptions & { fit?: Size }): LayerPlacementOptions {
  if (options.initialScale !== undefined) return options;
  const scale = options.fit
    ? fitLayerScale(canvas, options.fit)
    : Math.min(1, fitLayerScale(canvas, project));
  return { ...options, initialScale: scale };
}

/** Compose creation and precise initial staging without committing any intermediate Project. */
export function placeLayerWithOptions(project: Project, shotId: string, source: LayerPlacementSource,
  options: LayerPlacementOptions, assertAssetAvailable: (id: string) => void, layers = new LayerService(), requestedLayerId?: string): CreateLayerResult {
  assertShotEditable(project, shotId);
  if (requestedLayerId && source.kind !== 'animation' && (source.kind !== 'image' || source.asBackground)) throw Error('Only normal image or animation Layers may reserve this ID.');
  const shot = project.shots.find(item => item.id === shotId);
  if (!shot) throw Error('请选择要放入的镜头。');
  const { initialScale, depth, cameraSpace } = options;
  if ((initialScale !== undefined || depth || cameraSpace !== undefined) && (source.kind === 'control' || (source.kind === 'image' && source.asBackground))) {
    throw Error('Control and Background Layers must use their native placement defaults.');
  }
  if (initialScale !== undefined && (!Number.isFinite(initialScale) || initialScale < LAYER_MIN_SCALE || initialScale > LAYER_MAX_SCALE)) {
    throw Error(`Layer base scale must be within ${LAYER_MIN_SCALE}–${LAYER_MAX_SCALE}.`);
  }
  const contentInDepthOrder = depth ? shot.layers.filter(layer => layer.id !== shot.backgroundLayerId)
    .sort((left, right) => left.zIndex - right.zIndex) : [];
  const anchorIndex = depth ? contentInDepthOrder.findIndex(layer => layer.id === depth.layerId) : -1;
  if (depth && anchorIndex === -1) throw Error('The placement depth anchor is not a content Layer in this Shot.');
  const position = options.position ?? { x: project.width / 2, y: project.height / 2 };
  const placed = (() => {
    switch (source.kind) {
      case 'control':
        if (options.position) throw Error('Control Layers are placed at the stage center.');
        return layers.createControl(project, shotId);
      case 'image':
        assertAssetAvailable(source.assetId);
        return options.explicitImage
          ? layers.createExplicitImage(project, shotId, source.assetId, position, requestedLayerId, source.snapshotPlacement)
          : layers.createFromAsset(project, shotId, { version: 2, type: 'asset-image', assetId: source.assetId, position }, requestedLayerId, source.snapshotPlacement);
      case 'animation':
        return layers.createFromAnimation(project, shotId, { animationId: source.animationId, startTimeMs: source.startTimeMs, position, requestedLayerId });
      case 'character': {
        const character = project.characters.find(item => item.id === source.characterId);
        if (!character) throw Error('Character not found in the current Project.');
        if (character.mode === 'adaptive-parts') return layers.createFromAdaptiveCharacter(project, shotId, character.id, position, source.expressionId);
        const expression = character.expressions.find(item => item.id === (source.expressionId ?? character.defaultExpressionId));
        if (!expression) throw Error('Expression not available on the selected Character.');
        if (expression.assetId) assertAssetAvailable(expression.assetId);
        return layers.createFromAsset(project, shotId, { version: 2, type: 'character-expression', characterId: character.id,
          expressionId: expression.id, ...(expression.assetId ? { assetId: expression.assetId } : {}), position });
      }
    }
  })();
  let next = source.kind === 'image' && source.asBackground ? layers.setBackground(placed.project, shotId, placed.layer.id) : placed.project;
  if (initialScale !== undefined && (initialScale !== placed.layer.scaleX || initialScale !== placed.layer.scaleY)) {
    const { x, y, rotationDeg, opacity } = placed.layer;
    next = new PositionProjectService().applyBaseBoundLayerChange(next, shotId, placed.layer.id,
      { x, y, rotationDeg, opacity, scaleX: initialScale, scaleY: initialScale });
  }
  if (cameraSpace !== undefined) next = layers.setCameraAttachment(next, shotId, placed.layer.id, cameraSpace === 'screen');
  const insertBefore = depth && contentInDepthOrder[anchorIndex + (depth.side === 'in-front-of' ? 1 : 0)];
  if (insertBefore) next = layers.reorder(next, shotId, placed.layer.id, { toLayerId: insertBefore.id });
  return { project: next, layer: next.shots.find(row => row.id === shotId)!.layers.find(row => row.id === placed.layer.id)! };
}
