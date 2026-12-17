import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProjectService } from '../../src/main/services/ProjectService';
import {
  CharacterMotionService,
  CharacterService,
  LayerService,
  ProjectSchema,
  STALE_CHARACTER_ACTION_EDIT_MESSAGE,
  applyCharacterActionEventSourceMapping,
  calibrateCharacterActionInstancePivot,
  characterActionSourceExtentMs,
  characterMotionValues,
  deleteCharacterActionEvent,
  duplicateCharacterActionForInstance,
  evaluateShotAtTime,
  frameTimeMs,
  resetCharacterActionEventSourceMapping,
  resolveCharacterActionInstanceEditForInput,
  resolveCharacterActionSourceMapping,
  resolveCharacterActionSourceSample,
  resolveLayerVisualParts,
  resolveShotTimeForCharacterActionSource,
  revertCharacterActionForInstance,
  setCharacterActionEventLoop,
  setCharacterActionEventPlaybackRate,
  setCharacterActionEventSourceRange,
  upsertCharacterActionEvent,
  writeCharacterActionInstanceValues,
  type CharacterActionEvent,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { applyDesktopAction, applyDesktopActionSource } from '../../src/renderer/shell/desktopAutomationActionSource';
import { summarizeDesktopLayerVisual } from '../../src/renderer/shell/desktopAutomationLayerVisual';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';
import { IDS, buildProject } from './domain/testProject';

const ACTION_ID = '71000000-0000-4000-8000-000000000110';
const COPY_ID = '71000000-0000-4000-8000-000000000111';
const EVENT_A = '71000000-0000-4000-8000-000000000112';
const EVENT_B = '71000000-0000-4000-8000-000000000113';
const EVENT_A2 = '71000000-0000-4000-8000-000000000114';

interface SourceRig {
  project: Project;
  characterId: string;
  layerA: string;
  layerB: string;
  armId: string;
  foreArmId: string;
  facePartId: string;
}

/**
 * One Adaptive Parts Character with a shared layered wave action (shoulder
 * rotation 0 -> 20 deg) that can be placed on two independent Character Layers.
 * Events are added per test so they can start at different Shot times.
 */
function sourceRig(options: { withFaceBinding?: boolean } = {}): SourceRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 3).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const base = new CharacterService().createAdaptiveParts(buildProject(), {
    name: 'Source time rig',
    parts,
  });
  const characterId = base.characters.at(-1)!.id;
  const [armId, foreArmId, facePartId] = parts.map((part) => part.partId) as [string, string, string];
  const first = new LayerService().createFromAdaptiveCharacter(base, IDS.shot, characterId, { x: 650, y: 450 });
  const second = new LayerService().createFromAdaptiveCharacter(first.project, IDS.shot, characterId, { x: 1400, y: 450 });
  const project = ProjectSchema.parse({
    ...second.project,
    characters: second.project.characters.map((character) => character.id !== characterId ? character : {
      ...character,
      ...(options.withFaceBinding ? {
        faceBinding: {
          targetPartId: facePartId,
          replacePartIds: [],
          anchorRect: { x: 0, y: 0, width: 10, height: 10 },
          placement: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0, flipX: false },
        },
      } : {}),
      actions: [{
        id: ACTION_ID,
        name: '招手',
        kind: 'layered' as const,
        tracks: [{
          partId: armId,
          property: 'transform.rotationDeg' as const,
          keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
            { timeMs: 1000, value: 20, interpolationToNext: 'linear' as const }],
        }],
      }],
    }),
  });
  return {
    project,
    characterId,
    layerA: first.layer.id,
    layerB: second.layer.id,
    armId,
    foreArmId,
    facePartId,
  };
}

function placeEvents(project: Project, rig: SourceRig, range: { startMs: number; endMs: number }): Project {
  let next = upsertCharacterActionEvent(project, IDS.shot, rig.layerA, {
    actionId: ACTION_ID, startMs: range.startMs, endMs: range.endMs,
  }, () => EVENT_A);
  next = upsertCharacterActionEvent(next, IDS.shot, rig.layerB, {
    actionId: ACTION_ID, startMs: range.startMs, endMs: range.endMs,
  }, () => EVENT_B);
  return next;
}

function actionEvent(project: Project, eventId: string): CharacterActionEvent {
  const event = project.shots[0]!.timelineEvents.find(
    (candidate): candidate is CharacterActionEvent =>
      candidate.type === 'character-action' && candidate.id === eventId,
  );
  if (!event) throw new Error('Missing action event fixture.');
  return event;
}

function adaptiveCharacter(project: Project, characterId: string) {
  const character = project.characters.find((candidate) => candidate.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') throw new Error('Missing adaptive character fixture.');
  return character;
}

function layeredAction(project: Project, characterId: string, actionId: string): LayeredCharacterAction {
  const character = adaptiveCharacter(project, characterId);
  const action = (character.actions ?? []).find((candidate) => candidate.id === actionId);
  if (!action || !('kind' in action)) throw new Error('Missing layered action fixture.');
  return action;
}

function shot(project: Project) {
  return project.shots[0]!;
}

function partVisual(project: Project, layerId: string, partId: string, timeMs: number) {
  const evaluated = evaluateShotAtTime(shot(project), timeMs, project).layers.find((layer) => layer.id === layerId)!;
  const parts = resolveLayerVisualParts(project, shot(project), evaluated, timeMs).parts;
  return parts.find((part) => part.partId === `${layerId}:${partId}`)!;
}

function copyForA(rig: SourceRig, project = rig.project) {
  return duplicateCharacterActionForInstance(project, {
    shotId: IDS.shot,
    layerId: rig.layerA,
    eventId: actionEvent(project, EVENT_A).id,
  }, () => COPY_ID);
}

function withSource(
  project: Project,
  rig: SourceRig,
  range: { sourceStartMs?: number; sourceEndMs?: number },
): Project {
  return setCharacterActionEventSourceRange(project, {
    shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A,
  }, range);
}

describe('character action source-time resolver (#1492)', () => {
  it('keeps legacy events on shot-time minus event start and exposes the mapping', () => {
    const rig = sourceRig();
    const project = placeEvents(rig.project, rig, { startMs: 0, endMs: 1000 });
    const action = layeredAction(project, rig.characterId, ACTION_ID);
    const start = 2000;
    const moved = upsertCharacterActionEvent(project, IDS.shot, rig.layerA, {
      actionId: ACTION_ID, startMs: start, endMs: start + 1000, eventId: EVENT_A,
    });
    const event = actionEvent(moved, EVENT_A);
    const resolved = resolveCharacterActionSourceMapping(event, action);
    expect(resolved.supported).toBe(true);
    if (!resolved.supported) return;
    expect(resolved.mapping).toMatchObject({
      sourceStartMs: 0,
      sourceEndMs: 1000,
      playbackRate: 1,
      loop: false,
      usesAuthoredSource: false,
    });
    expect(characterActionSourceExtentMs(action)).toBe(1000);
    for (const offset of [0, 42, 250, 999]) {
      const sample = resolveCharacterActionSourceSample(event, action, start + offset)!;
      expect(sample.continuousSourceTimeMs).toBe(offset);
      expect(sample.loopIndex).toBe(0);
      expect(sample.holding).toBe(false);
    }
  });

  it('evaluates Layer root motion with a layered action before and after a Part is keyed', () => {
    const rig = sourceRig();
    const project = placeEvents(rig.project, rig, { startMs: 0, endMs: 1000 });
    const layer = shot(project).layers.find(({ id }) => id === rig.layerA)!;
    const timeMs = 500;
    const before = partVisual(project, layer.id, rig.armId, timeMs);
    layer.shotMotion = { tracks: [{
      target: { kind: 'layer', layerId: layer.id },
      property: 'transform.offsetX',
      keys: [
        { timeMs: 0, value: 0, interpolationToNext: 'linear' },
        { timeMs, value: 60, interpolationToNext: 'linear' },
      ],
    }] };
    const evaluate = (candidate: Project) => evaluateShotAtTime(shot(candidate), timeMs, candidate).layers
      .find(({ id }) => id === layer.id)!;
    expect(evaluate(project).x).toBe(layer.x + 60);
    expect(partVisual(project, layer.id, rig.armId, timeMs)).toEqual(before);
    const changed = new CharacterMotionService().apply(project, {
      shotId: IDS.shot, layerId: layer.id, partId: rig.armId, timeMs, autoKey: true,
    }, { 'transform.offsetY': 30 });
    expect(evaluate(changed).x).toBe(layer.x + 60);
    expect(partVisual(changed, layer.id, rig.armId, timeMs)).not.toEqual(before);
  });

  it('maps a trimmed source window and holds the last source pose after it ends', () => {
    const rig = sourceRig();
    let project = placeEvents(rig.project, rig, { startMs: 0, endMs: 1000 });
    project = withSource(project, rig, { sourceStartMs: 500, sourceEndMs: 1000 });
    // The event still references the shared action; the window is event-scoped
    // and therefore only this segment changes.
    const event = actionEvent(project, EVENT_A);
    const shared = layeredAction(project, rig.characterId, ACTION_ID);
    const resolved = resolveCharacterActionSourceMapping(event, shared);
    expect(resolved.supported).toBe(true);
    if (!resolved.supported) return;
    expect(resolved.mapping).toMatchObject({ sourceStartMs: 500, sourceEndMs: 1000, playbackRate: 1 });
    const atStart = resolveCharacterActionSourceSample(event, shared, 0)!;
    expect(atStart.continuousSourceTimeMs).toBe(500);
    const midway = resolveCharacterActionSourceSample(event, shared, 250)!;
    expect(midway.continuousSourceTimeMs).toBe(750);
    const after = resolveCharacterActionSourceSample(event, shared, 750)!;
    expect(after.holding).toBe(true);
    expect(after.continuousSourceTimeMs).toBe(1000);
  });

  it('plays a 2x source window so Shot 2250 samples source 1000 (acceptance example)', () => {
    const rig = sourceRig();
    const project = placeEvents(rig.project, rig, { startMs: 0, endMs: 1000 });
    const withStart = upsertCharacterActionEvent(project, IDS.shot, rig.layerA, {
      actionId: ACTION_ID, startMs: 2000, endMs: 3000, eventId: EVENT_A,
    });
    const withB = upsertCharacterActionEvent(withStart, IDS.shot, rig.layerB, {
      actionId: ACTION_ID, startMs: 2000, endMs: 3000, eventId: EVENT_B,
    });
    const withRange = withSource(withB, rig, { sourceStartMs: 500, sourceEndMs: 1000 });
    const rate = setCharacterActionEventPlaybackRate(withRange, {
      shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A,
    }, 2);
    const action = layeredAction(rate, rig.characterId, ACTION_ID);
    const event = actionEvent(rate, EVENT_A);
    const resolved = resolveCharacterActionSourceMapping(event, action);
    expect(resolved.supported).toBe(true);
    if (!resolved.supported) return;
    expect(resolved.mapping.passDurationMs).toBe(250);
    const sample = resolveCharacterActionSourceSample(event, action, 2250)!;
    expect(sample.continuousSourceTimeMs).toBe(1000);
    expect(sample.sourceFrameTimeMs).toBe(1000);
    expect(sample.sourceFrameIndex).toBe(24);
    expect(sample.holding).toBe(true);
    // Formal playback consumes the mapping: the layered action samples source
    // 1000 at Shot 2250, so the 20deg terminal pose is reached.
    const evaluated = evaluateShotAtTime(shot(rate), 2250, rate).layers.find((layer) => layer.id === rig.layerA)!;
    expect(evaluated.layeredCharacterAction?.localTimeMs).toBe(1000);
    expect(evaluated.layeredCharacterAction?.mapping.lineage).toBe('authored');
  });

  it('quantizes the source clock by frame index instead of accumulating 42ms', () => {
    const rig = sourceRig();
    const project = placeEvents(rig.project, rig, { startMs: 0, endMs: 3000 });
    const action = layeredAction(project, rig.characterId, ACTION_ID);
    const baseEvent = actionEvent(project, EVENT_A);
    expect(resolveCharacterActionSourceMapping({ ...baseEvent, sourceStartMs: 1_000 }, action)).toMatchObject({
      supported: false,
    });
    let mapped = withSource(project, rig, { sourceStartMs: 500, sourceEndMs: 1000 });
    mapped = setCharacterActionEventPlaybackRate(mapped, {
      shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A,
    }, 1.5);
    const mappedAction = layeredAction(mapped, rig.characterId, ACTION_ID);
    const mappedEvent = actionEvent(mapped, EVENT_A);
    for (const offset of [0, 42, 84, 125, 250, 333, 500]) {
      const sample = resolveCharacterActionSourceSample(mappedEvent, mappedAction, offset)!;
      const expectedFrame = Math.round((sample.continuousSourceTimeMs * 24) / 1_000);
      expect(sample.sourceFrameIndex).toBe(expectedFrame);
      expect(sample.sourceFrameTimeMs).toBe(frameTimeMs(expectedFrame));
    }
  });

  it('loops half-open and reports the current cycle', () => {
    const rig = sourceRig();
    let project = placeEvents(rig.project, rig, { startMs: 0, endMs: 1500 });
    project = withSource(project, rig, { sourceStartMs: 0, sourceEndMs: 500 });
    project = setCharacterActionEventLoop(project, {
      shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A,
    }, true);
    const action = layeredAction(project, rig.characterId, ACTION_ID);
    const event = actionEvent(project, EVENT_A);
    const first = resolveCharacterActionSourceSample(event, action, 100)!;
    expect(first.loopIndex).toBe(0);
    expect(first.continuousSourceTimeMs).toBe(100);
    const boundary = resolveCharacterActionSourceSample(event, action, 500)!;
    expect(boundary.loopIndex).toBe(1);
    expect(boundary.continuousSourceTimeMs).toBe(0);
    const third = resolveCharacterActionSourceSample(event, action, 1100)!;
    expect(third.loopIndex).toBe(2);
    expect(third.continuousSourceTimeMs).toBe(100);
    expect(third.holding).toBe(false);
    // Source -> Shot inverse picks the requested cycle.
    const mapping = resolveCharacterActionSourceMapping(event, action);
    expect(mapping.supported).toBe(true);
    if (!mapping.supported) return;
    expect(resolveShotTimeForCharacterActionSource(event, mapping.mapping, 100, 0)!.shotTimeMs).toBe(100);
    expect(resolveShotTimeForCharacterActionSource(event, mapping.mapping, 100, 1)!.shotTimeMs).toBe(600);
    expect(resolveShotTimeForCharacterActionSource(event, mapping.mapping, 100, 9)).toBeNull();
  });

  it('degrades unsupported authored mappings with a reason instead of guessing', () => {
    const rig = sourceRig();
    const project = placeEvents(rig.project, rig, { startMs: 0, endMs: 1000 });
    const action = layeredAction(project, rig.characterId, ACTION_ID);
    const baseEvent = actionEvent(project, EVENT_A);
    expect(resolveCharacterActionSourceMapping({ ...baseEvent, sourceStartMs: 900, sourceEndMs: 1500 }, action)).toMatchObject({
      supported: false,
    });
    expect(resolveCharacterActionSourceMapping({ ...baseEvent, sourceStartMs: 500, sourceEndMs: 500 }, action)).toMatchObject({
      supported: false,
    });
    expect(resolveCharacterActionSourceMapping({ ...baseEvent, playbackRate: 0 }, action)).toMatchObject({
      supported: false,
    });
    // Playback never crashes on a stale hand-edited mapping: it falls back to the
    // historical shot-local time.
    const stale = {
      ...shot(project),
      timelineEvents: shot(project).timelineEvents.map((event) =>
        event.id === EVENT_A
          ? { ...event, sourceStartMs: 900, sourceEndMs: 1500 }
          : event),
    };
    const evaluated = evaluateShotAtTime(stale, 250, project).layers.find((layer) => layer.id === rig.layerA)!;
    expect(evaluated.layeredCharacterAction?.localTimeMs).toBe(250);
  });
});

describe('character action source-time editing (#1492)', () => {
  it('only changes the referenced source window, playback rate and loop on one event', () => {
    const rig = sourceRig();
    let project = placeEvents(rig.project, rig, { startMs: 0, endMs: 1000 });
    const before = project;
    project = withSource(project, rig, { sourceStartMs: 500, sourceEndMs: 1000 });
    expect(actionEvent(project, EVENT_A)).toMatchObject({
      sourceStartMs: 500,
      sourceEndMs: 1000,
      startMs: 0,
      endMs: 1000,
    });
    expect(actionEvent(project, EVENT_B).sourceStartMs).toBeUndefined();
    project = setCharacterActionEventPlaybackRate(project, {
      shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A,
    }, 2);
    expect(actionEvent(project, EVENT_A).playbackRate).toBe(2);
    project = setCharacterActionEventLoop(project, {
      shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A,
    }, true);
    expect(actionEvent(project, EVENT_A).loop).toBe(true);
    // Moving the whole segment only changes its Shot position: the referenced
    // source window and rate survive the move.
    project = upsertCharacterActionEvent(project, IDS.shot, rig.layerA, {
      actionId: ACTION_ID, startMs: 1500, endMs: 2500, eventId: EVENT_A,
    });
    expect(actionEvent(project, EVENT_A)).toMatchObject({
      startMs: 1500,
      endMs: 2500,
      sourceStartMs: 500,
      sourceEndMs: 1000,
      playbackRate: 2,
      loop: true,
    });
    const cleared = resetCharacterActionEventSourceMapping(project, {
      shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A,
    });
    expect(actionEvent(cleared, EVENT_A).sourceStartMs).toBeUndefined();
    expect(actionEvent(cleared, EVENT_A).sourceEndMs).toBeUndefined();
    expect(actionEvent(cleared, EVENT_A).playbackRate).toBeUndefined();
    expect(actionEvent(cleared, EVENT_A).loop).toBeUndefined();
    expect((before.shots[0]!.timelineEvents.find((event) => event.id === EVENT_A) as CharacterActionEvent | undefined)?.sourceStartMs).toBeUndefined();
  });

  it('rejects illegal source ranges, stale references and baked actions', () => {
    const rig = sourceRig();
    const project = placeEvents(rig.project, rig, { startMs: 0, endMs: 1000 });
    const address = { shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A };
    expect(() => setCharacterActionEventSourceRange(project, address, { sourceStartMs: 900, sourceEndMs: 1500 }))
      .toThrow(/源片段/);
    expect(() => setCharacterActionEventSourceRange(project, address, { sourceStartMs: 500, sourceEndMs: 500 }))
      .toThrow(/源片段/);
    expect(() => setCharacterActionEventPlaybackRate(project, address, 0)).toThrow(/播放速率/);
    expect(() => setCharacterActionEventPlaybackRate(project, address, 100)).toThrow(/播放速率/);
    expect(() => setCharacterActionEventSourceRange(project, { ...address, expectedActionId: COPY_ID }, {}))
      .toThrow(/动作段引用已变化/);
    expect(() => setCharacterActionEventSourceRange(project, { ...address, eventId: EVENT_B }, {}))
      .toThrow(/已不存在/);
    expect(resolveCharacterActionInstanceEditForInput(project, {
      shotId: IDS.shot, layerId: rig.layerA, timeMs: 1500,
    })).toBeUndefined();
  });

  it('writes edits on the source frame grid and leaves the shared source and B untouched', () => {
    const rig = sourceRig();
    let project = placeEvents(rig.project, rig, { startMs: 2000, endMs: 3000 });
    project = copyForA(rig, project).project;
    project = withSource(project, rig, { sourceStartMs: 500, sourceEndMs: 1000 });
    project = setCharacterActionEventPlaybackRate(project, {
      shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A,
    }, 2);
    const motion = new CharacterMotionService();
    const beforeB = new Map([2042, 2083, 2125].map((timeMs) => [timeMs, partVisual(project, rig.layerB, rig.armId, timeMs)]));
    const sourceBefore = layeredAction(project, rig.characterId, ACTION_ID);
    let edited = project;
    for (const [index, timeMs] of [2042, 2083, 2125].entries()) {
      edited = motion.apply(edited, {
        shotId: IDS.shot, layerId: rig.layerA, partId: rig.armId, timeMs, autoKey: true,
      }, { 'transform.rotationDeg': [15, 45, 10][index]! });
    }
    const copy = layeredAction(edited, rig.characterId, COPY_ID);
    const armTrack = copy.tracks.find((track) => track.partId === rig.armId && track.property === 'transform.rotationDeg')!;
    // 2x mapping: Shot 2042/2083/2125 -> source 584/666/750 -> frames 14/16/18.
    expect(armTrack.keys.map((key) => key.timeMs)).toEqual([0, 583, 667, 750, 1000]);
    expect(armTrack.keys.slice(1).map((key) => key.value)).toEqual([15, 45, 10, 20]);
    // The shared source action and the other Layer still play the original wave.
    expect(layeredAction(edited, rig.characterId, ACTION_ID)).toEqual(sourceBefore);
    for (const [timeMs, visual] of beforeB) {
      expect(partVisual(edited, rig.layerB, rig.armId, timeMs)).toEqual(visual);
    }
    // The formatted Layer clip is never used as the competing source for this Part.
    const editedLayerA = shot(edited).layers.find((layer) => layer.id === rig.layerA)!;
    expect(editedLayerA.shotMotion?.tracks ?? []).toEqual([]);
    // Out-of-segment playback and the protected face Part stay intact.
    expect(partVisual(edited, rig.layerA, rig.facePartId, 1500)).toEqual(partVisual(project, rig.layerA, rig.facePartId, 1500));
    const resolved = resolveCharacterActionInstanceEditForInput(edited, {
      shotId: IDS.shot, layerId: rig.layerA, timeMs: 2083,
    })!;
    expect(resolved.sourceFrameIndex).toBe(16);
    expect(resolved.sourceFrameTimeMs).toBe(667);
    expect(characterMotionValues(edited, {
      shotId: IDS.shot, layerId: rig.layerA, partId: rig.armId, timeMs: 2083, autoKey: true,
    })['transform.rotationDeg']).toBe(45);
  });

  it('keeps an explicit Shot edit separate from the private source and rejects a stale explicit source', () => {
    const rig = sourceRig();
    const project = copyForA(rig, placeEvents(rig.project, rig, { startMs: 2000, endMs: 3000 })).project;
    const input = { shotId: IDS.shot, layerId: rig.layerA, partId: rig.armId, timeMs: 2500, autoKey: true };
    const source = resolveCharacterActionInstanceEditForInput(project, input)!;
    const service = new CharacterMotionService();
    const changed = service.apply(project, { ...input, actionEdit: null }, { 'transform.rotationDeg': 45 });
    expect(characterMotionValues(changed, { ...input, actionEdit: null })['transform.rotationDeg']).toBe(45);
    expect(layeredAction(changed, rig.characterId, COPY_ID)).toEqual(layeredAction(project, rig.characterId, COPY_ID));
    expect(() => service.apply(changed, {
      ...input, actionEdit: { ...source, eventId: EVENT_B },
    }, { 'transform.rotationDeg': 90 })).toThrow(STALE_CHARACTER_ACTION_EDIT_MESSAGE);
  });

  it('applies a looped edit to every cycle of the same private copy', () => {
    const rig = sourceRig();
    let project = placeEvents(rig.project, rig, { startMs: 0, endMs: 1500 });
    project = copyForA(rig, project).project;
    project = withSource(project, rig, { sourceStartMs: 0, sourceEndMs: 500 });
    project = setCharacterActionEventLoop(project, {
      shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A,
    }, true);
    const beforeCycle0 = partVisual(project, rig.layerA, rig.armId, 125);
    const edited = new CharacterMotionService().apply(project, {
      shotId: IDS.shot, layerId: rig.layerA, partId: rig.armId, timeMs: 625, autoKey: true,
    }, { 'transform.rotationDeg': 33 });
    const afterCycle0 = partVisual(edited, rig.layerA, rig.armId, 125);
    const afterCycle1 = partVisual(edited, rig.layerA, rig.armId, 625);
    expect(afterCycle0).toEqual(afterCycle1);
    expect(afterCycle0).not.toEqual(beforeCycle0);
    expect(partVisual(edited, rig.layerB, rig.armId, 100)).toEqual(partVisual(project, rig.layerB, rig.armId, 100));
  });

  it('seeds a new source track from the mapped source-0 pose, not from the trimmed start', () => {
    const rig = sourceRig();
    let project = placeEvents(rig.project, rig, { startMs: 2000, endMs: 3000 });
    const motion = new CharacterMotionService();
    // Author a base clip track for the forearm outside the action segment.
    project = motion.apply(project, {
      shotId: IDS.shot, layerId: rig.layerA, partId: rig.foreArmId, timeMs: 1500, autoKey: true,
    }, { 'transform.rotationDeg': 15 });
    project = motion.apply(project, {
      shotId: IDS.shot, layerId: rig.layerA, partId: rig.foreArmId, timeMs: 2500, autoKey: true,
    }, { 'transform.rotationDeg': 40 });
    project = copyForA(rig, project).project;
    // Trim to source [500, 1500] would exceed the shared action extent (1000).
    project = withSource(project, rig, { sourceStartMs: 500, sourceEndMs: 1000 });
    const edit = resolveCharacterActionInstanceEditForInput(project, {
      shotId: IDS.shot, layerId: rig.layerA, timeMs: 2250,
    })!;
    const edited = writeCharacterActionInstanceValues(project, edit, rig.foreArmId, {
      'transform.rotationDeg': 30,
    });
    const copy = layeredAction(edited, rig.characterId, COPY_ID);
    const track = copy.tracks.find((candidate) => candidate.partId === rig.foreArmId && candidate.property === 'transform.rotationDeg')!;
    // Source 0 maps to Shot 1500 at rate 1; the trimmed start (Shot 2000) must not
    // impersonate the original source initial pose.
    expect(track.keys[0]).toMatchObject({ timeMs: 0, value: 15 });
    expect(track.keys.at(-1)).toMatchObject({ value: 30 });
  });

  it('retimes, deletes, pastes and eases source keys on the formal copy instead of the Layer clip', () => {
    const rig = sourceRig();
    let project = placeEvents(rig.project, rig, { startMs: 2000, endMs: 3000 });
    project = copyForA(rig, project).project;
    const motion = new CharacterMotionService();
    // Ease the outgoing interval of the 0ms seed key while the event still uses
    // the legacy mapping (Shot 2000 -> source 0).
    const eased = motion.setCompositeKeyEasing(project, {
      shotId: IDS.shot, layerId: rig.layerA, partId: rig.armId, timeMs: 2000, interpolationToNext: 'ease-in-out',
    });
    const easedTrack = layeredAction(eased, rig.characterId, COPY_ID).tracks[0]!;
    expect(easedTrack.keys[0]!.interpolationToNext).toBe('ease-in-out');
    expect(layeredAction(eased, rig.characterId, ACTION_ID).tracks[0]!.keys[0]!.interpolationToNext).toBe('linear');
    // Trim to source [500, 1000): Shot 2500 lands on the held terminal source pose.
    const trimmed = withSource(eased, rig, { sourceStartMs: 500, sourceEndMs: 1000 });
    const editBefore = resolveCharacterActionInstanceEditForInput(trimmed, {
      shotId: IDS.shot, layerId: rig.layerA, timeMs: 2500,
    })!;
    expect(editBefore.sourceFrameTimeMs).toBe(1000);
    // Drag the terminal source key left by two Shot frames (source 1000 -> 917).
    const retimed = motion.retimeCompositeKey(trimmed, {
      shotId: IDS.shot, layerId: rig.layerA, partId: rig.armId, fromTimeMs: 2500, toTimeMs: 2417,
    });
    const retimedTrack = layeredAction(retimed, rig.characterId, COPY_ID).tracks[0]!;
    expect(retimedTrack.keys.map((key) => key.timeMs)).toEqual([0, 917]);
    // Paste a full pose at source 833 (Shot 2333 under the trimmed mapping).
    const pasted = motion.pasteCompositePose(retimed, {
      shotId: IDS.shot, layerId: rig.layerA, partId: rig.armId, targetTimeMs: 2333,
      pose: {
        'transform.offsetX': 1, 'transform.offsetY': 2, 'transform.rotationDeg': 7,
        'transform.scaleX': 1.1, 'transform.scaleY': 1.1,
      },
    });
    const pastedTracks = layeredAction(pasted, rig.characterId, COPY_ID).tracks.filter((track) => track.partId === rig.armId);
    expect(pastedTracks.map((track) => track.property).sort()).toEqual([
      'transform.offsetX', 'transform.offsetY', 'transform.rotationDeg', 'transform.scaleX', 'transform.scaleY',
    ]);
    expect(pastedTracks.find((track) => track.property === 'transform.rotationDeg')!.keys.some((key) => key.value === 7)).toBe(true);
    // Delete the retimed key at source 917: 0ms survives and at least two keys stay.
    const deleted = motion.deleteCompositeKey(pasted, {
      shotId: IDS.shot, layerId: rig.layerA, partId: rig.armId, timeMs: 2417,
    });
    const deletedTrack = layeredAction(deleted, rig.characterId, COPY_ID).tracks.find(
      (track) => track.partId === rig.armId && track.property === 'transform.rotationDeg')!;
    expect(deletedTrack.keys.length).toBeGreaterThanOrEqual(2);
    expect(deletedTrack.keys[0]!.timeMs).toBe(0);
    expect(deletedTrack.keys.some((key) => key.timeMs === 917)).toBe(false);
    // Legacy Layer clip and the shared source stay untouched by every operation.
    expect(shot(deleted).layers.find((layer) => layer.id === rig.layerA)!.shotMotion?.tracks ?? []).toEqual([]);
    expect(layeredAction(deleted, rig.characterId, ACTION_ID)).toEqual(layeredAction(project, rig.characterId, ACTION_ID));
  });

  it('calibrates the pivot on the private copy only, through the existing compensation matrix', () => {
    const rig = sourceRig();
    let project = placeEvents(rig.project, rig, { startMs: 0, endMs: 1000 });
    project = copyForA(rig, project).project;
    const before = {
      a: partVisual(project, rig.layerA, rig.armId, 500),
      b: partVisual(project, rig.layerB, rig.armId, 500),
    };
    const characterPivot = adaptiveCharacter(project, rig.characterId)
      .parts.find((part) => part.partId === rig.armId)!.restTransform;
    const calibrated = calibrateCharacterActionInstancePivot(project, {
      shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A,
    }, rig.armId, { x: 40, y: 10 });
    const copy = layeredAction(calibrated, rig.characterId, COPY_ID);
    expect(copy.partPivotOffsets).toEqual([{ partId: rig.armId, offset: { x: 40, y: 10 } }]);
    expect(layeredAction(calibrated, rig.characterId, ACTION_ID).partPivotOffsets).toBeUndefined();
    expect(partVisual(calibrated, rig.layerA, rig.armId, 500)).not.toEqual(before.a);
    expect(partVisual(calibrated, rig.layerB, rig.armId, 500)).toEqual(before.b);
    // The calibration affects every time inside the same private copy.
    expect(partVisual(calibrated, rig.layerA, rig.armId, 250)).not.toEqual(partVisual(project, rig.layerA, rig.armId, 250));
    expect(adaptiveCharacter(calibrated, rig.characterId)
      .parts.find((part) => part.partId === rig.armId)!.restTransform).toEqual(characterPivot);
    expect(() => calibrateCharacterActionInstancePivot(calibrated, {
      shotId: IDS.shot, layerId: rig.layerB, eventId: EVENT_B,
    }, rig.armId, { x: 1, y: 1 })).toThrow(/独立副本/);
  });

  it('cleans up only unreferenced private copies when an event is deleted or restored', () => {
    const rig = sourceRig();
    let project = placeEvents(rig.project, rig, { startMs: 0, endMs: 1000 });
    project = copyForA(rig, project).project;
    expect(layeredAction(project, rig.characterId, COPY_ID)).toBeDefined();
    const deleted = deleteCharacterActionEvent(project, IDS.shot, rig.layerA, EVENT_A);
    expect(shot(deleted).timelineEvents.some((event) => event.id === EVENT_A)).toBe(false);
    const actions = deleted.characters.find((candidate) => candidate.id === rig.characterId)!.actions ?? [];
    expect(actions.some((action) => action.id === COPY_ID)).toBe(false);
    // The shared origin survives for Layer B.
    expect(actions.some((action) => action.id === ACTION_ID)).toBe(true);
    expect(actionEvent(deleted, EVENT_B).actionId).toBe(ACTION_ID);
    // Restoring a copy that still has another reference is not deleted.
    const twoEvents = upsertCharacterActionEvent(project, IDS.shot, rig.layerA, {
      actionId: COPY_ID, startMs: 1500, endMs: 2500,
    }, () => EVENT_A2);
    const removed = deleteCharacterActionEvent(twoEvents, IDS.shot, rig.layerA, EVENT_A);
    expect(removed.characters.find((candidate) => candidate.id === rig.characterId)!.actions!
      .some((action) => action.id === COPY_ID)).toBe(true);
    const reverted = revertCharacterActionForInstance(twoEvents, {
      shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A,
    });
    expect(actionEvent(reverted, EVENT_A).actionId).toBe(ACTION_ID);
    expect(reverted.characters.find((candidate) => candidate.id === rig.characterId)!.actions!
      .some((action) => action.id === COPY_ID)).toBe(true);
  });

  it('re-clones a shared private copy for exactly one segment when the user asks for that segment', () => {
    const rig = sourceRig();
    let project = placeEvents(rig.project, rig, { startMs: 0, endMs: 1000 });
    project = copyForA(rig, project).project;
    project = upsertCharacterActionEvent(project, IDS.shot, rig.layerA, {
      actionId: COPY_ID, startMs: 1500, endMs: 2500,
    }, () => EVENT_A2);
    const sourceBefore = layeredAction(project, rig.characterId, ACTION_ID);
    const oldCopy = layeredAction(project, rig.characterId, COPY_ID);
    let cloneCount = 0;
    const cloned = duplicateCharacterActionForInstance(project, {
      shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A,
    }, () => `71000000-0000-4000-8000-00000000012${++cloneCount}`).project;
    const actions = adaptiveCharacter(cloned, rig.characterId).actions ?? [];
    const copies = actions.filter((action): action is LayeredCharacterAction => 'kind' in action && Boolean(action.instanceScope));
    expect(copies).toHaveLength(2);
    const nextCopyId = actions.find((action) => action.id !== COPY_ID && 'kind' in action && Boolean(action.instanceScope))!.id;
    expect(actionEvent(cloned, EVENT_A).actionId).toBe(nextCopyId);
    expect(actionEvent(cloned, EVENT_A2).actionId).toBe(COPY_ID);
    const nextCopy = layeredAction(cloned, rig.characterId, nextCopyId);
    expect(nextCopy.originActionId).toBe(ACTION_ID);
    expect(nextCopy.instanceScope).toEqual({ layerId: rig.layerA });
    expect(nextCopy.tracks).toEqual(oldCopy.tracks);
    expect(layeredAction(cloned, rig.characterId, ACTION_ID)).toEqual(sourceBefore);
  });

  it('refuses local source-time edits on a baked full-image action', () => {
    const fixture = characterPartAnimationFixture();
    const bakedActionId = '71000000-0000-4000-8000-000000000131';
    const bakedProject = ProjectSchema.parse({
      ...fixture.project,
      characters: fixture.project.characters.map((character) => character.id !== fixture.characterId ? character : {
        ...character,
        actions: [{
          id: bakedActionId,
          name: '整图挥手',
          animationId: fixture.project.animations[0]!.id,
          placement: { offsetX: 0, offsetY: 0, scale: 1 },
        }],
      }),
    });
    const withEvent = upsertCharacterActionEvent(bakedProject, IDS.shot, fixture.layerId, {
      actionId: bakedActionId, startMs: 0, endMs: 500,
    }, () => '71000000-0000-4000-8000-000000000132');
    const address = { shotId: IDS.shot, layerId: fixture.layerId, eventId: '71000000-0000-4000-8000-000000000132' };
    expect(() => setCharacterActionEventSourceRange(withEvent, address, { sourceStartMs: 0 }))
      .toThrow(/整图动作不支持局部修改/);
    expect(() => setCharacterActionEventPlaybackRate(withEvent, address, 2))
      .toThrow(/整图动作不支持局部修改/);
    expect(() => calibrateCharacterActionInstancePivot(withEvent, address, '71000000-0000-4000-8000-000000000001', { x: 1, y: 1 }))
      .toThrow(/整图动作不支持局部修改|独立副本/);
  });

  it('keeps legacy projects without additive fields byte-identical', () => {
    const rig = sourceRig();
    const project = placeEvents(rig.project, rig, { startMs: 0, endMs: 1000 });
    for (const event of project.shots[0]!.timelineEvents) {
      expect(event).not.toHaveProperty('sourceStartMs');
      expect(event).not.toHaveProperty('sourceEndMs');
      expect(event).not.toHaveProperty('playbackRate');
      expect(event).not.toHaveProperty('loop');
    }
    const evaluated = evaluateShotAtTime(shot(project), 250, project).layers.find((layer) => layer.id === rig.layerA)!;
    expect(evaluated.layeredCharacterAction).toMatchObject({
      localTimeMs: 250,
      sourceFrameTimeMs: 250,
      loopIndex: 0,
      holding: false,
    });
    expect(evaluated.layeredCharacterAction?.mapping.lineage).toBe('legacy');
  });
});

describe('character action source-time persistence (#1492)', () => {
  it('round-trips the source window, loop and instance keys through Save / Reopen', async () => {
    const rig = sourceRig();
    let project = placeEvents(rig.project, rig, { startMs: 2000, endMs: 3000 });
    project = copyForA(rig, project).project;
    project = withSource(project, rig, { sourceStartMs: 500, sourceEndMs: 1000 });
    project = setCharacterActionEventPlaybackRate(project, {
      shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A,
    }, 2);
    project = setCharacterActionEventLoop(project, {
      shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A,
    }, true);
    project = new CharacterMotionService().apply(project, {
      shotId: IDS.shot, layerId: rig.layerA, partId: rig.armId, timeMs: 2083, autoKey: true,
    }, { 'transform.rotationDeg': 45 });
    expect(ProjectSchema.parse(JSON.parse(JSON.stringify(project)))).toEqual(project);
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'panda-1492-source-'));
    try {
      const root = path.join(tempDir, 'source-time.pandastage');
      await mkdir(root);
      await writeFile(path.join(root, 'project.json'), JSON.stringify(project));
      await new ProjectService().save(root, project, 1);
      const reopened = (await new ProjectService().open(root)).project;
      expect(reopened).toEqual(project);
      for (const timeMs of [2000, 2042, 2083, 2125, 2917]) {
        expect(evaluateShotAtTime(shot(reopened), timeMs, reopened).layers.find((layer) => layer.id === rig.layerA))
          .toEqual(evaluateShotAtTime(shot(project), timeMs, project).layers.find((layer) => layer.id === rig.layerA));
        expect(partVisual(reopened, rig.layerA, rig.armId, timeMs))
          .toEqual(partVisual(project, rig.layerA, rig.armId, timeMs));
      }
      // Layer B keeps the shared source throughout the reopen.
      expect(partVisual(reopened, rig.layerB, rig.armId, 2083))
        .toEqual(partVisual(project, rig.layerB, rig.armId, 2083));
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('character action source-time validator (#1492)', () => {
  it('rejects an illegal persisted source window at the schema boundary', () => {
    const rig = sourceRig();
    const project = placeEvents(rig.project, rig, { startMs: 0, endMs: 1000 });
    const raw = JSON.parse(JSON.stringify(project)) as {
      shots: { timelineEvents: Record<string, unknown>[] }[];
    };
    const event = raw.shots[0]!.timelineEvents.find((candidate) => candidate.id === EVENT_A)!;
    // The authored start exceeds the referenced action extent, so the persisted
    // project must not load a guessed window.
    event.sourceStartMs = 1_500;
    event.sourceEndMs = 2_000;
    expect(() => ProjectSchema.parse(raw)).toThrow(/Invalid character action source window/);
  });

  it('rejects baked actions that carry local source-time fields', () => {
    const fixture = characterPartAnimationFixture();
    const bakedActionId = '71000000-0000-4000-8000-000000000141';
    const bakedProject = ProjectSchema.parse({
      ...fixture.project,
      characters: fixture.project.characters.map((character) => character.id !== fixture.characterId ? character : {
        ...character,
        actions: [{
          id: bakedActionId,
          name: '整图挥手',
          animationId: fixture.project.animations[0]!.id,
          placement: { offsetX: 0, offsetY: 0, scale: 1 },
        }],
      }),
    });
    const withEvent = upsertCharacterActionEvent(bakedProject, IDS.shot, fixture.layerId, {
      actionId: bakedActionId, startMs: 0, endMs: 500,
    }, () => '71000000-0000-4000-8000-000000000142');
    const raw = JSON.parse(JSON.stringify(withEvent)) as {
      shots: { timelineEvents: Record<string, unknown>[] }[];
    };
    raw.shots[0]!.timelineEvents[0]!.playbackRate = 2;
    expect(() => ProjectSchema.parse(raw)).toThrow(/Baked character actions do not support/);
  });
});

describe('Expansion #1772 ordinary Part action blend', () => {
  it('blends both edit paths per channel, independently of placement order, and shares the export pose', () => {
    const rig = sourceRig();
    const source = layeredAction(rig.project, rig.characterId, ACTION_ID);
    const constant = (id: string, name: string, value: number) => ({
      ...source, id, name,
      tracks: source.tracks.map(track => ({ ...track, keys: track.keys.map(key => ({ ...key, value })) })),
    });
    const base = ProjectSchema.parse({ ...rig.project, characters: rig.project.characters.map(character =>
      character.id === rig.characterId ? { ...character, actions: [
        constant(ACTION_ID, 'Walk', 20), constant(COPY_ID, 'Wave', 80),
      ] } : character) });
    const angle = (project: Project, exportSample = false) => {
      const current = shot(project);
      const frame = exportSample ? evaluateExportShotAtTime(project, current, 500)
        : evaluateShotAtTime(current, 500, project);
      const layer = frame.layers.find(layer => layer.id === rig.layerA)!;
      const part = resolveLayerVisualParts(project, current, layer, 500).parts
        .find(part => part.partId === `${rig.layerA}:${rig.armId}`)!;
      return Math.atan2(part.imageTransform!.b, part.imageTransform!.a) * 180 / Math.PI;
    };
    for (const [first, second] of [[ACTION_ID, COPY_ID], [COPY_ID, ACTION_ID]] as const) {
      for (const weight of [0.5, 1]) {
        const range = { startMs: 0, endMs: 1000, weight };
        const authored = upsertCharacterActionEvent(base, IDS.shot, rig.layerA, { actionId: first, ...range }, () => EVENT_A);
        const result = applyDesktopAction(authored, {
          name: 'action.edit', shotId: IDS.shot, layerId: rig.layerA, expectedRevision: 0,
          session: { sessionId: EVENT_A, projectId: authored.id, instanceId: 1 },
          edit: { kind: 'place', actionId: second, ...range },
        });
        const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)));
        expect(angle(reopened)).toBeCloseTo(50);
        expect(angle(reopened, true)).toBeCloseTo(50);
        expect(summarizeDesktopLayerVisual(reopened, shot(reopened), shot(reopened).layers.find(layer => layer.id === rig.layerA)!, 500)
          .evaluated?.actionContributions).toHaveLength(2);
        expect(angle(deleteCharacterActionEvent(reopened, IDS.shot, rig.layerA, result.value.eventId!)))
          .toBeCloseTo((first === ACTION_ID ? 20 : 80) * weight);
      }
    }
    const quiet = upsertCharacterActionEvent(base, IDS.shot, rig.layerA,
      { actionId: COPY_ID, startMs: 0, endMs: 1000, weight: 0 }, () => EVENT_A);
    expect(angle(quiet)).toBeCloseTo(0);
  });
});

it.each([false, true])('round-trips the first source frame in a fractional loop seam (reverse %s)', reverse => {
  const rig = sourceRig();
  const action = layeredAction(rig.project, rig.characterId, ACTION_ID);
  const event = { startMs: 0, endMs: 2500, sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 1.5,
    loop: true, loopCount: 3, reverse };
  const mapping = resolveCharacterActionSourceMapping(event, action);
  if (!mapping.supported) throw new Error('Expected editable source mapping');
  const frame = reverse ? 23 : 0;
  const projected = resolveShotTimeForCharacterActionSource(event, mapping.mapping, frameTimeMs(frame), 2);
  expect(projected).toEqual({ shotTimeMs: 1334, loopIndex: 2 });
  expect(resolveCharacterActionSourceSample(event, action, projected!.shotTimeMs)).toMatchObject({ loopIndex: 2, sourceFrameIndex: frame });
});

it('addresses a selected private source in the second overlapping segment and rejects a stale loop or action', () => {
  const rig = sourceRig();
  const base = placeEvents(rig.project, rig, { startMs: 0, endMs: 2500 });
  const overlapped = upsertCharacterActionEvent(base, IDS.shot, rig.layerA, {
    actionId: ACTION_ID, startMs: 0, endMs: 2500,
  }, () => EVENT_A2);
  const address = { shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A2 };
  const copy = duplicateCharacterActionForInstance(overlapped, address, () => COPY_ID).project;
  const loop = setCharacterActionEventLoop(copy, address, true);
  const target = { shotId: IDS.shot, layerId: rig.layerA, timeMs: 1250, actionEdit: {
    eventId: EVENT_A2, actionId: COPY_ID, localTimeMs: 250, sourceTimeMs: 250, loopIndex: 1,
  } };
  const resolved = resolveCharacterActionInstanceEditForInput(loop, target)!;
  expect(resolved.event.id).toBe(EVENT_A2);
  expect(resolved.loopIndex).toBe(1);
  expect(resolveCharacterActionInstanceEditForInput(loop, { ...target, actionEdit: { ...target.actionEdit, loopIndex: 0 } })).toBeUndefined();
  const written = writeCharacterActionInstanceValues(loop, resolved, rig.armId, { 'transform.rotationDeg': 65 });
  expect(layeredAction(written, rig.characterId, COPY_ID).tracks[0]!.keys).toContainEqual(expect.objectContaining({ timeMs: 250, value: 65 }));
  expect(layeredAction(written, rig.characterId, ACTION_ID)).toEqual(layeredAction(base, rig.characterId, ACTION_ID));
  expect(actionEvent(written, EVENT_A)).toEqual(actionEvent(base, EVENT_A));
  const reattached = revertCharacterActionForInstance(written, address);
  expect(resolveCharacterActionInstanceEditForInput(reattached, target)).toBeUndefined();
});

it('does not give a masked action the head anchor or expose a false channel driver', () => {
  const rig = sourceRig({ withFaceBinding: true });
  const original = layeredAction(rig.project, rig.characterId, ACTION_ID);
  const authored = ProjectSchema.parse({ ...rig.project, characters: rig.project.characters.map(character =>
    character.id !== rig.characterId ? character : { ...character,
      actions: [{ ...original, headAnchorPartId: rig.armId, partPivotOffsets: [{ partId: rig.armId, offset: { x: 12, y: 20 } }] }],
    }) });
  const muted = upsertCharacterActionEvent(authored, IDS.shot, rig.layerA, {
    actionId: ACTION_ID, startMs: 0, endMs: 1000,
    blend: { mask: { partIds: [rig.foreArmId], boneIds: [], includeBoneDescendants: false } },
  }, () => EVENT_A);
  const frame = (project: Project) => evaluateShotAtTime(shot(project), 500, project).layers.find(layer => layer.id === rig.layerA)!;
  const visual = (project: Project) => resolveLayerVisualParts(project, shot(project), frame(project), 500).parts
    .map(part => [part.partId, part.imageTransform]);
  expect(visual(muted)).toEqual(visual(authored));
  const state = summarizeDesktopLayerVisual(muted, shot(muted), shot(muted).layers.find(layer => layer.id === rig.layerA)!, 500);
  expect(state.evaluated?.actionChannels).toEqual([]);
});

it('uses independent crossfade curves in the formal frame and retains them through a move and reopen', () => {
  const rig = sourceRig();
  const wave = layeredAction(rig.project, rig.characterId, ACTION_ID);
  const base = ProjectSchema.parse({ ...rig.project, characters: rig.project.characters.map(character =>
    character.id !== rig.characterId ? character : { ...character, actions: [
      { ...wave, tracks: wave.tracks.map(track => ({ ...track, keys: track.keys.map(key => ({ ...key, value: 20 })) })) },
      { ...wave, id: COPY_ID, name: 'Second', tracks: wave.tracks.map(track => ({ ...track,
        keys: track.keys.map(key => ({ ...key, value: 80 })) })) },
    ] }) });
  const first = upsertCharacterActionEvent(base, IDS.shot, rig.layerA, { actionId: ACTION_ID, startMs: 0, endMs: 1500,
    blend: { fadeOutMs: 1000, fadeOutCurve: { interpolation: 'linear' } } }, () => EVENT_A);
  const place = (interpolation: 'linear' | 'ease-in') => upsertCharacterActionEvent(first, IDS.shot, rig.layerA, {
    actionId: COPY_ID, startMs: 500, endMs: 2000, weight: 0.8,
    blend: { fadeInMs: 1000, fadeInCurve: { interpolation }, fadeOutMs: 200, fadeOutCurve: { interpolation: 'ease-out' } },
  }, () => EVENT_A2);
  const angle = (project: Project, timeMs: number) => {
    const transform = partVisual(project, rig.layerA, rig.armId, timeMs).imageTransform!;
    return Math.atan2(transform.b, transform.a) * 180 / Math.PI;
  };
  const eased = place('ease-in');
  expect(angle(place('linear'), 1000)).toBeCloseTo(42);
  expect(angle(eased, 1000)).toBeLessThan(42);
  const moved = upsertCharacterActionEvent(eased, IDS.shot, rig.layerA,
    { eventId: EVENT_A2, actionId: COPY_ID, startMs: 750, endMs: 2250 });
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(moved)));
  expect(actionEvent(saved, EVENT_A2)).toMatchObject({ fadeInMs: 1000, fadeOutMs: 200, weight: 0.8,
    fadeInCurve: { interpolation: 'ease-in' }, fadeOutCurve: { interpolation: 'ease-out' } });
});

it('lands a reversed two-speed staircase on the same authored frame for inspector and render', () => {
  const rig = sourceRig();
  const base = placeEvents(rig.project, rig, { startMs: 0, endMs: 2000 });
  const staged = ProjectSchema.parse({ ...base, characters: base.characters.map(row => row.id !== rig.characterId ? row : {
    ...row, actions: [{ ...layeredAction(base, rig.characterId, ACTION_ID), tracks: [{
      partId: rig.armId, property: 'transform.rotationDeg', keys: [
        { timeMs: 0, value: 0, interpolationToNext: 'step' },
        { timeMs: frameTimeMs(63), value: 10, interpolationToNext: 'step' },
        { timeMs: 3000, value: 10, interpolationToNext: 'step' },
      ],
    }] }],
  }) });
  const reversed = applyCharacterActionEventSourceMapping(staged, { shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A },
    { sourceStartMs: 1000, sourceEndMs: 3000, playbackRate: 2, reverse: true });
  const project = duplicateCharacterActionForInstance(reversed, { shotId: IDS.shot, layerId: rig.layerA, eventId: EVENT_A }, () => COPY_ID).project;
  const angle = (timeMs: number) => {
    const frame = evaluateShotAtTime(shot(project), timeMs, project).layers.find(row => row.id === rig.layerA)!;
    const part = resolveLayerVisualParts(project, shot(project), frame, timeMs).parts
      .find(row => row.partId === `${rig.layerA}:${rig.armId}`)!;
    return Math.atan2(part.imageTransform!.b, part.imageTransform!.a) * 180 / Math.PI;
  };
  const timeMs = frameTimeMs(4);
  expect(characterMotionValues(project, { shotId: IDS.shot, layerId: rig.layerA, partId: rig.armId, timeMs, autoKey: true })['transform.rotationDeg']).toBe(10);
  expect(angle(timeMs)).toBeCloseTo(10, 8);
  expect(angle(timeMs + 1)).toBe(0);
});

describe('Expansion #1775 finite and reverse source clock', () => {
  it('keeps forward numeric samples, reverses from the last included frame and projects to the selected pass', () => {
    const rig = sourceRig();
    const source = layeredAction(rig.project, rig.characterId, ACTION_ID);
    const action = { ...source, tracks: source.tracks.map(track => ({ ...track, keys: [
      track.keys[0]!, { timeMs: 3000, value: 72, interpolationToNext: 'linear' as const },
    ] })) };
    const event = { startMs: 0, endMs: 3000, sourceStartMs: 1000, sourceEndMs: 3000, playbackRate: 2, loop: true };
    expect([0, 250, 1000].map(time => resolveCharacterActionSourceSample(event, action, time)?.sourceFrameIndex))
      .toEqual([24, 36, 24]);
    const reverse = { ...event, reverse: true, loopCount: 2 };
    const first = resolveCharacterActionSourceSample(reverse, action, 0)!;
    expect(first.sourceFrameIndex).toBe(71);
    expect(resolveCharacterActionSourceSample(reverse, action, 1000)?.sourceFrameIndex).toBe(71);
    expect(resolveShotTimeForCharacterActionSource(reverse, first.mapping, frameTimeMs(71), 1))
      .toEqual({ shotTimeMs: 1000, loopIndex: 1 });
    expect(resolveShotTimeForCharacterActionSource(reverse, first.mapping, frameTimeMs(71), 2)).toBeNull();
    expect(resolveCharacterActionSourceSample(reverse, action, 2100)).toMatchObject({ sourceFrameIndex: 24, holding: true });
  });

  it('uses the same exclusive out-point for one reverse pass, whether looping or not', () => {
    const rig = sourceRig();
    const base = layeredAction(rig.project, rig.characterId, ACTION_ID);
    const action = { ...base, durationMs: 3000, tracks: base.tracks.map(track => ({ ...track, keys: [
      track.keys[0]!, { timeMs: 3000, value: 72, interpolationToNext: 'linear' as const },
    ] })) };
    for (const loop of [false, true]) {
      const event = { startMs: 0, endMs: 3000, sourceStartMs: 1000, sourceEndMs: 3000,
        playbackRate: 2, loop, reverse: true };
      const first = resolveCharacterActionSourceSample(event, action, 0)!;
      expect(first.sourceFrameIndex).toBe(71);
      expect(resolveCharacterActionSourceSample(event, action, 250)?.sourceFrameIndex).toBe(59);
      expect(resolveShotTimeForCharacterActionSource(event, first.mapping, 3000)).toBeNull();
      expect(resolveShotTimeForCharacterActionSource(event, first.mapping, frameTimeMs(71))).toEqual({ shotTimeMs: 0, loopIndex: 0 });
    }
  });

  it('only projects the terminal forward source key while the segment holds the pose', () => {
    const rig = sourceRig();
    const action = layeredAction(rig.project, rig.characterId, ACTION_ID);
    for (const sourceEndBehavior of ['hold', 'release'] as const) {
      const event = { startMs: 0, endMs: 1500, sourceStartMs: 0, sourceEndMs: 1000,
        playbackRate: 1, loop: false, sourceEndBehavior };
      const terminal = resolveCharacterActionSourceSample(event, action, 1000)!;
      expect(resolveShotTimeForCharacterActionSource(event, terminal.mapping, 1000))
        .toEqual(sourceEndBehavior === 'hold' ? { shotTimeMs: 1000, loopIndex: 0 } : null);
    }
  });

  it('writes through Animator, preserves segment attributes on move and releases to the formal base', () => {
    const rig = sourceRig();
    const authored = placeEvents(rig.project, rig, { startMs: 0, endMs: 2000 });
    const session = { sessionId: EVENT_A, projectId: authored.id, instanceId: 1 };
    const edited = applyDesktopActionSource(authored, {
      name: 'action.source.edit', session, expectedRevision: 0, shotId: IDS.shot, layerId: rig.layerA,
      eventId: EVENT_A, expectedActionId: ACTION_ID,
      edit: { kind: 'mapping.set', sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2,
        loop: true, loopCount: 1, reverse: true, sourceEndBehavior: 'release' },
    }).project;
    const moved = upsertCharacterActionEvent(edited, IDS.shot, rig.layerA, {
      eventId: EVENT_A, actionId: ACTION_ID, startMs: 100, endMs: 2100,
    });
    const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(moved)));
    expect(actionEvent(saved, EVENT_A)).toMatchObject({ startMs: 100, reverse: true, loopCount: 1, sourceEndBehavior: 'release' });
    const current = shot(saved);
    const layerAt = (time: number, output: boolean) => (output ? evaluateExportShotAtTime(saved, current, time)
      : evaluateShotAtTime(current, time, saved)).layers.find(layer => layer.id === rig.layerA)!;
    for (const time of [100, 350, 600, 800]) {
      expect(resolveLayerVisualParts(saved, current, layerAt(time, true), time).parts)
        .toEqual(resolveLayerVisualParts(saved, current, layerAt(time, false), time).parts);
    }
    expect(layerAt(350, false).layeredCharacterAction).toBeDefined();
    expect(layerAt(600, false).layeredCharacterAction).toBeUndefined();
    expect(layerAt(600, true).layeredCharacterAction).toBeUndefined();
  });
});

it.each([false, true])('keeps a single clock around a fractional loop boundary (release %s)', release => {
  const r = sourceRig();
  const action = layeredAction(r.project, r.characterId, ACTION_ID);
  const event = { startMs: 0, endMs: 2500, sourceStartMs: 0, sourceEndMs: 167, playbackRate: 1,
    reverse: true, loop: true, loopCount: release ? 10 : 11, sourceEndBehavior: 'release' as const };
  const times = [1666, 1666.9, 1667, 1667.1, 1668, 1670];
  const samples = times.map(time => resolveCharacterActionSourceSample(event, action, time)!);
  expect(samples.map(sample => sample.loopIndex)).toEqual(release ? [9, 9, 9, 9, 9, 9] : [9, 9, 10, 10, 10, 10]);
  expect(samples.map(sample => !!sample.released)).toEqual([false, false, release, release, release, release]);
  if (!release) expect(resolveShotTimeForCharacterActionSource(event, samples[0]!.mapping, 125, 10))
    .toEqual({ shotTimeMs: 1667, loopIndex: 10 });
});
