import { resolveLayerCameraTransform } from '../shot-camera';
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
  shot: Pick<Shot, 'backgroundLayerId' | 'layers'>,
  evaluated: EvaluatedShot,
  camera: ObservationCameraState | null,
  layerIds?: ReadonlySet<string>,
): ObservationAnomaly[] {
  const anomalies: ObservationAnomaly[] = [];
  const sources = new Map(shot.layers.map(layer => [layer.id, layer.source.kind]));
  const visibleForeground: Array<{ id: string; x: number; y: number }> = [];

  for (const layer of evaluated.layers) {
    if (layerIds && !layerIds.has(layer.id)) continue;
    if (anomalies.length >= 24) break;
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
    if (!layer.assetId && !layer.animationFrame && sources.get(layer.id) === 'asset') {
      anomalies.push({
        code: 'missing-asset',
        severity: 'warning',
        layerIds: [layer.id],
        message: 'Visible layer has no resolved image or animation frame at this time.',
      });
    }
    if (layer.id === shot.backgroundLayerId) continue;
    const world = evaluatedLayerWorldMatrix(layer);
    const plane = resolveLayerCameraTransform(layer, camera ?? undefined, project.width, project.height);
    if (!plane) continue;
    const angle = plane.rotation * Math.PI / 180;
    const dx = (world.tx - plane.offsetX) * plane.scaleX, dy = (world.ty - plane.offsetY) * plane.scaleY;
    const x = plane.x + dx * Math.cos(angle) - dy * Math.sin(angle);
    const y = plane.y + dx * Math.sin(angle) + dy * Math.cos(angle);
    if (x < 0 || x > project.width || y < 0 || y > project.height) {
      anomalies.push({
        code: 'off-canvas',
        severity: 'info',
        layerIds: [layer.id],
        message: `Layer anchor (${Math.round(x)}, ${Math.round(y)}) lies outside the active frame bounds.`,
      });
    }
    visibleForeground.push({ id: layer.id, x, y });
  }

  for (let i = 0; i < Math.min(24, visibleForeground.length); i += 1) {
    const a = visibleForeground[i]!;
    for (let j = i + 1; j < Math.min(24, visibleForeground.length) && anomalies.length < 24; j += 1) {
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
