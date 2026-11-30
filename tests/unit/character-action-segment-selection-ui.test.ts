// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  duplicateCharacterActionForInstance,
  upsertCharacterActionEvent,
  type Project,
} from '../../src/domain';
import { CharacterActionAtTimeControl } from '../../src/renderer/features/properties/CharacterActionAtTimeControl';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ACTION_A = '71000000-0000-4000-8000-000000000450';
const ACTION_B = '71000000-0000-4000-8000-000000000451';
const EVENT_A = '71000000-0000-4000-8000-000000000452';
const EVENT_B = '71000000-0000-4000-8000-000000000453';
const COPY_A = '71000000-0000-4000-8000-000000000454';
const COPY_B = '71000000-0000-4000-8000-000000000455';

interface SelectionRig {
  project: Project;
  layerId: string;
}

/** Two overlapping private action segments on the same Character Layer. */
function selectionRig(): SelectionRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2);
  const base = new CharacterService().createAdaptiveParts(buildProject(), { name: '动作段选择角色', parts });
  const characterId = base.characters.at(-1)!.id;
  const armId = parts[0]!.partId;
  const placed = new LayerService().createFromAdaptiveCharacter(base, IDS.shot, characterId, { x: 650, y: 450 });
  const action = (id: string, name: string) => ({
    id, name, kind: 'layered' as const,
    tracks: [{
      partId: armId,
      property: 'transform.rotationDeg' as const,
      keys: [
        { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
        { timeMs: 1000, value: 20, interpolationToNext: 'linear' as const },
      ],
    }],
  });
  let project = ProjectSchema.parse({
    ...placed.project,
    characters: placed.project.characters.map((character) => character.id !== characterId ? character : {
      ...character,
      actions: [action(ACTION_A, '走路'), action(ACTION_B, '挥手')],
    }),
  });
  project = upsertCharacterActionEvent(project, IDS.shot, placed.layer.id, {
    actionId: ACTION_A, startMs: 0, endMs: 1000,
  }, () => EVENT_A);
  project = duplicateCharacterActionForInstance(project, {
    shotId: IDS.shot, layerId: placed.layer.id, eventId: EVENT_A,
  }, () => COPY_A).project;
  project = upsertCharacterActionEvent(project, IDS.shot, placed.layer.id, {
    actionId: ACTION_B, startMs: 500, endMs: 1500, priority: 1,
  }, () => EVENT_B);
  project = duplicateCharacterActionForInstance(project, {
    shotId: IDS.shot, layerId: placed.layer.id, eventId: EVENT_B,
  }, () => COPY_B).project;
  return { project, layerId: placed.layer.id };
}

function eventActionId(project: Project, eventId: string): string | undefined {
  const event = project.shots[0]!.timelineEvents.find((candidate) =>
    candidate.type === 'character-action' && candidate.id === eventId);
  return event?.type === 'character-action' ? event.actionId : undefined;
}

it('selects a segment through the real Inspector row and follows a copy/revert identity change', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  const rig = selectionRig();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const rowOf = (eventId: string): HTMLLIElement | undefined => {
    const events = [...host.querySelectorAll('.character-action-event-row')];
    const index = editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents
      .filter((event) => event.type === 'character-action' && event.layerId === rig.layerId)
      .sort((left, right) => left.startMs - right.startMs || left.id.localeCompare(right.id))
      .findIndex((event) => event.id === eventId);
    return events[index]?.closest('li') ?? undefined;
  };
  const rowButton = (eventId: string) =>
    rowOf(eventId)?.querySelector<HTMLButtonElement>('button.expression-at-time-seek');
  const rowAction = (eventId: string, label: string) =>
    [...(rowOf(eventId)?.querySelectorAll('button') ?? [])]
      .find((button) => button.textContent === label);

  const renderControl = async () => {
    const project = editorProjectStore.getSnapshot()?.project ?? rig.project;
    const shot = project.shots[0]!;
    const layer = shot.layers.find((entry) => entry.id === rig.layerId)!;
    await act(async () => {
      root.render(createElement(CharacterActionAtTimeControl, { project, shot, layer }));
    });
  };

  try {
    editorProjectStore.open('D:/segment-selection', rig.project);
    selectionStore.select(rig.layerId);
    await act(async () => timelineUiStore.seek(750, rig.project.shots[0]!.durationMs));
    await renderControl();
    // The active playhead really contains both segments; clicking B's row is the
    // real author entry that hands the identity to the Timeline lane.
    await act(async () => rowButton(EVENT_B)!.click());
    expect(timelineUiStore.getSnapshot().characterActionSegment)
      .toEqual({ layerId: rig.layerId, eventId: EVENT_B, actionId: COPY_B });
    expect(rowButton(EVENT_B)!.getAttribute('aria-current')).toBe('true');
    expect(rowButton(EVENT_A)!.getAttribute('aria-current')).toBeNull();
    // Reverting the selected segment to its shared origin clears the explicit
    // private target instead of leaving a stale segment id for the Timeline lane.
    const revertButton = rowAction(EVENT_B, '恢复共享动作');
    expect(revertButton).toBeDefined();
    await act(async () => revertButton!.click());
    const revertedActionId = eventActionId(editorProjectStore.getSnapshot()!.project, EVENT_B);
    expect(revertedActionId).toBe(ACTION_B);
    expect(timelineUiStore.getSnapshot().characterActionSegment).toBeNull();
    await renderControl();
    expect(rowButton(EVENT_B)!.getAttribute('aria-current')).toBeNull();
    // Clicking a shared segment is a seek, not a private source-key selection.
    await act(async () => rowButton(EVENT_B)!.click());
    expect(timelineUiStore.getSnapshot().characterActionSegment).toBeNull();
    // Deleting the selected segment clears the selection instead of keeping a
    // removed explicit target.
    const deleteButton = [...(rowOf(EVENT_B)?.querySelectorAll('button') ?? [])].find((button) =>
      button.getAttribute('aria-label')?.startsWith('删除动作段'));
    expect(deleteButton).toBeDefined();
    await act(async () => deleteButton!.click());
    expect(timelineUiStore.getSnapshot().characterActionSegment).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    selectionStore.clear();
    editorProjectStore.clear();
    timelineUiStore.selectCharacterActionSegment(null);
    vi.unstubAllGlobals();
  }
});
