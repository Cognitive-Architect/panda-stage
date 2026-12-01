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
  /** Final value per touched `(target, property)` channel, Parts and Bones. */
  readonly values: EvaluatedAnimationValue[];
  /** Part channels this mix wrote, used by the editing surfaces. */
  readonly touchedPartIds: string[];
  /** #1532 Bone channels this mix wrote, in Bone tree order of first touch. */
  readonly touchedBoneIds: string[];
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
 * #1532 Expand a Bone mask into Bone ids: the masked Bone plus its whole
 * subtree, because a Bone channel of a descendant moves with the same scope a
 * Part mask would describe. `null` means the mask does not narrow Bones at all
 * (a Part-only mask never implies a Bone restriction).
 */
export function characterActionMaskBoneIds(
  mask: CharacterActionChannelMask | undefined,
  character: AdaptivePartsCharacter,
): ReadonlySet<string> | null {
  if (!mask?.boneIds) return null;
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

/** True when this segment may write the given Bone channel. */
export function characterActionBoneChannelSelected(
  mask: CharacterActionChannelMask | undefined,
  maskedBoneIds: ReadonlySet<string> | null,
  boneId: string,
  property: AnimationProperty,
): boolean {
  if (!mask) return true;
  if (maskedBoneIds && !maskedBoneIds.has(boneId)) return false;
  if (mask.properties?.length && !mask.properties.includes(property)) return false;
  return true;
}

/**
 * #1532/#1533 the Bone channels the active segments really write at this
 * instant, with their writers in NLA order. Mirrors
 * `characterActionEffectivePartChannels`: the same ordered, mask-aware pass
 * decides the value and names the writer, so an editing surface never guesses
 * from array order or from the Clip.
 */
export interface CharacterActionEffectiveBoneChannel {
  readonly boneId: string;
  readonly property: AnimationProperty;
  /** Segments that write this channel, ascending `(priority, startMs, eventId)`. */
  readonly segments: readonly CharacterActionMixSegment[];
}

export function characterActionEffectiveBoneChannels(
  segments: readonly CharacterActionMixSegment[],
  character: AdaptivePartsCharacter,
): CharacterActionEffectiveBoneChannel[] {
  const ordered = [...segments].sort(compareCharacterActionMixSegments);
  const channels = new Map<string, { boneId: string; property: AnimationProperty; segments: CharacterActionMixSegment[] }>();
  for (const segment of ordered) {
    const maskedBoneIds = characterActionMaskBoneIds(segment.mask, character);
    for (const track of segment.action.boneTracks ?? []) {
      if (!segmentWritesBoneChannel(segment, maskedBoneIds, track)) continue;
      const key = channelKey('bone', track.boneId, track.property);
      const entry = channels.get(key) ?? { boneId: track.boneId, property: track.property, segments: [] };
      entry.segments.push(segment);
      channels.set(key, entry);
    }
  }
  return [...channels.values()];
}

/**
 * The last writer of each written Bone channel, i.e. the segment that owns the
 * final value. Sorted by `(boneId, property)` so the result is stable.
 */
export function characterActionBoneChannelOwners(
  segments: readonly CharacterActionMixSegment[],
  character: AdaptivePartsCharacter,
): { boneId: string; property: AnimationProperty; eventId: string }[] | undefined {
  const list = characterActionEffectiveBoneChannels(segments, character)
    .map((channel) => ({
      boneId: channel.boneId,
      property: channel.property,
      eventId: channel.segments.at(-1)!.eventId,
    }))
    .sort((left, right) => left.boneId.localeCompare(right.boneId) || left.property.localeCompare(right.property));
  return list.length > 0 ? list : undefined;
}

/**
 * Channel keys a segment would touch against a Character definition. Part and
 * Bone channels never collide because the target type is part of the address.
 * Used by the authoring service to decide whether two overlapping segments
 * really compete for the same channel.
 */
export function characterActionSegmentChannels(
  action: LayeredCharacterAction,
  mask: CharacterActionChannelMask | undefined,
  character: AdaptivePartsCharacter,
): Set<string> {
  const maskedPartIds = characterActionMaskPartIds(mask, character);
  const maskedBoneIds = characterActionMaskBoneIds(mask, character);
  const channels = new Set<string>();
  for (const track of action.tracks) {
    if (!characterActionChannelSelected(mask, maskedPartIds, track.partId, track.property)) continue;
    channels.add(`part\u0000${track.partId}:${track.property}`);
  }
  for (const track of action.boneTracks ?? []) {
    if (!characterActionBoneChannelSelected(mask, maskedBoneIds, track.boneId, track.property)) continue;
    channels.add(`bone\u0000${track.boneId}:${track.property}`);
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

function channelKey(kind: 'part' | 'bone', id: string, property: AnimationProperty): string {
  return `${kind}\u0000${id}\u0000${property}`;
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

/**
 * The same "really writes this channel" rule for a Bone channel: zero weight or
 * an excluding mask writes nothing. A Bone mask narrows its own subtree, which
 * `characterActionMaskBoneIds` already expanded.
 */
function segmentWritesBoneChannel(
  segment: CharacterActionMixSegment,
  maskedBoneIds: ReadonlySet<string> | null,
  track: NonNullable<LayeredCharacterAction['boneTracks']>[number],
): boolean {
  if (segmentWeight(segment) === 0) return false;
  return characterActionBoneChannelSelected(segment.mask, maskedBoneIds, track.boneId, track.property);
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
      const key = channelKey('part', track.partId, track.property);
      const entry = channels.get(key) ?? { partId: track.partId, property: track.property, segments: [] };
      entry.segments.push(segment);
      channels.set(key, entry);
    }
  }
  return [...channels.values()];
}

/**
 * One channel writer captured for a single priority level.
 *
 * #1533 blending contract per `(priority, channel)`:
 *
 * - `override` writers of the SAME level are blended together first: their
 *   weights are summed; when the sum is `<= 1` the lower stack keeps
 *   `1 - sum` and the writers take their own weights, and when the sum exceeds
 *   `1` the same-level weights are normalised. Sequential `current*(1-w)+v*w`
 *   per writer would instead give the later writer a larger share purely
 *   because of array order, which is exactly what this rule removes.
 * - `additive` writers of the same level then stack on that result, in the
 *   ascending `(priority, startMs, eventId)` order.
 * - A higher level always consumes the lower level's result, so a higher
 *   priority never loses to a lower one.
 */
interface CharacterActionLevelWriter {
  readonly weight: number;
  readonly blendMode: CharacterActionBlendMode;
  readonly sampled: number;
  /** The writer's own source 0 ms value, used by `additive`. */
  readonly reference: number;
}

/**
 * Mix every active layered segment onto the Layer Clip pose. `baseValues` is
 * the unauthored pose of the same instant, so an unmasked channel keeps exactly
 * the value the Clip already produced. Part and Bone channels share one ordered
 * pass, so a higher-priority Bone channel consumes the lower result exactly
 * like a Part channel does.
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
    if (value.target.kind === 'character-part') {
      baseByChannel.set(channelKey('part', value.target.partId, value.property), value.value);
    } else if (value.target.kind === 'character-bone') {
      baseByChannel.set(channelKey('bone', value.target.boneId, value.property), value.value);
    }
  }
  const ordered = [...segments].sort(compareCharacterActionMixSegments);
  const state = new Map<
    string,
    { kind: 'part' | 'bone'; targetId: string; property: AnimationProperty; value: number }
  >();
  const touches = new Map<string, Set<string>>();
  const boneTouches = new Map<string, Set<string>>();
  const priorities = [...new Set(ordered.map((segment) => segment.priority))].sort((left, right) => left - right);
  for (const priority of priorities) {
    // Collect this level's writers per channel before applying any of them.
    const level = new Map<
      string,
      { kind: 'part' | 'bone'; targetId: string; property: AnimationProperty; writers: CharacterActionLevelWriter[] }
    >();
    for (const segment of ordered) {
      if (segment.priority !== priority) continue;
      const weight = segmentWeight(segment);
      if (weight === 0) continue;
      const timeMs = Math.max(0, Math.round(segment.localTimeMs));
      const maskedPartIds = characterActionMaskPartIds(segment.mask, character);
      const maskedBoneIds = characterActionMaskBoneIds(segment.mask, character);
      const write = (
        kind: 'part' | 'bone',
        targetId: string,
        property: AnimationProperty,
        sampled: number,
        reference: number,
      ): void => {
        const key = channelKey(kind, targetId, property);
        const entry = level.get(key) ?? { kind, targetId, property, writers: [] };
        entry.writers.push({ weight, blendMode: segment.blendMode, sampled, reference });
        level.set(key, entry);
      };
      for (const track of segment.action.tracks) {
        if (!segmentWritesChannel(segment, maskedPartIds, track, protectedPartIds, input.excludedPartIds)) continue;
        write('part', track.partId, track.property,
          evaluateAnimationTrackAtTime(track, timeMs), track.keys[0]!.value);
      }
      for (const track of segment.action.boneTracks ?? []) {
        if (!segmentWritesBoneChannel(segment, maskedBoneIds, track)) continue;
        write('bone', track.boneId, track.property,
          evaluateAnimationTrackAtTime(track, timeMs), track.keys[0]!.value);
      }
    }
    for (const [key, entry] of level) {
      const lower = state.get(key)?.value ?? baseByChannel.get(key) ?? neutralValue(entry.property);
      const overrides = entry.writers.filter((writer) => writer.blendMode === 'override');
      const additives = entry.writers.filter((writer) => writer.blendMode === 'additive');
      let value = lower;
      const total = overrides.reduce((sum, writer) => sum + writer.weight, 0);
      if (overrides.length > 0 && total > 0) {
        const weighted = overrides.reduce((sum, writer) => sum + writer.sampled * writer.weight, 0);
        value = total <= 1 ? lower * (1 - total) + weighted : weighted / total;
      }
      // `additive` contributes only the deviation from the writer's source 0 ms
      // reference. Scale is a positive proportional channel, so its deviation is
      // the ratio `sampled / reference`; adding a raw scale delta would let two
      // half-strength lifts push a Part past a legal scale.
      const scaleChannel = entry.property === 'transform.scaleX' || entry.property === 'transform.scaleY';
      for (const writer of additives) {
        value = scaleChannel
          ? (writer.reference === 0 ? value : value * Math.pow(writer.sampled / writer.reference, writer.weight))
          : value + (writer.sampled - writer.reference) * writer.weight;
      }
      if (!Number.isFinite(value)) continue;
      state.set(key, { kind: entry.kind, targetId: entry.targetId, property: entry.property, value });
      const bucket = entry.kind === 'part' ? touches : boneTouches;
      const properties = bucket.get(entry.targetId) ?? new Set<string>();
      properties.add(entry.property);
      bucket.set(entry.targetId, properties);
    }
  }
  const values: EvaluatedAnimationValue[] = [];
  for (const { kind, targetId, property, value } of state.values()) {
    values.push(kind === 'part'
      ? { target: { kind: 'character-part', layerId, partId: targetId }, property, value }
      : { target: { kind: 'character-bone', layerId, boneId: targetId }, property, value });
  }
  return { values, touchedPartIds: [...touches.keys()], touchedBoneIds: [...boneTouches.keys()] };
}
