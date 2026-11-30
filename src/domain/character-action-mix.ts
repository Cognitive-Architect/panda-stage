import { evaluateAnimationTrackAtTime, type EvaluatedAnimationValue } from './evaluate-animation-core';
import type { AnimationProperty } from './models/animationCore';
import type { AdaptivePartsCharacter, LayeredCharacterAction } from './models/character';
import type { CharacterActionBlendMode, CharacterActionChannelMask } from './models/timeline-event';

/**
 * #1522: the single deterministic mixer for overlapping Character action
 * segments on one Character Layer.
 *
 * Contract (deliberately small and total):
 *
 * 1. Every active segment contributes only the Part channels its own tracks
 *    carry; a channel no segment carries keeps the underlying Layer Clip pose.
 * 2. Segments are applied in ascending `(priority, startMs, eventId)` order, so
 *    the result never depends on the order the UI happens to list them in.
 * 3. `override` blends `lower * (1 - weight) + value * weight`, i.e. weight 0
 *    leaves the lower stack untouched and weight 1 replaces it.
 * 4. `additive` adds `(value - reference) * weight`, where `reference` is the
 *    action's own reference pose (its first key on that track). An additive
 *    action therefore contributes only its deviation from its rest pose.
 * 5. A mask narrows which Part/property channels a segment may touch. Nothing
 *    outside the mask is written, so an unmasked channel is never zeroed.
 *
 * The mixer never mutates its inputs, never reads the Shot clock and never
 * applies constraints; FK, parent space and end-effector locks stay downstream,
 * which keeps repeated evaluation free of double constraint stacking.
 */

export interface CharacterActionMixSegment {
  readonly eventId: string;
  readonly eventStartMs: number;
  readonly priority: number;
  readonly weight: number;
  readonly blendMode: CharacterActionBlendMode;
  readonly mask?: CharacterActionChannelMask;
  readonly action: LayeredCharacterAction;
  /** Action-local source time in milliseconds for this frame. */
  readonly localTimeMs: number;
}

export interface CharacterActionMixResult {
  /** Final value per touched `(partId, property)` channel. */
  readonly values: EvaluatedAnimationValue[];
  /** Part channels this mix wrote, used by the editing surfaces. */
  readonly touchedPartIds: string[];
}

function neutralValue(property: AnimationProperty): number {
  return property === 'transform.scaleX' || property === 'transform.scaleY' ? 1 : 0;
}

/**
 * Expand a Bone mask into Part ids. A Bone scope owns its own Part plus the
 * Parts of every descendant Bone, because rotating a parent Bone moves them.
 */
export function characterActionMaskPartIds(
  mask: CharacterActionChannelMask | undefined,
  character: AdaptivePartsCharacter,
): ReadonlySet<string> | null {
  if (!mask?.partIds?.length && !mask?.boneIds?.length) return null;
  const partIds = new Set<string>(mask.partIds ?? []);
  if (mask.boneIds?.length) {
    const bones = character.bones ?? [];
    const byId = new Map(bones.map((bone) => [bone.id, bone] as const));
    const descendants = new Map<string, string[]>();
    for (const bone of bones) {
      if (!bone.parentBoneId) continue;
      const children = descendants.get(bone.parentBoneId) ?? [];
      children.push(bone.id);
      descendants.set(bone.parentBoneId, children);
    }
    for (const boneId of mask.boneIds) {
      if (!byId.has(boneId)) continue;
      const pending = [boneId];
      const visited = new Set<string>();
      while (pending.length) {
        const current = pending.pop()!;
        if (visited.has(current)) continue;
        visited.add(current);
        const bone = byId.get(current);
        if (bone?.partId) partIds.add(bone.partId);
        pending.push(...(descendants.get(current) ?? []));
      }
    }
  }
  return partIds;
}

/** True when this segment may write the given Part channel. */
export function characterActionChannelSelected(
  mask: CharacterActionChannelMask | undefined,
  maskedPartIds: ReadonlySet<string> | null,
  partId: string,
  property: AnimationProperty,
): boolean {
  if (!mask) return true;
  if (maskedPartIds && !maskedPartIds.has(partId)) return false;
  if (mask.properties?.length && !mask.properties.includes(property)) return false;
  return true;
}

/**
 * Channel keys a segment would touch against a Character definition. Used by
 * the authoring service to decide whether two overlapping segments really
 * compete for the same channel.
 */
export function characterActionSegmentChannels(
  action: LayeredCharacterAction,
  mask: CharacterActionChannelMask | undefined,
  character: AdaptivePartsCharacter,
): Set<string> {
  const maskedPartIds = characterActionMaskPartIds(mask, character);
  const channels = new Set<string>();
  for (const track of action.tracks) {
    if (!characterActionChannelSelected(mask, maskedPartIds, track.partId, track.property)) continue;
    channels.add(`${track.partId}:${track.property}`);
  }
  return channels;
}

/** Linear fade-in / fade-out weight envelope of one segment at a Shot time. */
export function characterActionEventFadeWeight(
  event: {
    readonly startMs: number;
    readonly endMs: number;
    readonly fadeInMs?: number;
    readonly fadeOutMs?: number;
  },
  shotTimeMs: number,
): number {
  const elapsed = shotTimeMs - event.startMs;
  const remaining = event.endMs - shotTimeMs;
  let weight = 1;
  if ((event.fadeInMs ?? 0) > 0) weight = Math.min(weight, elapsed / event.fadeInMs!);
  if ((event.fadeOutMs ?? 0) > 0) weight = Math.min(weight, remaining / event.fadeOutMs!);
  return Math.min(1, Math.max(0, weight));
}

/** Effective NLA weight of one segment: authored weight times its fade ramp. */
export function characterActionEventEffectiveWeight(
  event: {
    readonly startMs: number;
    readonly endMs: number;
    readonly weight?: number;
    readonly fadeInMs?: number;
    readonly fadeOutMs?: number;
  },
  shotTimeMs: number,
): number {
  return (event.weight ?? 1) * characterActionEventFadeWeight(event, shotTimeMs);
}

/**
 * Do two overlapping segments really compete for the same channel? Same
 * priority plus two `override` segments plus a shared channel is ambiguous, so
 * that pair keeps the historical "segments cannot overlap" rejection. A
 * different priority, an additive segment, or disjoint masks make the overlap
 * legal because the stacking order is fully determined.
 */
export function characterActionSegmentsCompete(
  left: {
    readonly action: LayeredCharacterAction;
    readonly priority: number;
    readonly blendMode: CharacterActionBlendMode;
    readonly mask?: CharacterActionChannelMask;
    /** Effective authored weight; a zero-weight segment writes nothing. */
    readonly weight?: number;
  },
  right: {
    readonly action: LayeredCharacterAction;
    readonly priority: number;
    readonly blendMode: CharacterActionBlendMode;
    readonly mask?: CharacterActionChannelMask;
    readonly weight?: number;
  },
  character: AdaptivePartsCharacter,
): boolean {
  // Nothing competes with a segment that contributes no value at all.
  if (left.weight === 0 || right.weight === 0) return false;
  if (left.priority !== right.priority) return false;
  if (left.blendMode !== 'override' || right.blendMode !== 'override') return false;
  const leftChannels = characterActionSegmentChannels(left.action, left.mask, character);
  const rightChannels = characterActionSegmentChannels(right.action, right.mask, character);
  for (const channel of leftChannels) {
    if (rightChannels.has(channel)) return true;
  }
  return false;
}

function channelKey(partId: string, property: AnimationProperty): string {
  return `${partId}\u0000${property}`;
}

/** Ascending `(priority, startMs, eventId)` NLA order, the single mix order. */
export function compareCharacterActionMixSegments(
  left: CharacterActionMixSegment,
  right: CharacterActionMixSegment,
): number {
  return left.priority - right.priority ||
    left.eventStartMs - right.eventStartMs ||
    left.eventId.localeCompare(right.eventId);
}

function segmentWeight(segment: Pick<CharacterActionMixSegment, 'weight'>): number {
  return Math.min(1, Math.max(0, segment.weight));
}

/**
 * The single "does this segment really write this Part channel" predicate shared
 * by the mixer and the ownership reader. Ordering and the mixer's finite-value
 * guard stay with their callers.
 */
function segmentWritesChannel(
  segment: CharacterActionMixSegment,
  maskedPartIds: ReadonlySet<string> | null,
  track: LayeredCharacterAction['tracks'][number],
  protectedPartIds: ReadonlySet<string>,
  excludedPartIds: ReadonlySet<string> | undefined,
): boolean {
  if (segmentWeight(segment) === 0) return false;
  if (protectedPartIds.has(track.partId)) return false;
  if (excludedPartIds?.has(track.partId)) return false;
  return characterActionChannelSelected(segment.mask, maskedPartIds, track.partId, track.property);
}

/** One Part channel a mix really writes, with its writers in NLA order. */
export interface CharacterActionEffectiveChannel {
  readonly partId: string;
  readonly property: AnimationProperty;
  /** Segments that write this channel, ascending `(priority, startMs, eventId)`. */
  readonly segments: readonly CharacterActionMixSegment[];
}

/**
 * #1528: the Part channels the active segments really write at this instant.
 *
 * Ownership must follow the actual blend, not the raw `tracks` of whichever
 * segment happens to sort first: a zero-weight (or faded-to-zero) segment, a
 * channel its mask excludes, and a protected/skin-excluded Part all write
 * nothing. The result is ordered by first write in the same ascending
 * `(priority, startMs, eventId)` order the mixer applies, and `segments` lists
 * every writer in that order, so a caller takes the LAST writer as the owner.
 */
export function characterActionEffectiveChannels(input: {
  readonly segments: readonly CharacterActionMixSegment[];
  readonly character: AdaptivePartsCharacter;
  readonly protectedPartIds: ReadonlySet<string>;
  /** Parts that must not receive an action channel (skin bindings own them). */
  readonly excludedPartIds?: ReadonlySet<string>;
}): CharacterActionEffectiveChannel[] {
  const { segments, character, protectedPartIds, excludedPartIds } = input;
  const ordered = [...segments].sort(compareCharacterActionMixSegments);
  const channels = new Map<string, { partId: string; property: AnimationProperty; segments: CharacterActionMixSegment[] }>();
  for (const segment of ordered) {
    const maskedPartIds = characterActionMaskPartIds(segment.mask, character);
    for (const track of segment.action.tracks) {
      if (!segmentWritesChannel(segment, maskedPartIds, track, protectedPartIds, excludedPartIds)) continue;
      const key = channelKey(track.partId, track.property);
      const entry = channels.get(key) ?? { partId: track.partId, property: track.property, segments: [] };
      entry.segments.push(segment);
      channels.set(key, entry);
    }
  }
  return [...channels.values()];
}

/**
 * Mix every active layered segment onto the Layer Clip pose. `baseValues` is
 * the unauthored pose of the same instant, so an unmasked channel keeps exactly
 * the value the Clip already produced.
 */
export function mixCharacterActionValues(input: {
  readonly layerId: string;
  readonly baseValues: readonly EvaluatedAnimationValue[];
  readonly segments: readonly CharacterActionMixSegment[];
  readonly character: AdaptivePartsCharacter;
  readonly protectedPartIds: ReadonlySet<string>;
  /** Parts that must not receive an action channel (skin bindings own them). */
  readonly excludedPartIds?: ReadonlySet<string>;
}): CharacterActionMixResult {
  const { layerId, baseValues, segments, character, protectedPartIds } = input;
  const baseByChannel = new Map<string, number>();
  for (const value of baseValues) {
    if (value.target.kind !== 'character-part') continue;
    baseByChannel.set(channelKey(value.target.partId, value.property), value.value);
  }
  const ordered = [...segments].sort(compareCharacterActionMixSegments);
  const state = new Map<string, { partId: string; property: AnimationProperty; value: number }>();
  const touches = new Map<string, Set<string>>();
  for (const segment of ordered) {
    const maskedPartIds = characterActionMaskPartIds(segment.mask, character);
    const weight = segmentWeight(segment);
    if (weight === 0) continue;
    for (const track of segment.action.tracks) {
      const { partId, property } = track;
      if (!segmentWritesChannel(segment, maskedPartIds, track, protectedPartIds, input.excludedPartIds)) continue;
      const key = channelKey(partId, property);
      const current = state.get(key)?.value ?? baseByChannel.get(key) ?? neutralValue(property);
      const sampled = evaluateAnimationTrackAtTime(track, Math.max(0, Math.round(segment.localTimeMs)));
      const next = segment.blendMode === 'additive'
        ? current + (sampled - track.keys[0]!.value) * weight
        : current * (1 - weight) + sampled * weight;
      if (!Number.isFinite(next)) continue;
      state.set(key, { partId, property, value: next });
      const parts = touches.get(partId) ?? new Set<string>();
      parts.add(property);
      touches.set(partId, parts);
    }
  }
  const values: EvaluatedAnimationValue[] = [];
  for (const { partId, property, value } of state.values()) {
    values.push({ target: { kind: 'character-part', layerId, partId }, property, value });
  }
  return { values, touchedPartIds: [...touches.keys()] };
}
