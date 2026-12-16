import { resolveEffectiveRig } from './selectors/layerCharacterAppearance';
import { invertAffineMatrix, multiplyAffineMatrices } from '../shared/affine-matrix';
import { characterPartSourceBounds } from './geometry/characterPartLayout';
import {
  hasAdaptiveBasis, TargetLocalPivotSchema, sameAnimationTarget,
  type AdaptiveShotMotion, type CharacterPartTargetBasis, type CharacterPartTargetRef,
  type TargetLocalPivot,
} from './models/animationCore';
import {
  resolveCharacterPartVisualSource, type AdaptivePartsCharacter, type CharacterAction,
  type CharacterPartTransform, type LayeredCharacterAction,
} from './models/character';
import type { Project } from './models/project';
import { evaluateAnimationTrackAtTime, type EvaluatedAnimationValue } from './evaluate-animation-core';

const IDENTITY: CharacterPartTransform = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

function point(matrix: CharacterPartTransform, x: number, y: number) {
  return { x: matrix.a * x + matrix.c * y + matrix.tx, y: matrix.b * x + matrix.d * y + matrix.ty };
}

export function characterPartPivotInClip(basis: CharacterPartTargetBasis, fixedCenter: AdaptiveShotMotion['adaptiveBasis']['fixedCharacterCenter']) {
  const pivot = point(basis.baseTransform, basis.pivot.x, basis.pivot.y);
  return { x: pivot.x - fixedCenter.x, y: pivot.y - fixedCenter.y };
}

function sameTarget(left: CharacterPartTargetRef, right: { kind: string; layerId: string; partId?: string }): boolean {
  return right.kind === 'character-part' && sameAnimationTarget(left, right as CharacterPartTargetRef);
}

/** Capture source geometry once, never a rendered frame's bounds or bitmap. */
export function createCharacterPartAnimationClip(project: Project, shotId: string, layerId: string): AdaptiveShotMotion {
  const layer = project.shots.find(shot => shot.id === shotId)?.layers.find(entry => entry.id === layerId);
  if (!layer || layer.source.kind !== 'character') throw new Error('Animation requires a Character Layer.');
  const characterId = layer.source.characterId;
  const character = project.characters.find(entry => entry.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') throw new Error('Animation requires an Adaptive Parts Character.');
  // Re-entering animation must not silently recapture Library changes.
  if (hasAdaptiveBasis(layer.shotMotion)) return structuredClone(layer.shotMotion);
  return { ...captureCharacterPartAnimationBasis(project, resolveEffectiveRig(character, layer), layerId), tracks: layer.shotMotion?.tracks ?? [] };
}

export function captureCharacterPartAnimationBasis(project: Project, character: AdaptivePartsCharacter, layerId: string): AdaptiveShotMotion {
  const sourcePosePoints: { x: number; y: number }[] = [];
  const targetBases = character.parts.map((part): CharacterPartTargetBasis => {
    const bounds = characterPartSourceBounds(part, project.animations, project.assets);
    if (!bounds) throw new Error(`Cannot resolve source bounds for Part ${part.partId}.`);
    const sourcePose = multiplyAffineMatrices(character.sourceRootTransform, part.sourceRestTransform ?? part.restTransform);
    for (const x of [bounds.x, bounds.x + bounds.width]) {
      for (const y of [bounds.y, bounds.y + bounds.height]) sourcePosePoints.push(point(sourcePose, x, y));
    }
    return {
      target: { kind: 'character-part', layerId, partId: part.partId },
      visualSource: structuredClone(resolveCharacterPartVisualSource(part)),
      baseTransform: multiplyAffineMatrices(character.sourceRootTransform, part.restTransform),
      pivot: { space: 'target-local', x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
      drawOrder: part.drawOrder, visible: part.visible,
      ...(part.displayName === undefined ? {} : { displayName: part.displayName }),
    };
  });
  const xs = sourcePosePoints.map(p => p.x), ys = sourcePosePoints.map(p => p.y);
  return { adaptiveBasis: { fixedCharacterCenter: { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 }, parts: targetBases }, tracks: [] };
}

export function characterFaceAndMouthPartIds(character: AdaptivePartsCharacter): Set<string> {
  const binding = character.faceBinding;
  return new Set([
    ...(binding ? [binding.targetPartId, ...binding.replacePartIds] : []),
    ...(character.mouthPoseSet?.poses.flatMap(({ target }) => target.kind === 'mouth' ? [target.partId] : []) ?? []),
  ]);
}

/** Minimal Character shape needed to resolve one `character-action` reference. */
export interface CharacterActionOwnerSource {
  readonly actions?: readonly CharacterAction[];
}

/**
 * #1449: resolves the action definition one Character Layer is allowed to
 * consume for a `character-action` reference. An instance-scoped copy is
 * private to the Layer named in `instanceScope.layerId`; any other reference
 * (legacy data, a duplicated/imported Layer) degrades to that copy's shared
 * origin action instead of silently playing the private copy. Returns
 * `undefined` when the reference cannot be resolved locally, so callers treat
 * the segment as absent.
 */
export function resolveCharacterActionForLayer(
  character: CharacterActionOwnerSource | undefined,
  actionId: string,
  layerId: string,
): CharacterAction | undefined {
  const actions = character?.actions ?? [];
  const action = actions.find((candidate) => candidate.id === actionId);
  if (!action || !('kind' in action) || !action.instanceScope) return action;
  if (action.instanceScope.layerId === layerId) return action;
  const origin = action.originActionId
    ? actions.find((candidate) => candidate.id === action.originActionId)
    : undefined;
  return origin && 'kind' in origin ? origin : undefined;
}

/**
 * #1510: the action basis one Part actually renders with. An instance-scoped
 * copy may calibrate a Part's pivot (`partPivotOffsets`); the formal display,
 * the arm IK current tip, its solve calibration and its offset write-back must
 * all use this single basis or one side silently disagrees with the other.
 * Face/mouth Parts keep their pivot untouched.
 */
export function resolveCharacterActionPartBasis(
  basis: CharacterPartTargetBasis,
  action: Pick<LayeredCharacterAction, 'partPivotOffsets'> | undefined,
  protectedPartIds: ReadonlySet<string>,
): CharacterPartTargetBasis {
  const partId = basis.target.partId;
  const offset = action?.partPivotOffsets?.find((entry) => entry.partId === partId)?.offset;
  return offset && !protectedPartIds.has(partId)
    ? { ...basis, pivot: { ...basis.pivot, x: basis.pivot.x + offset.x, y: basis.pivot.y + offset.y } }
    : basis;
}

export interface LayeredPartActionSample {
  eventId: string;
  action: LayeredCharacterAction;
  weight: number;
  localTimeMs: number;
  visibilityTimeMs?: number | undefined;
}

/** Same-priority overrides are combined before writing the channel (Expansion #1526 CORE02). */
export function mixLayeredPartActionValues(
  samples: readonly LayeredPartActionSample[],
  accept: (partId: string, property: EvaluatedAnimationValue['property']) => boolean,
  base: (partId: string, property: EvaluatedAnimationValue['property']) => number,
) {
  const channels = new Map<string, {
    partId: string; property: EvaluatedAnimationValue['property']; weight: number; weighted: number;
  }>();
  for (const sample of samples) {
    if (sample.weight <= 0) continue;
    for (const track of sample.action.tracks) {
      if (!accept(track.partId, track.property)) continue;
      const key = `${track.partId}:${track.property}`;
      const entry = channels.get(key) ?? { partId: track.partId, property: track.property, weight: 0, weighted: 0 };
      const time = track.property === 'appearance.visible' ? sample.visibilityTimeMs ?? sample.localTimeMs : sample.localTimeMs;
      entry.weight += sample.weight;
      entry.weighted += sample.weight * evaluateAnimationTrackAtTime(track, time);
      channels.set(key, entry);
    }
  }
  return [...channels.values()].map(({ partId, property, weight, weighted }) => {
    const value = weight < 1 ? base(partId, property) * (1 - weight) + weighted : weighted / weight;
    return { partId, property, value: property === 'appearance.visible' ? Number(value >= 0.5) : value };
  });
}

/** Overlay owned properties on the instance pose, then carry the head with the authored anchor. */
export function resolveLayeredCharacterPartTransforms(
  clip: AdaptiveShotMotion,
  character: AdaptivePartsCharacter,
  baseValues: readonly EvaluatedAnimationValue[],
  layered: { action: LayeredCharacterAction; localTimeMs: number; mix?: readonly LayeredPartActionSample[] },
): ReadonlyMap<string, CharacterPartTransform> {
  const layerId = clip.adaptiveBasis.parts[0]?.target.layerId;
  if (!layerId) return new Map();
  const protectedParts = characterFaceAndMouthPartIds(character);
  const actionValues: EvaluatedAnimationValue[] = layered.mix
    ? mixLayeredPartActionValues(layered.mix,
        (partId, property) => !protectedParts.has(partId) && property.startsWith('transform.'),
        (partId, property) => [...baseValues].reverse().find(value => value.target.kind === 'character-part' &&
          value.target.partId === partId && value.property === property)?.value ??
          (property === 'transform.scaleX' || property === 'transform.scaleY' ? 1 : 0),
      ).map(({ partId, property, value }) => ({ target: { kind: 'character-part', layerId, partId }, property, value }))
    : layered.action.tracks
    .filter(({ partId, property }) => !protectedParts.has(partId) && property.startsWith('transform.'))
    .map((track) => ({ target: { kind: 'character-part', layerId, partId: track.partId },
      property: track.property, value: evaluateAnimationTrackAtTime(track, layered.localTimeMs) }));
  const values = [...baseValues, ...actionValues];
  function calibratedBasis(basis: CharacterPartTargetBasis): CharacterPartTargetBasis {
    const contributor = layered.mix
      ? layered.mix.find(sample => sample.action.tracks.some(track => track.partId === basis.target.partId &&
          (track.property === 'transform.rotationDeg' || track.property.startsWith('transform.scale'))))?.action
      : layered.action;
    return resolveCharacterActionPartBasis(basis, contributor, protectedParts);
  }
  const anchorId = layered.mix
    ? layered.mix.find(sample => sample.action.headAnchorPartId &&
        sample.action.tracks.some(track => track.partId === sample.action.headAnchorPartId && track.property.startsWith('transform.')))?.action.headAnchorPartId
    : layered.action.headAnchorPartId;
  const anchor = clip.adaptiveBasis.parts.find(({ target }) => target.partId === anchorId);
  let headDelta: CharacterPartTransform | undefined;
  if (anchor && !protectedParts.has(anchor.target.partId)) {
    const before = composeAnimatedCharacterPartTransform(anchor, clip.adaptiveBasis.fixedCharacterCenter, baseValues);
    const inverse = invertAffineMatrix(before);
    if (inverse) {
      const after = composeAnimatedCharacterPartTransform(calibratedBasis(anchor), clip.adaptiveBasis.fixedCharacterCenter, values);
      headDelta = multiplyAffineMatrices(after, inverse);
    }
  }
  const followers = new Set([...protectedParts, ...(character.headMotionBinding?.partIds ?? [])]);
  return new Map(clip.adaptiveBasis.parts.map((basis) => {
    const id = basis.target.partId;
    const transform = composeAnimatedCharacterPartTransform(calibratedBasis(basis), clip.adaptiveBasis.fixedCharacterCenter, values);
    return [id, headDelta && id !== anchor?.target.partId && followers.has(id)
      ? multiplyAffineMatrices(headDelta, transform) : transform];
  }));
}

/** Resolve only the frozen instance identity, never current Library Part membership. */
export function resolveCharacterPartAnimationBasis(clip: AdaptiveShotMotion, target: CharacterPartTargetRef): CharacterPartTargetBasis {
  const basis = clip.adaptiveBasis.parts.find(entry => sameTarget(entry.target, target));
  if (!basis) throw new Error(`Unknown animation target ${target.layerId}/${target.partId}.`);
  return basis;
}

/** Explicit calibration is permitted only while this target has no non-neutral keys. */
export function recalibrateCharacterPartAnimationPivot(
  clip: AdaptiveShotMotion, target: CharacterPartTargetRef, pivot: TargetLocalPivot,
): AdaptiveShotMotion {
  resolveCharacterPartAnimationBasis(clip, target);
  const authored = clip.tracks.some(track =>
    track.target.kind === 'character-part' && sameTarget(track.target, target) && track.property.startsWith('transform.') && track.keys.some(key =>
    key.value !== (track.property === 'transform.scaleX' || track.property === 'transform.scaleY' ? 1 : 0),
  ));
  if (authored) throw new Error('Animation pivot is fixed after non-neutral animation is authored; clear the target animation before recalibrating.');
  const safePivot = TargetLocalPivotSchema.parse(pivot);
  return { ...clip, adaptiveBasis: { ...clip.adaptiveBasis, parts: clip.adaptiveBasis.parts.map(basis => sameTarget(basis.target, target) ? { ...basis, pivot: safePivot } : basis) } };
}

/**
 * D(pivot in center-local space) * translate(-fixedCenter) * baseTransform.
 * Source-specific crop/frame mapping stays downstream of this common affine.
 * Matrix direction and outgoing absolute-time values follow #979, now with two scales.
 */
export function composeAnimatedCharacterPartTransform(
  basis: CharacterPartTargetBasis,
  fixedCenter: AdaptiveShotMotion['adaptiveBasis']['fixedCharacterCenter'],
  values: readonly EvaluatedAnimationValue[],
): CharacterPartTransform {
  let offsetX = 0, offsetY = 0, rotationDeg = 0, scaleX = 1, scaleY = 1;
  for (const entry of values) {
    if (!sameAnimationTarget(entry.target, basis.target)) continue;
    switch (entry.property) {
      case 'transform.offsetX': offsetX = entry.value; break;
      case 'transform.offsetY': offsetY = entry.value; break;
      case 'transform.rotationDeg': rotationDeg = entry.value; break;
      case 'transform.scaleX': scaleX = entry.value; break;
      case 'transform.scaleY': scaleY = entry.value; break;
    }
  }
  const base = { ...basis.baseTransform, tx: basis.baseTransform.tx - fixedCenter.x, ty: basis.baseTransform.ty - fixedCenter.y };
  const pivot = characterPartPivotInClip(basis, fixedCenter);
  const radians = rotationDeg * Math.PI / 180;
  const a = Math.cos(radians) * scaleX, b = Math.sin(radians) * scaleX;
  const c = -Math.sin(radians) * scaleY, d = Math.cos(radians) * scaleY;
  const result = multiplyAffineMatrices({
    ...IDENTITY, a, b, c, d,
    tx: pivot.x + offsetX - a * pivot.x - c * pivot.y,
    ty: pivot.y + offsetY - b * pivot.x - d * pivot.y,
  }, base);
  const determinant = result.a * result.d - result.b * result.c;
  if (!Object.values(result).every(Number.isFinite) || !Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) {
    throw new Error('Animation produced a non-finite or degenerate Part transform.');
  }
  return result;
}
