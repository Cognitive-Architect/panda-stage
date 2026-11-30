import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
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

  it('keeps ambiguous same-priority override overlap rejected and allows a legal overlap', () => {
    const rig = nlaRig();
    const withWalk = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
      actionId: ACTION_WALK, startMs: 0, endMs: 1000,
    }, () => EVENT_WALK);
    // Same priority, both override, same Part channel: still an authored conflict.
    expect(() => upsertCharacterActionEvent(withWalk, IDS.shot, rig.layerId, {
      actionId: ACTION_SHAKE, startMs: 0, endMs: 1000,
    }, () => EVENT_SHAKE)).toThrow(/优先级/);
    // A different priority makes the stacking order explicit.
    const layered = upsertCharacterActionEvent(withWalk, IDS.shot, rig.layerId, {
      actionId: ACTION_SHAKE, startMs: 0, endMs: 1000, priority: 1,
    }, () => EVENT_SHAKE);
    expect(actionEvent(layered, EVENT_SHAKE)).toMatchObject({ priority: 1 });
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
  });

  it('rejects a blend edit that would create an ambiguous override overlap', () => {
    const rig = mixedRig();
    // Shake becomes a second override segment on the same Part as walk; its
    // higher priority keeps the pair legal until the priority is unified.
    const overridden = setCharacterActionEventBlend(rig.project, IDS.shot, rig.layerId, EVENT_SHAKE, {
      blendMode: 'override',
    });
    expect(actionEvent(overridden, EVENT_SHAKE)).toMatchObject({ blendMode: 'override', priority: 2 });
    expect(() => setCharacterActionEventBlend(overridden, IDS.shot, rig.layerId, EVENT_SHAKE, {
      priority: 0,
    })).toThrow(/优先级/);
    // Zero-weight overlap stays legal because nothing is authored against it.
    const nested = setCharacterActionEventBlend(rig.project, IDS.shot, rig.layerId, EVENT_SHAKE, {
      priority: 0,
      weight: 0,
    });
    expect(actionEvent(nested, EVENT_SHAKE)).toMatchObject({ priority: 0, weight: 0 });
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
