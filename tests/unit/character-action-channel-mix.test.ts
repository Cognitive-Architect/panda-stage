import { describe, expect, it } from 'vitest';
import { mixCharacterActionSegments, type CharacterActionMixSegment } from '../../src/domain/character-action-mix';
import type { AdaptivePartsCharacter, LayeredCharacterAction } from '../../src/domain/models/character';
import type { EvaluatedAnimationValue } from '../../src/domain/evaluate-animation-core';

const id = (number: number) => `10000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const layerId = id(1), rightArm = id(2), foot = id(3), wristPart = id(4);
const character = {
  bones: [
    { id: rightArm, partId: wristPart, parentBoneId: null },
    { id: foot, parentBoneId: null },
  ],
  parts: [{ partId: wristPart, visible: true }],
} as AdaptivePartsCharacter;
const armTarget = { kind: 'character-bone', layerId, boneId: rightArm } as const;
const wristTarget = { kind: 'character-part', layerId, partId: wristPart } as const;
const baseValues: EvaluatedAnimationValue[] = [
  { target: armTarget, property: 'transform.rotationDeg', value: 40 },
  { target: wristTarget, property: 'transform.scaleX', value: 3 },
];
const keys = (first: number, reference: number, sample: number) => [
  { timeMs: 0, value: first, interpolationToNext: 'linear' as const },
  { timeMs: 500, value: reference, interpolationToNext: 'linear' as const },
  { timeMs: 1000, value: sample, interpolationToNext: 'linear' as const },
];
const action: LayeredCharacterAction = {
  id: id(10), kind: 'layered', name: 'Wrist',
  tracks: [{ partId: wristPart, property: 'transform.scaleX', keys: keys(1, 2, 4) }],
  boneTracks: [
    { boneId: rightArm, property: 'transform.rotationDeg', keys: keys(20, 0, 100) },
    { boneId: foot, property: 'transform.rotationDeg', keys: keys(0, 4, 8) },
  ],
};
const segment: CharacterActionMixSegment = {
  eventId: id(20), eventStartMs: 0, localTimeMs: 1000, priority: 0, weight: 0.5, blendMode: 'override', action,
};
const mix = (...segments: CharacterActionMixSegment[]) =>
  mixCharacterActionSegments({ layerId, character, segments, baseValues, observe: true });
const arm = (result: ReturnType<typeof mix>) => result.values.find(
  entry => entry.target.kind === 'character-bone' && entry.target.boneId === rightArm,
)?.value ?? 40;

describe('Expansion #1774 action channel mix', () => {
  it('uses a specified reference pose and scales proportionally without owning masked or zeroed targets', () => {
    expect(arm(mix(segment))).toBe(70);
    const additive = { ...segment, blendMode: 'additive' as const, referenceTimeMs: 500 };
    const result = mix(additive);
    expect(arm(result)).toBe(90);
    expect(result.values.find(value => value.property === 'transform.scaleX')?.value).toBe(4.5);
    expect(arm(mix({ ...additive, referenceTimeMs: undefined }))).toBe(80);
    expect(arm(mix({ ...additive, weight: 0 }))).toBe(40);
    expect(mix({ ...additive, weight: 0 }).channelMix).toEqual([]);
    const excluded = mix({ ...additive, mask: {
      partIds: [wristPart], boneIds: [], includeBoneDescendants: false, properties: ['transform.scaleX'],
    } });
    expect(excluded.touchedBoneIds).toEqual([]);
    expect(excluded.touchedPartIds).toEqual([wristPart]);
    expect(arm(excluded)).toBe(40);
  });
  it('limits a part-only mask to parts while a property-only mask still includes bones', () => {
    const masked = mix({ ...segment, mask: { partIds: [wristPart] } });
    expect(masked.touchedPartIds).toEqual([wristPart]);
    expect(masked.touchedBoneIds).toEqual([]);
    expect(masked.channelMix.map(row => row.target.kind)).toEqual(['character-part']);
    expect(arm(masked)).toBe(40);
    expect(mix({ ...segment, mask: { properties: ['transform.rotationDeg'] } }).touchedBoneIds).toContain(foot);
  });
  it('applies same-priority overrides before additive and only suppresses overlapping earlier channels', () => {
    const additive = { ...segment, eventId: id(19), blendMode: 'additive' as const, referenceTimeMs: 500 };
    expect(arm(mix(additive, segment))).toBe(120);
    const higher = { ...segment, eventId: id(21), priority: 10, weight: 1, mask: {
      boneIds: [rightArm], partIds: [], includeBoneDescendants: false,
    } };
    const result = mix(additive, segment, higher);
    expect(arm(result)).toBe(100);
    expect(result.channelMix.find(entry => entry.target.kind === 'character-bone' && entry.target.boneId === rightArm)
      ?.contributors).toMatchObject([{ eventId: higher.eventId, weight: 1 }]);
    expect(result.channelMix.find(entry => entry.target.kind === 'character-bone' && entry.target.boneId === foot)
      ?.contributors.map(entry => entry.eventId)).toEqual([additive.eventId, segment.eventId]);
  });
});
