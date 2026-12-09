import {
  cameraLayerTransform,
  characterBoneAllowsPoseTranslation,
  type AdaptivePartsCharacter,
  type AdaptiveShotMotion,
  type CameraView,
  type CharacterBone,
  type CharacterEndEffectorLockDiagnostic,
  type CharacterEndEffectorLockSpace,
  type CharacterEndEffectorResidual,
  type EvaluatedCharacterBonePose,
  type EvaluatedLayer,
} from '../../../domain';
import {
  invertAffineMatrix,
  multiplyAffineMatrices,
  type AffineMatrix2D,
} from '../../../shared/affine-matrix';

/**
 * Direct Bone posing Canvas model (#1490).
 *
 * The overlay never re-evaluates FK: it projects the `EvaluatedLayer
 * .characterBonePose` word matrices the formal evaluator already produced.
 * Character space -> Layer-local is `T(-fixedCharacterCenter)` for an authored
 * Character Clip v1, then the Layer root transform, the optional parent space,
 * and the optional Camera projection are composed in that order. The inverse
 * chain maps a stage pointer back into the Bone's parent space so mirror and
 * non-uniform Layer spaces rotate/translate correctly.
 */

export interface CharacterBoneCanvasPoint {
  readonly x: number;
  readonly y: number;
}

const IDENTITY: AffineMatrix2D = Object.freeze({ a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 });

function translation(x: number, y: number): AffineMatrix2D {
  return { a: 1, b: 0, c: 0, d: 1, tx: x, ty: y };
}

function rotationScale(rotationDeg: number, scaleX: number, scaleY: number): AffineMatrix2D {
  const radians = (rotationDeg * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return {
    a: cos * scaleX,
    b: sin * scaleX,
    c: -sin * scaleY,
    d: cos * scaleY,
    tx: 0,
    ty: 0,
  };
}

export function applyCharacterBoneCanvasMatrix(
  matrix: AffineMatrix2D,
  point: CharacterBoneCanvasPoint,
): CharacterBoneCanvasPoint {
  return {
    x: matrix.a * point.x + matrix.c * point.y + matrix.tx,
    y: matrix.b * point.x + matrix.d * point.y + matrix.ty,
  };
}

export type CharacterBoneCanvasLayerSpace = Pick<
  EvaluatedLayer,
  | 'x'
  | 'y'
  | 'scaleX'
  | 'scaleY'
  | 'rotationDeg'
  | 'flipX'
  | 'parentSpace'
  | 'effectiveDepth'
  | 'effectiveCameraSpace'
>;

export interface CharacterBoneCanvasProjectionInput {
  readonly evaluated: CharacterBoneCanvasLayerSpace;
  /** The authored Clip v1 whose center-local space owns the Part transforms. */
  readonly clip: Pick<AdaptiveShotMotion['adaptiveBasis'], 'fixedCharacterCenter'> | undefined;
  readonly camera?: CameraView;
  readonly projectWidth: number;
  readonly projectHeight: number;
}

export interface CharacterBoneCanvasProjection {
  /** Character space -> stage/project coordinates. */
  readonly characterToStage: AffineMatrix2D;
  readonly layerToStage: AffineMatrix2D;
  apply(point: CharacterBoneCanvasPoint): CharacterBoneCanvasPoint;
}

/** `T(-center)` for an authored Clip; identity keeps legacy Character space. */
export function characterBoneCharacterToLayerLocalMatrix(
  clip: Pick<AdaptiveShotMotion['adaptiveBasis'], 'fixedCharacterCenter'> | undefined,
): AffineMatrix2D {
  return clip
    ? translation(-clip.fixedCharacterCenter.x, -clip.fixedCharacterCenter.y)
    : IDENTITY;
}

/** The Konva root Group transform of one Layer (translate * rotate * scale). */
export function characterBoneLayerToStageMatrix(
  evaluated: Pick<EvaluatedLayer, 'x' | 'y' | 'scaleX' | 'scaleY' | 'rotationDeg' | 'flipX'>,
): AffineMatrix2D {
  const signedScaleX = evaluated.flipX ? -evaluated.scaleX : evaluated.scaleX;
  return multiplyAffineMatrices(
    translation(evaluated.x, evaluated.y),
    rotationScale(evaluated.rotationDeg, signedScaleX, evaluated.scaleY),
  );
}

/** Rebuilds one Camera plane `Group` into a stage matrix. */
export function characterBoneCameraToStageMatrix(
  camera: CameraView | undefined,
  projectWidth: number,
  projectHeight: number,
  depth = 0,
  space: 'world' | 'screen' = 'world',
): AffineMatrix2D | null {
  const transform = cameraLayerTransform(camera, projectWidth, projectHeight, depth, space);
  if (!transform) return null;
  return multiplyAffineMatrices(
    multiplyAffineMatrices(
      translation(transform.x, transform.y),
      rotationScale(transform.rotation, transform.scaleX, transform.scaleY),
    ),
    translation(-transform.offsetX, -transform.offsetY),
  );
}

export function resolveCharacterBoneCanvasProjection(
  input: CharacterBoneCanvasProjectionInput,
): CharacterBoneCanvasProjection | null {
  const { evaluated, projectWidth, projectHeight } = input;
  const cameraMatrix = characterBoneCameraToStageMatrix(
    input.camera,
    projectWidth,
    projectHeight,
    evaluated.effectiveDepth ?? 0,
    evaluated.effectiveCameraSpace ?? 'world',
  );
  if (!cameraMatrix) return null;
  const layerToStage = characterBoneLayerToStageMatrix(evaluated);
  const characterToStage = multiplyAffineMatrices(
    cameraMatrix,
    multiplyAffineMatrices(
      evaluated.parentSpace ?? IDENTITY,
      multiplyAffineMatrices(
        layerToStage,
        characterBoneCharacterToLayerLocalMatrix(input.clip),
      ),
    ),
  );
  if (![characterToStage.a, characterToStage.b, characterToStage.c, characterToStage.d,
    characterToStage.tx, characterToStage.ty].every(Number.isFinite)) {
    return null;
  }
  return {
    characterToStage,
    layerToStage,
    apply: (point) => applyCharacterBoneCanvasMatrix(characterToStage, point),
  };
}

function translationOnly(matrix: AffineMatrix2D): AffineMatrix2D {
  return { a: 1, b: 0, c: 0, d: 1, tx: matrix.tx, ty: matrix.ty };
}

export interface CharacterBoneParentSpace {
  /** Bone parent space -> stage coordinates. */
  readonly parentToStage: AffineMatrix2D;
  /** Bone origin (`restLocal`) inside its parent space. */
  readonly originInParent: CharacterBoneCanvasPoint;
}

/**
 * Resolves the frame a direct Bone gesture is measured in. `inheritRotation:
 * false` Bones are owned by a translation-only parent, exactly like FK
 * evaluation, so rotating them never inherits the parent's rotation.
 */
export function resolveCharacterBoneParentSpace(input: {
  readonly bone: Pick<CharacterBone, 'parentBoneId' | 'restLocal' | 'inheritRotation'>;
  readonly poses: readonly EvaluatedCharacterBonePose[];
  readonly projection: CharacterBoneCanvasProjection;
}): CharacterBoneParentSpace | null {
  const parentPose = input.bone.parentBoneId === null
    ? undefined
    : input.poses.find((pose) => pose.boneId === input.bone.parentBoneId);
  const parentWorld = parentPose?.world ?? IDENTITY;
  const poseParent = input.bone.inheritRotation === false
    ? translationOnly(parentWorld)
    : parentWorld;
  const parentToStage = multiplyAffineMatrices(
    input.projection.characterToStage,
    poseParent,
  );
  if (![parentToStage.a, parentToStage.b, parentToStage.c, parentToStage.d,
    parentToStage.tx, parentToStage.ty].every(Number.isFinite)) {
    return null;
  }
  return {
    parentToStage,
    originInParent: { x: input.bone.restLocal.x, y: input.bone.restLocal.y },
  };
}

/** Stage pointer -> Bone parent space, or `null` for a degenerate space. */
export function characterBoneStagePointInParentSpace(
  space: CharacterBoneParentSpace,
  stagePoint: CharacterBoneCanvasPoint,
): CharacterBoneCanvasPoint | null {
  const inverse = invertAffineMatrix(space.parentToStage);
  return inverse ? applyCharacterBoneCanvasMatrix(inverse, stagePoint) : null;
}

function pointerAngleDeg(
  space: CharacterBoneParentSpace,
  stagePoint: CharacterBoneCanvasPoint,
): number | null {
  const point = characterBoneStagePointInParentSpace(space, stagePoint);
  if (!point) return null;
  const dx = point.x - space.originInParent.x;
  const dy = point.y - space.originInParent.y;
  if (Math.hypot(dx, dy) < 1e-6) return null;
  return (Math.atan2(dy, dx) * 180) / Math.PI;
}

/** Pointer direction around the Bone origin, measured in its parent space. */
export function characterBonePointerAngleDeg(
  space: CharacterBoneParentSpace,
  stagePoint: CharacterBoneCanvasPoint,
): number | null {
  return pointerAngleDeg(space, stagePoint);
}

/** Normalized signed delta between two parent-space angles. */
export function characterBoneAngleDeltaDeg(fromDeg: number, toDeg: number): number {
  let delta = toDeg - fromDeg;
  while (delta > 180) delta -= 360;
  while (delta < -180) delta += 360;
  return delta;
}

/** Signed rotation delta around the Bone origin, measured in its parent space. */
export function characterBoneRotationDeltaDeg(
  space: CharacterBoneParentSpace,
  startStagePoint: CharacterBoneCanvasPoint,
  currentStagePoint: CharacterBoneCanvasPoint,
): number | null {
  const start = pointerAngleDeg(space, startStagePoint);
  const current = pointerAngleDeg(space, currentStagePoint);
  if (start === null || current === null) return null;
  return characterBoneAngleDeltaDeg(start, current);
}

/** Parent-space translation delta for a translatable Bone. */
export function characterBoneOffsetDelta(
  space: CharacterBoneParentSpace,
  startStagePoint: CharacterBoneCanvasPoint,
  currentStagePoint: CharacterBoneCanvasPoint,
): CharacterBoneCanvasPoint | null {
  const start = characterBoneStagePointInParentSpace(space, startStagePoint);
  const current = characterBoneStagePointInParentSpace(space, currentStagePoint);
  if (!start || !current) return null;
  return { x: current.x - start.x, y: current.y - start.y };
}

export interface CharacterBoneCanvasJoint {
  readonly boneId: string;
  readonly name: string;
  readonly head: CharacterBoneCanvasPoint;
  readonly tail: CharacterBoneCanvasPoint | null;
  readonly childHeads: readonly CharacterBoneCanvasPoint[];
  readonly rotationHandle: CharacterBoneCanvasPoint;
  readonly allowsTranslation: boolean;
}

/**
 * Projects the evaluated Bone tree into drawable joints. A Bone with an
 * authored `length` gets a real bone line; a Bone without `length` connects to
 * its real child joints; a leaf with neither only draws its joint.
 */
export function resolveCharacterBoneCanvasJoints(input: {
  readonly character: Pick<AdaptivePartsCharacter, 'bones'>;
  readonly poses: readonly EvaluatedCharacterBonePose[];
  readonly projection: CharacterBoneCanvasProjection;
  /** Screen distance used to synthesize a rotate handle for a bare leaf. */
  readonly rotationHandleScreenDistance?: number;
}): CharacterBoneCanvasJoint[] {
  const bones = input.character.bones ?? [];
  if (bones.length === 0 || input.poses.length === 0) return [];
  const poseById = new Map(input.poses.map((pose) => [pose.boneId, pose]));
  const childrenByBone = new Map<string, EvaluatedCharacterBonePose[]>();
  for (const pose of input.poses) {
    if (pose.parentBoneId === null) continue;
    const list = childrenByBone.get(pose.parentBoneId) ?? [];
    list.push(pose);
    childrenByBone.set(pose.parentBoneId, list);
  }
  const { a, b, c, d } = input.projection.characterToStage;
  const stageScale = Math.max(1e-6, Math.max(Math.hypot(a, b), Math.hypot(c, d)));
  const handleDistance = (input.rotationHandleScreenDistance ?? 44) / stageScale;
  const joints: CharacterBoneCanvasJoint[] = [];
  for (const bone of bones) {
    const pose = poseById.get(bone.id);
    if (!pose) continue;
    const head = input.projection.apply({ x: pose.world.tx, y: pose.world.ty });
    const tail = bone.length === undefined
      ? null
      : input.projection.apply(applyCharacterBoneCanvasMatrix(pose.world, {
          x: bone.length,
          y: 0,
        }));
    const childHeads = (childrenByBone.get(bone.id) ?? []).map((child) =>
      input.projection.apply({ x: child.world.tx, y: child.world.ty }));
    // A bare leaf still needs a distinguishable rotate handle.
    const fallbackHandle = input.projection.apply(
      applyCharacterBoneCanvasMatrix(pose.world, { x: handleDistance, y: 0 }),
    );
    const rotationHandle = tail ?? childHeads[0] ?? fallbackHandle;
    joints.push({
      boneId: bone.id,
      name: bone.name?.trim() || '',
      head,
      tail,
      childHeads,
      rotationHandle,
      allowsTranslation: characterBoneAllowsPoseTranslation(bone),
    });
  }
  return joints;
}

/** Camera-only Stage -> display matrix; identity when no Camera is active. */
export function resolveCharacterBoneCameraDisplayMatrix(input: {
  readonly camera?: CameraView;
  readonly projectWidth: number;
  readonly projectHeight: number;
  readonly depth?: number;
  readonly space?: 'world' | 'screen';
}): AffineMatrix2D {
  return characterBoneCameraToStageMatrix(
    input.camera,
    input.projectWidth,
    input.projectHeight,
    input.depth ?? 0,
    input.space ?? 'world',
  ) ?? IDENTITY;
}

export interface CharacterBoneEndEffectorCanvasMark {
  readonly lockId: string;
  readonly boneId: string;
  readonly space: CharacterEndEffectorLockSpace;
  readonly active: boolean;
  /** Target projected into Canvas display coordinates. Display-only; never written back. */
  readonly target: CharacterBoneCanvasPoint;
  /** Achieved end-effector point projected into Canvas display coordinates. */
  readonly actual: CharacterBoneCanvasPoint | null;
  /** Remaining error in the lock's own space units. */
  readonly distance: number | null;
  readonly residual?: CharacterEndEffectorResidual;
}

/**
 * Projects the formal target/actual/residual diagnostics into Canvas display
 * coordinates (#1491). A `stage` target uses the Camera display matrix only, so
 * pan/zoom moves the marker but can never rewrite the target. A `character`
 * target uses the full Character -> display matrix and therefore follows the
 * Layer instance (mirror, rotation, parent attachment and Camera).
 */
export function resolveCharacterBoneEndEffectorCanvasMarks(input: {
  readonly diagnostics: readonly CharacterEndEffectorLockDiagnostic[];
  /** Character space -> display space, including the Camera. */
  readonly characterToStage: AffineMatrix2D;
  /** Camera-only Stage -> display matrix, for fixed Stage targets. */
  readonly cameraToStage: AffineMatrix2D;
}): CharacterBoneEndEffectorCanvasMark[] {
  return input.diagnostics.map((diagnostic): CharacterBoneEndEffectorCanvasMark => {
    const toDisplay = diagnostic.space === 'stage'
      ? input.cameraToStage
      : input.characterToStage;
    return {
      lockId: diagnostic.lockId,
      boneId: diagnostic.boneId,
      space: diagnostic.space,
      active: diagnostic.active,
      target: applyCharacterBoneCanvasMatrix(toDisplay, diagnostic.target),
      actual: diagnostic.actual
        ? applyCharacterBoneCanvasMatrix(toDisplay, diagnostic.actual)
        : null,
      distance: diagnostic.distance,
      ...(diagnostic.residual ? { residual: diagnostic.residual } : {}),
    };
  });
}
