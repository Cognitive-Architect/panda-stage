import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  duplicateCharacterActionForInstance,
  resolveCharacterActionInstanceEditForInput,
  upsertCharacterActionEvent,
  writeCharacterActionInstanceValues,
  type CharacterActionEvent,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const SHARED_ACTION = '71000000-0000-4000-8000-000000000410';
const COPY_A = '71000000-0000-4000-8000-000000000411';
const COPY_B = '71000000-0000-4000-8000-000000000412';
const EVENT_A = '71000000-0000-4000-8000-000000000413';
const EVENT_B = '71000000-0000-4000-8000-000000000414';
const EVENT_OTHER_LAYER = '71000000-0000-4000-8000-000000000415';
const UNKNOWN_EVENT = '71000000-0000-4000-8000-0000000004ff';
const UNKNOWN_ACTION = '71000000-0000-4000-8000-0000000004fe';

interface OverlapRig {
  project: Project;
  characterId: string;
  layerId: string;
  otherLayerId: string;
  armId: string;
}

/**
 * One Adaptive Parts Character with two PRIVATE, overlapping action copies on a
 * single Character Layer: segment A `[0, 1000)` at priority 0 and segment B
 * `[500, 1500)` at priority 1 (the different priority is what makes the overlap
 * legal). A third segment on another Layer keeps referencing the shared origin.
 */
function overlapRig(): OverlapRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 3).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const base = new CharacterService().createAdaptiveParts(buildProject(), {
    name: 'Overlapping instance edit rig',
    parts,
  });
  const characterId = base.characters.at(-1)!.id;
  const [armId] = parts.map((part) => part.partId) as [string, string, string];
  const first = new LayerService().createFromAdaptiveCharacter(base, IDS.shot, characterId, {
    x: 650,
    y: 450,
  });
  const second = new LayerService().createFromAdaptiveCharacter(first.project, IDS.shot, characterId, {
    x: 1400,
    y: 450,
  });
  let project = ProjectSchema.parse({
    ...second.project,
    characters: second.project.characters.map((character) => character.id !== characterId ? character : {
      ...character,
      actions: [{
        id: SHARED_ACTION,
        name: '招手',
        kind: 'layered' as const,
        tracks: [{
          partId: armId,
          property: 'transform.rotationDeg' as const,
          keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
            { timeMs: 1000, value: 20, interpolationToNext: 'linear' as const },
          ],
        }],
      }],
    }),
  });
  // Segment A: the first private copy, `[0, 1000)`.
  project = upsertCharacterActionEvent(project, IDS.shot, first.layer.id, {
    actionId: SHARED_ACTION, startMs: 0, endMs: 1000,
  }, () => EVENT_A);
  project = duplicateCharacterActionForInstance(project, {
    shotId: IDS.shot,
    layerId: first.layer.id,
    eventId: EVENT_A,
  }, () => COPY_A).project;
  // Segment B: an independent private copy, `[500, 1500)`, overlapping A but
  // legal through the different priority.
  project = upsertCharacterActionEvent(project, IDS.shot, first.layer.id, {
    actionId: SHARED_ACTION, startMs: 500, endMs: 1500, priority: 1,
  }, () => EVENT_B);
  project = duplicateCharacterActionForInstance(project, {
    shotId: IDS.shot,
    layerId: first.layer.id,
    eventId: EVENT_B,
  }, () => COPY_B).project;
  // Another instance (a different Layer) still references the shared origin, so
  // an explicit event id from it is foreign to the first Layer.
  project = upsertCharacterActionEvent(project, IDS.shot, second.layer.id, {
    actionId: SHARED_ACTION, startMs: 0, endMs: 1000,
  }, () => EVENT_OTHER_LAYER);
  return {
    project,
    characterId,
    layerId: first.layer.id,
    otherLayerId: second.layer.id,
    armId,
  };
}

function eventOf(project: Project, eventId: string): CharacterActionEvent {
  const event = project.shots[0]!.timelineEvents.find(
    (candidate): candidate is CharacterActionEvent =>
      candidate.type === 'character-action' && candidate.id === eventId,
  );
  if (!event) throw new Error('Missing action event fixture.');
  return event;
}

function layeredAction(project: Project, characterId: string, actionId: string): LayeredCharacterAction {
  const character = project.characters.find((candidate) => candidate.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') {
    throw new Error('Missing adaptive Character fixture.');
  }
  const action = (character.actions ?? []).find((candidate) => candidate.id === actionId);
  if (!action || !('kind' in action)) throw new Error('Missing layered action fixture.');
  return action;
}

function rotationKeys(action: LayeredCharacterAction, partId: string): number[] {
  return action.tracks.find(
    (track) => track.partId === partId && track.property === 'transform.rotationDeg',
  )!.keys.map((key) => key.timeMs);
}

describe('overlapping instance-scoped action edit identity (R01)', () => {
  it('resolves an explicitly selected second overlapping segment by its own event identity', () => {
    const rig = overlapRig();
    expect(eventOf(rig.project, EVENT_A)).toMatchObject({ startMs: 0, endMs: 1000, actionId: COPY_A });
    expect(eventOf(rig.project, EVENT_B)).toMatchObject({ startMs: 500, endMs: 1500, actionId: COPY_B });

    // Shot 750 is inside BOTH segments; only the explicit event may be consulted.
    const edit = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 750,
      actionEdit: { eventId: EVENT_B, actionId: COPY_B, localTimeMs: 250 },
    });
    expect(edit).toBeDefined();
    expect(edit!.event.id).toBe(EVENT_B);
    expect(edit!.actionId).toBe(COPY_B);
    expect(edit!.layerId).toBe(rig.layerId);
    expect(edit!.action.id).toBe(COPY_B);
    // B's own start (500) maps Shot 750 to source 250, not A's 750.
    expect(edit!.event.startMs).toBe(500);
    expect(edit!.localTimeMs).toBe(250);
    expect(edit!.sourceTimeMs).toBe(250);
    expect(edit!.sourceFrameTimeMs).toBe(250);
  });

  it('still resolves the first segment when its own event is explicitly selected', () => {
    const rig = overlapRig();
    const edit = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 750,
      actionEdit: { eventId: EVENT_A, actionId: COPY_A, localTimeMs: 750 },
    });
    expect(edit).toBeDefined();
    expect(edit!.event.id).toBe(EVENT_A);
    expect(edit!.actionId).toBe(COPY_A);
    expect(edit!.localTimeMs).toBe(750);
    expect(edit!.sourceFrameTimeMs).toBe(750);
  });

  it('rejects stale, foreign, inactive and unknown explicit event ids without falling back', () => {
    const rig = overlapRig();
    const base = {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 750,
    };
    // Unknown / stale id: never falls back to either active segment.
    expect(resolveCharacterActionInstanceEditForInput(rig.project, {
      ...base,
      actionEdit: { eventId: UNKNOWN_EVENT, actionId: COPY_B, localTimeMs: 250 },
    })).toBeUndefined();
    // Id of an event that lives on another Layer.
    expect(resolveCharacterActionInstanceEditForInput(rig.project, {
      ...base,
      actionEdit: { eventId: EVENT_OTHER_LAYER, actionId: COPY_B, localTimeMs: 250 },
    })).toBeUndefined();
    // Existing id, but the event is inactive at this Shot time (A ends at 1000).
    expect(resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 1250,
      actionEdit: { eventId: EVENT_A, actionId: COPY_A, localTimeMs: 750 },
    })).toBeUndefined();
    // A stale action/copy pairing with an otherwise active event id is rejected
    // by the retained identity validation instead of editing the wrong copy.
    expect(resolveCharacterActionInstanceEditForInput(rig.project, {
      ...base,
      actionEdit: { eventId: EVENT_B, actionId: COPY_A, localTimeMs: 250 },
    })).toBeUndefined();
  });

  it('resolves actionId-only context to the active segment referencing that copy', () => {
    const rig = overlapRig();
    const base = {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 750,
    };
    const second = resolveCharacterActionInstanceEditForInput(rig.project, {
      ...base,
      actionEdit: { actionId: COPY_B, localTimeMs: 250 },
    });
    expect(second?.event.id).toBe(EVENT_B);
    expect(second?.actionId).toBe(COPY_B);
    expect(second?.sourceTimeMs).toBe(250);
    const first = resolveCharacterActionInstanceEditForInput(rig.project, {
      ...base,
      actionEdit: { actionId: COPY_A, localTimeMs: 750 },
    });
    expect(first?.event.id).toBe(EVENT_A);
    expect(first?.actionId).toBe(COPY_A);
    // Unknown copy id: no fallback to an active segment.
    expect(resolveCharacterActionInstanceEditForInput(rig.project, {
      ...base,
      actionEdit: { actionId: UNKNOWN_ACTION, localTimeMs: 250 },
    })).toBeUndefined();
    // Known copy id with no active segment of its own: no cross-segment fallback.
    expect(resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 1250,
      actionEdit: { actionId: COPY_A, localTimeMs: 250 },
    })).toBeUndefined();
    expect(resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 250,
      actionEdit: { actionId: COPY_B, localTimeMs: 250 },
    })).toBeUndefined();
  });

  it('keeps the historical first-active-segment default without explicit edit context', () => {
    const rig = overlapRig();
    // Both segments are active: the first one in timeline order stays the default.
    const bothActive = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 750,
    });
    expect(bothActive?.event.id).toBe(EVENT_A);
    expect(bothActive?.actionId).toBe(COPY_A);
    expect(bothActive?.sourceFrameTimeMs).toBe(750);
    // Only B is active here, so the default resolves B with B's own start.
    const onlySecond = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 1250,
    });
    expect(onlySecond?.event.id).toBe(EVENT_B);
    expect(onlySecond?.actionId).toBe(COPY_B);
    expect(onlySecond?.sourceFrameTimeMs).toBe(750);
    // Outside both segments the historical default still resolves nothing.
    expect(resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 2000,
    })).toBeUndefined();
  });

  it('writes a selected source key only into the selected private copy', () => {
    const rig = overlapRig();
    const edit = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 750,
      actionEdit: { eventId: EVENT_B, actionId: COPY_B, localTimeMs: 250 },
    })!;
    const copyABefore = layeredAction(rig.project, rig.characterId, COPY_A);
    const sharedBefore = layeredAction(rig.project, rig.characterId, SHARED_ACTION);
    const shotsBefore = rig.project.shots;

    const edited = writeCharacterActionInstanceValues(rig.project, edit, rig.armId, {
      'transform.rotationDeg': 45,
    });
    const copyB = layeredAction(edited, rig.characterId, COPY_B);
    const track = copyB.tracks.find(
      (candidate) => candidate.partId === rig.armId && candidate.property === 'transform.rotationDeg',
    )!;
    expect(track.keys.map((key) => key.timeMs)).toEqual([0, 250, 1000]);
    expect(track.keys.find((key) => key.timeMs === 250)?.value).toBe(45);
    // The first private copy, the shared origin and every Layer stay untouched.
    expect(layeredAction(edited, rig.characterId, COPY_A)).toEqual(copyABefore);
    expect(layeredAction(edited, rig.characterId, SHARED_ACTION)).toEqual(sharedBefore);
    expect(edited.shots).toEqual(shotsBefore);
    expect(rotationKeys(layeredAction(edited, rig.characterId, COPY_A), rig.armId)).toEqual([0, 1000]);
    expect(rotationKeys(layeredAction(edited, rig.characterId, SHARED_ACTION), rig.armId)).toEqual([0, 1000]);
    // A re-resolve through the first segment cannot see B's write.
    const firstEdit = resolveCharacterActionInstanceEditForInput(edited, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 750,
      actionEdit: { eventId: EVENT_A, actionId: COPY_A, localTimeMs: 750 },
    })!;
    expect(firstEdit.sourceFrameTimeMs).toBe(750);
    expect(rotationKeys(firstEdit.action, rig.armId)).toEqual([0, 1000]);

    // Persisted JSON round-trips and the explicit identity still resolves.
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(edited)));
    expect(reopened).toEqual(edited);
    const reopenedEdit = resolveCharacterActionInstanceEditForInput(reopened, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 750,
      actionEdit: { eventId: EVENT_B, actionId: COPY_B, localTimeMs: 250 },
    });
    expect(reopenedEdit?.event.id).toBe(EVENT_B);
    expect(reopenedEdit?.actionId).toBe(COPY_B);
    expect(rotationKeys(layeredAction(reopened, rig.characterId, COPY_B), rig.armId)).toEqual([0, 250, 1000]);
  });
});
