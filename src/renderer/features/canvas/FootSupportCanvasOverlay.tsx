import { useMemo } from 'react';
import {
  PROJECT_HEIGHT,
  PROJECT_WIDTH,
  type CameraView,
  type EvaluatedLayer,
  type Layer,
  type Shot,
} from '../../../domain';
import {
  footSupportStateLabel,
  summarizeFootSupportTimeline,
} from '../../../domain/services/FootContactAlignment';
import { frameIndexForTimeMs } from '../../../domain/timeline/frame-grid';
import {
  applyCharacterBoneCanvasMatrix,
  resolveCharacterBoneCameraDisplayMatrix,
} from './characterBoneCanvasOverlay';
import './character-bone-pose.css';

export interface FootSupportCanvasOverlayProps {
  readonly shot: Shot;
  readonly layer: Layer;
  readonly evaluated: EvaluatedLayer;
  readonly camera?: CameraView;
  readonly scale: number;
  readonly frame: number;
  readonly fps?: number;
}

interface FootMarkerAnchor {
  readonly x: number;
  readonly y: number;
  readonly side: 'left' | 'right';
}

function projectPoint(
  point: { readonly x: number; readonly y: number },
  cameraToStage: ReturnType<typeof resolveCharacterBoneCameraDisplayMatrix> | null,
): { readonly x: number; readonly y: number } {
  return cameraToStage ? applyCharacterBoneCanvasMatrix(cameraToStage, point) : point;
}

/**
 * Non-exporting editor overlay showing the selected character's current-frame
 * supporting foot(feet), double support, airborne / intentional airborne state.
 */
export function FootSupportCanvasOverlay({
  shot,
  layer,
  evaluated,
  camera,
  scale,
  frame,
  fps,
}: FootSupportCanvasOverlayProps): React.JSX.Element | null {
  const markers = useMemo(
    () => (shot.timelineMarkers ?? []).filter((marker) => marker.footContact?.layerId === layer.id),
    [layer.id, shot.timelineMarkers],
  );
  const status = useMemo(
    () => (markers.length > 0 ? summarizeFootSupportTimeline(shot, layer.id, fps).describeAtFrame(frame) : null),
    [fps, frame, layer.id, markers.length, shot],
  );
  const anchors = useMemo(() => {
    if (markers.length === 0) return null;
    const cameraToStage = camera
      ? resolveCharacterBoneCameraDisplayMatrix({
          camera,
          projectWidth: PROJECT_WIDTH,
          projectHeight: PROJECT_HEIGHT,
          depth: evaluated.effectiveDepth ?? 0,
          space: evaluated.effectiveCameraSpace ?? 'world',
        })
      : null;
    const latestPoint = (side: 'left' | 'right'): FootMarkerAnchor | null => {
      let best: { frame: number; x: number; y: number } | undefined;
      for (const marker of markers) {
        const contact = marker.footContact;
        if (!contact || contact.side !== side) continue;
        const point = contact.forefoot ?? contact.heel;
        if (!point) continue;
        const markerFrame = frameIndexForTimeMs(marker.timeMs, fps);
        if (markerFrame > frame) continue;
        if (!best || markerFrame >= best.frame) {
          best = { frame: markerFrame, x: point.x, y: point.y };
        }
      }
      if (!best) return null;
      const projected = projectPoint({ x: best.x, y: best.y }, cameraToStage);
      return { ...projected, side };
    };
    const fallbackCenter = projectPoint({ x: evaluated.x, y: evaluated.y }, cameraToStage);
    const offset = 28;
    const left = latestPoint('left') ?? { x: fallbackCenter.x - offset, y: fallbackCenter.y + 40, side: 'left' as const };
    const right = latestPoint('right') ?? { x: fallbackCenter.x + offset, y: fallbackCenter.y + 40, side: 'right' as const };
    const badge = {
      x: (left.x + right.x) / 2,
      y: Math.max(left.y, right.y) + (scale > 0 ? 18 / scale : 18),
    };
    return { left, right, badge };
  }, [camera, evaluated.effectiveCameraSpace, evaluated.effectiveDepth, evaluated.x, evaluated.y, fps, frame, markers, scale]);

  if (!status || !anchors) return null;

  const inverseScale = scale > 0 ? 1 / scale : 1;
  const label = status.intentionalAirborne
    ? `${footSupportStateLabel[status.support]} · 有意离地`
    : footSupportStateLabel[status.support];
  const isSideSupporting = (side: 'left' | 'right') =>
    status.support === side || status.support === 'double';

  return (
    <div
      className="canvas-foot-support-overlay"
      data-testid="canvas-foot-support-overlay"
      data-layer-id={layer.id}
      data-frame={frame}
      data-support={status.support}
      data-intentional-airborne={status.intentionalAirborne ? 'true' : 'false'}
      aria-label={`支撑脚状态：${label}`}
    >
      <svg aria-hidden="true" width={PROJECT_WIDTH} height={PROJECT_HEIGHT}>
        {[anchors.left, anchors.right].map((foot) => {
          const supporting = isSideSupporting(foot.side);
          const state = supporting
            ? 'supporting'
            : status.support === 'unknown'
              ? 'unknown'
              : status.intentionalAirborne
                ? 'intentional-airborne'
                : 'lifted';
          return (
            <g
              key={foot.side}
              data-testid={`canvas-foot-support-${foot.side}`}
              data-foot-state={state}
            >
              <circle
                className={`canvas-foot-support-ring canvas-foot-support-ring--${state}`}
                cx={foot.x}
                cy={foot.y}
                r={supporting ? 8 : 7}
                vectorEffect="non-scaling-stroke"
              />
              {supporting ? (
                <circle
                  className="canvas-foot-support-core"
                  cx={foot.x}
                  cy={foot.y}
                  r={3.5}
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
            </g>
          );
        })}
      </svg>
      <span
        className="canvas-foot-support-badge"
        data-testid="canvas-foot-support-badge"
        data-support={status.support}
        data-intentional-airborne={status.intentionalAirborne ? 'true' : 'false'}
        style={{
          left: anchors.badge.x,
          top: anchors.badge.y,
          transform: `translate(-50%, 0) scale(${inverseScale})`,
        }}
      >
        {label}
      </span>
    </div>
  );
}
