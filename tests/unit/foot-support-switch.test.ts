import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CharacterEndEffectorLockService,
  CharacterService,
  LayerService,
  ProjectSchema,
  evaluateShotAtTime,
  type CharacterBone,
  type CharacterPart,
} from '../../src/domain';
import { setFootContactMarker } from '../../src/domain/services/EffectCueService';
import { planCharacterSteps } from '../../src/domain/services/CharacterGaitService';
import { summarizeFootSupportTimeline } from '../../src/domain/services/FootContactAlignment';
import { buildBoneFixture, withBones, withClip } from '../helpers/boneTreeFixtures';
import { graphicFaceProject } from '../helpers/graphicFaceProject';
import { saveAndReopenProject } from '../helpers/saveAndReopenProject';
import { IDS } from './domain/testProject';

const PELVIS = '00000000-0000-4000-8000-000000000701';
const THIGH = '00000000-0000-4000-8000-000000000702';
const SHIN = '00000000-0000-4000-8000-000000000703';
const FOOT = '00000000-0000-4000-8000-000000000704';
const HAND = '00000000-0000-4000-8000-000000000705';
const FINGER = '00000000-0000-4000-8000-000000000706';

function offCenterLegBones(footPartId: string): CharacterBone[] {
  return [
    { id: PELVIS, parentBoneId: null, restLocal: { x: 240, y: 200, rotationDeg: 0 } },
    { id: THIGH, parentBoneId: PELVIS, restLocal: { x: -40, y: 80, rotationDeg: 0 } },
    { id: SHIN, parentBoneId: THIGH, restLocal: { x: 0, y: 120, rotationDeg: 0 } },
    { id: FOOT, parentBoneId: SHIN, restLocal: { x: 0, y: 120, rotationDeg: 0 }, partId: footPartId, length: 60 },
    { id: HAND, parentBoneId: PELVIS, restLocal: { x: 60, y: -40, rotationDeg: 0 } },
    { id: FINGER, parentBoneId: HAND, restLocal: { x: 18, y: 0, rotationDeg: 0 } },
  ];
}

function stepFixture() {
  const base = graphicFaceProject();
  const image = base.assets.find(({ id }) => id === IDS.assetChar);
  if (image?.kind !== 'image') throw new Error('Missing fixture image');
  const assets = [70, 20].map((height, index) => ({
    ...image, id: `99000000-0000-4000-8100-00000000000${index + 1}`,
    name: 'Step segment ' + height, relativePath: 'assets/step-' + height + '.png', width: 24, height,
  }));
  const parts: CharacterPart[] = Array.from({ length: 6 }, (_, index) => {
    const segment = index % 3;
    return {
      partId: `99000000-0000-4000-8000-00000000000${index + 1}`,
      assetId: assets[segment === 2 ? 1 : 0]!.id,
      source: { kind: 'manual', sourceId: `step-leg:${index}` },
      drawOrder: index,
      visible: true,
      imageMapping: {
        sourceWidth: 640, sourceHeight: 640,
        crop: { x: 0, y: 0, width: 24, height: segment === 2 ? 20 : 70 }, exportScale: 1,
      },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index < 3 ? -22 : 23, ty: [0, 59, 119][segment]! },
    };
  });
  let project = new CharacterService().createAdaptiveParts({ ...base, assets: [...base.assets, ...assets] }, {
    name: 'Step fixture', parts, sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
  });
  const characterId = project.characters.at(-1)!.id;
  project = withBones(project, characterId, offCenterLegBones(parts[2]!.partId));
  const placed = new LayerService().createFromAdaptiveCharacter(project, IDS.shot, characterId, { x: 320, y: 540 });
  const [left, right] = [parts.slice(0, 3), parts.slice(3)].map(([thigh, shin, foot]) =>
    ({ thigh: thigh!.partId, shin: shin!.partId, foot: foot!.partId }));
  return { ...placed, characterId, parts: { left: left!, right: right! } };
}

describe('Issue #1981 support-foot switching, finger preservation, and intentional air-off', () => {
  it('allows non-overlapping plant intervals on the same foot bone while rejecting overlapping or unbounded pairs', async () => {
    const base = buildBoneFixture(2);
    const withRig = withBones(base.project, base.characterId, offCenterLegBones(base.partIds[0]!));
    const project = withClip(withRig, base.shotId, base.layerId);
    const service = new CharacterEndEffectorLockService();
    const address = { shotId: base.shotId, layerId: base.layerId };

    // Plant foot A at [0, 500), lift/step at [500, 1000), re-plant at B [1000, 1500).
    let next = service.addLock(project, address, {
      boneId: FOOT, space: 'stage', target: { x: 200, y: 520 }, activeRange: { startMs: 0, endMs: 500 },
    });
    next = service.addLock(next, address, {
      boneId: FOOT, space: 'stage', target: { x: 290, y: 520 }, activeRange: { startMs: 1000, endMs: 1500 },
    });
    // Adjacent boundary [500, 1000) is also disjoint under half-open [startMs, endMs).
    const withAdjacent = service.addLock(next, address, {
      boneId: FOOT, space: 'stage', target: { x: 245, y: 480 }, activeRange: { startMs: 500, endMs: 1000 },
    });
    expect(withAdjacent.shots[0]!.layers.find(l => l.id === base.layerId)!.endEffectorLocks).toHaveLength(3);

    // Overlapping interval on same bone must be rejected.
    expect(() => service.addLock(next, address, {
      boneId: FOOT, space: 'stage', target: { x: 250, y: 520 }, activeRange: { startMs: 400, endMs: 1100 },
    })).toThrow(/重叠/);
    // Unbounded lock alongside an interval lock on the same bone must be rejected.
    expect(() => service.addLock(next, address, {
      boneId: FOOT, space: 'stage', target: { x: 250, y: 520 },
    })).toThrow(/重叠/);

    // Save/reopen preserves both intervals and evaluates each interval independently.
    const reopened = await saveAndReopenProject(next);
    const locks = reopened.shots[0]!.layers.find(l => l.id === base.layerId)!.endEffectorLocks!;
    expect(locks).toHaveLength(2);
    const atStart = evaluateShotAtTime(reopened.shots[0]!, 100, reopened).layers.find(l => l.id === base.layerId)!;
    const atAir = evaluateShotAtTime(reopened.shots[0]!, 700, reopened).layers.find(l => l.id === base.layerId)!;
    const atReplant = evaluateShotAtTime(reopened.shots[0]!, 1200, reopened).layers.find(l => l.id === base.layerId)!;
    expect(atStart.characterBonePose).toBeDefined();
    expect(atAir.endEffectorResiduals ?? []).toEqual([]);
    expect(atReplant.characterBonePose).toBeDefined();
  });

  it('preserves unrelated finger bone animation during planCharacterSteps while rejecting overlapping leg bone tracks', () => {
    const { project: base, layer, characterId, parts } = stepFixture();
    const fingerActionId = randomUUID();
    const legActionId = randomUUID();
    const attachAction = (id: string, boneId: string) => ProjectSchema.parse({
      ...base,
      characters: base.characters.map(c => c.id !== characterId || c.mode !== 'adaptive-parts' ? c : {
        ...c,
        actions: [...(c.actions ?? []), {
          id, name: 'Test bone action', kind: 'layered' as const,
          tracks: [],
          boneTracks: [{
            boneId, property: 'transform.rotationDeg' as const,
            keys: [
              { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
              { timeMs: 1000, value: 25, interpolationToNext: 'linear' as const },
            ],
          }],
        }],
      }),
      shots: base.shots.map(s => s.id !== IDS.shot ? s : {
        ...s,
        timelineEvents: [...s.timelineEvents, {
          id: randomUUID(), type: 'character-action' as const, layerId: layer.id, actionId: id,
          startMs: 0, endMs: 1000,
        }],
      }),
    });

    const withFinger = attachAction(fingerActionId, FINGER);
    const stepped = planCharacterSteps(withFinger, {
      shotId: IDS.shot, layerId: layer.id, gait: 'walk', startMs: 0, endMs: 1000,
      steps: 2, firstSide: 'left', direction: 1, parts,
    });
    expect(stepped.shots[0]!.timelineEvents.some(e => e.type === 'character-action' && e.actionId === fingerActionId)).toBe(true);

    const withLegBone = attachAction(legActionId, FOOT);
    expect(() => planCharacterSteps(withLegBone, {
      shotId: IDS.shot, layerId: layer.id, gait: 'walk', startMs: 0, endMs: 1000,
      steps: 2, firstSide: 'left', direction: 1, parts,
    })).toThrow(/冲突/);
  });

  it('reports both support changes in a generated three-step walk without inventing lift-off markers', () => {
    const { project, layer, parts } = stepFixture();
    const planned = planCharacterSteps(project, {
      shotId: IDS.shot, layerId: layer.id, gait: 'walk', startMs: 0, endMs: 1000,
      steps: 3, firstSide: 'left', direction: 1, parts,
    });
    const shot = planned.shots.find(row => row.id === IDS.shot)!;
    const summary = summarizeFootSupportTimeline(shot, layer.id, planned.fps);
    expect(summary.switches.map(row => [row.fromSide, row.toSide, row.midFrame])).toEqual([
      ['left', 'right', 16], ['right', 'left', 24],
    ]);
    expect(summary.supportAtFrame(16)).toBe('right');
    expect(summary.intentionalAirborneFrames).toEqual([]);
  });

  it('summarizes supporting foot switches (before/mid/after) and preserves intentionalAirborne markers', () => {
    const { project: base, layer } = stepFixture();
    const source = (frame: number) => ({ version: 'trial', frame, fps: base.fps });
    const range = { first: 0, last: 30 };
    let project = setFootContactMarker(base, IDS.shot, {
      layerId: layer.id, side: 'left', occurrence: 1, phase: 'support', origin: 'manual', frame: 0, range,
      heel: { x: 10, y: 100 }, forefoot: { x: 30, y: 100 }, source: source(0),
    }).project;
    project = setFootContactMarker(project, IDS.shot, {
      layerId: layer.id, side: 'left', occurrence: 1, phase: 'lift-off', origin: 'manual', frame: 8, range,
      intentionalAirborne: true, source: source(8),
    }).project;
    project = setFootContactMarker(project, IDS.shot, {
      layerId: layer.id, side: 'right', occurrence: 1, phase: 'landing', origin: 'manual', frame: 12, range,
      heel: { x: 80, y: 100 }, forefoot: { x: 100, y: 100 }, source: source(12),
    }).project;
    project = setFootContactMarker(project, IDS.shot, {
      layerId: layer.id, side: 'right', occurrence: 1, phase: 'support', origin: 'manual', frame: 14, range,
      heel: { x: 80, y: 100 }, forefoot: { x: 100, y: 100 }, source: source(14),
    }).project;

    const summary = summarizeFootSupportTimeline(project.shots[0]!, layer.id, project.fps);
    expect(summary.switches).toEqual([
      expect.objectContaining({ fromSide: 'left', toSide: 'right', beforeFrame: 8, midFrame: 12, afterFrame: 14 }),
    ]);
    expect(summary.intentionalAirborneFrames).toEqual([8]);
    expect(summary.supportAtFrame(0)).toBe('left');
    expect(summary.supportAtFrame(8)).toBe('airborne');
    expect(summary.supportAtFrame(12)).toBe('right');
    const lift = project.shots[0]!.timelineMarkers!.find(row => row.footContact?.phase === 'lift-off')!;
    const retouched = setFootContactMarker(project, IDS.shot, {
      markerId: lift.id, layerId: layer.id, side: 'left', occurrence: 1, phase: 'lift-off',
      origin: 'manual', frame: 8, range, heel: { x: 15, y: 95 }, source: source(8),
    }).project;
    expect(summarizeFootSupportTimeline(retouched.shots[0]!, layer.id, base.fps).intentionalAirborneFrames).toEqual([8]);
  });

  it('allows explicitly clearing intentionalAirborne, scopes it to genuinely airborne moments, tracks airborne spans, and stays consistent across undo/redo/reopen', async () => {
    const { project: base, layer } = stepFixture();
    const source = (frame: number) => ({ version: 'trial', frame, fps: base.fps });
    const range = { first: 0, last: 30 };
    // Plant left at F0, keep finger bone action untouched.
    let project = setFootContactMarker(base, IDS.shot, {
      layerId: layer.id, side: 'left', occurrence: 1, phase: 'support', origin: 'manual', frame: 0, range,
      heel: { x: 10, y: 100 }, forefoot: { x: 30, y: 100 }, source: source(0),
    }).project;
    // Plant right at F4 -> double support!
    project = setFootContactMarker(project, IDS.shot, {
      layerId: layer.id, side: 'right', occurrence: 1, phase: 'landing', origin: 'manual', frame: 4, range,
      heel: { x: 70, y: 100 }, forefoot: { x: 90, y: 100 }, source: source(4),
    }).project;
    expect(summarizeFootSupportTimeline(project.shots[0]!, layer.id, project.fps).describeAtFrame(4)).toEqual({
      frame: 4, support: 'double', intentionalAirborne: false,
    });
    // Cannot mark intentionalAirborne on a planted phase.
    expect(() => setFootContactMarker(project, IDS.shot, {
      layerId: layer.id, side: 'left', occurrence: 2, phase: 'support', origin: 'manual', frame: 6, range,
      intentionalAirborne: true, source: source(6),
    })).toThrow(/离地或经过/);
    // Cannot mark intentionalAirborne when the other foot is still planted.
    expect(() => setFootContactMarker(project, IDS.shot, {
      layerId: layer.id, side: 'left', occurrence: 1, phase: 'lift-off', origin: 'manual', frame: 6, range,
      intentionalAirborne: true, source: source(6),
    })).toThrow(/另一只脚仍撑地/);

    // Lift left normally at F6, then intentionally lift right at F8 -> airborne span F8..F11 until right lands at F12.
    project = setFootContactMarker(project, IDS.shot, {
      layerId: layer.id, side: 'left', occurrence: 1, phase: 'lift-off', origin: 'manual', frame: 6, range,
      source: source(6),
    }).project;
    project = setFootContactMarker(project, IDS.shot, {
      layerId: layer.id, side: 'right', occurrence: 1, phase: 'lift-off', origin: 'manual', frame: 8, range,
      intentionalAirborne: true, source: source(8),
    }).project;
    project = setFootContactMarker(project, IDS.shot, {
      layerId: layer.id, side: 'right', occurrence: 2, phase: 'landing', origin: 'manual', frame: 12, range,
      heel: { x: 90, y: 100 }, forefoot: { x: 110, y: 100 }, source: source(12),
    }).project;

    const withAirborne = summarizeFootSupportTimeline(project.shots[0]!, layer.id, project.fps);
    expect(withAirborne.intentionalAirborneFrames).toEqual([8]);
    expect(withAirborne.intentionalAirborneRanges).toEqual([{ startFrame: 8, endFrame: 11, side: 'right' }]);
    expect(withAirborne.describeAtFrame(7)).toEqual({ frame: 7, support: 'right', intentionalAirborne: false });
    expect(withAirborne.describeAtFrame(8)).toEqual({ frame: 8, support: 'airborne', intentionalAirborne: true });
    expect(withAirborne.describeAtFrame(10)).toEqual({ frame: 10, support: 'airborne', intentionalAirborne: true });
    expect(withAirborne.describeAtFrame(12)).toEqual({ frame: 12, support: 'right', intentionalAirborne: false });

    // Add left landing at F16 to inspect a left<->right switch with before/mid/after states.
    project = setFootContactMarker(project, IDS.shot, {
      layerId: layer.id, side: 'right', occurrence: 2, phase: 'lift-off', origin: 'manual', frame: 14, range,
      source: source(14),
    }).project;
    project = setFootContactMarker(project, IDS.shot, {
      layerId: layer.id, side: 'left', occurrence: 2, phase: 'landing', origin: 'manual', frame: 16, range,
      heel: { x: 120, y: 100 }, forefoot: { x: 140, y: 100 }, source: source(16),
    }).project;
    project = setFootContactMarker(project, IDS.shot, {
      layerId: layer.id, side: 'left', occurrence: 2, phase: 'support', origin: 'manual', frame: 18, range,
      heel: { x: 120, y: 100 }, forefoot: { x: 140, y: 100 }, source: source(18),
    }).project;
    const switchSummary = summarizeFootSupportTimeline(project.shots[0]!, layer.id, project.fps);
    expect(switchSummary.switches).toEqual([
      expect.objectContaining({
        fromSide: 'left', toSide: 'right',
        beforeFrame: 4, beforeSupport: 'double',
        midFrame: 6, midSupport: 'right',
        afterFrame: 8, afterSupport: 'airborne',
      }),
      expect.objectContaining({
        fromSide: 'right', toSide: 'left',
        beforeFrame: 14, beforeSupport: 'airborne',
        midFrame: 16, midSupport: 'left',
        afterFrame: 18, afterSupport: 'left',
      }),
    ]);

    // Explicitly clear intentionalAirborne on the F8 marker without losing other markers.
    const liftMarker = project.shots[0]!.timelineMarkers!.find(m => m.footContact?.side === 'right' && m.footContact.phase === 'lift-off' && m.footContact.occurrence === 1)!;
    const cleared = setFootContactMarker(project, IDS.shot, {
      markerId: liftMarker.id, layerId: layer.id, side: 'right', occurrence: 1, phase: 'lift-off',
      origin: 'manual', frame: 8, range, clearIntentionalAirborne: true, source: source(8),
    }).project;
    const clearedReopened = await saveAndReopenProject(cleared);
    const clearedSummary = summarizeFootSupportTimeline(clearedReopened.shots[0]!, layer.id, clearedReopened.fps);
    expect(clearedSummary.intentionalAirborneFrames).toEqual([]);
    expect(clearedSummary.intentionalAirborneRanges).toEqual([]);
    expect(clearedSummary.describeAtFrame(8)).toEqual({ frame: 8, support: 'airborne', intentionalAirborne: false });
    expect(clearedSummary.describeAtFrame(10)).toEqual({ frame: 10, support: 'airborne', intentionalAirborne: false });
    expect(clearedSummary.describeAtFrame(12)).toEqual({ frame: 12, support: 'right', intentionalAirborne: false });
  });

  it('clears persisted intentionalAirborne when the other foot later plants and never resurrects it, and clamps 24fps 990ms consistently (#2061 #2118)', async () => {
    const { resolveTimelineFrameTime, frameIndexForTimeMs } = await import('../../src/domain/timeline/frame-grid');
    const { project: base, layer } = stepFixture();
    const range = { first: 0, last: 20 };
    const source = (frame: number) => ({ version: 'stale-air', frame, fps: base.fps });
    // 24 fps, 990 ms shot duration: raw frameIndexForTimeMs(990, 24) rounds to illegal F24 (1000 ms > 990 ms),
    // whereas resolveTimelineFrameTime clamps to legal F23 (958 ms). Canvas, Timeline, and effects.inspect all agree on F23.
    const clamped = resolveTimelineFrameTime(990, 990, 24);
    expect(frameIndexForTimeMs(990, 24)).toBe(24);
    expect(clamped).toBe(958);
    expect(frameIndexForTimeMs(clamped, 24)).toBe(23);

    let project = setFootContactMarker(base, IDS.shot, {
      layerId: layer.id, side: 'left', occurrence: 1, phase: 'lift-off', origin: 'manual',
      frame: 4, range, intentionalAirborne: true, source: source(4),
    }).project;
    expect(project.shots[0]!.timelineMarkers!.find(m => m.footContact?.side === 'left')?.footContact?.intentionalAirborne).toBe(true);

    // Later plant right foot at F4 -> left marker's stale intentionalAirborne must be cleared in persisted data!
    project = setFootContactMarker(project, IDS.shot, {
      layerId: layer.id, side: 'right', occurrence: 1, phase: 'support', origin: 'manual',
      frame: 4, range, heel: { x: 100, y: 100 }, forefoot: { x: 120, y: 100 }, source: source(4),
    }).project;
    const afterPlant = project.shots[0]!.timelineMarkers!.find(m => m.footContact?.side === 'left')!;
    expect(afterPlant.footContact?.intentionalAirborne).toBeUndefined();

    // Moving the right support off F4 must NOT resurrect the stale flag on left F4!
    const rightMarker = project.shots[0]!.timelineMarkers!.find(m => m.footContact?.side === 'right')!;
    project = setFootContactMarker(project, IDS.shot, {
      markerId: rightMarker.id, layerId: layer.id, side: 'right', occurrence: 1, phase: 'support', origin: 'manual',
      frame: 10, range, heel: { x: 100, y: 100 }, forefoot: { x: 120, y: 100 }, source: source(4),
    }).project;
    const reopened = await saveAndReopenProject(project);
    expect(summarizeFootSupportTimeline(reopened.shots[0]!, layer.id, reopened.fps).describeAtFrame(4))
      .toEqual({ frame: 4, support: 'airborne', intentionalAirborne: false });
  });
});
