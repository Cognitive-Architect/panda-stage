import { describe, expect, it } from 'vitest';
import { mixCharacterActionSegments, type CharacterActionMixSegment } from '../../src/domain/character-action-mix';
import { LayeredCharacterActionSchema, type AdaptivePartsCharacter, type LayeredCharacterAction } from '../../src/domain/models/character';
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
  it('blends native coverage before adding a rotated displacement from its explicit reference', () => {
    const basis = { x: { x: 0, y: -1 }, y: { x: 1, y: 0 } };
    const native = { ...segment, action: { ...action, tracks: [], boneTracks: [{
      boneId: rightArm, property: 'transform.offsetY' as const, keys: keys(0, 0, 20),
    }] } };
    const projected = { ...segment, eventId: id(25), blendMode: 'additive' as const, referenceTimeMs: 500,
      action: { ...action, tracks: [], boneTracks: [{
        boneId: rightArm, property: 'transform.offsetX' as const, keys: keys(0, 4, 10), offsetBasis: basis,
      }] } };
    const base: EvaluatedAnimationValue[] = [
      { target: armTarget, property: 'transform.offsetX', value: 6 },
      { target: armTarget, property: 'transform.offsetY', value: 8 },
    ];
    for (const segments of [[native, projected], [projected, native]]) {
      const result = mixCharacterActionSegments({ layerId, character, segments, baseValues: base, observe: true });
      expect(result.values).toEqual([{ target: armTarget, property: 'transform.offsetY', value: 11 }]);
      expect(result.channelMix[0]?.contributors.map(row => row.eventId).sort()).toEqual([native.eventId, projected.eventId]);
    }
  });

  it('keeps the unauthored coefficient of an accepted oblique offset basis', () => {
    const offsets = LayeredCharacterActionSchema.parse({ ...action, tracks: [], boneTracks: [{
      boneId: rightArm, property: 'transform.offsetX', keys: keys(0, 0, 5),
      offsetBasis: { x: { x: 1, y: 0 }, y: { x: 1, y: 1 } },
    }] });
    const result = mixCharacterActionSegments({
      layerId, character, segments: [{ ...segment, action: offsets, weight: 1 }], baseValues: [
        { target: armTarget, property: 'transform.offsetX', value: 10 },
        { target: armTarget, property: 'transform.offsetY', value: 10 },
      ],
    });
    // The prior pose has source (0,10); overriding only X to 5 yields (15,10) in the rig.
    expect(result.values).toEqual([{ target: armTarget, property: 'transform.offsetX', value: 15 }]);
  });

  it.each(['override', 'additive'] as const)('mixes native %s and oblique offsets along the same axis', blendMode => {
    const offset = (value: number, oblique: boolean) => LayeredCharacterActionSchema.parse({
      ...action, tracks: [], boneTracks: [{
        boneId: rightArm, property: 'transform.offsetX', keys: keys(0, 0, value),
        offsetBasis: oblique ? { x: { x: 1, y: 0 }, y: { x: 1, y: 1 } } : undefined,
      }],
    });
    const native = { ...segment, weight: 1, blendMode, action: offset(10, false) };
    const projected = { ...segment, eventId: id(26), weight: 1, action: offset(5, true) };
    for (const segments of [[native, projected], [projected, native]]) {
      if (blendMode === 'override') {
        const posed = mixCharacterActionSegments({ layerId, character, segments, baseValues: [
          { target: armTarget, property: 'transform.offsetX', value: 10 },
          { target: armTarget, property: 'transform.offsetY', value: 10 },
        ] });
        // Native X=10 and oblique X=5 (rig X=15) share the same underlying pose.
        expect(arm(posed)).toBeCloseTo(12.5);
        const vertical = { ...segment, eventId: id(27), weight: 1, action: LayeredCharacterActionSchema.parse({
          ...action, tracks: [], boneTracks: [{ boneId: rightArm, property: 'transform.offsetY', keys: keys(0, 0, 10) }],
        }) };
        const combined = mix(...segments, vertical);
        expect(combined.values.find(row => row.property === 'transform.offsetX')?.value).toBeCloseTo(12.5);
      }
      const mixed = mix(...segments);
      expect(arm(mixed)).toBe(blendMode === 'override' ? 7.5 : 15);
      expect(mixed.channelMix[0]?.contributors.map(row => row.weight)).toEqual(
        blendMode === 'override' ? [0.5, 0.5] : [1, 1]);
    }
  });

  it.each([0, 1])('keeps basis scale out of contribution weights with unused Y shear %s', shear => {
    const offsets = LayeredCharacterActionSchema.parse({ ...action, tracks: [], boneTracks: [{
      boneId: rightArm, property: 'transform.offsetX', keys: keys(0, 0, 5),
      offsetBasis: { x: { x: 2, y: 0 }, y: { x: shear, y: 1 } },
    }] });
    for (const blendMode of ['override', 'additive'] as const) {
      const result = mix({ ...segment, action: offsets, blendMode, weight: 1 });
      expect(arm(result)).toBeCloseTo(10);
      expect(result.channelMix[0]?.contributors[0]?.weight).toBeCloseTo(1);
    }
  });

});
