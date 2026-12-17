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

  const priorities = new Map<number, CharacterActionMixSegment[]>();
  for (const segment of ordered) {
    const level = priorities.get(segment.priority) ?? [];
    level.push(segment);
    priorities.set(segment.priority, level);
  }
  for (const segments of priorities.values()) {
    const writers = new Map<string, ChannelWriter>();
    const projected = new Map<string, {
      boneId: string; basis: BoneOffsetBasis; x?: ChannelWriter; y?: ChannelWriter;
    }>();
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
        const fresh = () => ({ target, property, totalWeight: 0, weighted: 0, additive: 0, scaleFactor: 1 });
        let entry: ChannelWriter;
        if (basis && target.kind === 'character-bone') {
          const groupKey = `${target.boneId}:${JSON.stringify(basis)}`;
          const group = projected.get(groupKey) ?? { boneId: target.boneId, basis };
          const axis = property === 'transform.offsetX' ? 'x' : 'y';
          entry = group[axis] ??= fresh();
          projected.set(groupKey, group);
        } else {
          entry = writers.get(key) ?? fresh();
          writers.set(key, entry);
        }
        if (input.observe) (entry.contributors ??= []).push({
          eventId: segment.eventId, actionId: segment.action.id, blendMode: segment.blendMode, weight,
        });
        const value = applyAmplitudeAndSign(sampled, property, amp, sign);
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
    const observe = (key: string, target: EvaluatedAnimationValue['target'], property: AnimationProperty,
      sources: readonly ChannelWriter[]) => {
      if (!input.observe) return;
      const retained = new Map<string, CharacterActionChannelContribution>();
      const coverage = Math.max(...sources.map(writer => writer.totalWeight));
      for (const old of channelMix.get(key)?.contributors ?? []) {
        const weight = old.weight * Math.max(0, 1 - coverage);
        if (weight > 0) retained.set(old.eventId, { ...old, weight });
      }
      for (const { contributors, totalWeight } of sources) for (const segment of contributors ?? []) {
        const weight = segment.blendMode === 'override' && totalWeight > 1 ? segment.weight / totalWeight : segment.weight;
        const previous = retained.get(segment.eventId);
        if (!previous || previous.weight < weight) retained.set(segment.eventId, { ...segment, weight });
      }
      channelMix.set(key, { target, property, contributors: [...retained.values()] });
    };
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
    // Resolve priorities and weights on the authored axes, then project their
    // change back to the current rig. Distinct authored bases are applied in
    // stable order on top of native channels at the same priority.
    for (const [, { boneId, basis, x, y }] of [...projected].sort(([a], [b]) => a.localeCompare(b))) {
      const xKey = `bone:${boneId}:transform.offsetX`, yKey = `bone:${boneId}:transform.offsetY`;
      const dx = channels.get(xKey)?.value ?? baseLookup.get(xKey) ?? 0;
      const dy = channels.get(yKey)?.value ?? baseLookup.get(yKey) ?? 0;
      const det = basis.x.x * basis.y.y - basis.x.y * basis.y.x;
      const bx = (basis.y.y * dx - basis.y.x * dy) / det;
      const by = (basis.x.x * dy - basis.x.y * dx) / det;
      const ox = x ? blendChannel(bx, x) - bx : 0;
      const oy = y ? blendChannel(by, y) - by : 0;
      const target = { kind: 'character-bone', layerId: input.layerId, boneId } as const;
      for (const [key, axis, property, base] of [
        [xKey, 'x', 'transform.offsetX', dx],
        [yKey, 'y', 'transform.offsetY', dy],
      ] as const) {
        const sources = [basis.x[axis] !== 0 ? x : undefined, basis.y[axis] !== 0 ? y : undefined]
          .filter((writer): writer is ChannelWriter => writer !== undefined);
        if (!sources.length) continue;
        channels.set(key, { target, property, value: base + basis.x[axis] * ox + basis.y[axis] * oy });
        observe(key, target, property, sources);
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
