import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  applyCharacterActionEventSourceMapping,
  characterActionEventEffectiveWeight,
  characterActionEventFadeWeight,
  evaluateShotAtTime,
  resolveCharacterActionSourceMapping,
  resolveCharacterActionSourceSample,
  resolveLayerVisualParts,
  resolveShotTimeForCharacterActionSource,
  setCharacterActionEventBlend,
  upsertCharacterActionEvent,
  type CharacterActionEvent,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ACTION = '73000000-0000-4000-8000-000000000001';
const EVENT = '73000000-0000-4000-8000-000000000002';

interface TransitionRig {
  project: Project;
  layerId: string;
  partId: string;
  action: LayeredCharacterAction;
}

function transitionRig(): TransitionRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const created = new CharacterService().createAdaptiveParts(buildProject(), { name: '过渡角色', parts });
  const characterId = created.characters.at(-1)!.id;
  const [partId] = parts.map((part) => part.partId) as [string, string];
  const placed = new LayerService().createFromAdaptiveCharacter(created, IDS.shot, characterId, { x: 650, y: 450 });
  const action: LayeredCharacterAction = {
    id: ACTION,
    name: '挥手',
    kind: 'layered',
    tracks: [{
      partId,
      property: 'transform.rotationDeg',
      keys: [0, 1000].map((timeMs) => ({
        timeMs,
        value: timeMs === 0 ? 0 : 90,
        interpolationToNext: 'linear' as const,
      })),
    }],
  };
  const base = ProjectSchema.parse({
    ...placed.project,
    characters: placed.project.characters.map((character) => character.id !== characterId ? character : {
      ...character,
      actions: [action],
    }),
  });
  const project = upsertCharacterActionEvent(base, IDS.shot, placed.layer.id, {
    actionId: ACTION, startMs: 0, endMs: 1000,
  }, () => EVENT);
  return { project, layerId: placed.layer.id, partId, action };
}

function eventOf(project: Project): CharacterActionEvent {
  return project.shots[0]!.timelineEvents.find(
    (candidate): candidate is CharacterActionEvent =>
      candidate.type === 'character-action' && candidate.id === EVENT,
  )!;
}

function partRotation(project: Project, layerId: string, partId: string, timeMs: number): number {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find((layer) => layer.id === layerId)!;
  const transform = resolveLayerVisualParts(project, shot, evaluated, timeMs)
    .parts.find((entry) => entry.partId === `${layerId}:${partId}`)!.imageTransform!;
  return Math.atan2(transform.b, transform.a) * 180 / Math.PI;
}

describe('character action segment transitions (#1523)', () => {
  it('ramps the fade envelope and multiplies it with the authored weight', () => {
    const event = { startMs: 0, endMs: 1000, weight: 0.5, fadeInMs: 200, fadeOutMs: 400 };
    expect(characterActionEventFadeWeight(event, 0)).toBeCloseTo(0, 9);
    expect(characterActionEventFadeWeight(event, 100)).toBeCloseTo(0.5, 9);
    expect(characterActionEventFadeWeight(event, 200)).toBeCloseTo(1, 9);
    expect(characterActionEventFadeWeight(event, 500)).toBeCloseTo(1, 9);
    expect(characterActionEventFadeWeight(event, 800)).toBeCloseTo(0.5, 9);
    expect(characterActionEventFadeWeight(event, 1000)).toBeCloseTo(0, 9);
    expect(characterActionEventEffectiveWeight(event, 100)).toBeCloseTo(0.25, 9);
  });

  it('fades into the underlying pose and keeps no residual after the segment ends', () => {
    const rig = transitionRig();
    const faded = setCharacterActionEventBlend(rig.project, IDS.shot, rig.layerId, EVENT, {
      fadeInMs: 500,
      fadeOutMs: 500,
    });
    expect(eventOf(faded)).toMatchObject({ fadeInMs: 500, fadeOutMs: 500 });
    expect(partRotation(faded, rig.layerId, rig.partId, 0)).toBeCloseTo(0, 6);
    expect(partRotation(faded, rig.layerId, rig.partId, 250)).toBeCloseTo(11.25, 6);
    expect(partRotation(faded, rig.layerId, rig.partId, 500)).toBeCloseTo(45, 6);
    expect(partRotation(faded, rig.layerId, rig.partId, 750)).toBeCloseTo(33.75, 6);
    expect(partRotation(faded, rig.layerId, rig.partId, 1000)).toBeCloseTo(0, 6);
  });

  it('rejects fades that do not fit inside the segment', () => {
    const rig = transitionRig();
    expect(() => setCharacterActionEventBlend(rig.project, IDS.shot, rig.layerId, EVENT, {
      fadeInMs: 600,
      fadeOutMs: 600,
    })).toThrow();
  });

  it('samples a reversed segment from the source end back to its start', () => {
    const rig = transitionRig();
    const reversed = setCharacterActionEventBlend(rig.project, IDS.shot, rig.layerId, EVENT, { reverse: true });
    expect(eventOf(reversed).reverse).toBe(true);
    expect(partRotation(reversed, rig.layerId, rig.partId, 0)).toBeCloseTo(90, 6);
    expect(partRotation(reversed, rig.layerId, rig.partId, 250)).toBeCloseTo(67.5, 6);
    expect(partRotation(reversed, rig.layerId, rig.partId, 500)).toBeCloseTo(45, 6);
    expect(partRotation(reversed, rig.layerId, rig.partId, 750)).toBeCloseTo(22.5, 6);
    // The last editable instant is the window start, not the exclusive end.
    expect(partRotation(reversed, rig.layerId, rig.partId, 999)).toBeCloseTo(0.09, 6);
    // Forward playback is untouched by the flag.
    expect(partRotation(rig.project, rig.layerId, rig.partId, 250)).toBeCloseTo(22.5, 6);
  });

  it('keeps the reverse source clock, half-open loop and inverse mapping consistent', () => {
    const rig = transitionRig();
    const reversed = applyCharacterActionEventSourceMapping(rig.project, {
      shotId: IDS.shot, layerId: rig.layerId, eventId: EVENT,
    }, { reverse: true, sourceStartMs: 0, sourceEndMs: 1000, loop: true });
    const action = rig.action;
    const event = eventOf(reversed);
    const mapping = resolveCharacterActionSourceMapping(event, action);
    expect(mapping.supported).toBe(true);
    if (!mapping.supported) return;
    expect(mapping.mapping).toMatchObject({ reverse: true, loop: true, playbackRate: 1 });
    const first = resolveCharacterActionSourceSample(event, action, 0)!;
    expect(first.continuousSourceTimeMs).toBeCloseTo(1000, 4);
    expect(first.loopIndex).toBe(0);
    const second = resolveCharacterActionSourceSample(event, action, 500)!;
    expect(second.continuousSourceTimeMs).toBeCloseTo(500, 6);
    // Each Shot instant projects back onto the source time it just showed.
    for (const shotTimeMs of [0, 250, 500, 750]) {
      const sample = resolveCharacterActionSourceSample(event, action, shotTimeMs)!;
      const inverse = resolveShotTimeForCharacterActionSource(event, mapping.mapping, sample.continuousSourceTimeMs)!;
      expect(Math.abs(inverse.shotTimeMs - shotTimeMs)).toBeLessThanOrEqual(1);
    }
    // The half-open loop never authors the exclusive terminal frame.
    const sampledEnd = resolveCharacterActionSourceSample(event, action, 0)!;
    expect(sampledEnd.sourceFrameIndex).toBeLessThanOrEqual(mapping.mapping.lastEditableFrameIndex);
  });

  it('retimes, speeds up, loops and reverses one instance without touching another', () => {
    const rig = transitionRig();
    const secondLayer = new LayerService().createFromAdaptiveCharacter(
      rig.project, IDS.shot,
      rig.project.characters.find((character) =>
        character.mode === 'adaptive-parts' && (character.actions ?? []).some((entry) => entry.id === ACTION))!.id,
      { x: 1400, y: 450 },
    );
    const twoLayers = upsertCharacterActionEvent(secondLayer.project, IDS.shot, secondLayer.layer.id, {
      actionId: ACTION, startMs: 0, endMs: 1000,
    }, () => '73000000-0000-4000-8000-000000000003');
    const edited = applyCharacterActionEventSourceMapping(twoLayers, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      eventId: EVENT,
    }, { sourceStartMs: 0, sourceEndMs: 500, playbackRate: 2, loop: true, reverse: true });
    const untouched = edited.shots[0]!.timelineEvents.find(
      (candidate): candidate is CharacterActionEvent =>
        candidate.type === 'character-action' && candidate.layerId === secondLayer.layer.id,
    )!;
    expect(untouched).not.toHaveProperty('reverse');
    expect(untouched).not.toHaveProperty('playbackRate');
    expect(partRotation(edited, secondLayer.layer.id, rig.partId, 250)).toBeCloseTo(22.5, 6);
    // The trimmed 2x reversed loop restarts its pass every 250 Shot ms.
    // A reversed 2x pass over the [0, 500] window starts on source 500 and
    // restarts every 250 Shot ms, so both instants show the same pose.
    const head = partRotation(edited, rig.layerId, rig.partId, 0);
    const nextPass = partRotation(edited, rig.layerId, rig.partId, 250);
    expect(head).toBeCloseTo(45, 6);
    expect(nextPass).toBeCloseTo(head, 6);
  });

  it('restores the legacy clock when the source mapping is reset', () => {
    const rig = transitionRig();
    const reversed = setCharacterActionEventBlend(rig.project, IDS.shot, rig.layerId, EVENT, { reverse: true });
    const reset = applyCharacterActionEventSourceMapping(reversed, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      eventId: EVENT,
    }, { reverse: false });
    expect(eventOf(reset).reverse).toBeUndefined();
    expect(partRotation(reset, rig.layerId, rig.partId, 250)).toBeCloseTo(22.5, 6);
  });
});
