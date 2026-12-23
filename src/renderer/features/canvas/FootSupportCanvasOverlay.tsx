import { useMemo } from 'react';
import {
  PROJECT_HEIGHT,
  PROJECT_WIDTH,
  type CameraView,
  type Character,
  type EvaluatedLayer,
  type Layer,
  type Shot,
} from '../../../domain';
import { characterEndEffectorLayerStageMatrix } from '../../../domain/character-end-effector-lock';
import { hasAdaptiveBasis } from '../../../domain/models/animationCore';
import { resolveEffectiveRig } from '../../../domain/selectors/layerCharacterAppearance';
import {
  formatFootSupportLabel,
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
  readonly character?: Character;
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
  character,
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
    const boneFootPoint = (side: 'left' | 'right'): FootMarkerAnchor | null => {
      if (!character || character.mode !== 'adaptive-parts' || !evaluated.characterBonePose?.length) return null;
      const slot = side === 'left' ? 'foot.L' : 'foot.R';
      const rig = resolveEffectiveRig(character, layer);
      const matches = (rig.bones ?? []).filter((bone) => bone.semanticSlot === slot);
      if (matches.length !== 1) return null;
      const pose = evaluated.characterBonePose.find((entry) => entry.boneId === matches[0]!.id);
      if (!pose) return null;
      const center = hasAdaptiveBasis(layer.shotMotion)
        ? layer.shotMotion.adaptiveBasis.fixedCharacterCenter
        : { x: 0, y: 0 };
      const stageMatrix = characterEndEffectorLayerStageMatrix(evaluated, center);
      const stagePoint = applyCharacterBoneCanvasMatrix(stageMatrix, { x: pose.world.tx, y: pose.world.ty });
      return { ...projectPoint(stagePoint, cameraToStage), side };
    };
    const currentFramePoint = (side: 'left' | 'right'): FootMarkerAnchor | null => {
      let best: { x: number; y: number } | undefined;
      for (const marker of markers) {
        const contact = marker.footContact;
        if (!contact || contact.side !== side) continue;
        const point = contact.forefoot ?? contact.heel;
        if (!point) continue;
        if (frameIndexForTimeMs(marker.timeMs, fps) === frame) {
          best = { x: point.x, y: point.y };
        }
      }
      return best ? { ...projectPoint(best, cameraToStage), side } : null;
    };
    const left = boneFootPoint('left') ?? currentFramePoint('left');
    const right = boneFootPoint('right') ?? currentFramePoint('right');
    const visibleFeet = [left, right].filter((foot): foot is FootMarkerAnchor => foot !== null);
    let badgeCenter: { readonly x: number; readonly y: number };
    if (visibleFeet.length > 0) {
      badgeCenter = {
        x: visibleFeet.reduce((sum, foot) => sum + foot.x, 0) / visibleFeet.length,
        y: Math.max(...visibleFeet.map((foot) => foot.y)) + (scale > 0 ? 18 / scale : 18),
      };
    } else {
      const center = projectPoint({ x: evaluated.x, y: evaluated.y }, cameraToStage);
      badgeCenter = { x: center.x, y: center.y + (scale > 0 ? 28 / scale : 28) };
    }
    return { feet: visibleFeet, badge: badgeCenter };
  }, [camera, character, evaluated, fps, frame, layer, markers, scale]);

  if (!status || !anchors) return null;

  const inverseScale = scale > 0 ? 1 / scale : 1;
  const label = formatFootSupportLabel(status);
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
      {anchors.feet.length > 0 ? (
        <svg aria-hidden="true" width={PROJECT_WIDTH} height={PROJECT_HEIGHT}>
          {anchors.feet.map((foot) => {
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
      ) : null}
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
