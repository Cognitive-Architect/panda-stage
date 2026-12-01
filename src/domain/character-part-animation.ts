import { invertAffineMatrix, multiplyAffineMatrices } from '../shared/affine-matrix';
import {
  characterActionEffectiveChannels, compareCharacterActionMixSegments, mixCharacterActionValues,
  type CharacterActionEffectiveChannel, type CharacterActionMixSegment,
} from './character-action-mix';
import { characterPartSourceBounds } from './geometry/characterPartLayout';
import {
  AnimationClipV0Schema, TargetLocalPivotSchema, sameAnimationTarget,
  type AnimationClipV0, type AnimationProperty, type CharacterPartTargetBasis, type CharacterPartTargetRef,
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

export function characterPartPivotInClip(basis: CharacterPartTargetBasis, fixedCenter: AnimationClipV0['fixedCharacterCenter']) {
  const pivot = point(basis.baseTransform, basis.pivot.x, basis.pivot.y);
  return { x: pivot.x - fixedCenter.x, y: pivot.y - fixedCenter.y };
}

function sameTarget(left: CharacterPartTargetRef, right: { kind: string; layerId: string; partId?: string }): boolean {
  return right.kind === 'character-part' && sameAnimationTarget(left, right as CharacterPartTargetRef);
}

/** Capture source geometry once, never a rendered frame's bounds or bitmap. */
export function createCharacterPartAnimationClip(project: Project, shotId: string, layerId: string): AnimationClipV0 {
  const layer = project.shots.find(shot => shot.id === shotId)?.layers.find(entry => entry.id === layerId);
  if (!layer || layer.source.kind !== 'character') throw new Error('Animation requires a Character Layer.');
  const characterId = layer.source.characterId;
  const character = project.characters.find(entry => entry.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') throw new Error('Animation requires an Adaptive Parts Character.');
  // Re-entering animation must not silently recapture Library changes.
  if (layer.animationClip) {
    if (layer.animationClip.version !== 1) throw new Error('Character Layer requires a Character Animation Clip v1.');
    return structuredClone(layer.animationClip);
  }
  return captureCharacterPartAnimationBasis(project, character, layerId);
}

export function captureCharacterPartAnimationBasis(project: Project, character: AdaptivePartsCharacter, layerId: string): AnimationClipV0 {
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
  return AnimationClipV0Schema.parse({
    version: 1,
    fixedCharacterCenter: { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 },
    targetBases, tracks: [],
  });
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

/**
 * One resolved layered overlay for a Character Layer instance. `contributions`
 * is present only when more than one action segment is active at this instant
 * (#1522); the mixer then owns every Part channel and `action` stays the
 * highest-priority segment for head anchor / pivot ownership decisions.
 */
export interface LayeredCharacterActionOverlay {
  readonly action: LayeredCharacterAction;
  readonly localTimeMs: number;
  readonly contributions?: readonly CharacterActionMixSegment[];
}

function isPivotRelevantProperty(property: AnimationProperty): boolean {
  return property === 'transform.rotationDeg' ||
    property === 'transform.scaleX' ||
    property === 'transform.scaleY';
}

/**
 * #1528 R02: which single pivot calibration a mixed Part actually rotates and
 * scales about. Only a segment that really writes a rotation/scale channel for
 * the Part can own its pivot; zero weight, a fade that reached zero, or a mask
 * that excludes the channel writes nothing and therefore changes nothing. The
 * last writer in ascending NLA order wins, so the higher priority (and, for a
 * tie, the later start / greater event id) owns the pivot deterministically and
 * the timeline array order never decides it.
 */
function resolveMixedPartPivotOffsets(
  contributions: readonly CharacterActionMixSegment[],
  channels: readonly CharacterActionEffectiveChannel[],
): NonNullable<LayeredCharacterAction['partPivotOffsets']> | undefined {
  const writersByPart = new Map<string, Set<string>>();
  for (const channel of channels) {
    if (!isPivotRelevantProperty(channel.property)) continue;
    const writers = writersByPart.get(channel.partId) ?? new Set<string>();
    for (const segment of channel.segments) writers.add(segment.eventId);
    writersByPart.set(channel.partId, writers);
  }
  const offsetsByPart = new Map<string, { x: number; y: number }>();
  for (const segment of [...contributions].sort(compareCharacterActionMixSegments)) {
    for (const entry of segment.action.partPivotOffsets ?? []) {
      if (!writersByPart.get(entry.partId)?.has(segment.eventId)) continue;
      // Later (higher-priority) writers overwrite the single Part pivot.
      offsetsByPart.set(entry.partId, entry.offset);
    }
  }
  return offsetsByPart.size
    ? [...offsetsByPart].map(([partId, offset]) => ({ partId, offset }))
    : undefined;
}

/**
 * #1528 R03: the Part whose effective head contribution really carries the
 * followers. A high-priority overlay with no head track, a zero weight, or a
 * mask that excludes the head writes nothing and must not replace the base
 * action's anchor; the last segment in ascending NLA order that really writes a
 * channel on its own `headAnchorPartId` owns the follow.
 */
function resolveMixedHeadAnchorPartId(
  contributions: readonly CharacterActionMixSegment[],
  channels: readonly CharacterActionEffectiveChannel[],
): string | undefined {
  const writtenPartsBySegment = new Map<string, Set<string>>();
  for (const channel of channels) {
    for (const segment of channel.segments) {
      const parts = writtenPartsBySegment.get(segment.eventId) ?? new Set<string>();
      parts.add(channel.partId);
      writtenPartsBySegment.set(segment.eventId, parts);
    }
  }
  let anchorPartId: string | undefined;
  for (const segment of [...contributions].sort(compareCharacterActionMixSegments)) {
    const candidate = segment.action.headAnchorPartId;
    if (candidate && writtenPartsBySegment.get(segment.eventId)?.has(candidate)) {
      anchorPartId = candidate;
    }
  }
  return anchorPartId;
}

/**
 * #1528 F02: one overlay's Part-level contribution, resolved exactly as the
 * formal display consumes it. The arm IK reads the same action values and the
 * same pivot ownership, so its current tip / solve calibration / write-back
 * basis can never disagree with the rendered Part.
 */
export interface LayeredCharacterActionPartSource {
  /** Effective action-channel values in Clip target space (overlay on the base pose). */
  readonly actionValues: readonly EvaluatedAnimationValue[];
  /** Pivot calibration a really-contributing segment owns per Part. */
  readonly pivotOffsets: NonNullable<LayeredCharacterAction['partPivotOffsets']> | undefined;
  /** The Part whose effective head contribution owns the followers. */
  readonly headAnchorPartId: string | undefined;
}

/** Resolve the mixed values and per-Part ownership one overlay really contributes. */
export function resolveLayeredCharacterActionPartSource(
  clip: AnimationClipV0,
  character: AdaptivePartsCharacter,
  baseValues: readonly EvaluatedAnimationValue[],
  layered: LayeredCharacterActionOverlay,
): LayeredCharacterActionPartSource {
  const layerId = clip.targetBases[0]?.target.layerId;
  if (!layerId) return { actionValues: [], pivotOffsets: undefined, headAnchorPartId: undefined };
  const protectedParts = characterFaceAndMouthPartIds(character);
  const contributions = layered.contributions;
  const effectiveChannels = contributions?.length
    ? characterActionEffectiveChannels({
        segments: contributions,
        character,
        protectedPartIds: protectedParts,
      })
    : [];
  const actionValues: EvaluatedAnimationValue[] = contributions?.length
    ? mixCharacterActionValues({
        layerId,
        baseValues,
        segments: contributions,
        character,
        protectedPartIds: protectedParts,
      }).values
    : layered.action.tracks
        .filter(({ partId }) => !protectedParts.has(partId))
        .map((track) => ({ target: { kind: 'character-part', layerId, partId: track.partId },
          property: track.property, value: evaluateAnimationTrackAtTime(track, layered.localTimeMs) }));
  // A mix may calibrate different Parts from different segments; only the
  // segment that really drives that Part's rotation/scale owns its pivot.
  return {
    actionValues,
    pivotOffsets: contributions?.length
      ? resolveMixedPartPivotOffsets(contributions, effectiveChannels)
      : layered.action.partPivotOffsets,
    headAnchorPartId: contributions?.length
      ? resolveMixedHeadAnchorPartId(contributions, effectiveChannels)
      : layered.action.headAnchorPartId,
  };
}

/** Overlay owned properties on the instance pose, then carry the head with the authored anchor. */
export function resolveLayeredCharacterPartTransforms(
  clip: AnimationClipV0,
  character: AdaptivePartsCharacter,
  baseValues: readonly EvaluatedAnimationValue[],
  layered: LayeredCharacterActionOverlay,
): ReadonlyMap<string, CharacterPartTransform> {
  const layerId = clip.targetBases[0]?.target.layerId;
  if (!layerId) return new Map();
  const protectedParts = characterFaceAndMouthPartIds(character);
  const { actionValues, pivotOffsets, headAnchorPartId } = resolveLayeredCharacterActionPartSource(
    clip, character, baseValues, layered,
  );
  const values = [...baseValues, ...actionValues];
  const pivotOwner = { partPivotOffsets: pivotOffsets };
  function calibratedBasis(basis: CharacterPartTargetBasis): CharacterPartTargetBasis {
    return resolveCharacterActionPartBasis(basis, pivotOwner, protectedParts);
  }
  const anchor = clip.targetBases.find(({ target }) => target.partId === headAnchorPartId);
  let headDelta: CharacterPartTransform | undefined;
  if (anchor && !protectedParts.has(anchor.target.partId)) {
    const before = composeAnimatedCharacterPartTransform(anchor, clip.fixedCharacterCenter, baseValues);
    const inverse = invertAffineMatrix(before);
    if (inverse) {
      const after = composeAnimatedCharacterPartTransform(calibratedBasis(anchor), clip.fixedCharacterCenter, values);
      headDelta = multiplyAffineMatrices(after, inverse);
    }
  }
  const followers = new Set([...protectedParts, ...(character.headMotionBinding?.partIds ?? [])]);
  return new Map(clip.targetBases.map((basis) => {
    const id = basis.target.partId;
    const transform = composeAnimatedCharacterPartTransform(calibratedBasis(basis), clip.fixedCharacterCenter, values);
    return [id, headDelta && id !== anchor?.target.partId && followers.has(id)
      ? multiplyAffineMatrices(headDelta, transform) : transform];
  }));
}

/** Resolve only the frozen instance identity, never current Library Part membership. */
export function resolveCharacterPartAnimationBasis(clip: AnimationClipV0, target: CharacterPartTargetRef): CharacterPartTargetBasis {
  const basis = clip.targetBases.find(entry => sameTarget(entry.target, target));
  if (!basis) throw new Error(`Unknown animation target ${target.layerId}/${target.partId}.`);
  return basis;
}

/** Explicit calibration is permitted only while this target has no non-neutral keys. */
export function recalibrateCharacterPartAnimationPivot(
  clip: AnimationClipV0, target: CharacterPartTargetRef, pivot: TargetLocalPivot,
): AnimationClipV0 {
  resolveCharacterPartAnimationBasis(clip, target);
  const authored = clip.tracks.some(track =>
    track.target.kind === 'character-part' && sameTarget(track.target, target) && track.keys.some(key =>
    key.value !== (track.property === 'transform.scaleX' || track.property === 'transform.scaleY' ? 1 : 0),
  ));
  if (authored) throw new Error('Animation pivot is fixed after non-neutral animation is authored; clear the target animation before recalibrating.');
  const safePivot = TargetLocalPivotSchema.parse(pivot);
  return { ...clip, targetBases: clip.targetBases.map(basis => sameTarget(basis.target, target) ? { ...basis, pivot: safePivot } : basis) };
}

/**
 * D(pivot in center-local space) * translate(-fixedCenter) * baseTransform.
 * Source-specific crop/frame mapping stays downstream of this common affine.
 * Matrix direction and outgoing absolute-time values follow #979, now with two scales.
 */
export function composeAnimatedCharacterPartTransform(
  basis: CharacterPartTargetBasis,
  fixedCenter: AnimationClipV0['fixedCharacterCenter'],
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
