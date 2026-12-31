import type { AffineMatrix2D } from '../../shared/affine-matrix';
import type { EvaluatedFlaGraphicVisual } from '../evaluate-fla-graphic';
import type { Project } from '../models/project';
import { nativeActionFaceFromVisual, type LocatedFace } from '../selectors/nativeActionFace';

export interface FaceCalibrationDelta {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly scaleMultiplier: number;
}

/**
 * Reusable persisted calibration profile for an actor across poses and save/reopen cycles.
 * Manual director adjustments are stored as relative deltas over geometry-derived auto-fit
 * so they survive re-exports and generalize across compatible poses.
 */
export interface ActorFaceCalibrationProfile {
  readonly version: 1;
  readonly sourceFingerprint?: string;
  readonly base?: FaceCalibrationDelta;
  readonly poseOverrides?: Readonly<Record<string, FaceCalibrationDelta>>;
}

export interface FittedActorFaceCalibration {
  readonly locatedFace: LocatedFace;
  readonly centerX: number;
  readonly centerY: number;
  readonly scale: number;
  readonly anchorRect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly mouthRestTransform: AffineMatrix2D;
}

// Reference expression canvas dimensions (122x108 face unit, 132x82 eye/brow box, 72x38 mouth box).
const REF_FACE_WIDTH = 122;
const REF_FACE_HEIGHT = 108;

function faceBoundsFromMatrix(
  matrix: AffineMatrix2D,
  anchor: { readonly x: number; readonly y: number },
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null {
  const corners: ReadonlyArray<[number, number]> = [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [u, v] of corners) {
    const px = matrix.a * u + matrix.c * v + matrix.tx - anchor.x;
    const py = matrix.b * u + matrix.d * v + matrix.ty - anchor.y;
    if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  const width = maxX - minX;
  const height = maxY - minY;
  if (!(width > 1 && height > 1)) return null;
  return { x: minX, y: minY, width, height };
}

function buildPlacementFromCenterScale(
  locatedFace: LocatedFace,
  centerX: number,
  centerY: number,
  scale: number,
): FittedActorFaceCalibration {
  const safeScale = Math.max(0.15, Math.min(4, scale));
  const x0 = centerX - (REF_FACE_WIDTH / 2) * safeScale;
  const y0 = centerY - (REF_FACE_HEIGHT / 2) * safeScale;
  const mouthRestTransform: AffineMatrix2D = {
    a: safeScale / 2,
    b: 0,
    c: 0,
    d: safeScale / 2,
    tx: x0 + 32 * safeScale,
    ty: y0 + 74 * safeScale,
  };
  const anchorRect = {
    x: x0 - 5 * safeScale,
    y: y0 - 5 * safeScale,
    width: 132 * safeScale,
    height: 82 * safeScale,
  };
  return {
    locatedFace,
    centerX,
    centerY,
    scale: safeScale,
    anchorRect,
    mouthRestTransform,
  };
}

/**
 * Automatically fit eye/expression anchorRect and mouth restTransform to ANY actor's
 * evaluated FLA Graphic face geometry (no hardcoded actor/pose names required).
 */
export function fitActorFaceCalibration(input: {
  readonly visual: EvaluatedFlaGraphicVisual;
  readonly assets: Project['assets'];
  readonly poseKey?: string;
  readonly nodePath?: readonly string[];
}): FittedActorFaceCalibration | undefined {
  const located = nativeActionFaceFromVisual(input.visual, input.assets, undefined, input.nodePath);
  if (!located) return undefined;
  const bounds = faceBoundsFromMatrix(located.matrix, input.visual.anchor);
  if (!bounds) return undefined;

  // Fit reference expression template conservatively inside the detected face bounds
  // (~78% of face width, clamped by ~76% of face height) so expressions never clip cheeks/chin.
  const scaleByW = (bounds.width * 0.78) / REF_FACE_WIDTH;
  const scaleByH = (bounds.height * 0.76) / REF_FACE_HEIGHT;
  const scale = Math.min(scaleByW, scaleByH);
  const centerX = bounds.x + bounds.width * 0.5;
  // Slightly lower than geometric center to leave room for hair/hat brim occluders at top.
  const centerY = bounds.y + bounds.height * 0.53;
  return buildPlacementFromCenterScale(located, centerX, centerY, scale);
}

/**
 * Apply persisted manual calibration profile (base delta + optional per-pose override)
 * on top of an auto-fitted actor face placement.
 */
export function mergeActorFaceCalibration(
  fitted: FittedActorFaceCalibration,
  profile: ActorFaceCalibrationProfile | undefined,
  poseKey?: string,
): FittedActorFaceCalibration {
  if (!profile) return fitted;
  const override = poseKey ? profile.poseOverrides?.[poseKey] : undefined;
  const delta = override ?? profile.base;
  if (!delta) return fitted;
  const nextCenterX = fitted.centerX + (Number.isFinite(delta.offsetX) ? delta.offsetX : 0);
  const nextCenterY = fitted.centerY + (Number.isFinite(delta.offsetY) ? delta.offsetY : 0);
  const mult = Number.isFinite(delta.scaleMultiplier) && delta.scaleMultiplier > 0 ? delta.scaleMultiplier : 1;
  return buildPlacementFromCenterScale(fitted.locatedFace, nextCenterX, nextCenterY, fitted.scale * mult);
}
