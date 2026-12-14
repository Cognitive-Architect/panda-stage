import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  applyCharacterActionEventSourceMapping,
  characterActionInstanceKeyRefs,
  characterActionSourceKeyFrameTimes,
  deleteCharacterActionInstanceKeyAtSourceFrame,
  duplicateCharacterActionForInstance,
  evaluateShotAtTime,
  previewCharacterActionSourceKeyGroupShift,
  resolveCharacterActionInstanceEditForInput,
  resolveCharacterActionSourceMapping,
  resolveCharacterActionSourceSample,
  resolveShotTimeForCharacterActionSource,
  resolveLayerVisualParts,
  retimeCharacterActionInstanceSourceKeys,
  setCharacterActionInstanceKeyEasingAtSourceFrame,
  upsertCharacterActionEvent,
  writeCharacterActionInstanceValues,
  type CharacterActionEvent,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ACTION_ID = '71000000-0000-4000-8000-000000000310';
const COPY_ID = '71000000-0000-4000-8000-000000000311';
const EVENT_ID = '71000000-0000-4000-8000-000000000312';

interface IdentityRig {
  project: Project;
  characterId: string;
  layerId: string;
  armId: string;
  facePartId: string;
}

/** One instance-scoped copy whose source range/rate the test authors directly. */
function identityRig(options: {
  keys: readonly { timeMs: number; value: number }[];
  event?: { startMs: number; endMs: number };
  source?: {
    sourceStartMs?: number;
    sourceEndMs?: number;
    playbackRate?: number;
    loop?: boolean;
  };
  withFaceBinding?: boolean;
}): IdentityRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 3).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const base = new CharacterService().createAdaptiveParts(buildProject(), {
    name: 'Source key identity rig',
    parts,
  });
  const characterId = base.characters.at(-1)!.id;
  const [armId, , facePartId] = parts.map((part) => part.partId) as [string, string, string];
  const placed = new LayerService().createFromAdaptiveCharacter(base, IDS.shot, characterId, {
    x: 650,
    y: 450,
  });
  const project = ProjectSchema.parse({
    ...placed.project,
    characters: placed.project.characters.map((character) => character.id !== characterId ? character : {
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
        name: '挥手',
        kind: 'layered' as const,
        tracks: [{
          partId: armId,
          property: 'transform.rotationDeg' as const,
          keys: options.keys.map(({ timeMs, value }) => ({
            timeMs,
            value,
            interpolationToNext: 'linear' as const,
          })),
        }],
      }],
    }),
  });
  const range = options.event ?? { startMs: 2000, endMs: 3000 };
  let next = upsertCharacterActionEvent(project, IDS.shot, placed.layer.id, {
    actionId: ACTION_ID,
    startMs: range.startMs,
    endMs: range.endMs,
  }, () => EVENT_ID);
  next = duplicateCharacterActionForInstance(next, {
    shotId: IDS.shot,
    layerId: placed.layer.id,
    eventId: EVENT_ID,
  }, () => COPY_ID).project;
  if (options.source) {
    next = applyCharacterActionEventSourceMapping(next, {
      shotId: IDS.shot,
      layerId: placed.layer.id,
      eventId: EVENT_ID,
    }, options.source);
  }
  return { project: next, characterId, layerId: placed.layer.id, armId, facePartId };
}

function eventOf(project: Project): CharacterActionEvent {
  const event = project.shots[0]!.timelineEvents.find(
    (candidate): candidate is CharacterActionEvent =>
      candidate.type === 'character-action' && candidate.id === EVENT_ID,
  );
  if (!event) throw new Error('Missing action event fixture.');
  return event;
}

function copyAction(project: Project, characterId: string): LayeredCharacterAction {
  const character = project.characters.find((candidate) => candidate.id === characterId);
  const action = character && character.mode === 'adaptive-parts'
    ? (character.actions ?? []).find((candidate) => candidate.id === COPY_ID)
    : undefined;
  if (!action || !('kind' in action)) throw new Error('Missing instance copy fixture.');
  return action;
}

function partVisual(project: Project, layerId: string, partId: string, timeMs: number) {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find((layer) => layer.id === layerId)!;
  const parts = resolveLayerVisualParts(project, shot, evaluated, timeMs).parts;
  return parts.find((part) => part.partId === `${layerId}:${partId}`)!;
}

describe('character action source range boundaries (#1506 F8)', () => {
  it('uses the persisted source frame index for a non-loop terminal hold at 83ms', () => {
    const rig = identityRig({
      keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 83, value: 20 }],
      source: { sourceStartMs: 0, sourceEndMs: 83 },
    });
    const event = eventOf(rig.project);
    const action = copyAction(rig.project, rig.characterId);
    const resolved = resolveCharacterActionSourceMapping(event, action);
    expect(resolved.supported).toBe(true);
    if (!resolved.supported) return;
    const holding = resolveCharacterActionSourceSample(event, action, 2200)!;
    expect(holding.holding).toBe(true);
    // 83ms persists frame index 2 (`frameTimeMs(2) === 83`), not the theoretical
    // floor of 1.992. The held terminal pose belongs to editable frame 2.
    expect(holding.sourceFrameIndex).toBe(2);
    expect(holding.sourceFrameTimeMs).toBe(83);
    expect(holding.continuousSourceTimeMs).toBe(83);
    // The terminal hold key is inside the non-loop source window and therefore
    // visible to the lane / editable.
    expect(characterActionSourceKeyFrameTimes(action, rig.armId, resolved.mapping))
      .toEqual([0, 42, 83]);
    // Formal playback still samples the same continuous end.
    const evaluated = evaluateShotAtTime(rig.project.shots[0]!, 2200, rig.project)
      .layers.find((layer) => layer.id === rig.layerId)!;
    expect(evaluated.layeredCharacterAction?.localTimeMs).toBe(83);
    expect(evaluated.layeredCharacterAction?.sourceFrameTimeMs).toBe(83);
    expect(evaluated.layeredCharacterAction?.holding).toBe(true);
  });

  it('excludes the half-open 42ms loop end from the discrete editable source frame', () => {
    const rig = identityRig({
      keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 500, value: 20 }],
      source: { sourceStartMs: 0, sourceEndMs: 42, loop: true },
    });
    const event = eventOf(rig.project);
    const action = copyAction(rig.project, rig.characterId);
    const resolved = resolveCharacterActionSourceMapping(event, action);
    expect(resolved.supported).toBe(true);
    if (!resolved.supported) return;
    // Frame 42ms is the exclusive loop end and must never become an authored
    // write target, even at the last sampled instant of a cycle.
    expect(resolveCharacterActionSourceSample(event, action, 2041)!.sourceFrameIndex).toBe(0);
    expect(resolveCharacterActionSourceSample(event, action, 2041)!.sourceFrameTimeMs).toBe(0);
    expect(characterActionSourceKeyFrameTimes(action, rig.armId, resolved.mapping)).toEqual([0]);
    // Source -> Shot must not invent a cycle-boundary occurrence for the end.
    expect(resolveShotTimeForCharacterActionSource(event, resolved.mapping, 42, 0)).toBeNull();
    // The next half-open cycle legitimately starts at the source start frame.
    expect(resolveCharacterActionSourceSample(event, action, 2042)!.loopIndex).toBe(1);
    expect(resolveCharacterActionSourceSample(event, action, 2042)!.sourceFrameIndex).toBe(0);
  });

  it('rejects a loop end boundary write and keeps the legal in-window frame writable', () => {
    const rig = identityRig({
      keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 500, value: 20 }],
      source: { sourceStartMs: 0, sourceEndMs: 42, loop: true },
    });
    const boundaryEdit = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 2042,
      actionEdit: { actionId: COPY_ID, localTimeMs: 42, sourceTimeMs: 42 },
    })!;
    expect(() => writeCharacterActionInstanceValues(rig.project, boundaryEdit, rig.armId, {
      'transform.rotationDeg': 30,
    })).toThrow(/源关键帧|源时间|范围/);
    const legalEdit = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 2042,
      actionEdit: { actionId: COPY_ID, localTimeMs: 0, sourceTimeMs: 0 },
    })!;
    const written = writeCharacterActionInstanceValues(rig.project, legalEdit, rig.armId, {
      'transform.rotationDeg': 30,
    });
    const track = copyAction(written, rig.characterId).tracks.find(
      (candidate) => candidate.partId === rig.armId && candidate.property === 'transform.rotationDeg')!;
    // The loop end boundary was rejected, so only the legal 0 ms key changes.
    expect(track.keys.map((key) => key.timeMs)).toEqual([0, 42, 500]);
    expect(track.keys[0]!.value).toBe(30);
  });

  it('keeps continuous playback and discrete authoring on the same source clock for a tail hold', () => {
    const rig = identityRig({
      keys: [{ timeMs: 0, value: 0 }, { timeMs: 83, value: 20 }],
      source: { sourceStartMs: 0, sourceEndMs: 83 },
      withFaceBinding: true,
    });
    const before = partVisual(rig.project, rig.layerId, rig.armId, 2083);
    const edited = writeCharacterActionInstanceValues(rig.project, resolveCharacterActionInstanceEditForInput(
      rig.project,
      {
        shotId: IDS.shot,
        layerId: rig.layerId,
        timeMs: 2200,
        actionEdit: { actionId: COPY_ID, localTimeMs: 83, sourceTimeMs: 83 },
      },
    )!, rig.armId, { 'transform.rotationDeg': 45 });
    const afterTail = partVisual(edited, rig.layerId, rig.armId, 2200);
    expect(afterTail).not.toEqual(before);
    // The hold tail stays stable for the rest of the segment (formal playback
    // consumes the clamped continuous source time, not an unbounded clock).
    expect(partVisual(edited, rig.layerId, rig.armId, 2900)).toEqual(afterTail);
    expect(evaluateShotAtTime(edited.shots[0]!, 2900, edited)
      .layers.find((layer) => layer.id === rig.layerId)!.layeredCharacterAction?.localTimeMs).toBe(83);
    // Face/mouth protection is unchanged.
    expect(() => writeCharacterActionInstanceValues(edited, resolveCharacterActionInstanceEditForInput(
      edited,
      {
        shotId: IDS.shot,
        layerId: rig.layerId,
        timeMs: 2200,
        actionEdit: { actionId: COPY_ID, localTimeMs: 83, sourceTimeMs: 83 },
      },
    )!, rig.facePartId, { 'transform.rotationDeg': 1 })).toThrow(/脸部和嘴型/);
  });
});

describe('character action source key identity (#1506 F7)', () => {
  it('addresses a projected source key by event/action/source-frame and loop cycle', () => {
    const rig = identityRig({
      keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 250, value: 18 }, { timeMs: 1000, value: 20 }],
      source: { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2 },
    });
    const edit = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 2100,
    })!;
    const refs = characterActionInstanceKeyRefs(edit, rig.armId);
    expect(refs.map((ref) => ({
      eventId: ref.eventId,
      actionId: ref.actionId,
      sourceFrameTimeMs: ref.sourceFrameTimeMs,
      loopIndex: ref.loopIndex,
      shotTimeMs: ref.shotTimeMs,
    }))).toEqual([
      { eventId: EVENT_ID, actionId: COPY_ID, sourceFrameTimeMs: 0, loopIndex: 0, shotTimeMs: 2000 },
      // Source 42ms at 2x is the non-Shot-grid projection 2021.
      { eventId: EVENT_ID, actionId: COPY_ID, sourceFrameTimeMs: 42, loopIndex: 0, shotTimeMs: 2021 },
      { eventId: EVENT_ID, actionId: COPY_ID, sourceFrameTimeMs: 250, loopIndex: 0, shotTimeMs: 2125 },
      { eventId: EVENT_ID, actionId: COPY_ID, sourceFrameTimeMs: 1000, loopIndex: 0, shotTimeMs: 2500 },
    ]);
    // A looped event keeps the same source identity in a different cycle.
    const loopRig = identityRig({
      keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 250, value: 18 }],
      source: { sourceStartMs: 0, sourceEndMs: 250, playbackRate: 1, loop: true },
    });
    const cycleOne = resolveCharacterActionInstanceEditForInput(loopRig.project, {
      shotId: IDS.shot,
      layerId: loopRig.layerId,
      timeMs: 2292,
    })!;
    expect(cycleOne.loopIndex).toBe(1);
    const cycleRefs = characterActionInstanceKeyRefs(cycleOne, loopRig.armId);
    expect(cycleRefs.find((ref) => ref.sourceFrameTimeMs === 42)).toMatchObject({
      loopIndex: 1,
      shotTimeMs: 2292,
      actionId: COPY_ID,
    });
  });

  it('rejects late writes after the event is re-pointed or the action tracks changed', () => {
    const rig = identityRig({
      keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 1000, value: 20 }],
      source: { sourceStartMs: 0, sourceEndMs: 1000 },
    });
    const edit = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 2042,
    })!;
    // The event is re-pointed to the shared action after the edit resolved.
    const repointed = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
      actionId: ACTION_ID,
      startMs: 2000,
      endMs: 3000,
      eventId: EVENT_ID,
    });
    expect(() => deleteCharacterActionInstanceKeyAtSourceFrame(
      repointed,
      edit,
      rig.armId,
      42,
    )).toThrow(/引用已变化|独立副本/);
    // A competing action write changes the tracks under the stale edit.
    const changed = writeCharacterActionInstanceValues(rig.project, edit, rig.armId, {
      'transform.rotationDeg': 77,
    });
    expect(() => setCharacterActionInstanceKeyEasingAtSourceFrame(
      changed,
      edit,
      rig.armId,
      42,
      'ease-in',
    )).toThrow(/已变化/);
    expect(() => retimeCharacterActionInstanceSourceKeys(
      changed,
      edit,
      rig.armId,
      [42],
      1,
    )).toThrow(/已变化/);
  });

  it('protects the 0ms seed key and refuses out-of-window retime targets', () => {
    const rig = identityRig({
      keys: [
        { timeMs: 0, value: 0 },
        { timeMs: 42, value: 10 },
        { timeMs: 125, value: 15 },
        { timeMs: 500, value: 20 },
      ],
      source: { sourceStartMs: 0, sourceEndMs: 250, loop: true },
    });
    const edit = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 2010,
    })!;
    expect(() => deleteCharacterActionInstanceKeyAtSourceFrame(
      rig.project,
      edit,
      rig.armId,
      0,
    )).toThrow(/0 秒基础姿势/);
    expect(() => retimeCharacterActionInstanceSourceKeys(
      rig.project,
      edit,
      rig.armId,
      [0],
      1,
    )).toThrow(/0 秒基础姿势/);
    // A legal in-window key may not be dragged onto/past the exclusive loop end
    // (frame 6 = 250ms for the [0,250) window).
    expect(() => retimeCharacterActionInstanceSourceKeys(
      rig.project,
      edit,
      rig.armId,
      [125],
      3,
    )).toThrow(/目标时间不能超出动作源范围/);
    // Keys outside the source window are not editable targets/anchors at all.
    expect(() => retimeCharacterActionInstanceSourceKeys(
      rig.project,
      edit,
      rig.armId,
      [500],
      1,
    )).toThrow(/不在可编辑的源时间范围/);
  });

  it('applies one looped source-key edit to every occurrence without touching other copies', () => {
    const rig = identityRig({
      keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 500, value: 20 }],
      source: { sourceStartMs: 0, sourceEndMs: 250, playbackRate: 1, loop: true },
    });
    const cycleOne = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 2292,
    })!;
    const sharedBefore = copyAction(rig.project, rig.characterId);
    const originalAction = (rig.project.characters.find((candidate) => candidate.id === rig.characterId) as {
      actions?: LayeredCharacterAction[];
    }).actions!.find((candidate) => candidate.id === ACTION_ID)!;
    const edited = setCharacterActionInstanceKeyEasingAtSourceFrame(
      rig.project,
      cycleOne,
      rig.armId,
      42,
      'ease-in',
    );
    const track = rotationTrackOf(edited, rig.characterId).find((candidate) => candidate.timeMs === 42)!;
    expect(track.interpolationToNext).toBe('ease-in');
    // The same private copy (not the shared origin) is the only mutation.
    expect(copyAction(edited, rig.characterId).tracks[0]!.keys
      .find((candidate) => candidate.timeMs === 42)!.interpolationToNext).toBe('ease-in');
    expect(((edited.characters.find((candidate) => candidate.id === rig.characterId) as {
      actions?: LayeredCharacterAction[];
    }).actions!.find((candidate) => candidate.id === ACTION_ID))!).toEqual(originalAction);
    expect(copyAction(edited, rig.characterId).tracks).not.toEqual(sharedBefore.tracks);
    // Both cycle occurrences reflect the edit in the discrete source clock.
    expect(resolveCharacterActionSourceSample(
      eventOf(edited),
      copyAction(edited, rig.characterId),
      2042,
    )!.sourceFrameTimeMs).toBe(42);
    expect(resolveCharacterActionSourceSample(
      eventOf(edited),
      copyAction(edited, rig.characterId),
      2292,
    )!.sourceFrameTimeMs).toBe(42);
  });

  it('keeps the same source identity across 0.5x / 1x / 2x projections', () => {
    for (const [playbackRate, shotTimeMs] of [[0.5, 2084], [1, 2042], [2, 2021]] as const) {
      const rig = identityRig({
        keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 1000, value: 20 }],
        source: { sourceStartMs: 0, sourceEndMs: 1000, playbackRate },
      });
      const edit = resolveCharacterActionInstanceEditForInput(rig.project, {
        shotId: IDS.shot,
        layerId: rig.layerId,
        timeMs: 2100,
        actionEdit: { actionId: COPY_ID, localTimeMs: 42, sourceTimeMs: 42 },
      })!;
      const refs = characterActionInstanceKeyRefs(edit, rig.armId);
      expect(refs.find((ref) => ref.sourceFrameTimeMs === 42)?.shotTimeMs).toBe(shotTimeMs);
      const deleted = deleteCharacterActionInstanceKeyAtSourceFrame(
        rig.project,
        edit,
        rig.armId,
        42,
      );
      expect(rotationTrackOf(deleted, rig.characterId).map((key) => key.timeMs))
        .toEqual([0, 1000]);
      // Shared action and the Layer clip stay untouched at every rate.
      expect(rotationTrackOf(rig.project, rig.characterId).map((key) => key.timeMs))
        .toEqual([0, 42, 1000]);
      expect(deleted.shots[0]!.layers.find((layer) => layer.id === rig.layerId)!
        .shotMotion?.tracks ?? []).toEqual([]);
    }
  });

  it('uses persisted frame indexes for a trimmed non-loop and half-open loop window at 83ms', () => {
    const nonLoop = identityRig({
      keys: [
        { timeMs: 0, value: 0 },
        { timeMs: 42, value: 10 },
        { timeMs: 83, value: 20 },
        { timeMs: 500, value: 30 },
      ],
      source: { sourceStartMs: 42, sourceEndMs: 83, playbackRate: 2 },
    });
    const nonLoopEvent = eventOf(nonLoop.project);
    const nonLoopAction = copyAction(nonLoop.project, nonLoop.characterId);
    const nonLoopEdit = resolveCharacterActionInstanceEditForInput(nonLoop.project, {
      shotId: IDS.shot,
      layerId: nonLoop.layerId,
      timeMs: 2030,
    })!;
    const nonLoopRefs = characterActionInstanceKeyRefs(nonLoopEdit, nonLoop.armId);
    expect(nonLoopRefs.map((ref) => [ref.sourceFrameTimeMs, ref.shotTimeMs])).toEqual([
      [42, 2000],
      [83, 2021],
    ]);
    expect(resolveCharacterActionSourceSample(nonLoopEvent, nonLoopAction, 2030)!.sourceFrameIndex).toBe(2);
    // The half-open loop excludes the persisted end frame (83ms).
    const loop = identityRig({
      keys: [
        { timeMs: 0, value: 0 },
        { timeMs: 42, value: 10 },
        { timeMs: 83, value: 20 },
        { timeMs: 500, value: 30 },
      ],
      source: { sourceStartMs: 42, sourceEndMs: 83, playbackRate: 2, loop: true },
    });
    const loopEvent = eventOf(loop.project);
    const loopAction = copyAction(loop.project, loop.characterId);
    expect(resolveCharacterActionSourceSample(loopEvent, loopAction, 2020)!.sourceFrameIndex).toBe(1);
    const loopMapping = resolveCharacterActionSourceMapping(loopEvent, loopAction);
    expect(loopMapping.supported).toBe(true);
    if (!loopMapping.supported) return;
    expect(characterActionSourceKeyFrameTimes(loopAction, loop.armId, loopMapping.mapping))
      .toEqual([42]);
    // Discrete authoring targets frame 1 only.
    const loopEdit = resolveCharacterActionInstanceEditForInput(loop.project, {
      shotId: IDS.shot,
      layerId: loop.layerId,
      timeMs: 2021,
    })!;
    expect(characterActionInstanceKeyRefs(loopEdit, loop.armId).map((ref) => ref.sourceFrameTimeMs))
      .toEqual([42]);
  });

  it('reports a local Chinese conflict message instead of silently overwriting a source key', () => {
    const rig = identityRig({
      keys: [
        { timeMs: 0, value: 0 },
        { timeMs: 42, value: 10 },
        { timeMs: 83, value: 14 },
        { timeMs: 1000, value: 20 },
      ],
      source: { sourceStartMs: 0, sourceEndMs: 1000 },
    });
    const edit = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 2042,
    })!;
    expect(() => retimeCharacterActionInstanceSourceKeys(
      rig.project,
      edit,
      rig.armId,
      [42],
      1,
    )).toThrow(/目标时间已存在动作关键帧/);
    // Nothing was written by the rejected plan.
    expect(rotationTrackOf(rig.project, rig.characterId).map((key) => key.timeMs))
      .toEqual([0, 42, 83, 1000]);
  });

  it('previews a projected drag with the exact source frame and delta identities', () => {
    const rig = identityRig({
      keys: [
        { timeMs: 0, value: 0 },
        { timeMs: 42, value: 10 },
        { timeMs: 250, value: 18 },
        { timeMs: 1000, value: 20 },
      ],
      source: { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2 },
    });
    const event = eventOf(rig.project);
    const action = copyAction(rig.project, rig.characterId);
    const mapping = resolveCharacterActionSourceMapping(event, action);
    expect(mapping.supported).toBe(true);
    if (!mapping.supported) return;
    const preview = previewCharacterActionSourceKeyGroupShift({
      event,
      mapping: mapping.mapping,
      loopIndex: 0,
      fromShotTimesMs: [2021],
      fromSourceFrameTimesMs: [42],
      anchorShotTimeMs: 2021,
      unselectedSourceFrameTimesMs: [0, 250, 1000],
      // 42 Shot ms at 2x == two source frames.
      deltaPx: 42 * 0.2,
      pixelsPerMs: 0.2,
    });
    expect(preview.sourceDeltaFrames).toBe(2);
    expect(preview.anchorSourceFrameTimeMs).toBe(125);
    expect(preview.previewSourceFrameTimesByOrigin.get(2021)).toBe(125);
    // Display projection only: source 125ms -> Shot 2063ms (off the Shot grid).
    expect(preview.previewShotTimesByOrigin.get(2021)).toBe(2063);
  });

  it('writes only the target private copy, leaving the shared action and another layer instance untouched', () => {
    const rig = identityRig({
      keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 1000, value: 20 }],
      source: { sourceStartMs: 0, sourceEndMs: 1000 },
    });
    // A second Character Layer plays the SHARED action (no private copy).
    const second = new LayerService().createFromAdaptiveCharacter(
      rig.project,
      IDS.shot,
      rig.characterId,
      { x: 1400, y: 450 },
    );
    const eventB = '71000000-0000-4000-8000-000000000313';
    const project = upsertCharacterActionEvent(second.project, IDS.shot, second.layer.id, {
      actionId: ACTION_ID,
      startMs: 2000,
      endMs: 3000,
    }, () => eventB);
    const sharedBefore = (project.characters.find((candidate) => candidate.id === rig.characterId) as {
      actions?: LayeredCharacterAction[];
    }).actions!.find((candidate) => candidate.id === ACTION_ID)!;
    const beforeB = partVisual(project, second.layer.id, rig.armId, 2100);
    const edit = resolveCharacterActionInstanceEditForInput(project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 2100,
    })!;
    const edited = deleteCharacterActionInstanceKeyAtSourceFrame(project, edit, rig.armId, 42);
    expect(partVisual(edited, second.layer.id, rig.armId, 2100)).toEqual(beforeB);
    expect(((edited.characters.find((candidate) => candidate.id === rig.characterId) as {
      actions?: LayeredCharacterAction[];
    }).actions!.find((candidate) => candidate.id === ACTION_ID))!).toEqual(sharedBefore);
    // The edited Layer A private copy is the only action whose keys changed.
    expect(rotationTrackOf(edited, rig.characterId).map((key) => key.timeMs)).toEqual([0, 1000]);
    expect(edited.shots[0]!.layers.find((layer) => layer.id === rig.layerId)!
      .shotMotion?.tracks ?? []).toEqual([]);
  });

  it('round-trips the identity edits through Save / Reopen and keeps formal playback on the same clock', () => {
    const rig = identityRig({
      keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 83, value: 20 }],
      source: { sourceStartMs: 0, sourceEndMs: 83 },
    });
    const edit = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 2200,
      actionEdit: { actionId: COPY_ID, localTimeMs: 83, sourceTimeMs: 83 },
    })!;
    const edited = writeCharacterActionInstanceValues(rig.project, edit, rig.armId, {
      'transform.rotationDeg': 45,
    });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(edited)));
    const reopenedEvent = eventOf(reopened);
    const reopenedAction = copyAction(reopened, rig.characterId);
    for (const shotTimeMs of [2000, 2042, 2083, 2500]) {
      const sample = resolveCharacterActionSourceSample(reopenedEvent, reopenedAction, shotTimeMs);
      expect(sample).not.toBeNull();
    }
    expect(resolveCharacterActionSourceSample(reopenedEvent, reopenedAction, 2500)!.sourceFrameTimeMs).toBe(83);
    const before = partVisual(reopened, rig.layerId, rig.armId, 2900);
    expect(before).toEqual(partVisual(edited, rig.layerId, rig.armId, 2900));
    expect(rotationTrackOf(reopened, rig.characterId).map((candidate) => candidate.timeMs))
      .toEqual([0, 42, 83]);
  });
});

function rotationTrackOf(project: Project, characterId: string) {
  const copy = copyAction(project, characterId);
  return copy.tracks.find((candidate) => candidate.property === 'transform.rotationDeg')!.keys;
}

it('reads and edits one action event source clock and can restore its shared action through desktop automation', () => {
  const rig = identityRig({ keys: [{ timeMs: 0, value: 0 }, { timeMs: 1000, value: 45 }] });
  editorProjectStore.open('D:/verify/action-source.pandastage', rig.project);
  const sessionId = '20900000-0000-4000-8000-000000000001';
  const session = { sessionId, projectId: rig.project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const address = { shotId: IDS.shot, layerId: rig.layerId, eventId: EVENT_ID };
  const run = (command: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    command, requestId: sessionId, sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000,
  }), () => false);
  const write = (expectedActionId: string, edit: unknown) => run({ name: 'action.source.edit', session, ...address,
    expectedActionId, expectedRevision: editorProjectStore.getSnapshot()!.revision, edit });
  try {
    const before = editorProjectStore.getSnapshot()!;
    expect(run({ name: 'query', target: { kind: 'action-source', ...address } })).toMatchObject({
      ok: true, data: { action: { id: COPY_ID, originActionId: ACTION_ID }, editable: true,
        shotRange: { startMs: 2000, endMs: 3000 }, source: { effective: { supported: true } } },
    });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(write(ACTION_ID, { kind: 'mapping.set', playbackRate: 2 })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(write(COPY_ID, { kind: 'mapping.set', sourceStartMs: 250, sourceEndMs: 1000, playbackRate: 2, loop: true }))
      .toMatchObject({ ok: true, data: { changed: true, source: { authored: { sourceStartMs: 250, sourceEndMs: 1000, playbackRate: 2, loop: true } } } });
    expect(eventOf(editorProjectStore.getSnapshot()!.project)).toMatchObject({ startMs: 2000, endMs: 3000, actionId: COPY_ID });
    expect(editorProjectStore.getSnapshot()!.project.characters).toEqual(before.project.characters);
    expect(write(COPY_ID, { kind: 'mapping.reset' })).toMatchObject({ ok: true, data: { changed: true } });
    expect(write(COPY_ID, { kind: 'key.upsert', partId: rig.armId, sourceTimeMs: 500,
      values: { 'transform.rotationDeg': 23 } })).toMatchObject({ ok: true, data: { changed: true,
      source: { tracks: expect.arrayContaining([expect.objectContaining({ partId: rig.armId,
        keys: expect.arrayContaining([expect.objectContaining({ timeMs: 500, value: 23 })]) })]) } } });
    const copy = { kind: 'key.copy', partId: rig.armId, fromSourceTimeMs: 500, sourceTimeMs: 750 };
    expect(write(COPY_ID, copy)).toMatchObject({ ok: true, data: { changed: true,
      source: { tracks: expect.arrayContaining([expect.objectContaining({ partId: rig.armId,
        keys: expect.arrayContaining([expect.objectContaining({ timeMs: 750, value: 23 })]) })]) } } });
    expect(write(COPY_ID, copy)).toMatchObject({ ok: false });
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.undo()).toBe(true);
    expect(write(COPY_ID, { kind: 'instance.copy' })).toMatchObject({ ok: true, data: { changed: false } });
    expect(write(COPY_ID, { kind: 'instance.restore' })).toMatchObject({ ok: true, data: { changed: true, action: { id: ACTION_ID } } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);
    expect(editorProjectStore.undo()).toBe(true);
    expect(eventOf(editorProjectStore.getSnapshot()!.project).actionId).toBe(COPY_ID);
  } finally { editorProjectStore.clear(); }
});
