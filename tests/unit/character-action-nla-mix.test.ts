import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  applyCharacterActionEventSourceMapping,
  evaluateShotAtTime,
  mixCharacterActionValues,
  resolveLayerVisualParts,
  setCharacterActionEventBlend,
  upsertCharacterActionEvent,
  type CharacterActionEvent,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ACTION_WALK = '72000000-0000-4000-8000-000000000001';
const ACTION_WAVE = '72000000-0000-4000-8000-000000000002';
const ACTION_SHAKE = '72000000-0000-4000-8000-000000000003';
const EVENT_WALK = '72000000-0000-4000-8000-000000000011';
const EVENT_WAVE = '72000000-0000-4000-8000-000000000012';
const EVENT_SHAKE = '72000000-0000-4000-8000-000000000013';

interface NlaRig {
  project: Project;
  characterId: string;
  layerId: string;
  walkPartId: string;
  wavePartId: string;
  restPartId: string;
  walk: LayeredCharacterAction;
  wave: LayeredCharacterAction;
  shake: LayeredCharacterAction;
}

function rotationTrack(partId: string, endValue: number, middleValue?: number) {
  return {
    partId,
    property: 'transform.rotationDeg' as const,
    keys: middleValue === undefined
      ? [0, 1000].map((timeMs) => ({ timeMs, value: timeMs === 0 ? 0 : endValue, interpolationToNext: 'linear' as const }))
      : [0, 500, 1000].map((timeMs) => ({
          timeMs,
          value: timeMs === 0 ? 0 : timeMs === 500 ? middleValue : endValue,
          interpolationToNext: 'linear' as const,
        })),
  };
}

/** One Adaptive Parts Character with three body Parts and three layered actions. */
function nlaRig(): NlaRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 3).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const created = new CharacterService().createAdaptiveParts(buildProject(), {
    name: 'NLA 混合角色',
    parts,
  });
  const characterId = created.characters.at(-1)!.id;
  const [walkPartId, wavePartId, restPartId] = parts.map((part) => part.partId) as [string, string, string];
  const layer = new LayerService().createFromAdaptiveCharacter(created, IDS.shot, characterId, { x: 650, y: 450 });
  const walk: LayeredCharacterAction = {
    id: ACTION_WALK, name: '走路', kind: 'layered', tracks: [rotationTrack(walkPartId, 20)],
  };
  const wave: LayeredCharacterAction = {
    id: ACTION_WAVE, name: '挥手', kind: 'layered', tracks: [rotationTrack(wavePartId, 90)],
  };
  const shake: LayeredCharacterAction = {
    id: ACTION_SHAKE, name: '抖动', kind: 'layered', tracks: [rotationTrack(walkPartId, 0, 5)],
  };
  const project = ProjectSchema.parse({
    ...layer.project,
    characters: layer.project.characters.map((character) => character.id !== characterId ? character : {
      ...character,
      actions: [walk, wave, shake],
    }),
  });
  return {
    project,
    characterId,
    layerId: layer.layer.id,
    walkPartId,
    wavePartId,
    restPartId,
    walk,
    wave,
    shake,
  };
}

function actionEvent(project: Project, eventId: string): CharacterActionEvent {
  const event = project.shots[0]!.timelineEvents.find(
    (candidate): candidate is CharacterActionEvent =>
      candidate.type === 'character-action' && candidate.id === eventId,
  );
  if (!event) throw new Error(`Missing character-action event ${eventId}.`);
  return event;
}

/** The Part's absolute rotation in degrees, read from the formal visual chain. */
function partRotation(project: Project, layerId: string, partId: string, timeMs: number): number {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find((layer) => layer.id === layerId)!;
  const part = resolveLayerVisualParts(project, shot, evaluated, timeMs)
    .parts.find((entry) => entry.partId === `${layerId}:${partId}`)!;
  const transform = part.imageTransform!;
  return Math.atan2(transform.b, transform.a) * 180 / Math.PI;
}

/** Walk (base) + overlapping wave (override) + additive shake. */
function mixedRig(rig: NlaRig = nlaRig()): NlaRig {
  let project = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
    actionId: ACTION_WALK, startMs: 0, endMs: 1000,
  }, () => EVENT_WALK);
  project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
    actionId: ACTION_WAVE, startMs: 0, endMs: 1000, priority: 1,
  }, () => EVENT_WAVE);
  project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
    actionId: ACTION_SHAKE, startMs: 0, endMs: 1000, priority: 2, blendMode: 'additive',
  }, () => EVENT_SHAKE);
  return { ...rig, project };
}

describe('character action NLA mix (#1522)', () => {
  it('mixes override and additive segments deterministically on independent channels', () => {
    const rig = nlaRig();
    const base = [
      { target: { kind: 'character-part' as const, layerId: rig.layerId, partId: rig.walkPartId },
        property: 'transform.rotationDeg' as const, value: 4 },
    ];
    const mixed = mixCharacterActionValues({
      layerId: rig.layerId,
      baseValues: base,
      character: rig.project.characters.find((entry) => entry.id === rig.characterId) as never,
      protectedPartIds: new Set<string>(),
      segments: [
        { eventId: 'b', eventStartMs: 0, priority: 1, weight: 1, blendMode: 'override',
          action: rig.wave, localTimeMs: 500 },
        { eventId: 'a', eventStartMs: 0, priority: 0, weight: 1, blendMode: 'override',
          action: rig.walk, localTimeMs: 500 },
        { eventId: 'c', eventStartMs: 0, priority: 2, weight: 1, blendMode: 'additive',
          action: rig.shake, localTimeMs: 500 },
      ],
    });
    const valueOf = (partId: string) => mixed.values.find(
      (entry) => entry.target.kind === 'character-part' && entry.target.partId === partId,
    )?.value;
    // Walk replaces the authored base (10), the additive shake adds its own
    // delta from its reference pose (5 - 0), wave owns its own Part.
    expect(valueOf(rig.walkPartId)).toBeCloseTo(15, 9);
    expect(valueOf(rig.wavePartId)).toBeCloseTo(45, 9);
    // An untouched Part keeps the Layer Clip pose: nothing is zeroed.
    expect(valueOf(rig.restPartId)).toBeUndefined();
    expect(mixed.touchedPartIds.sort()).toEqual([rig.walkPartId, rig.wavePartId].sort());
  });

  it('blends override weight between the lower stack and the segment value', () => {
    const rig = nlaRig();
    const character = rig.project.characters.find((entry) => entry.id === rig.characterId) as never;
    const at = (weight: number) => {
      const values = mixCharacterActionValues({
        layerId: rig.layerId,
        baseValues: [],
        character,
        protectedPartIds: new Set<string>(),
        segments: [{ eventId: 'a', eventStartMs: 0, priority: 0, weight, blendMode: 'override',
          action: rig.walk, localTimeMs: 500 }],
      }).values;
      // A zero-weight segment writes nothing, so the neutral pose stands.
      return values[0]?.value ?? 0;
    };
    expect(at(0)).toBeCloseTo(0, 9);
    expect(at(0.25)).toBeCloseTo(2.5, 9);
    expect(at(0.5)).toBeCloseTo(5, 9);
    expect(at(1)).toBeCloseTo(10, 9);
  });

  it('keeps a masked-out channel on the Layer Clip pose and never writes a protected Part', () => {
    const rig = nlaRig();
    const character = rig.project.characters.find((entry) => entry.id === rig.characterId) as never;
    const masked = mixCharacterActionValues({
      layerId: rig.layerId,
      baseValues: [],
      character,
      protectedPartIds: new Set<string>(),
      segments: [{
        eventId: 'a', eventStartMs: 0, priority: 0, weight: 1, blendMode: 'override',
        action: rig.walk, localTimeMs: 500,
        mask: { partIds: [rig.wavePartId] },
      }],
    });
    expect(masked.values).toEqual([]);
    const protectedMix = mixCharacterActionValues({
      layerId: rig.layerId,
      baseValues: [],
      character,
      protectedPartIds: new Set([rig.walkPartId]),
      segments: [{ eventId: 'a', eventStartMs: 0, priority: 0, weight: 1, blendMode: 'override',
        action: rig.walk, localTimeMs: 500 }],
    });
    expect(protectedMix.values).toEqual([]);
  });

  it('lets overlapping segments coexist and drives both Parts through the formal evaluator', () => {
    const rig = mixedRig();
    const evaluated = evaluateShotAtTime(rig.project.shots[0]!, 500, rig.project)
      .layers.find((layer) => layer.id === rig.layerId)!;
    expect(evaluated.characterActionMix?.segmentCount).toBe(3);
    expect(evaluated.characterActionMix?.degradedSegmentIds).toEqual([]);
    expect(evaluated.layeredCharacterAction?.contributions?.map((entry) => entry.eventId))
      .toEqual([EVENT_WALK, EVENT_WAVE, EVENT_SHAKE]);
    // Walk 10 + additive shake 5 on the walking Part; wave keeps its own Part.
    expect(partRotation(rig.project, rig.layerId, rig.walkPartId, 500)).toBeCloseTo(15, 6);
    expect(partRotation(rig.project, rig.layerId, rig.wavePartId, 500)).toBeCloseTo(45, 6);
    // Leaving the segments restores the authored Layer pose exactly.
    expect(partRotation(rig.project, rig.layerId, rig.walkPartId, 1200)).toBeCloseTo(0, 6);
  });

  it('keeps the single-segment evaluation on the historical path', () => {
    const rig = nlaRig();
    const project = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
      actionId: ACTION_WALK, startMs: 0, endMs: 1000,
    }, () => EVENT_WALK);
    const evaluated = evaluateShotAtTime(project.shots[0]!, 500, project)
      .layers.find((layer) => layer.id === rig.layerId)!;
    expect(evaluated.layeredCharacterAction?.contributions).toBeUndefined();
    expect(evaluated.characterActionMix).toBeUndefined();
    expect(partRotation(project, rig.layerId, rig.walkPartId, 500)).toBeCloseTo(10, 6);
  });

  it('does not let a zero weight or the event list order change the result', () => {
    const rig = mixedRig();
    const zeroed = setCharacterActionEventBlend(rig.project, IDS.shot, rig.layerId, EVENT_WAVE, { weight: 0 });
    expect(partRotation(zeroed, rig.layerId, rig.wavePartId, 500)).toBeCloseTo(0, 6);
    // The same authored set in a different insertion order evaluates identically.
    const reordered = ProjectSchema.parse({
      ...rig.project,
      shots: rig.project.shots.map((shot) => ({
        ...shot,
        timelineEvents: [...shot.timelineEvents].reverse(),
      })),
    });
    expect(partRotation(reordered, rig.layerId, rig.walkPartId, 500))
      .toBeCloseTo(partRotation(rig.project, rig.layerId, rig.walkPartId, 500), 9);
    expect(partRotation(reordered, rig.layerId, rig.wavePartId, 500))
      .toBeCloseTo(partRotation(rig.project, rig.layerId, rig.wavePartId, 500), 9);
  });

  it('accepts a same-priority override overlap and blends it by residual weight', () => {
    const rig = nlaRig();
    const withWalk = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
      actionId: ACTION_WALK, startMs: 0, endMs: 1000,
    }, () => EVENT_WALK);
    // #1533: the same Part channel at the same priority is legal now. Total
    // weight 1.5 > 1, so the level normalises: (10*1 + 5*0.5) / 1.5.
    const sameLevel = upsertCharacterActionEvent(withWalk, IDS.shot, rig.layerId, {
      actionId: ACTION_SHAKE, startMs: 0, endMs: 1000, weight: 0.5,
    }, () => EVENT_SHAKE);
    expect(actionEvent(sameLevel, EVENT_SHAKE)).toMatchObject({ weight: 0.5 });
    expect(partRotation(sameLevel, rig.layerId, rig.walkPartId, 500)).toBeCloseTo((10 + 5 * 0.5) / 1.5, 4);
    // A different priority makes the stacking order explicit.
    const layered = upsertCharacterActionEvent(withWalk, IDS.shot, rig.layerId, {
      actionId: ACTION_SHAKE, startMs: 0, endMs: 1000, priority: 1,
    }, () => EVENT_SHAKE);
    expect(actionEvent(layered, EVENT_SHAKE)).toMatchObject({ priority: 1 });
    // The higher level consumes the lower result, so shake alone owns the pose.
    expect(partRotation(layered, rig.layerId, rig.walkPartId, 500)).toBeCloseTo(5, 4);
    // Same priority on disjoint Parts is legal because no channel competes.
    const disjoint = upsertCharacterActionEvent(withWalk, IDS.shot, rig.layerId, {
      actionId: ACTION_WAVE, startMs: 0, endMs: 1000, mask: { partIds: [rig.wavePartId] },
    }, () => EVENT_WAVE);
    expect(actionEvent(disjoint, EVENT_WAVE)).toMatchObject({ mask: { partIds: [rig.wavePartId] } });
    // An additive segment never replaces, so it may overlap at the same priority.
    const additive = upsertCharacterActionEvent(withWalk, IDS.shot, rig.layerId, {
      actionId: ACTION_SHAKE, startMs: 0, endMs: 1000, blendMode: 'additive',
    }, () => EVENT_SHAKE);
    expect(actionEvent(additive, EVENT_SHAKE)).toMatchObject({ blendMode: 'additive' });
    // Additive stacks its own deviation on the walking pose: 10 + (5 - 0).
    expect(partRotation(additive, rig.layerId, rig.walkPartId, 500)).toBeCloseTo(15, 4);
  });

  it('normalises a unified same-level override instead of rejecting the edit', () => {
    const rig = mixedRig();
    // Shake becomes a second override segment on the same Part as walk; its
    // higher priority keeps the pair stacked until the priority is unified.
    const overridden = setCharacterActionEventBlend(rig.project, IDS.shot, rig.layerId, EVENT_SHAKE, {
      blendMode: 'override',
    });
    expect(actionEvent(overridden, EVENT_SHAKE)).toMatchObject({ blendMode: 'override', priority: 2 });
    // #1533: unifying the priority is legal; both writers are weight 1 at the
    // same level, so the level normalises to their mean.
    const unified = setCharacterActionEventBlend(overridden, IDS.shot, rig.layerId, EVENT_SHAKE, {
      priority: 0,
    });
    expect(actionEvent(unified, EVENT_SHAKE)).toMatchObject({ priority: 0 });
    expect(partRotation(unified, rig.layerId, rig.walkPartId, 500)).toBeCloseTo((10 + 5) / 2, 4);
    // Zero-weight overlap contributes nothing at all.
    const nested = setCharacterActionEventBlend(overridden, IDS.shot, rig.layerId, EVENT_SHAKE, {
      priority: 0,
      weight: 0,
    });
    expect(actionEvent(nested, EVENT_SHAKE)).toMatchObject({ priority: 0, weight: 0 });
    expect(partRotation(nested, rig.layerId, rig.walkPartId, 500)).toBeCloseTo(10, 4);
    const retimed = setCharacterActionEventBlend(rig.project, IDS.shot, rig.layerId, EVENT_WAVE, {
      weight: 0.5,
    });
    expect(actionEvent(retimed, EVENT_WAVE)).toMatchObject({ weight: 0.5, priority: 1 });
  });

  it('preserves the blend fields across a whole-segment retime', () => {
    const rig = mixedRig();
    const moved = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
      actionId: ACTION_SHAKE, startMs: 200, endMs: 900, eventId: EVENT_SHAKE,
    }, () => '72000000-0000-4000-8000-000000000099');
    expect(actionEvent(moved, EVENT_SHAKE)).toMatchObject({
      startMs: 200, endMs: 900, priority: 2, blendMode: 'additive',
    });
  });
});

describe('character action NLA blend clearing (#1528 R04)', () => {
  it('removes null-cleared optional properties and preserves every other field', () => {
    const rig = nlaRig();
    let project = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
      actionId: ACTION_WALK, startMs: 0, endMs: 1000,
    }, () => EVENT_WALK);
    project = applyCharacterActionEventSourceMapping(project, {
      shotId: IDS.shot, layerId: rig.layerId, eventId: EVENT_WALK,
    }, { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2, loop: true });
    const seeded = setCharacterActionEventBlend(project, IDS.shot, rig.layerId, EVENT_WALK, {
      weight: 0.5,
      blendMode: 'additive',
      priority: 3,
      mask: { partIds: [rig.walkPartId], properties: ['transform.rotationDeg'] },
      fadeInMs: 100,
      fadeOutMs: 100,
      reverse: true,
    });
    const before = actionEvent(seeded, EVENT_WALK);
    expect(before).toMatchObject({
      weight: 0.5,
      blendMode: 'additive',
      priority: 3,
      mask: { partIds: [rig.walkPartId], properties: ['transform.rotationDeg'] },
      fadeInMs: 100,
      fadeOutMs: 100,
      reverse: true,
      sourceStartMs: 0,
      sourceEndMs: 1000,
      playbackRate: 2,
      loop: true,
    });

    const cleared = setCharacterActionEventBlend(seeded, IDS.shot, rig.layerId, EVENT_WALK, {
      mask: null,
      fadeInMs: null,
      fadeOutMs: null,
      reverse: null,
    });
    const after = actionEvent(cleared, EVENT_WALK);
    // The properties are actually removed, not persisted as present-with-undefined.
    expect(after).not.toHaveProperty('mask');
    expect(after).not.toHaveProperty('fadeInMs');
    expect(after).not.toHaveProperty('fadeOutMs');
    expect(after).not.toHaveProperty('reverse');
    // Untouched blend fields and the source window / reference stay identical.
    const retainedKeys = (Object.keys(before) as (keyof CharacterActionEvent)[])
      .filter((key) => key !== 'mask' && key !== 'fadeInMs' && key !== 'fadeOutMs' && key !== 'reverse')
      .sort();
    expect(Object.keys(after).sort()).toEqual(retainedKeys);
    expect(after).toMatchObject({
      weight: 0.5,
      blendMode: 'additive',
      priority: 3,
      sourceStartMs: 0,
      sourceEndMs: 1000,
      playbackRate: 2,
      loop: true,
      id: EVENT_WALK,
      layerId: rig.layerId,
      actionId: ACTION_WALK,
      startMs: 0,
      endMs: 1000,
    });
    // Undefined input means "keep the persisted value", not "clear it".
    const preserved = setCharacterActionEventBlend(cleared, IDS.shot, rig.layerId, EVENT_WALK, {
      mask: undefined,
      fadeInMs: undefined,
      fadeOutMs: undefined,
      reverse: undefined,
    });
    expect(preserved).toBe(cleared);
    expect(actionEvent(preserved, EVENT_WALK)).toEqual(after);
    // A null clear for an already-absent property is a no-op too, never a write.
    expect(setCharacterActionEventBlend(cleared, IDS.shot, rig.layerId, EVENT_WALK, {
      mask: null,
      fadeInMs: null,
      fadeOutMs: null,
      reverse: null,
    })).toBe(cleared);
    // `null` removes the three purely numeric / enum blend fields too.
    const bare = actionEvent(setCharacterActionEventBlend(cleared, IDS.shot, rig.layerId, EVENT_WALK, {
      weight: null,
      blendMode: null,
      priority: null,
    }), EVENT_WALK);
    for (const key of ['weight', 'blendMode', 'priority', 'mask', 'fadeInMs', 'fadeOutMs', 'reverse'] as const) {
      expect(bare).not.toHaveProperty(key);
    }
    expect(bare).toMatchObject({
      sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2, loop: true,
      id: EVENT_WALK, layerId: rig.layerId, actionId: ACTION_WALK, startMs: 0, endMs: 1000,
    });
    // Re-setting the cleared fields produces exactly the first authored state.
    const reset = setCharacterActionEventBlend(cleared, IDS.shot, rig.layerId, EVENT_WALK, {
      mask: { partIds: [rig.walkPartId], properties: ['transform.rotationDeg'] },
      fadeInMs: 100,
      fadeOutMs: 100,
      reverse: true,
    });
    expect(actionEvent(reset, EVENT_WALK)).toEqual(before);
    // Save / reopen keeps the cleared state absent from the persisted JSON.
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(cleared)));
    expect(actionEvent(reopened, EVENT_WALK)).toEqual(after);
    expect(actionEvent(reopened, EVENT_WALK)).not.toHaveProperty('mask');
  });

  it('restores the no-parameter evaluation after clearing mask, fades and reverse', () => {
    const rig = nlaRig();
    let project = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
      actionId: ACTION_WALK, startMs: 0, endMs: 1000,
    }, () => EVENT_WALK);
    project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
      actionId: ACTION_WAVE, startMs: 0, endMs: 1000, priority: 1,
      mask: { partIds: [rig.walkPartId] },
    }, () => EVENT_WAVE);
    const rotate = (candidate: Project, timeMs: number) =>
      partRotation(candidate, rig.layerId, rig.wavePartId, timeMs);
    // The mask excludes the wave Part while the segment overlaps the walk Part.
    expect(rotate(project, 500)).toBeCloseTo(0, 6);
    const timed = setCharacterActionEventBlend(project, IDS.shot, rig.layerId, EVENT_WAVE, {
      fadeInMs: 500,
      fadeOutMs: 500,
      reverse: true,
    });
    // Fades and reverse do not apply to a masked-out channel yet.
    expect(rotate(timed, 250)).toBeCloseTo(0, 6);
    const unmasked = setCharacterActionEventBlend(timed, IDS.shot, rig.layerId, EVENT_WAVE, {
      mask: null,
    });
    // Reverse at 250ms shows source 750ms (67.5) scaled by the 0.5 fade.
    expect(rotate(unmasked, 250)).toBeCloseTo(33.75, 6);
    const forward = setCharacterActionEventBlend(unmasked, IDS.shot, rig.layerId, EVENT_WAVE, {
      fadeInMs: null,
      fadeOutMs: null,
    });
    expect(rotate(forward, 250)).toBeCloseTo(67.5, 6);
    const plain = setCharacterActionEventBlend(forward, IDS.shot, rig.layerId, EVENT_WAVE, {
      reverse: null,
    });
    // Back to the plain forward segment: 90 * (250 / 1000).
    expect(rotate(plain, 250)).toBeCloseTo(22.5, 6);
    expect(actionEvent(plain, EVENT_WAVE)).not.toHaveProperty('mask');
    expect(actionEvent(plain, EVENT_WAVE)).not.toHaveProperty('fadeInMs');
    expect(actionEvent(plain, EVENT_WAVE)).not.toHaveProperty('fadeOutMs');
    expect(actionEvent(plain, EVENT_WAVE)).not.toHaveProperty('reverse');
    expect(actionEvent(plain, EVENT_WAVE)).toMatchObject({ priority: 1, startMs: 0, endMs: 1000 });
    // Re-authoring the same parameters behaves exactly like the first time.
    const reauthored = setCharacterActionEventBlend(plain, IDS.shot, rig.layerId, EVENT_WAVE, {
      mask: { partIds: [rig.walkPartId] },
      fadeInMs: 500,
      fadeOutMs: 500,
      reverse: true,
    });
    expect(actionEvent(reauthored, EVENT_WAVE)).toEqual(actionEvent(timed, EVENT_WAVE));
    expect(rotate(reauthored, 250)).toBeCloseTo(0, 6);
  });

  it('accepts clearing a mask into a same-priority overlap and blends the shared channel', () => {
    const rig = nlaRig();
    let project = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
      actionId: ACTION_WALK, startMs: 0, endMs: 1000,
    }, () => EVENT_WALK);
    // Shake tracks the walking Part but starts masked to a disjoint Part.
    project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
      actionId: ACTION_SHAKE, startMs: 0, endMs: 1000,
      mask: { partIds: [rig.wavePartId] },
    }, () => EVENT_SHAKE);
    expect(actionEvent(project, EVENT_SHAKE)).toMatchObject({ mask: { partIds: [rig.wavePartId] } });
    // While masked away the walking pose is untouched.
    expect(partRotation(project, rig.layerId, rig.walkPartId, 500)).toBeCloseTo(10, 4);
    // #1533: clearing the mask shares the channel deterministically instead of
    // being rejected, so the two weight-1 writers average at the same level.
    const cleared = setCharacterActionEventBlend(project, IDS.shot, rig.layerId, EVENT_SHAKE, {
      mask: null,
    });
    expect(actionEvent(cleared, EVENT_SHAKE).mask).toBeUndefined();
    expect(partRotation(cleared, rig.layerId, rig.walkPartId, 500)).toBeCloseTo((10 + 5) / 2, 4);
  });
});
