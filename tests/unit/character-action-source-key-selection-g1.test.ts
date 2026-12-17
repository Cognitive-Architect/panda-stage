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
  resolveCharacterActionInstanceEditForInput,
  retimeCharacterActionInstanceSourceKeys,
  upsertCharacterActionEvent,
  type Project,
} from '../../src/domain';
import { CharacterMotionGesture } from '../../src/renderer/features/canvas/characterMotionGesture';
import { CharacterMotionLane } from '../../src/renderer/features/timeline/CharacterMotionLane';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ACTION_ID = '71000000-0000-4000-8000-000000000510';
const COPY_A = '71000000-0000-4000-8000-000000000511';
const COPY_B = '71000000-0000-4000-8000-000000000512';
const COPY_C = '71000000-0000-4000-8000-000000000513';
const EVENT_A = '71000000-0000-4000-8000-000000000514';
const EVENT_B = '71000000-0000-4000-8000-000000000515';
const PIXELS_PER_MS = 0.2;

interface SelectionRig {
  project: Project;
  characterId: string;
  layerId: string;
  armId: string;
}

function baseRig(): SelectionRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const base = new CharacterService().createAdaptiveParts(buildProject(), {
    name: 'Selection identity rig',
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
            { timeMs: 42, value: 10, interpolationToNext: 'linear' as const },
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
 * Two independent private copies A/B on the same Character Layer, each played by
 * its own segment. Both carry the same 42ms wrist source key; at 2x that key is
 * projected to Shot 21ms (copy A) and 1521ms (copy B).
 */
function twoCopyRig(): SelectionRig {
  const rig = baseRig();
  let project = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
    actionId: ACTION_ID,
    startMs: 0,
    endMs: 1000,
  }, () => EVENT_A);
  project = duplicateCharacterActionForInstance(project, {
    shotId: IDS.shot,
    layerId: rig.layerId,
    eventId: EVENT_A,
  }, () => COPY_A).project;
  project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
    actionId: ACTION_ID,
    startMs: 1500,
    endMs: 2500,
  }, () => EVENT_B);
  project = duplicateCharacterActionForInstance(project, {
    shotId: IDS.shot,
    layerId: rig.layerId,
    eventId: EVENT_B,
  }, () => COPY_B).project;
  project = applyCharacterActionEventSourceMapping(project, {
    shotId: IDS.shot,
    layerId: rig.layerId,
    eventId: EVENT_A,
  }, { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2 });
  project = applyCharacterActionEventSourceMapping(project, {
    shotId: IDS.shot,
    layerId: rig.layerId,
    eventId: EVENT_B,
  }, { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2 });
  return { ...rig, project };
}

/** One segment at 2000-3000ms whose private copy is COPY_A; 2x projection. */
function singleCopyRig(): SelectionRig {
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

/** One segment that loops its [0,250) source window once per 250ms. */
function loopRig(): SelectionRig {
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
  }, { sourceStartMs: 0, sourceEndMs: 250, playbackRate: 1, loop: true });
  return { ...rig, project };
}

function actionOf(project: Project, actionId: string) {
  const character = project.characters.find((candidate) => candidate.id === currentCharacterId);
  const action = (character?.actions ?? []).find((candidate) => candidate.id === actionId);
  if (!action || !('kind' in action)) throw new Error(`Missing action ${actionId}.`);
  return action;
}

let currentCharacterId: string | null = null;

function rotationKeys(project: Project, actionId: string): number[] {
  return actionOf(project, actionId).tracks
    .find((track) => track.property === 'transform.rotationDeg')!
    .keys.map((key) => key.timeMs);
}

function easingOf(project: Project, actionId: string, timeMs: number): string | undefined {
  return actionOf(project, actionId).tracks
    .find((track) => track.property === 'transform.rotationDeg')!
    .keys.find((key) => key.timeMs === timeMs)?.interpolationToNext;
}

/**
 * Clone copy A into a fresh private copy and re-point only the event to it. The
 * clone keeps byte-identical tracks, so every projected marker time stays stable
 * while the real source identity changes.
 */
function repointToFreshPrivateCopy(rig: SelectionRig, project: Project): Project {
  const source = actionOf(project, COPY_A);
  const clone = { ...structuredClone(source), id: COPY_C, name: '挥手 副本 2' };
  const next = ProjectSchema.parse({
    ...project,
    characters: project.characters.map((character) => character.id !== rig.characterId
      ? character
      : { ...character, actions: [...(character.actions ?? []), clone] }),
    shots: project.shots.map((shot) => shot.id !== IDS.shot
      ? shot
      : {
          ...shot,
          timelineEvents: shot.timelineEvents.map((event) =>
            event.id === EVENT_A && event.type === 'character-action'
              ? { ...event, actionId: COPY_C }
              : event),
        }),
  });
  return next;
}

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
  editorProjectStore.open(projectRoot, rig.project);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  selectionStore.selectCharacterPart(rig.armId);
}

afterEach(() => {
  currentCharacterId = null;
  selectionStore.clear();
  editorProjectStore.clear();
  timelineUiStore.seek(0, 3000);
  vi.unstubAllGlobals();
});

it('keeps a copy A selection out of copy B and only edits B after an explicit reselect', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = twoCopyRig();
  openRig(rig, 'D:/g1-selection-cross-copy');
  timelineUiStore.seek(10, 3000);
  const lane = await renderLane(rig);
  try {
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([0, 21, 125, 500]);
    await act(async () => lane.marker(21)!.click());
    expect(lane.selectedMarkers().map((entry) => entry.dataset.sourceFrameTimeMs)).toEqual(['42']);
    expect(lane.button('[data-testid="character-motion-delete-key"]').disabled).toBe(false);

    const copyABefore = rotationKeys(editorProjectStore.getSnapshot()!.project, COPY_A);
    const copyBBefore = rotationKeys(editorProjectStore.getSnapshot()!.project, COPY_B);
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;

    // Seek into copy B: its own projected markers appear; copy A's selection must
    // never be reinterpreted as copy B's key at the same source frame.
    await lane.seek(1510);
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([1500, 1521, 1625, 2000]);
    expect(lane.marker(1521)!.dataset.actionId).toBe(COPY_B);
    expect(lane.selectedMarkers()).toEqual([]);
    expect(lane.button('[data-testid="character-motion-delete-key"]').disabled).toBe(true);
    // A blocked delete must not write either copy.
    await act(async () => lane.button('[data-testid="character-motion-delete-key"]').click());
    const afterBlocked = editorProjectStore.getSnapshot()!.project;
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
    expect(rotationKeys(afterBlocked, COPY_A)).toEqual(copyABefore);
    expect(rotationKeys(afterBlocked, COPY_B)).toEqual(copyBBefore);

    // Only an explicit reselect inside copy B becomes a legal edit target.
    await act(async () => lane.marker(1521)!.click());
    expect(lane.selectedMarkers().map((entry) => entry.dataset.sourceFrameTimeMs)).toEqual(['42']);
    await act(async () => lane.button('[data-testid="character-motion-delete-key"]').click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    const edited = editorProjectStore.getSnapshot()!.project;
    expect(rotationKeys(edited, COPY_B)).toEqual([0, 250, 1000]);
    expect(rotationKeys(edited, COPY_A)).toEqual(copyABefore);
    expect(rotationKeys(edited, ACTION_ID)).toEqual([0, 42, 250, 1000]);
    expect(edited.shots[0]!.layers.find((layer) => layer.id === rig.layerId)!
      .shotMotion?.tracks ?? []).toEqual([]);
  } finally {
    await lane.cleanup();
  }
});

it('does not let a copy A drag write either copy after seeking into copy B', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = twoCopyRig();
  openRig(rig, 'D:/g1-drag-cross-copy');
  timelineUiStore.seek(10, 3000);
  const lane = await renderLane(rig);
  try {
    const projectBefore = editorProjectStore.getSnapshot()!.project;
    const copyABefore = rotationKeys(projectBefore, COPY_A);
    const copyBBefore = rotationKeys(projectBefore, COPY_B);
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    await act(async () => lane.dispatchPointer(lane.marker(21)!, 'pointerdown', 21 * PIXELS_PER_MS));
    await act(async () => lane.dispatchPointer(
      lane.marker(21)!,
      'pointermove',
      (21 + 42) * PIXELS_PER_MS,
    ));
    // Seek into copy B while the copy A gesture is still open, then release over
    // the newly rendered copy B marker.
    await lane.seek(1510);
    expect(lane.marker(1521)!.dataset.actionId).toBe(COPY_B);
    await act(async () => lane.dispatchPointer(
      lane.marker(1521)!,
      'pointerup',
      (21 + 42) * PIXELS_PER_MS,
    ));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
    const projectAfter = editorProjectStore.getSnapshot()!.project;
    expect(rotationKeys(projectAfter, COPY_A)).toEqual(copyABefore);
    expect(rotationKeys(projectAfter, COPY_B)).toEqual(copyBBefore);
    expect(lane.selectedMarkers()).toEqual([]);
  } finally {
    await lane.cleanup();
  }
});

it('refuses copy A easing after seeking into copy B and applies it only to a reselected B key', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = twoCopyRig();
  openRig(rig, 'D:/g1-easing-cross-copy');
  timelineUiStore.seek(10, 3000);
  const lane = await renderLane(rig);
  try {
    await act(async () => lane.marker(21)!.click());
    expect(lane.toolbarHost.querySelector('[data-testid="character-motion-easing"]')).not.toBeNull();
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    await lane.seek(1510);
    // The stale copy-A easing control is gone: there is no selected source key.
    expect(lane.toolbarHost.querySelector('[data-testid="character-motion-easing"]')).toBeNull();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
    expect(easingOf(editorProjectStore.getSnapshot()!.project, COPY_A, 42)).toBe('linear');
    expect(easingOf(editorProjectStore.getSnapshot()!.project, COPY_B, 42)).toBe('linear');

    await act(async () => lane.marker(1521)!.click());
    const easing = lane.toolbarHost.querySelector<HTMLSelectElement>(
      '[data-testid="character-motion-easing"]',
    );
    expect(easing).not.toBeNull();
    await act(async () => {
      easing!.value = 'ease-in';
      easing!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    const edited = editorProjectStore.getSnapshot()!.project;
    expect(easingOf(edited, COPY_B, 42)).toBe('ease-in');
    expect(easingOf(edited, COPY_A, 42)).toBe('linear');
  } finally {
    await lane.cleanup();
  }
});

it('does not let a late pointer-up retime a different private copy after a re-point', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = singleCopyRig();
  openRig(rig, 'D:/g1-late-pointer-up');
  timelineUiStore.seek(2100, 3000);
  const lane = await renderLane(rig);
  try {
    // Start a projected source-key drag on copy A (source 42ms at Shot 2021ms).
    await act(async () => lane.dispatchPointer(lane.marker(2021)!, 'pointerdown', 2021 * PIXELS_PER_MS));
    await act(async () => lane.dispatchPointer(
      lane.marker(2021)!,
      'pointermove',
      (2021 + 42) * PIXELS_PER_MS,
    ));
    // The event is re-pointed to a fresh private copy with identical tracks while
    // the gesture is still open; only the real source identity distinguishes them.
    const repointed = repointToFreshPrivateCopy(rig, editorProjectStore.getSnapshot()!.project);
    await act(async () => {
      editorProjectStore.updateProject(repointed, '切换动作段引用');
      lane.draw();
    });
    const undoAfterRepoint = editorProjectStore.history.getSnapshot().undoCount;
    expect(lane.marker(2021)).not.toBeNull();

    // The genuinely late pointer-up must not be claimed by the new render's copy.
    await act(async () => lane.dispatchPointer(
      lane.marker(2021)!,
      'pointerup',
      (2021 + 42) * PIXELS_PER_MS,
    ));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoAfterRepoint);
    const project = editorProjectStore.getSnapshot()!.project;
    expect(rotationKeys(project, COPY_A)).toEqual([0, 42, 250, 1000]);
    expect(rotationKeys(project, COPY_C)).toEqual([0, 42, 250, 1000]);
  } finally {
    await lane.cleanup();
  }
});

it('invalidates a copy A selection when the event is re-pointed to another private copy', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = singleCopyRig();
  openRig(rig, 'D:/g1-selection-repoint');
  timelineUiStore.seek(2100, 3000);
  const lane = await renderLane(rig);
  try {
    await act(async () => lane.marker(2021)!.click());
    expect(lane.button('[data-testid="character-motion-delete-key"]').disabled).toBe(false);

    const repointed = repointToFreshPrivateCopy(rig, editorProjectStore.getSnapshot()!.project);
    await act(async () => {
      editorProjectStore.updateProject(repointed, '切换动作段引用');
      lane.draw();
    });
    const undoAfterRepoint = editorProjectStore.history.getSnapshot().undoCount;
    // Same projected markers exist, but they now belong to a different action id.
    expect(lane.marker(2021)!.dataset.actionId).toBe(COPY_C);
    expect(lane.selectedMarkers()).toEqual([]);
    expect(lane.button('[data-testid="character-motion-delete-key"]').disabled).toBe(true);

    await act(async () => lane.button('[data-testid="character-motion-delete-key"]').click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoAfterRepoint);
    expect(rotationKeys(editorProjectStore.getSnapshot()!.project, COPY_A))
      .toEqual([0, 42, 250, 1000]);
    expect(rotationKeys(editorProjectStore.getSnapshot()!.project, COPY_C))
      .toEqual([0, 42, 250, 1000]);

    // A fresh selection on the current private copy is legal again.
    await act(async () => lane.marker(2021)!.click());
    await act(async () => lane.button('[data-testid="character-motion-delete-key"]').click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoAfterRepoint + 1);
    const edited = editorProjectStore.getSnapshot()!.project;
    expect(rotationKeys(edited, COPY_C)).toEqual([0, 250, 1000]);
    expect(rotationKeys(edited, COPY_A)).toEqual([0, 42, 250, 1000]);
  } finally {
    await lane.cleanup();
  }
});

it('re-projects an existing selection by source identity after the source mapping changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = singleCopyRig();
  openRig(rig, 'D:/g1-mapping-change');
  timelineUiStore.seek(2100, 3000);
  const lane = await renderLane(rig);
  try {
    await act(async () => lane.marker(2021)!.click());
    expect(lane.selectedMarkers().map((entry) => entry.dataset.sourceFrameTimeMs)).toEqual(['42']);
    // 2x -> 1x: the same source frame 42 now projects to Shot 2042.
    const remapped = applyCharacterActionEventSourceMapping(
      editorProjectStore.getSnapshot()!.project,
      { shotId: IDS.shot, layerId: rig.layerId, eventId: EVENT_A },
      { playbackRate: 1 },
    );
    await act(async () => {
      editorProjectStore.updateProject(remapped, '修改动作段速率');
      lane.draw();
    });
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2000, 2042, 2250]);
    expect(lane.selectedMarkers().map((entry) => entry.dataset.timeMs)).toEqual(['2042']);
    expect(lane.selectedMarkers().map((entry) => entry.dataset.sourceFrameTimeMs)).toEqual(['42']);
    await act(async () => lane.button('[data-testid="character-motion-delete-key"]').click());
    // One Undo for the mapping change, one for the source-key delete.
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    expect(rotationKeys(editorProjectStore.getSnapshot()!.project, COPY_A)).toEqual([0, 250, 1000]);
  } finally {
    await lane.cleanup();
  }
});

it('re-projects a selection across loop cycles of the same copy and edits the source key once', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = loopRig();
  openRig(rig, 'D:/g1-loop-selection');
  timelineUiStore.seek(2042, 3000);
  const lane = await renderLane(rig);
  try {
    await act(async () => lane.marker(2042)!.click());
    expect(lane.selectedMarkers().map((entry) => entry.dataset.loopIndex)).toEqual(['0']);
    // Cycle 1 of the same event: the identical source identity is re-projected.
    await lane.seek(2292);
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2250, 2292]);
    expect(lane.selectedMarkers().map((entry) => entry.dataset.timeMs)).toEqual(['2292']);
    expect(lane.selectedMarkers().map((entry) => entry.dataset.loopIndex)).toEqual(['1']);
    expect(lane.selectedMarkers().map((entry) => entry.dataset.sourceFrameTimeMs)).toEqual(['42']);
    await act(async () => lane.button('[data-testid="character-motion-delete-key"]').click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(rotationKeys(editorProjectStore.getSnapshot()!.project, COPY_A)).toEqual([0, 250, 1000]);
    // Both cycles lost the same source key occurrence.
    await lane.seek(2042);
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2000]);
  } finally {
    await lane.cleanup();
  }
});

it('drops a selection whose source key no longer exists instead of writing a stale frame', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = singleCopyRig();
  openRig(rig, 'D:/g1-stale-source-key');
  timelineUiStore.seek(2100, 3000);
  const lane = await renderLane(rig);
  try {
    await act(async () => lane.marker(2021)!.click());
    expect(lane.button('[data-testid="character-motion-delete-key"]').disabled).toBe(false);
    // Another operation moves the selected source key from 42ms to 125ms.
    const before = editorProjectStore.getSnapshot()!.project;
    const edit = resolveCharacterActionInstanceEditForInput(before, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 2100,
    })!;
    const retimed = retimeCharacterActionInstanceSourceKeys(before, edit, rig.armId, [42], 2);
    await act(async () => {
      editorProjectStore.updateProject(retimed, '调整动作源关键帧时间');
      lane.draw();
    });
    expect(rotationKeys(editorProjectStore.getSnapshot()!.project, COPY_A)).toEqual([0, 125, 250, 1000]);
    const undoAfterRetime = editorProjectStore.history.getSnapshot().undoCount;
    expect(lane.selectedMarkers()).toEqual([]);
    expect(lane.button('[data-testid="character-motion-delete-key"]').disabled).toBe(true);
    await act(async () => lane.button('[data-testid="character-motion-delete-key"]').click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoAfterRetime);
    expect(rotationKeys(editorProjectStore.getSnapshot()!.project, COPY_A)).toEqual([0, 125, 250, 1000]);
  } finally {
    await lane.cleanup();
  }
});

it('resolves an explicit selection identity through its own event, never a shared-copy sibling segment', () => {
  const rig = baseRig();
  // One private copy is shared by two segments of the same Character Layer.
  let project = upsertCharacterActionEvent(rig.project, IDS.shot, rig.layerId, {
    actionId: ACTION_ID,
    startMs: 0,
    endMs: 1000,
  }, () => EVENT_A);
  project = duplicateCharacterActionForInstance(project, {
    shotId: IDS.shot,
    layerId: rig.layerId,
    eventId: EVENT_A,
  }, () => COPY_A).project;
  project = upsertCharacterActionEvent(project, IDS.shot, rig.layerId, {
    actionId: COPY_A,
    startMs: 1500,
    endMs: 2500,
  }, () => EVENT_B);
  // Playhead inside segment B but the selection identity belongs to segment A.
  expect(resolveCharacterActionInstanceEditForInput(project, {
    shotId: IDS.shot,
    layerId: rig.layerId,
    timeMs: 1510,
    actionEdit: { eventId: EVENT_A, actionId: COPY_A, localTimeMs: 42, sourceTimeMs: 42 },
  })).toBeUndefined();
  const own = resolveCharacterActionInstanceEditForInput(project, {
    shotId: IDS.shot,
    layerId: rig.layerId,
    timeMs: 10,
    actionEdit: { eventId: EVENT_A, actionId: COPY_A, localTimeMs: 42, sourceTimeMs: 42 },
  });
  expect(own?.event.id).toBe(EVENT_A);
  expect(own?.actionId).toBe(COPY_A);
  expect(own?.sourceFrameTimeMs).toBe(42);
});

it('does not let a stale toolbar delete a selected source key after the explicitly chosen segment releases', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = twoCopyRig();
  const project = applyCharacterActionEventSourceMapping(rig.project, { shotId: IDS.shot, layerId: rig.layerId, eventId: EVENT_B },
    { sourceEndBehavior: 'release' });
  openRig({ ...rig, project }, 'D:/g1-release-toolbar');
  selectionStore.selectCharacterAction(EVENT_B);
  timelineUiStore.seek(1600, 3000);
  const lane = await renderLane({ ...rig, project });
  try {
    await act(async () => lane.marker(1521)!.click());
    const remove = lane.button('[data-testid="character-motion-delete-key"]');
    expect(remove.disabled).toBe(false);
    await act(async () => {
      timelineUiStore.seek(2125, 3000);
      // Exercise an old toolbar event before the parent can render the newly released segment.
      remove.click();
    });
    expect(rotationKeys(editorProjectStore.getSnapshot()!.project, COPY_B)).toEqual([0, 42, 250, 1000]);
    await lane.seek(2125);
    expect(lane.button('[data-testid="character-motion-delete-key"]').disabled).toBe(true);
    expect(lane.selectedMarkers()).toEqual([]);
  } finally {
    await lane.cleanup();
  }
});

it('does not paste through a stale toolbar after the playhead leaves the private source', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = twoCopyRig();
  const project = applyCharacterActionEventSourceMapping(rig.project, { shotId: IDS.shot, layerId: rig.layerId, eventId: EVENT_B },
    { sourceEndBehavior: 'release' });
  openRig({ ...rig, project }, 'D:/g1-release-paste');
  selectionStore.selectCharacterAction(EVENT_B);
  timelineUiStore.seek(1600, 3000);
  const lane = await renderLane({ ...rig, project });
  try {
    await act(async () => lane.marker(1521)!.click());
    await act(async () => lane.button('[data-testid="character-motion-copy-pose"]').click());
    await lane.seek(1625);
    const paste = lane.button('[data-testid="character-motion-paste-pose"]');
    expect(paste.disabled).toBe(false);
    const before = editorProjectStore.getSnapshot()!.project;
    await act(async () => {
      timelineUiStore.seek(2125, 3000);
      paste.click();
    });
    expect(editorProjectStore.getSnapshot()!.project).toBe(before);
    await lane.seek(1625);
    await act(async () => lane.button('[data-testid="character-motion-paste-pose"]').click());
    expect(editorProjectStore.getSnapshot()!.project).not.toBe(before);
  } finally {
    await lane.cleanup();
  }
});


it.each([false, true])('pastes on the formal half-speed source frame (trimmed loop: %s)', async loop => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const r = twoCopyRig();
    const mapped = applyCharacterActionEventSourceMapping(r.project, { shotId: IDS.shot, layerId: r.layerId, eventId: EVENT_A },
      { sourceStartMs: 0, sourceEndMs: loop ? 167 : 1000, playbackRate: 0.5, loop });
    const project = ProjectSchema.parse({ ...mapped, characters: mapped.characters.map(row => row.id !== r.characterId ? row : {
      ...row, actions: row.actions?.map(action => action.id !== COPY_A || !('kind' in action) ? action : { ...action, tracks: [{
        partId: r.armId, property: 'transform.rotationDeg', keys: [0, 83, 125, 1000].map((timeMs, index) =>
          ({ timeMs, value: [90, 2, 3, 20][index], interpolationToNext: 'linear' })),
      }] }),
    }) });
    openRig({ ...r, project }, 'D:/g1-half-paste');
    selectionStore.selectCharacterAction(EVENT_A);
    const lane = await renderLane({ ...r, project });
    try {
      await act(async () => lane.marker(0)!.click());
      await act(async () => lane.button('[data-testid="character-motion-copy-pose"]').click());
      await lane.seek(loop ? 292 : 208);
      await act(async () => lane.button('[data-testid="character-motion-paste-pose"]').click());
      const keys = actionOf(editorProjectStore.getSnapshot()!.project, COPY_A).tracks[0]!.keys;
      expect(keys.filter(key => key.timeMs <= 167).map(key => [key.timeMs, key.value])).toEqual([[0, 90], [83, 2], [125, 90]]);
    } finally {
      await lane.cleanup();
    }
});

it('keeps a selected source marker when nearest snapping would leave the final loop', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const r = twoCopyRig();
  const mapped = applyCharacterActionEventSourceMapping(r.project, { shotId: IDS.shot, layerId: r.layerId, eventId: EVENT_A },
    { sourceStartMs: 0, sourceEndMs: 333, playbackRate: 2, loop: true, loopCount: 5, sourceEndBehavior: 'release' });
  const project = ProjectSchema.parse({ ...mapped, characters: mapped.characters.map(row => row.id !== r.characterId ? row : {
    ...row, actions: row.actions?.map(action => action.id !== COPY_A || !('kind' in action) ? action : { ...action, tracks:
      action.tracks.map(track => ({ ...track, keys: [...track.keys.slice(0, -1),
        { timeMs: 292, value: 42, interpolationToNext: 'linear' }, track.keys.at(-1)!] })),
    }),
  }) });
  openRig({ ...r, project }, 'D:/g1-last-loop-marker');
  selectionStore.selectCharacterAction(EVENT_A);
  timelineUiStore.seek(750, 3000);
  const lane = await renderLane({ ...r, project });
  try {
    const marker = lane.markers().find(row => row.dataset.sourceFrameTimeMs === '292')!;
    expect(marker.dataset.loopIndex).toBe('4');
    await act(async () => marker.click());
    await act(async () => lane.draw());
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(792);
    expect(lane.selectedMarkers()[0]?.dataset.sourceFrameTimeMs).toBe('292');
    expect(lane.button('[data-testid="character-motion-copy-pose"]').disabled).toBe(false);
  } finally {
    await lane.cleanup();
  }
});

it.each([false, true].flatMap(explicit => [1, 2.3].map(rate => ({ explicit, rate }))))(
  'pastes into the terminal hold key (explicit: $explicit, rate: $rate)', async ({ explicit, rate }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const r = twoCopyRig();
  const mapped = applyCharacterActionEventSourceMapping(r.project, { shotId: IDS.shot, layerId: r.layerId, eventId: EVENT_A },
    { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: rate, sourceEndBehavior: 'hold' });
  const project = ProjectSchema.parse({ ...mapped, shots: mapped.shots.map(shot => ({ ...shot,
    timelineEvents: shot.timelineEvents.map(event => event.id === EVENT_A ? { ...event, endMs: 3000 } : event),
  })), characters: mapped.characters.map(row => row.id !== r.characterId ? row : {
    ...row, actions: row.actions?.map(action => action.id !== COPY_A || !('kind' in action) ? action : { ...action, tracks: [{
      partId: r.armId, property: 'transform.rotationDeg', keys: [0, 958, 1000].map((timeMs, index) =>
        ({ timeMs, value: [90, 6, 10][index], interpolationToNext: 'linear' })),
    }] }),
  }) });
  openRig({ ...r, project }, 'D:/g1-hold-paste');
  if (explicit) selectionStore.selectCharacterAction(EVENT_A);
  const lane = await renderLane({ ...r, project });
  try {
    await act(async () => lane.marker(0)!.click());
    await act(async () => lane.button('[data-testid="character-motion-copy-pose"]').click());
    await act(async () => lane.markers().find(marker => marker.dataset.sourceFrameTimeMs === '1000')!.click());
    await act(async () => lane.draw());
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(rate === 1 ? 1000 : 458);
    const paste = lane.button('[data-testid="character-motion-paste-pose"]');
    expect(paste.disabled).toBe(false);
    await act(async () => paste.click());
    expect(actionOf(editorProjectStore.getSnapshot()!.project, COPY_A).tracks[0]!.keys.map(key => key.value))
      .toEqual([90, 6, 90]);
  } finally {
    await lane.cleanup();
  }
});

it.each([false, true])('drags the named half-speed source without overwriting the preceding key (loop: %s)', loop => {
  const r = twoCopyRig();
  const mapped = applyCharacterActionEventSourceMapping(r.project, { shotId: IDS.shot, layerId: r.layerId, eventId: EVENT_A },
    { sourceStartMs: 0, sourceEndMs: loop ? 167 : 1000, playbackRate: 0.5, loop });
  const project = ProjectSchema.parse({ ...mapped, characters: mapped.characters.map(row => row.id !== r.characterId ? row : {
    ...row, actions: row.actions?.map(action => action.id !== COPY_A || !('kind' in action) ? action : { ...action, tracks: [{
      partId: r.armId, property: 'transform.offsetX', keys: [0, 83, 125, 1000].map((timeMs, index) =>
        ({ timeMs, value: [0, 2, 3, 20][index], interpolationToNext: 'linear' })),
    }] }),
  }) });
  openRig({ ...r, project }, 'D:/g1-named-drag');
  selectionStore.selectCharacterAction(EVENT_A);
  const gesture = new CharacterMotionGesture(editorProjectStore, {
    shotId: IDS.shot, layerId: r.layerId, partId: r.armId, timeMs: loop ? 292 : 208, autoKey: true,
  }, () => true);
  gesture.commit({ 'transform.offsetX': gesture.values['transform.offsetX'] + 1 });
  expect(actionOf(editorProjectStore.getSnapshot()!.project, COPY_A).tracks[0]!.keys.map(key => key.value))
    .toEqual([0, 2, 4, 20]);
});

it.each(['click', 'shift', 'toggle'])('keeps a skipped source key as the paste target until the user moves the playhead (%s)', async mode => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const r = twoCopyRig();
  const project = applyCharacterActionEventSourceMapping(r.project, { shotId: IDS.shot, layerId: r.layerId, eventId: EVENT_A },
    { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 3 });
  openRig({ ...r, project }, 'D:/g1-off-grid-paste');
  selectionStore.selectCharacterAction(EVENT_A);
  const lane = await renderLane({ ...r, project });
  try {
    await act(async () => lane.markers().find(row => row.dataset.sourceFrameTimeMs === '1000')!.click());
    await act(async () => lane.draw());
    await act(async () => lane.button('[data-testid="character-motion-copy-pose"]').click());
    if (mode !== 'click') {
      const toggle = async (time: string) => {
        await act(async () => {
          lane.markers().find(row => row.dataset.sourceFrameTimeMs === time)!.dispatchEvent(
            new MouseEvent('click', { bubbles: true, shiftKey: true }));
        });
        await act(async () => lane.draw());
      };
      if (mode === 'shift') {
        await toggle('1000');
        expect(lane.selectedMarkers()).toHaveLength(0);
        await toggle('42');
      } else {
        await act(async () => lane.markers().find(row => row.dataset.sourceFrameTimeMs === '42')!.click());
        await toggle('0');
        await toggle('0');
        expect(lane.selectedMarkers().map(row => row.dataset.sourceFrameTimeMs)).toEqual(['42']);
      }
    } else {
      await act(async () => lane.markers().find(row => row.dataset.sourceFrameTimeMs === '42')!.click());
    }
    await act(async () => lane.draw());
    await act(async () => lane.button('[data-testid="character-motion-paste-pose"]').click());
    const keys = () => actionOf(editorProjectStore.getSnapshot()!.project, COPY_A).tracks[0]!.keys;
    expect(keys().map(key => key.value)).toEqual([0, 20, 18, 20]);
    const afterFirstPaste = keys();
    await act(async () => lane.draw());
    await act(async () => lane.button('[data-testid="character-motion-paste-pose"]').click());
    expect(keys()).toEqual(afterFirstPaste);
    await lane.seek(42);
    await act(async () => lane.button('[data-testid="character-motion-paste-pose"]').click());
    expect(keys().find(key => key.timeMs === 125)?.value).toBe(keys().find(key => key.timeMs === 1000)?.value);
  } finally {
    await lane.cleanup();
  }
});
