import type { EvaluatedShot } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../layer-parent-space';
import type { Project, Shot } from '../models';

export interface ObservationCameraState {
  readonly centerX: number;
  readonly centerY: number;
  readonly zoom: number;
  readonly rotationDeg?: number;
}

export type ObservationAnomalyCode =
  | 'off-canvas'
  | 'invisible-layer'
  | 'missing-asset'
  | 'parent-fallback'
  | 'layer-overlap';

export interface ObservationAnomaly {
  readonly code: ObservationAnomalyCode;
  readonly severity: 'warning' | 'info';
  readonly layerIds: readonly string[];
  readonly message: string;
}

const OVERLAP_DISTANCE_PX = 24;

/**
 * Deterministic, factual observation hints computed purely from the formal
 * evaluated Shot state. Never replaces artistic judgment or blocks rendering.
 */
export function detectFrameObservationAnomalies(
  project: Pick<Project, 'width' | 'height'>,
  shot: Pick<Shot, 'backgroundLayerId'>,
  evaluated: EvaluatedShot,
  camera: ObservationCameraState | null,
  layerIds?: ReadonlySet<string>,
): ObservationAnomaly[] {
  const anomalies: ObservationAnomaly[] = [];
  const viewWidth = project.width / (camera?.zoom && camera.zoom > 0 ? camera.zoom : 1);
  const viewHeight = project.height / (camera?.zoom && camera.zoom > 0 ? camera.zoom : 1);
  const viewCenterX = camera?.centerX ?? project.width / 2;
  const viewCenterY = camera?.centerY ?? project.height / 2;
  const minX = viewCenterX - viewWidth / 2;
  const maxX = viewCenterX + viewWidth / 2;
  const minY = viewCenterY - viewHeight / 2;
  const maxY = viewCenterY + viewHeight / 2;

  const visibleForeground: Array<{ id: string; x: number; y: number }> = [];

  for (const layer of evaluated.layers) {
    if (layerIds && !layerIds.has(layer.id)) continue;
    if (layer.control) continue;
    if (layer.parentSpaceUnavailable || layer.parentAttachmentFallback) {
      anomalies.push({
        code: 'parent-fallback',
        severity: 'warning',
        layerIds: [layer.id],
        message: 'Layer parent space or attachment fell back during evaluation.',
      });
    }
    if (!layer.visible || layer.opacity <= 0.01) {
      anomalies.push({
        code: 'invisible-layer',
        severity: 'info',
        layerIds: [layer.id],
        message: !layer.visible
          ? 'Layer is hidden at this time.'
          : 'Layer opacity is effectively zero at this time.',
      });
      continue;
    }
    if (!layer.assetId && !layer.animationFrame) {
      anomalies.push({
        code: 'missing-asset',
        severity: 'warning',
        layerIds: [layer.id],
        message: 'Visible layer has no resolved image or animation frame at this time.',
      });
    }
    if (layer.id === shot.backgroundLayerId) continue;
    const world = evaluatedLayerWorldMatrix(layer);
    const inScreenSpace = layer.effectiveCameraSpace === 'screen';
    const loX = inScreenSpace ? 0 : minX;
    const hiX = inScreenSpace ? project.width : maxX;
    const loY = inScreenSpace ? 0 : minY;
    const hiY = inScreenSpace ? project.height : maxY;
    if (world.tx < loX || world.tx > hiX || world.ty < loY || world.ty > hiY) {
      anomalies.push({
        code: 'off-canvas',
        severity: 'info',
        layerIds: [layer.id],
        message: `Layer anchor (${Math.round(world.tx)}, ${Math.round(world.ty)}) lies outside the active frame bounds.`,
      });
    }
    visibleForeground.push({ id: layer.id, x: world.tx, y: world.ty });
  }

  for (let i = 0; i < visibleForeground.length; i += 1) {
    const a = visibleForeground[i]!;
    for (let j = i + 1; j < visibleForeground.length; j += 1) {
      const b = visibleForeground[j]!;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (dist <= OVERLAP_DISTANCE_PX) {
        anomalies.push({
          code: 'layer-overlap',
          severity: 'info',
          layerIds: [a.id, b.id],
          message: `Foreground layer anchors are within ${Math.round(dist)}px and may overlap.`,
        });
      }
    }
  }

  return anomalies;
}
