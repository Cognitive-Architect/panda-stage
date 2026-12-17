import { characterBoneOffsetBasis, characterBoneParentRestFrame, characterBoneWorldRestTransforms } from './character-bone-pose';
import { evaluateAnimationEase, evaluateAnimationTrackAtTime, type EvaluatedAnimationValue } from './evaluate-animation-core';
import type { AnimationProperty } from './models/animationCore';
import type { AdaptivePartsCharacter, CharacterBoneActionTrack, LayeredCharacterAction } from './models/character';
import type { CharacterActionEvent, CharacterActionBlendMode, CharacterActionChannelMask } from './models/timeline-event';

/**
 * Deterministic NLA mixer for overlapping Character action segments (adapted
 * from #1526 `character-action-mix.ts` for Project AutoRig V5).
 *
 * Supports:
 * - Both Part tracks AND Bone tracks (`action.boneTracks`)
 * - Ascending priority; equal-priority overrides are collected per channel before blending
 * - `override` and `additive` blend modes with effective weight (including fade-in/fade-out)
 * - Body-part / Bone subtree masks (`mask.boneIds` expands to descendants)
 * - Leaves untouched channels strictly intact (never zeroes out unmasked bones)
 */

export interface CharacterActionMixSegment {
  readonly eventId: string;
  readonly eventStartMs: number;
  readonly priority: number;
  readonly weight: number;
  readonly blendMode: CharacterActionBlendMode;
  readonly mask?: CharacterActionChannelMask;
  readonly action: LayeredCharacterAction;
  readonly localTimeMs: number;
  readonly visibilityTimeMs?: number;
  readonly amplitudeScale?: number;
  readonly directionSign?: 1 | -1;
  readonly referenceTimeMs?: number;
}

export interface CharacterActionChannelContribution {
  readonly eventId: string;
  readonly actionId: string;
  readonly blendMode: CharacterActionBlendMode;
  readonly weight: number;
}
export interface CharacterActionChannelMix {
  readonly target: EvaluatedAnimationValue['target'];
  readonly property: AnimationProperty;
  readonly contributors: readonly CharacterActionChannelContribution[];
}

export interface CharacterActionMixResult {
  readonly values: EvaluatedAnimationValue[];
  readonly touchedPartIds: string[];
  readonly touchedBoneIds: string[];
  readonly channelMix: CharacterActionChannelMix[];
}

function neutralValue(property: AnimationProperty): number {
  return property === 'transform.scaleX' || property === 'transform.scaleY' ||
    property === 'appearance.opacity' || property === 'appearance.visible' ? 1 : 0;
}

export function compareCharacterActionMixSegments(
  left: CharacterActionMixSegment,
  right: CharacterActionMixSegment,
): number {
  return (
    left.priority - right.priority ||
    left.eventStartMs - right.eventStartMs ||
    left.eventId.localeCompare(right.eventId)
  );
}

/** Compute effective NLA weight at `shotTimeMs`, incorporating optional fade-in / fade-out transitions. */
export function resolveActionEventEffectiveWeight(
  event: Pick<CharacterActionEvent, 'startMs' | 'endMs' | 'weight' | 'fadeInMs' | 'fadeOutMs' | 'fadeInCurve' | 'fadeOutCurve'>,
  shotTimeMs: number,
): number {
  const baseWeight = event.weight ?? 1;
  if (baseWeight <= 0) return 0;
  let factor = 1;
  if (event.fadeInMs && event.fadeInMs > 0) {
    const elapsed = shotTimeMs - event.startMs;
    if (elapsed < event.fadeInMs) {
      factor = Math.min(factor, evaluateAnimationEase(Math.max(0, elapsed / event.fadeInMs), event.fadeInCurve?.interpolation ?? 'linear', event.fadeInCurve?.curve));
    }
  }
  if (event.fadeOutMs && event.fadeOutMs > 0) {
    const remaining = event.endMs - shotTimeMs;
    if (remaining < event.fadeOutMs) {
      factor = Math.min(factor, evaluateAnimationEase(Math.max(0, remaining / event.fadeOutMs), event.fadeOutCurve?.interpolation ?? 'linear', event.fadeOutCurve?.curve));
    }
  }
  return Math.max(0, Math.min(1, baseWeight * factor));
}

export function characterActionMaskBoneIds(
  mask: CharacterActionChannelMask | undefined,
  character: AdaptivePartsCharacter,
): ReadonlySet<string> | null {
  if (mask?.boneIds === undefined) return mask?.partIds !== undefined ? new Set() : null;
  const bones = character.bones ?? [];
  const known = new Set(bones.map((bone) => bone.id));
  const descendants = new Map<string, string[]>();
  for (const bone of bones) {
    if (!bone.parentBoneId) continue;
    const children = descendants.get(bone.parentBoneId) ?? [];
    children.push(bone.id);
    descendants.set(bone.parentBoneId, children);
  }
  const selected = new Set<string>();
  for (const boneId of mask.boneIds) {
    if (!known.has(boneId)) continue;
    if (mask.includeBoneDescendants === false) { selected.add(boneId); continue; }
    const pending = [boneId];
    while (pending.length) {
      const current = pending.pop()!;
      if (selected.has(current)) continue;
      selected.add(current);
      pending.push(...(descendants.get(current) ?? []));
    }
  }
  return selected;
}

export function characterActionMaskPartIds(
  mask: CharacterActionChannelMask | undefined,
  character: AdaptivePartsCharacter,
): ReadonlySet<string> | null {
  if (mask?.partIds === undefined && mask?.boneIds === undefined) return null;
  const partIds = new Set<string>(mask.partIds ?? []);
  if (mask.boneIds?.length && (mask.partIds === undefined || mask.includeBoneDescendants !== false)) {
    const boneIds = characterActionMaskBoneIds(mask, character);
    if (boneIds) {
      for (const bone of character.bones ?? []) {
        if (bone.partId && boneIds.has(bone.id)) partIds.add(bone.partId);
      }
    }
  }
  return partIds;
}

function applyAmplitudeAndSign(
  value: number,
  property: AnimationProperty,
  amplitudeScale: number,
  directionSign: 1 | -1,
): number {
  const neutral = neutralValue(property);
  const delta = (value - neutral) * amplitudeScale;
  const signed =
    directionSign === -1 && (property === 'transform.offsetX' || property === 'transform.rotationDeg')
      ? -delta
      : delta;
  return neutral + signed;
}

type BoneOffsetBasis = NonNullable<CharacterBoneActionTrack['offsetBasis']>;
type Point = { x: number; y: number };
type OffsetWriter = {
  axis: Point; basis?: BoneOffsetBasis; sourceAxis: 'x' | 'y';
  weight: number; value: number; reference: number; additive: boolean;
  contributor?: CharacterActionChannelContribution;
};
type OffsetContribution = { source: CharacterActionChannelContribution; vector: Point };
const OFFSET_PROPERTIES = ['transform.offsetX', 'transform.offsetY'] as const;
const NATIVE_BONE_OFFSET_BASIS: BoneOffsetBasis = { x: { x: 1, y: 0 }, y: { x: 0, y: 1 } };

function projectOffset(basis: BoneOffsetBasis, point: Point): Point {
  return {
    x: basis.x.x * point.x + basis.y.x * point.y,
    y: basis.x.y * point.x + basis.y.y * point.y,
  };
}

function skewed(basis: BoneOffsetBasis): boolean {
  const dot = basis.x.x * basis.y.x + basis.x.y * basis.y.y;
  return Math.abs(dot) > 1e-9 * Math.hypot(basis.x.x, basis.x.y) * Math.hypot(basis.y.x, basis.y.y);
}

function mixOrthogonalOffsets(base: Point, writers: readonly OffsetWriter[], previous: readonly OffsetContribution[]) {
  let xx = 0, xy = 0, yy = 0, rhsX = 0, rhsY = 0, addX = 0, addY = 0;
  for (const writer of writers) {
    const { x, y } = writer.axis;
    if (writer.additive) {
      const delta = (writer.value - writer.reference) * writer.weight;
      addX += x * delta; addY += y * delta;
    } else {
      xx += writer.weight * x * x;
      xy += writer.weight * x * y;
      yy += writer.weight * y * y;
      rhsX += writer.weight * x * writer.value;
      rhsY += writer.weight * y * writer.value;
    }
  }
  // The symmetric coverage matrix measures override weight in each direction.
  // Diagonalize it so each independent direction uses the same max(1, weight)
  // normalization as a scalar channel, even for mixed authored parent frames.
  const angle = xy === 0 ? 0 : Math.atan2(2 * xy, xx - yy) / 2;
  const c = Math.cos(angle), s = Math.sin(angle);
  const first = Math.max(0, xx * c * c + 2 * xy * c * s + yy * s * s);
  const second = Math.max(0, xx * s * s - 2 * xy * c * s + yy * c * c);
  const along = (p: Point, u: number, v: number): Point => {
    const a = (c * p.x + s * p.y) * u, b = (-s * p.x + c * p.y) * v;
    return { x: c * a - s * b, y: s * a + c * b };
  };
  const normalX = 1 / Math.max(1, first), normalY = 1 / Math.max(1, second);
  const keepX = 1 - Math.min(1, first), keepY = 1 - Math.min(1, second);
  const kept = along(base, keepX, keepY);
  const blended = along({ x: rhsX, y: rhsY }, normalX, normalY);
  // Keep vectors (rather than a destination-axis maximum) across priorities.
  // A higher-priority Y writer cannot erase the orthogonal X contributor.
  const contributions: OffsetContribution[] = previous.map(({ source, vector }) =>
    ({ source, vector: along(vector, keepX, keepY) }));
  for (const writer of writers) if (writer.contributor) {
    const vector = { x: writer.axis.x * writer.weight, y: writer.axis.y * writer.weight };
    contributions.push({ source: writer.contributor, vector: writer.additive ? vector : along(vector, normalX, normalY) });
  }
  return { x: kept.x + blended.x + addX, y: kept.y + blended.y + addY,
    contributions: contributions.filter(({ vector }) => Math.hypot(vector.x, vector.y) > 1e-9) };
}

type ChannelWriter = {
  target: EvaluatedAnimationValue['target']; property: AnimationProperty;
  totalWeight: number; weighted: number; additive: number; scaleFactor: number;
  contributors?: CharacterActionChannelContribution[];
};

function blendChannel(base: number, writer: ChannelWriter): number {
  const { totalWeight, weighted, additive, scaleFactor } = writer;
  const blended = totalWeight > 1 ? weighted / totalWeight : base * (1 - totalWeight) + weighted;
  return blended * scaleFactor + additive;
}

function unitAxis(axis: Point): Point {
  const length = Math.hypot(axis.x, axis.y);
  return { x: axis.x / length, y: axis.y / length };
}

function inOffsetBasis({ x, y }: BoneOffsetBasis, p: Point): Point {
  const determinant = x.x * y.y - x.y * y.x;
  return {
    x: (y.y * p.x - y.x * p.y) / determinant,
    y: (x.x * p.y - x.y * p.x) / determinant,
  };
}

function mixBoneOffsets(base: Point, writers: readonly OffsetWriter[], previous: readonly OffsetContribution[]) {
  // Basis length scales displacement, never the segment's blend weight.
  const normalized = writers.map(writer => {
    const length = Math.hypot(writer.axis.x, writer.axis.y);
    return { ...writer, axis: unitAxis(writer.axis),
      value: writer.value * length, reference: writer.reference * length };
  });
  if (!normalized.some(writer => !writer.additive && writer.basis && skewed(writer.basis))) {
    return mixOrthogonalOffsets(base, normalized, previous);
  }
  // Rig rest spaces are rotational, but older files can contain an oblique
  // basis. Keep their affine behavior: measure each axis using the inverse
  // basis, mix in that basis, then project back. Parallel overrides share
  // a channel even when one of them was authored in the native frame.
  const additive = normalized.filter(writer => writer.additive);
  const overrides = normalized.filter(writer => !writer.additive).map(writer => {
    const basis = writer.basis ? { x: unitAxis(writer.basis.x), y: unitAxis(writer.basis.y) } : NATIVE_BONE_OFFSET_BASIS;
    return { ...writer, basis, key: writer.basis ? JSON.stringify(basis) : '' };
  });
  const oblique = overrides.filter(writer => skewed(writer.basis)).sort((a, b) => a.key.localeCompare(b.key));
  const groups = new Map<string, { basis: BoneOffsetBasis; writers: typeof overrides }>();
  for (const writer of overrides) {
    const { x, y } = writer.axis;
    const frame = oblique.find(({ axis }) => Math.abs(x * axis.y - y * axis.x) <= 1e-9) ?? writer;
    const group = groups.get(frame.key) ?? { basis: frame.basis, writers: [] };
    group.writers.push({ ...writer, axis: NATIVE_BONE_OFFSET_BASIS[frame.sourceAxis] });
    groups.set(frame.key, group);
  }
  let point = base, contributions = previous;
  for (const [, { basis, writers: group }] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    // Parallel channels can have different origins. Compare their displacements
    // from the same pose, including any preceding group at this priority.
    const local = inOffsetBasis(basis, point);
    const converted = group.map(writer => {
      const axis = writer.axis.x ? 'x' : 'y';
      const direction = writer.basis[writer.sourceAxis];
      const sign = direction.x * basis[axis].x + direction.y * basis[axis].y < 0 ? -1 : 1;
      const delta = writer.value - inOffsetBasis(writer.basis, point)[writer.sourceAxis];
      return { ...writer, value: local[axis] + sign * delta };
    });
    const mixed = mixOrthogonalOffsets(local, converted, contributions.map(contribution => ({
      source: contribution.source, vector: inOffsetBasis(basis, contribution.vector),
    })));
    point = projectOffset(basis, mixed);
    contributions = mixed.contributions.map(contribution => ({
      source: contribution.source, vector: projectOffset(basis, contribution.vector),
    }));
  }
  // Relative offsets are vectors in rig space. Add them after every override.
  return mixOrthogonalOffsets(point, additive, contributions);
}

/**
 * Evaluates and mixes one or more active layered Character action segments
 * (supporting simultaneous upper-body + lower-body masked bone actions!).
 */
export function mixCharacterActionSegments(input: {
  readonly layerId: string;
  readonly character: AdaptivePartsCharacter;
  readonly segments: readonly CharacterActionMixSegment[];
  readonly baseValues?: readonly EvaluatedAnimationValue[];
  readonly observe?: boolean;
}): CharacterActionMixResult {
  const ordered = [...input.segments].sort(compareCharacterActionMixSegments);
  const channels = new Map<string, { target: EvaluatedAnimationValue['target']; property: AnimationProperty; value: number }>();

  // Seed with underlying layer Clip values where available so partial weights blend smoothly against base pose
  const baseLookup = new Map<string, number>();
  for (const entry of input.baseValues ?? []) {
    const key = entry.target.kind === 'character-bone'
      ? `bone:${entry.target.boneId}:${entry.property}`
      : entry.target.kind === 'character-part'
        ? `part:${entry.target.partId}:${entry.property}`
        : '';
    if (key) baseLookup.set(key, entry.value);
  }

  const channelMix = new Map<string, CharacterActionChannelMix>();
  const touchedPartIds = new Set<string>();
  const touchedBoneIds = new Set<string>();

  // Once any translation for a bone has an authored basis, native and
  // projected channels for that bone must enter the same override pool.
  const directionalBones = new Set<string>();
  const mirroredBones = new Set<string>();
  for (const segment of ordered) for (const track of segment.action.boneTracks ?? []) {
    const isOffset = track.property === 'transform.offsetX' || track.property === 'transform.offsetY';
    if (track.offsetBasis || (isOffset && segment.directionSign === -1)) directionalBones.add(track.boneId);
    if (isOffset && segment.directionSign === -1) mirroredBones.add(track.boneId);
  }
  const mirrors = new Map<string, BoneOffsetBasis>();
  if (mirroredBones.size) {
    const rests = characterBoneWorldRestTransforms(input.character);
    for (const bone of input.character.bones ?? []) {
      if (!mirroredBones.has(bone.id)) continue;
      const parent = characterBoneParentRestFrame(rests, bone);
      mirrors.set(bone.id, characterBoneOffsetBasis(parent, parent, true));
    }
  }
  const offsetContributions = new Map<string, readonly OffsetContribution[]>();
  const priorities = new Map<number, CharacterActionMixSegment[]>();
  for (const segment of ordered) {
    const level = priorities.get(segment.priority) ?? [];
    level.push(segment);
    priorities.set(segment.priority, level);
  }
  for (const segments of priorities.values()) {
    const writers = new Map<string, ChannelWriter>();
    const directional = new Map<string, OffsetWriter[]>();
    for (const segment of segments) {
      const weight = Math.max(0, Math.min(1, segment.weight));
      if (weight <= 0) continue;
      const amp = segment.amplitudeScale ?? 1;
      const sign = segment.directionSign ?? 1;
      const maskedParts = characterActionMaskPartIds(segment.mask, input.character);
      const maskedBones = characterActionMaskBoneIds(segment.mask, input.character);
      const write = (key: string, target: EvaluatedAnimationValue['target'], property: AnimationProperty,
        sampled: number, reference: number, basis?: BoneOffsetBasis) => {
        if (segment.mask?.properties !== undefined && !segment.mask.properties.includes(property)) return;
        const contributor = input.observe
          ? { eventId: segment.eventId, actionId: segment.action.id, blendMode: segment.blendMode, weight } : undefined;
        if (target.kind === 'character-bone' && directionalBones.has(target.boneId) &&
          (property === 'transform.offsetX' || property === 'transform.offsetY')) {
          const sourceAxis = property === 'transform.offsetX' ? 'x' : 'y';
          const authored = basis ?? NATIVE_BONE_OFFSET_BASIS;
          const mirror = sign === -1 ? mirrors.get(target.boneId) : undefined;
          // Reflect across the character's vertical axis, never an arbitrary
          // source/target parent's local X. Use the reflected direction once.
          const projectedBasis = mirror
            ? { x: projectOffset(mirror, authored.x), y: projectOffset(mirror, authored.y) } : basis;
          const list = directional.get(target.boneId) ?? [];
          list.push({ axis: (projectedBasis ?? authored)[sourceAxis], basis: projectedBasis, sourceAxis, weight,
            value: sampled * amp, reference: reference * amp, additive: segment.blendMode === 'additive', contributor });
          directional.set(target.boneId, list);
          return;
        }
        const value = applyAmplitudeAndSign(sampled, property, amp, sign);
        const entry: ChannelWriter = writers.get(key) ?? { target, property, totalWeight: 0, weighted: 0, additive: 0, scaleFactor: 1 };
        if (contributor) (entry.contributors ??= []).push(contributor);
        writers.set(key, entry);
        if (segment.blendMode === 'additive') {
          const adjustedReference = applyAmplitudeAndSign(reference, property, amp, sign);
          if (property === 'transform.scaleX' || property === 'transform.scaleY') {
            // Weight a multiplicative change against identity, not against a zero scale.
            if (adjustedReference !== 0) entry.scaleFactor *= 1 + (value / adjustedReference - 1) * weight;
          } else {
            entry.additive += (value - adjustedReference) * weight;
          }
        } else {
          entry.totalWeight += weight;
          entry.weighted += value * weight;
        }
      };
      for (const track of segment.action.tracks) {
        if (maskedParts && !maskedParts.has(track.partId)) continue;
        const time = track.property === 'appearance.visible' ? segment.visibilityTimeMs ?? segment.localTimeMs : segment.localTimeMs;
        write(`part:${track.partId}:${track.property}`, { kind: 'character-part', layerId: input.layerId, partId: track.partId },
          track.property, evaluateAnimationTrackAtTime(track, time), segment.referenceTimeMs === undefined ? track.keys[0]?.value ?? neutralValue(track.property)
            : evaluateAnimationTrackAtTime(track, segment.referenceTimeMs));
      }
      for (const track of segment.action.boneTracks ?? []) {
        if (maskedBones && !maskedBones.has(track.boneId)) continue;
        write(`bone:${track.boneId}:${track.property}`, { kind: 'character-bone', layerId: input.layerId, boneId: track.boneId },
          track.property, evaluateAnimationTrackAtTime(track, segment.localTimeMs), segment.referenceTimeMs === undefined ? track.keys[0]?.value ?? neutralValue(track.property)
            : evaluateAnimationTrackAtTime(track, segment.referenceTimeMs), track.offsetBasis);
      }
    }
    for (const [key, writer] of writers) {
      const { target, property } = writer;
      const authoredVisible = target.kind === 'character-part' && property === 'appearance.visible'
        ? input.character.parts.find(part => part.partId === target.partId)?.visible : undefined;
      const base = channels.get(key)?.value ?? baseLookup.get(key) ??
        (authoredVisible === undefined ? neutralValue(property) : Number(authoredVisible));
      channels.set(key, { target, property, value: blendChannel(base, writer) });
      if (writer.contributors) {
        const retained = (channelMix.get(key)?.contributors ?? []).map(segment => ({
          ...segment, weight: segment.weight * Math.max(0, 1 - writer.totalWeight),
        })).filter(segment => segment.weight > 0);
        channelMix.set(key, { target, property, contributors: [
          ...retained,
          ...writer.contributors.map(segment => segment.blendMode === 'override' && writer.totalWeight > 1
            ? { ...segment, weight: segment.weight / writer.totalWeight } : segment),
        ] });
      }
      if (target.kind === 'character-part') touchedPartIds.add(target.partId);
      if (target.kind === 'character-bone') touchedBoneIds.add(target.boneId);
    }
    for (const [boneId, writers] of directional) {
      const [xKey, yKey] = OFFSET_PROPERTIES.map(property => `bone:${boneId}:${property}`) as [string, string];
      const target = { kind: 'character-bone', layerId: input.layerId, boneId } as const;
      const blended = mixBoneOffsets({
        x: channels.get(xKey)?.value ?? baseLookup.get(xKey) ?? 0,
        y: channels.get(yKey)?.value ?? baseLookup.get(yKey) ?? 0,
      }, writers, offsetContributions.get(boneId) ?? []);
      if (input.observe) offsetContributions.set(boneId, blended.contributions);
      for (const [axis, key, property] of [
        ['x', xKey, OFFSET_PROPERTIES[0]],
        ['y', yKey, OFFSET_PROPERTIES[1]],
      ] as const) {
        const writesAxis = writers.some(writer => Math.abs(writer.axis[axis]) > 1e-9);
        if (writesAxis) channels.set(key, { target, property, value: blended[axis] });
        if (!input.observe || (!writesAxis && !channelMix.has(key))) continue;
        const contributors = new Map<string, CharacterActionChannelContribution>();
        for (const { source, vector } of blended.contributions) {
          if (Math.abs(vector[axis]) <= 1e-9) continue;
          const weight = Math.hypot(vector.x, vector.y);
          const stored = contributors.get(source.eventId);
          if (!stored || stored.weight < weight) contributors.set(source.eventId, { ...source, weight });
        }
        channelMix.set(key, { target, property, contributors: [...contributors.values()] });
      }
      touchedBoneIds.add(boneId);
    }
  }
  for (const channel of channels.values()) {
    if (channel.property === 'appearance.visible') channel.value = Number(channel.value >= 0.5);
  }

  return {
    values: [...channels.values()],
    touchedPartIds: [...touchedPartIds],
    touchedBoneIds: [...touchedBoneIds],
    channelMix: [...channelMix.values()],
  };
}
