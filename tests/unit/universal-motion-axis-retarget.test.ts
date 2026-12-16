import { describe, expect, it } from 'vitest';
import {
  applyUniversalMotionRetarget, evaluateAnimationTrackAtTime, evaluateShotAtTime, planUniversalMotionRetarget,
  ProjectSchema, type Project,
} from '../../src/domain';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';

const pelvis = 'df37e1c2-0000-4000-8000-000000000001';
const torso = 'df37e1c2-0000-4000-8000-000000000002';
const motionId = 'df37e1c2-0000-4000-8000-000000000003';
function rig(parentRotation = 0) {
  const fixture = buildBoneFixture(2);
  const withRig = withBones(fixture.project, fixture.characterId, [
    { id: pelvis, name: 'Pelvis', parentBoneId: null, semanticSlot: 'hips', length: 20,
      restLocal: { x: 0, y: 0, rotationDeg: parentRotation } },
    { id: torso, name: 'Torso', partId: fixture.partIds[1], parentBoneId: pelvis, semanticSlot: 'torso', length: 20,
      restLocal: { x: 20, y: 0, rotationDeg: 0 } },
  ]);
  const track = (property: 'transform.offsetX' | 'transform.offsetY', interpolationToNext: 'step' | 'linear') => ({
    slot: 'torso' as const, property, keys: [{ timeMs: 0, value: 0, interpolationToNext },
      { timeMs: 1000, value: 10, interpolationToNext: 'linear' as const }],
  });
  const project = ProjectSchema.parse({ ...withRig, universalMotions: [{
    id: motionId, name: '不同轴的递件动作', category: 'custom', durationMs: 1000,
    referenceSkeleton: [
      { slot: 'hips', parentSlot: null, length: 20, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
      { slot: 'torso', parentSlot: 'hips', length: 20, restLocal: { x: 20, y: 0, rotationDeg: 0 } },
    ],
    rootMotion: { hasTranslation: false, defaultMode: 'preserve' },
    channels: [track('transform.offsetX', 'step'), track('transform.offsetY', 'linear')],
  }] });
  const read = (p: Project) => evaluateShotAtTime(p.shots[0]!, 500, p).layers.find(layer => layer.id === fixture.layerId)!
    .characterBonePose!.find(pose => pose.boneId === torso)!.values;
  return { ...fixture, project, read };
}

describe('Expansion #1777 axis retargeting', () => {
  it('keeps independent per-axis easing through retarget, placement and reopening', () => {
    const { project, characterId, shotId, layerId, read } = rig();
    const plan = planUniversalMotionRetarget(project, motionId, characterId);
    const sampled = plan.boneTracks.map(track => [track.property, evaluateAnimationTrackAtTime(track, 500)]);
    expect(sampled).toEqual([['transform.offsetX', 0], ['transform.offsetY', 5]]);
    expect(plan.translationBakeSlots).toEqual([]);
    const output = applyUniversalMotionRetarget(project, motionId, { shotId, layerId, startMs: 0 });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(output.project)));
    expect(read(reopened)).toMatchObject({ offsetX: 0, offsetY: 5 });
  });

  it('does not guess between duplicate slots and keeps a manual target after reopening', () => {
    const { project, characterId, shotId, layerId } = rig();
    const actor = project.characters.find(character => character.id === characterId)!;
    if (actor.mode !== 'adaptive-parts') throw new Error('Missing actor.');
    const duplicate = 'df37e1c2-0000-4000-8000-000000000004';
    const ambiguous = withBones(project, characterId, [
      ...actor.bones!, { ...actor.bones![1]!, id: duplicate, partId: undefined },
    ]);
    const plan = planUniversalMotionRetarget(ambiguous, motionId, characterId);
    expect(plan.ambiguousSlots).toEqual(['torso']);
    expect(plan.boneTracks).toEqual([]);
    const placed = applyUniversalMotionRetarget(ambiguous, motionId, { shotId, layerId, startMs: 0, rules: [{
      sourceSlot: 'torso', targetBoneId: duplicate, mirror: false, amplitudeScale: 1, translationScale: 1,
      translationScaleMode: 'auto-proportion',
    }] });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(placed.project)));
    const saved = planUniversalMotionRetarget(reopened, motionId, characterId);
    expect(saved.matchedSlots).toEqual(['torso']);
    expect(saved.boneTracks.every(track => track.boneId === duplicate)).toBe(true);
  });

  it('flags combined easing after a rotation and preserves the explicit interval bake', () => {
    const { project, characterId, shotId, layerId, read } = rig(45);
    const plan = planUniversalMotionRetarget(project, motionId, characterId);
    expect(plan.translationBakeSlots).toEqual(['torso']);
    const output = applyUniversalMotionRetarget(project, motionId, { shotId, layerId, startMs: 0, endMs: 1000,
      bakeToKeyframes: true });
    const value = read(output.project);
    expect(value.offsetX).toBeCloseTo(5 / Math.sqrt(2), 3);
    expect(value.offsetY).toBeCloseTo(5 / Math.sqrt(2), 3);
    expect(output.project.shots[0]!.timelineEvents).toEqual(project.shots[0]!.timelineEvents);
  });
});
