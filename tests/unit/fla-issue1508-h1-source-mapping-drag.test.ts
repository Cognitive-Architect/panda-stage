// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  applyCharacterActionEventSourceMapping,
  duplicateCharacterActionForInstance,
  upsertCharacterActionEvent,
  type Project,
} from '../../src/domain';
import { CharacterMotionLane } from '../../src/renderer/features/timeline/CharacterMotionLane';
import { timelineBatchStore } from '../../src/renderer/stores/timelineBatchStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ACTION_ID = '71000000-0000-4000-8000-000000000610';
const COPY_A = '71000000-0000-4000-8000-000000000611';
const EVENT_A = '71000000-0000-4000-8000-000000000612';
const PIXELS_PER_MS = 0.2;

interface SelectionRig {
  project: Project;
  characterId: string;
  layerId: string;
  armId: string;
}

let currentCharacterId: string | null = null;

/**
 * #1508 H1: one adaptive Character Layer with a private action copy that keeps
 * the source keys 0 / 125 / 250 / 1000ms. The single event starts at 2000ms.
 */
function baseRig(): SelectionRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const base = new CharacterService().createAdaptiveParts(buildProject(), {
    name: 'H1 mapping drag rig',
    parts,
  });
  const characterId = base.characters.at(-1)!.id;
  const armId = parts[0]!.partId;
  const placed = new LayerService().createFromAdaptiveCharacter(base, IDS.shot, characterId, {
    x: 650,
    y: 450,
  });
  const withAction = ProjectSchema.parse({
    ...placed.project,
    characters: placed.project.characters.map((character) => character.id !== characterId ? character : {
      ...character,
      actions: [{
        id: ACTION_ID,
        name: '挥手',
        kind: 'layered' as const,
        tracks: [{
          partId: armId,
          property: 'transform.rotationDeg' as const,
          keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
            { timeMs: 125, value: 8, interpolationToNext: 'linear' as const },
            { timeMs: 250, value: 18, interpolationToNext: 'linear' as const },
            { timeMs: 1000, value: 20, interpolationToNext: 'linear' as const },
          ],
        }],
      }],
    }),
  });
  currentCharacterId = characterId;
  return { project: withAction, characterId, layerId: placed.layer.id, armId };
}

/**
 * One private copy A played by a 2000-3000ms segment at 2x. Source 125 projects
 * to Shot 2063 and source 250 to Shot 2125; at 1x those become 2125 and 2250.
 */
function mappingRig(): SelectionRig {
  const rig = baseRig();
  let project = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
    actionId: ACTION_ID,
    startMs: 2000,
    endMs: 3000,
  }, () => EVENT_A);
  project = duplicateCharacterActionForInstance(project, {
    shotId: IDS.shot,
    layerId: rig.layerId,
    eventId: EVENT_A,
  }, () => COPY_A).project;
  project = applyCharacterActionEventSourceMapping(project, {
    shotId: IDS.shot,
    layerId: rig.layerId,
    eventId: EVENT_A,
  }, { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2 });
  return { ...rig, project };
}

function actionOf(project: Project, actionId: string) {
  const character = project.characters.find((candidate) => candidate.id === currentCharacterId);
  const action = (character?.actions ?? []).find((candidate) => candidate.id === actionId);
  if (!action || !('kind' in action)) throw new Error(`Missing action ${actionId}.`);
  return action;
}

function rotationKeys(project: Project, actionId: string): number[] {
  return actionOf(project, actionId).tracks
    .find((track) => track.property === 'transform.rotationDeg')!
    .keys.map((key) => key.timeMs);
}

function changeMapping(project: Project, playbackRate: number): Project {
  return applyCharacterActionEventSourceMapping(project, {
    shotId: IDS.shot,
    layerId: currentLayerId!,
    eventId: EVENT_A,
  }, { playbackRate });
}

let currentLayerId: string | null = null;

async function renderLane(rig: SelectionRig) {
  const element = document.createElement('div');
  const toolbarHost = document.createElement('div');
  document.body.append(element, toolbarHost);
  const root = createRoot(element);
  const draw = () => {
    const snapshot = editorProjectStore.getSnapshot()!;
    root.render(createElement(CharacterMotionLane, {
      project: snapshot.project,
      shot: snapshot.project.shots[0]!,
      layerId: rig.layerId,
      currentTimeMs: timelineUiStore.getSnapshot().currentTimeMs,
      pixelsPerMs: PIXELS_PER_MS,
      toolbarHost,
    }));
  };
  const cleanup = async () => {
    await act(async () => root.unmount());
    element.remove();
    toolbarHost.remove();
  };
  await act(async () => draw());
  const markers = () => [...element.querySelectorAll<HTMLButtonElement>(
    '.character-motion-keys button[data-time-ms]',
  )];
  const marker = (timeMs: number) => element.querySelector<HTMLButtonElement>(
    `.character-motion-keys button[data-time-ms="${timeMs}"]`,
  );
  const selectedMarkers = () => [...element.querySelectorAll<HTMLButtonElement>(
    '.character-motion-keys button[data-selected="true"]',
  )];
  const button = (selector: string) => toolbarHost.querySelector<HTMLButtonElement>(selector)!;
  const seek = async (timeMs: number) => {
    await act(async () => {
      timelineUiStore.seek(timeMs, 3000);
      draw();
    });
  };
  const dispatchPointer = (target: EventTarget, type: string, clientX: number) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'pointerType', { configurable: true, value: 'mouse' });
    Object.defineProperty(event, 'pointerId', { configurable: true, value: 9 });
    Object.defineProperty(event, 'button', { configurable: true, value: 0 });
    Object.defineProperty(event, 'clientX', { configurable: true, value: clientX });
    target.dispatchEvent(event);
  };
  return {
    element,
    toolbarHost,
    draw,
    cleanup,
    markers,
    marker,
    selectedMarkers,
    button,
    seek,
    dispatchPointer,
  };
}

function openRig(rig: SelectionRig, projectRoot: string): void {
  currentCharacterId = rig.characterId;
  currentLayerId = rig.layerId;
  editorProjectStore.open(projectRoot, rig.project);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  selectionStore.selectCharacterPart(rig.armId);
}

afterEach(() => {
  currentCharacterId = null;
  currentLayerId = null;
  selectionStore.clear();
  editorProjectStore.clear();
  timelineUiStore.seek(0, 3000);
  vi.unstubAllGlobals();
});

it('cancels a projected source-key drag when the effective source mapping changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = mappingRig();
  openRig(rig, 'D:/h1-source-mapping-drag');
  timelineUiStore.seek(2125, 3000);
  const lane = await renderLane(rig);
  try {
    // 2x: Shot 2125 displays the source 250ms key; source 125ms is at 2063.
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs)))
      .toEqual([2000, 2063, 2125, 2500]);
    expect(lane.marker(2125)!.dataset.sourceFrameTimeMs).toBe('250');

    const projectBefore = editorProjectStore.getSnapshot()!.project;
    const keysBefore = rotationKeys(projectBefore, COPY_A);
    const revisionBefore = editorProjectStore.getSnapshot()!.revision;
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;

    // Start the drag on the projected source 250ms key at Shot 2125.
    await act(async () => lane.dispatchPointer(
      lane.marker(2125)!,
      'pointerdown',
      2125 * PIXELS_PER_MS,
    ));
    await act(async () => lane.dispatchPointer(
      lane.marker(2125)!,
      'pointermove',
      2125 * PIXELS_PER_MS + 9,
    ));
    expect(lane.marker(2125)!.dataset.dragging).toBe('true');

    // 2x -> 1x while the gesture is still open: Shot 2125 now projects the
    // source 125ms key, so the old gesture's mapping no longer exists.
    const remapped = changeMapping(projectBefore, 1);
    await act(async () => {
      editorProjectStore.updateProject(remapped, '修改动作段速率');
      lane.draw();
    });
    // The mapping change is the only History/revision step so far.
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore + 1);
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs)))
      .toEqual([2000, 2125, 2250]);
    expect(lane.marker(2125)!.dataset.sourceFrameTimeMs).toBe('125');
    // The stale gesture's preview is cleared instead of being re-claimed.
    expect(lane.marker(2125)!.dataset.dragging).toBe('false');
    expect(lane.selectedMarkers()).toEqual([]);

    // The genuinely late pointer-up must not write either source key.
    await act(async () => lane.dispatchPointer(
      lane.marker(2125)!,
      'pointerup',
      2125 * PIXELS_PER_MS + 9,
    ));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore + 1);
    expect(rotationKeys(editorProjectStore.getSnapshot()!.project, COPY_A)).toEqual(keysBefore);
    expect(lane.selectedMarkers()).toEqual([]);

    // A fresh drag from the same Shot position is legal again: it now edits the
    // source 125ms key under the 1x mapping. +17px asks for +2 source frames,
    // which projects 125ms -> 208ms to Shot 2208.
    await act(async () => lane.dispatchPointer(
      lane.marker(2125)!,
      'pointerdown',
      2125 * PIXELS_PER_MS,
    ));
    await act(async () => lane.dispatchPointer(
      lane.marker(2125)!,
      'pointermove',
      2125 * PIXELS_PER_MS + 17,
    ));
    expect(lane.marker(2125)!.dataset.dragging).toBe('true');
    expect(Number.parseFloat(lane.marker(2125)!.style.left))
      .toBeCloseTo(2208 * PIXELS_PER_MS, 6);

    await act(async () => lane.dispatchPointer(
      lane.marker(2125)!,
      'pointerup',
      2125 * PIXELS_PER_MS + 17,
    ));
    await act(async () => lane.draw());

    // Exactly one History step for the retime; the mapping change was the other.
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 2);
    expect(rotationKeys(editorProjectStore.getSnapshot()!.project, COPY_A))
      .toEqual([0, 208, 250, 1000]);
    // Preview, actual retime and the selected source key agree on 208ms at 1x.
    expect(lane.selectedMarkers().map((entry) => entry.dataset.sourceFrameTimeMs))
      .toEqual(['208']);
    expect(lane.selectedMarkers().map((entry) => Number(entry.dataset.timeMs)))
      .toEqual([2208]);
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs)))
      .toEqual([2000, 2208, 2250]);

    // A single Undo reverts only the retime back to the mapped source keys.
    await act(async () => {
      editorProjectStore.undo();
      lane.draw();
    });
    expect(rotationKeys(editorProjectStore.getSnapshot()!.project, COPY_A))
      .toEqual([0, 125, 250, 1000]);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
  } finally {
    await lane.cleanup();
  }
});

it.each([
  {
    change: 'moves the whole segment with Spacer',
    startMs: 2125,
    endMs: 3000,
    sourceAtOrigin: 125,
    movedSource: 208,
    expectedKeys: [0, 208, 250, 1000],
  },
  {
    change: 'trims only the segment end',
    startMs: 2000,
    endMs: 2750,
    sourceAtOrigin: 250,
    movedSource: 333,
    expectedKeys: [0, 125, 333, 1000],
  },
])('cancels a projected source-key drag when an edit $change', async ({
  startMs, endMs, sourceAtOrigin, movedSource, expectedKeys,
}) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const base = mappingRig();
  const atNormalRate = applyCharacterActionEventSourceMapping(base.project, {
    shotId: IDS.shot,
    layerId: base.layerId,
    eventId: EVENT_A,
  }, { playbackRate: 1, loop: true });
  const project = upsertCharacterActionEvent(atNormalRate, IDS.shot, base.layerId, {
    eventId: EVENT_A,
    actionId: COPY_A,
    startMs: 2000,
    endMs: 2875,
  });
  const rig = { ...base, project };
  openRig(rig, 'D:/h1-event-timing-drag');
  timelineUiStore.seek(2250, 3000);
  const lane = await renderLane(rig);
  try {
    const origin = 2250;
    const x = origin * PIXELS_PER_MS;
    expect(lane.marker(origin)!.dataset.sourceFrameTimeMs).toBe('250');
    const keysBefore = rotationKeys(project, COPY_A);
    const revisionBefore = editorProjectStore.getSnapshot()!.revision;
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;

    await act(async () => lane.dispatchPointer(lane.marker(origin)!, 'pointerdown', x));
    await act(async () => lane.dispatchPointer(lane.marker(origin)!, 'pointermove', x + 9));
    expect(lane.marker(origin)!.dataset.dragging).toBe('true');

    // Keep the event ID, source window, rate and loop unchanged. The same Shot
    // marker survives, but a whole-segment move gives it a different source key.
    // An end-only trim must also invalidate the pinned gesture.
    await act(async () => {
      if (startMs !== 2000) {
        timelineBatchStore.applyInsertGap({
          atMs: 2000,
          durationMs: startMs - 2000,
          layerIds: [rig.layerId],
        });
      } else {
        const retimed = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
          eventId: EVENT_A,
          actionId: COPY_A,
          startMs,
          endMs,
        });
        editorProjectStore.updateProject(retimed, '调整动作段时间');
      }
      lane.draw();
    });
    const segment = editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents.find(({ id }) => id === EVENT_A);
    expect(segment).toMatchObject({ startMs, endMs, sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 1, loop: true });
    expect(lane.marker(origin)!.dataset.sourceFrameTimeMs).toBe(String(sourceAtOrigin));
    expect(lane.marker(startMs + 250)!.dataset.sourceFrameTimeMs).toBe('250');
    expect(lane.marker(origin)!.dataset.dragging).toBe('false');

    // The cancelled gesture cannot write either source key on late pointer-up.
    await act(async () => lane.dispatchPointer(lane.marker(origin)!, 'pointerup', x + 9));
    expect(rotationKeys(editorProjectStore.getSnapshot()!.project, COPY_A)).toEqual(keysBefore);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore + 1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);

    // A fresh gesture at the same marker moves the current source key by two
    // frames. Both cases project that new source frame to Shot 2333ms.
    await act(async () => lane.dispatchPointer(lane.marker(origin)!, 'pointerdown', x));
    await act(async () => lane.dispatchPointer(lane.marker(origin)!, 'pointermove', x + 17));
    expect(lane.marker(origin)!.dataset.dragging).toBe('true');
    expect(Number.parseFloat(lane.marker(origin)!.style.left)).toBeCloseTo(2333 * PIXELS_PER_MS, 6);
    await act(async () => lane.dispatchPointer(lane.marker(origin)!, 'pointerup', x + 17));
    await act(async () => lane.draw());
    expect(rotationKeys(editorProjectStore.getSnapshot()!.project, COPY_A)).toEqual(expectedKeys);
    expect(lane.selectedMarkers().map((entry) => entry.dataset.sourceFrameTimeMs)).toEqual([String(movedSource)]);
    expect(lane.selectedMarkers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2333]);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 2);

    await act(async () => {
      editorProjectStore.undo();
      lane.draw();
    });
    expect(rotationKeys(editorProjectStore.getSnapshot()!.project, COPY_A)).toEqual(keysBefore);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    await act(async () => {
      editorProjectStore.undo();
      lane.draw();
    });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents)
      .toEqual(project.shots[0]!.timelineEvents);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
  } finally {
    await lane.cleanup();
  }
});

it('keeps an ordinary source-key selection re-projected by source identity across a mapping change', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = mappingRig();
  openRig(rig, 'D:/h1-ordinary-selection');
  timelineUiStore.seek(2125, 3000);
  const lane = await renderLane(rig);
  try {
    // Select the source 250ms key at its 2x projection.
    await act(async () => lane.marker(2125)!.click());
    expect(lane.selectedMarkers().map((entry) => entry.dataset.sourceFrameTimeMs)).toEqual(['250']);

    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    const remapped = changeMapping(editorProjectStore.getSnapshot()!.project, 1);
    await act(async () => {
      editorProjectStore.updateProject(remapped, '修改动作段速率');
      lane.draw();
    });
    // The ordinary selection is *not* cancelled: it follows source 250ms to
    // its new 1x projection at Shot 2250, while Shot 2125 is source 125ms.
    expect(lane.marker(2125)!.dataset.sourceFrameTimeMs).toBe('125');
    expect(lane.selectedMarkers().map((entry) => entry.dataset.sourceFrameTimeMs)).toEqual(['250']);
    expect(lane.selectedMarkers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2250]);

    // Editing it still addresses the source identity with a single Undo.
    await act(async () => lane.button('[data-testid="character-motion-delete-key"]').click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 2);
    expect(rotationKeys(editorProjectStore.getSnapshot()!.project, COPY_A))
      .toEqual([0, 125, 1000]);
  } finally {
    await lane.cleanup();
  }
});
