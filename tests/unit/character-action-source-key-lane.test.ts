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
  evaluateShotAtTime,
  resolveLayerVisualParts,
  upsertCharacterActionEvent,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { CharacterMotionLane } from '../../src/renderer/features/timeline/CharacterMotionLane';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ACTION_ID = '71000000-0000-4000-8000-000000000320';
const COPY_ID = '71000000-0000-4000-8000-000000000321';
const EVENT_ID = '71000000-0000-4000-8000-000000000322';

interface LaneRig {
  project: Project;
  characterId: string;
  layerId: string;
  armId: string;
}

/** 24fps, Shot 2000-3000, instance copy with an authored source window/rate. */
function laneRig(options: {
  keys: readonly { timeMs: number; value: number }[];
  source: {
    sourceStartMs?: number;
    sourceEndMs?: number;
    playbackRate?: number;
    loop?: boolean;
    reverse?: boolean;
  };
}): LaneRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const base = new CharacterService().createAdaptiveParts(buildProject(), {
    name: 'Source key lane rig',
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
          keys: options.keys.map(({ timeMs, value }) => ({
            timeMs,
            value,
            interpolationToNext: 'linear' as const,
          })),
        }],
      }],
    }),
  });
  let project = upsertCharacterActionEvent(withAction, IDS.shot, placed.layer.id, {
    actionId: ACTION_ID,
    startMs: 2000,
    endMs: 3000,
  }, () => EVENT_ID);
  project = duplicateCharacterActionForInstance(project, {
    shotId: IDS.shot,
    layerId: placed.layer.id,
    eventId: EVENT_ID,
  }, () => COPY_ID).project;
  project = applyCharacterActionEventSourceMapping(project, {
    shotId: IDS.shot,
    layerId: placed.layer.id,
    eventId: EVENT_ID,
  }, options.source);
  return { project, characterId, layerId: placed.layer.id, armId };
}

function copyAction(project: Project, characterId: string): LayeredCharacterAction {
  const character = project.characters.find((candidate) => candidate.id === characterId);
  const action = character && character.mode === 'adaptive-parts'
    ? (character.actions ?? []).find((candidate) => candidate.id === COPY_ID)
    : undefined;
  if (!action || !('kind' in action)) throw new Error('Missing instance copy fixture.');
  return action;
}

function rotationTrack(project: Project, characterId: string, partId: string) {
  return copyAction(project, characterId).tracks.find(
    (candidate) => candidate.partId === partId && candidate.property === 'transform.rotationDeg')!;
}

function sharedAction(project: Project, characterId: string): LayeredCharacterAction {
  const character = project.characters.find((candidate) => candidate.id === characterId);
  const action = character && character.mode === 'adaptive-parts'
    ? (character.actions ?? []).find((candidate) => candidate.id === ACTION_ID)
    : undefined;
  if (!action || !('kind' in action)) throw new Error('Missing shared action fixture.');
  return action;
}

function partVisual(project: Project, layerId: string, partId: string, timeMs: number) {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find((layer) => layer.id === layerId)!;
  return resolveLayerVisualParts(project, shot, evaluated, timeMs).parts
    .find((part) => part.partId === `${layerId}:${partId}`)!;
}

async function renderLane(rig: LaneRig) {
  const element = document.createElement('div');
  const toolbarHost = document.createElement('div');
  document.body.append(element, toolbarHost);
  const root = createRoot(element);
  const draw = () => {
    const snapshot = editorProjectStore.getSnapshot()!;
    const shot = snapshot.project.shots[0]!;
    root.render(createElement(CharacterMotionLane, {
      project: snapshot.project,
      shot,
      layerId: rig.layerId,
      currentTimeMs: timelineUiStore.getSnapshot().currentTimeMs,
      pixelsPerMs: 0.2,
      toolbarHost,
    }));
  };
  const cleanup = async () => {
    await act(async () => root.unmount());
    element.remove();
    toolbarHost.remove();
  };
  await act(async () => draw());
  const markers = () => [...element.querySelectorAll<HTMLButtonElement>('.character-motion-keys button[data-time-ms]')];
  const marker = (timeMs: number) => element.querySelector<HTMLButtonElement>(
    `.character-motion-keys button[data-time-ms="${timeMs}"]`,
  );
  const button = (selector: string) => toolbarHost.querySelector<HTMLButtonElement>(selector)!;
  const dispatchPointer = (target: EventTarget, type: string, clientX: number) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'pointerType', { configurable: true, value: 'mouse' });
    Object.defineProperty(event, 'pointerId', { configurable: true, value: 9 });
    Object.defineProperty(event, 'button', { configurable: true, value: 0 });
    Object.defineProperty(event, 'clientX', { configurable: true, value: clientX });
    target.dispatchEvent(event);
  };
  return { element, toolbarHost, draw, cleanup, markers, marker, button, dispatchPointer };
}

afterEach(() => {
  selectionStore.clear();
  editorProjectStore.clear();
  timelineUiStore.seek(0, 3000);
  vi.unstubAllGlobals();
});

it('shows a 2x source key at the non-Shot-grid projected time and deletes that exact source key', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = laneRig({
    keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 250, value: 18 }, { timeMs: 1000, value: 20 }],
    source: { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2 },
  });
  editorProjectStore.open('D:/source-key-lane-delete', rig.project);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  selectionStore.selectCharacterPart(rig.armId);
  timelineUiStore.seek(2100, 3000);
  const lane = await renderLane(rig);
  try {
    // Source 42ms at 2x projects to Shot 2021ms (not on the 24fps Shot grid).
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2000, 2021, 2125, 2500]);
    const marker = lane.marker(2021)!;
    expect(marker.dataset.sourceFrameIndex).toBe('1');
    expect(marker.dataset.sourceFrameTimeMs).toBe('42');
    expect(marker.dataset.actionId).toBe(COPY_ID);
    expect(marker.dataset.eventId).toBe(EVENT_ID);
    expect(marker.dataset.loopIndex).toBe('0');
    const sharedBefore = sharedAction(rig.project, rig.characterId);
    await act(async () => marker.click());
    expect(lane.element.querySelector('.character-motion-keys button[data-selected="true"]')?.getAttribute('data-time-ms'))
      .toBe('2021');
    await act(async () => lane.button('[data-testid="character-motion-delete-key"]').click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const project = editorProjectStore.getSnapshot()!.project;
    expect(rotationTrack(project, rig.characterId, rig.armId).keys.map((key) => key.timeMs))
      .toEqual([0, 250, 1000]);
    expect(sharedAction(project, rig.characterId)).toEqual(sharedBefore);
    const layer = project.shots[0]!.layers.find((entry) => entry.id === rig.layerId)!;
    expect(layer.animationClip?.tracks ?? []).toEqual([]);
    await act(async () => lane.draw());
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2000, 2125, 2500]);
    // The formal evaluator no longer shows the deleted source pose at its projection.
    expect(partVisual(project, rig.layerId, rig.armId, 2021))
      .not.toEqual(partVisual(rig.project, rig.layerId, rig.armId, 2021));
  } finally {
    await lane.cleanup();
  }
});

it('changes the easing of the exact projected source key instead of a neighbouring Shot key', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = laneRig({
    keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 1000, value: 20 }],
    source: { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2 },
  });
  editorProjectStore.open('D:/source-key-lane-easing', rig.project);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  selectionStore.selectCharacterPart(rig.armId);
  timelineUiStore.seek(2100, 3000);
  const lane = await renderLane(rig);
  try {
    await act(async () => lane.marker(2021)!.click());
    const easing = lane.toolbarHost.querySelector<HTMLSelectElement>('[data-testid="character-motion-easing"]');
    expect(easing).not.toBeNull();
    await act(async () => {
      easing!.value = 'ease-in';
      easing!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const track = rotationTrack(editorProjectStore.getSnapshot()!.project, rig.characterId, rig.armId);
    expect(track.keys.map((key) => [key.timeMs, key.interpolationToNext])).toEqual([
      [0, 'linear'],
      [42, 'ease-in'],
      [1000, 'linear'],
    ]);
    expect(sharedAction(editorProjectStore.getSnapshot()!.project, rig.characterId).tracks[0]!.keys
      .map((key) => key.interpolationToNext)).toEqual(['linear', 'linear', 'linear']);
  } finally {
    await lane.cleanup();
  }
});

it('copies the pose of the projected source key and pastes it onto the source frame grid', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = laneRig({
    keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 250, value: 18 }, { timeMs: 1000, value: 20 }],
    source: { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2 },
  });
  editorProjectStore.open('D:/source-key-lane-copy-paste', rig.project);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  selectionStore.selectCharacterPart(rig.armId);
  timelineUiStore.seek(2100, 3000);
  const lane = await renderLane(rig);
  try {
    const sharedBefore = sharedAction(rig.project, rig.characterId);
    await act(async () => lane.marker(2021)!.click());
    const copyButton = lane.button('[data-testid="character-motion-copy-pose"]');
    expect(copyButton.disabled).toBe(false);
    // The copy opens the "more" menu first in the real toolbar DOM.
    await act(async () => copyButton.click());
    await act(async () => timelineUiStore.seek(2333, 3000));
    await act(async () => lane.draw());
    const pasteButton = lane.button('[data-testid="character-motion-paste-pose"]');
    expect(pasteButton.disabled).toBe(false);
    await act(async () => pasteButton.click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const project = editorProjectStore.getSnapshot()!.project;
    const track = rotationTrack(project, rig.characterId, rig.armId);
    // Shot 2333ms at 2x -> source 666ms -> persisted source frame 667ms.
    expect(track.keys.find((key) => key.timeMs === 667)?.value).toBe(10);
    expect(sharedAction(project, rig.characterId)).toEqual(sharedBefore);
    expect(project.shots[0]!.layers.find((layer) => layer.id === rig.layerId)!
      .animationClip?.tracks ?? []).toEqual([]);
  } finally {
    await lane.cleanup();
  }
});

it('drags a projected source key by source frames and selects the real new key', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = laneRig({
    keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 250, value: 18 }, { timeMs: 1000, value: 20 }],
    source: { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2 },
  });
  editorProjectStore.open('D:/source-key-lane-drag', rig.project);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  selectionStore.selectCharacterPart(rig.armId);
  timelineUiStore.seek(2100, 3000);
  const lane = await renderLane(rig);
  try {
    const pixelsPerMs = 0.2;
    const from = lane.marker(2021)!;
    // 42 Shot ms at 2x == 2 source frames: source 42ms -> 125ms (Shot 2063ms).
    await act(async () => lane.dispatchPointer(from, 'pointerdown', 2021 * pixelsPerMs));
    await act(async () => lane.dispatchPointer(from, 'pointermove', (2021 + 21) * pixelsPerMs));
    await act(async () => lane.dispatchPointer(from, 'pointermove', (2021 + 42) * pixelsPerMs));
    await act(async () => lane.dispatchPointer(from, 'pointerup', (2021 + 42) * pixelsPerMs));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const project = editorProjectStore.getSnapshot()!.project;
    const track = rotationTrack(project, rig.characterId, rig.armId);
    // Source frame 1 (42ms) moves to frame 3 (125ms); no Shot-grid distortion.
    expect(track.keys.map((key) => key.timeMs)).toEqual([0, 125, 250, 1000]);
    await act(async () => lane.draw());
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2000, 2063, 2125, 2500]);
    const selected = lane.element.querySelector<HTMLButtonElement>(
      '.character-motion-keys button[data-selected="true"]',
    );
    expect(selected?.dataset.timeMs).toBe('2063');
    expect(selected?.dataset.sourceFrameTimeMs).toBe('125');
    // Undo restores the source key atomically.
    await act(async () => editorProjectStore.undo());
    await act(async () => lane.draw());
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2000, 2021, 2125, 2500]);
  } finally {
    await lane.cleanup();
  }
});

it('drags a multi-selection of projected source keys and selects their real new occurrences', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = laneRig({
    keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 250, value: 18 }, { timeMs: 1000, value: 20 }],
    source: { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2 },
  });
  editorProjectStore.open('D:/source-key-lane-drag-multi', rig.project);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  selectionStore.selectCharacterPart(rig.armId);
  timelineUiStore.seek(2100, 3000);
  const lane = await renderLane(rig);
  try {
    const pixelsPerMs = 0.2;
    await act(async () => lane.marker(2021)!.click());
    await act(async () => {
      lane.marker(2125)!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    });
    expect(lane.button('[data-testid="character-motion-selection-count"]').textContent).toContain('2');
    await act(async () => lane.dispatchPointer(lane.marker(2021)!, 'pointerdown', 2021 * pixelsPerMs));
    await act(async () => lane.dispatchPointer(lane.marker(2021)!, 'pointermove', (2021 + 42) * pixelsPerMs));
    await act(async () => lane.dispatchPointer(lane.marker(2021)!, 'pointerup', (2021 + 42) * pixelsPerMs));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const track = rotationTrack(editorProjectStore.getSnapshot()!.project, rig.characterId, rig.armId);
    expect(track.keys.map((key) => key.timeMs)).toEqual([0, 125, 333, 1000]);
    await act(async () => lane.draw());
    const selected = [...lane.element.querySelectorAll<HTMLButtonElement>(
      '.character-motion-keys button[data-selected="true"]',
    )].map((entry) => entry.dataset.sourceFrameTimeMs).sort();
    expect(selected).toEqual(['125', '333']);
  } finally {
    await lane.cleanup();
  }
});

it('keeps a non-loop terminal hold key visible, selectable and deletable at 83ms', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = laneRig({
    keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 83, value: 20 }],
    source: { sourceStartMs: 0, sourceEndMs: 83 },
  });
  editorProjectStore.open('D:/source-key-lane-terminal', rig.project);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  selectionStore.selectCharacterPart(rig.armId);
  timelineUiStore.seek(2100, 3000);
  const lane = await renderLane(rig);
  try {
    // The hold begins at Shot 2083 (event start + 83ms pass) and stays inside
    // the event, so the terminal frame 2 (83ms) is reachable for editing.
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2000, 2042, 2083]);
    const terminal = lane.marker(2083)!;
    expect(terminal.dataset.sourceFrameIndex).toBe('2');
    expect(terminal.dataset.sourceFrameTimeMs).toBe('83');
    await act(async () => terminal.click());
    await act(async () => lane.button('[data-testid="character-motion-delete-key"]').click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(rotationTrack(editorProjectStore.getSnapshot()!.project, rig.characterId, rig.armId)
      .keys.map((key) => key.timeMs)).toEqual([0, 42]);
  } finally {
    await lane.cleanup();
  }
});

it('does not write a selected source key after the event is re-pointed late', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = laneRig({
    keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 1000, value: 20 }],
    source: { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2 },
  });
  editorProjectStore.open('D:/source-key-lane-stale', rig.project);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  selectionStore.selectCharacterPart(rig.armId);
  timelineUiStore.seek(2100, 3000);
  const lane = await renderLane(rig);
  try {
    await act(async () => lane.marker(2021)!.click());
    expect(lane.button('[data-testid="character-motion-delete-key"]').disabled).toBe(false);
    // A late store change re-points the event to the shared action while the
    // stale lane selection still addresses the old private copy.
    const changed = structuredClone(editorProjectStore.getSnapshot()!.project);
    changed.shots[0]!.timelineEvents = changed.shots[0]!.timelineEvents.map((event) =>
      event.id === EVENT_ID ? { ...event, actionId: ACTION_ID } as typeof event : event);
    await act(async () => editorProjectStore.updateProject(changed, '切换动作段引用'));
    const undoAfterChange = editorProjectStore.history.getSnapshot().undoCount;
    await act(async () => lane.button('[data-testid="character-motion-delete-key"]').click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoAfterChange);
    expect(rotationTrack(editorProjectStore.getSnapshot()!.project, rig.characterId, rig.armId)
      .keys.map((key) => key.timeMs)).toEqual([0, 42, 1000]);
    expect(lane.element.textContent).toContain('引用已变化');
  } finally {
    await lane.cleanup();
  }
});

it('edits one source key for every loop cycle through the projected marker identity', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = laneRig({
    keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 167, value: 16 }, { timeMs: 500, value: 20 }],
    source: { sourceStartMs: 0, sourceEndMs: 250, playbackRate: 2, loop: true },
  });
  editorProjectStore.open('D:/source-key-lane-loop', rig.project);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  selectionStore.selectCharacterPart(rig.armId);
  // Cycle 1 starts at Shot 2125; source 42ms projects to the non-grid Shot 2146.
  timelineUiStore.seek(2125, 3000);
  const lane = await renderLane(rig);
  try {
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2125, 2146, 2209]);
    const cycleOne = lane.marker(2146)!;
    expect(cycleOne.dataset.loopIndex).toBe('1');
    expect(cycleOne.dataset.sourceFrameTimeMs).toBe('42');
    await act(async () => cycleOne.click());
    await act(async () => lane.button('[data-testid="character-motion-delete-key"]').click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(rotationTrack(editorProjectStore.getSnapshot()!.project, rig.characterId, rig.armId)
      .keys.map((key) => key.timeMs)).toEqual([0, 167, 500]);
    await act(async () => lane.draw());
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2125, 2209]);
    // The same source key occurrence disappears from cycle 0 too.
    timelineUiStore.seek(2000, 3000);
    await act(async () => lane.draw());
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2000, 2084]);
  } finally {
    await lane.cleanup();
  }
});

it('drags a projected source key rightwards under a reversed 2x mapping', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = laneRig({
    keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 250, value: 18 }, { timeMs: 1000, value: 20 }],
    source: { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2, reverse: true },
  });
  editorProjectStore.open('D:/source-key-lane-reverse-drag', rig.project);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  selectionStore.selectCharacterPart(rig.armId);
  timelineUiStore.seek(2375, 3000);
  const lane = await renderLane(rig);
  try {
    // Reversed 2x projections: source 1000/250/42/0 -> Shot 2000/2375/2479/2500.
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2000, 2375, 2479, 2500]);
    const from = lane.marker(2375)!;
    expect(from.dataset.sourceFrameTimeMs).toBe('250');
    const pixelsPerMs = 0.2;
    // A rightward Shot drag consumes the reversed source clock leftwards.
    await act(async () => lane.dispatchPointer(from, 'pointerdown', 2375 * pixelsPerMs));
    await act(async () => lane.dispatchPointer(from, 'pointermove', (2375 + 21) * pixelsPerMs));
    await act(async () => lane.dispatchPointer(from, 'pointerup', (2375 + 21) * pixelsPerMs));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const project = editorProjectStore.getSnapshot()!.project;
    // Source 250ms (frame 6) moves one frame LEFT to 208ms (frame 5).
    expect(rotationTrack(project, rig.characterId, rig.armId).keys.map((key) => key.timeMs))
      .toEqual([0, 42, 208, 1000]);
    await act(async () => lane.draw());
    // The relocated occurrence sits further right: 2375 -> 2396ms.
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2000, 2396, 2479, 2500]);
    const selected = lane.element.querySelector<HTMLButtonElement>(
      '.character-motion-keys button[data-selected="true"]',
    );
    expect(selected?.dataset.timeMs).toBe('2396');
    expect(selected?.dataset.sourceFrameTimeMs).toBe('208');
    await act(async () => editorProjectStore.undo());
    await act(async () => lane.draw());
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2000, 2375, 2479, 2500]);
  } finally {
    await lane.cleanup();
  }
});

it('does not commit a projected source drag after the direction is toggled late', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = laneRig({
    keys: [{ timeMs: 0, value: 0 }, { timeMs: 42, value: 10 }, { timeMs: 250, value: 18 }, { timeMs: 500, value: 20 }],
    source: { sourceStartMs: 0, sourceEndMs: 500, playbackRate: 1, reverse: true },
  });
  editorProjectStore.open('D:/source-key-lane-reverse-stale', rig.project);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  selectionStore.selectCharacterPart(rig.armId);
  // Source 250ms is the midpoint, so Shot 2250 projects the same key forwards
  // and backwards and the marker survives the direction toggle.
  timelineUiStore.seek(2250, 3000);
  const lane = await renderLane(rig);
  try {
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2000, 2250, 2458, 2500]);
    const from = lane.marker(2250)!;
    const pixelsPerMs = 0.2;
    await act(async () => lane.dispatchPointer(from, 'pointerdown', 2250 * pixelsPerMs));
    await act(async () => lane.dispatchPointer(from, 'pointermove', (2250 + 21) * pixelsPerMs));
    // The reversed source delta previewed above (-1) must not be committed after
    // the live mapping turns forward.
    const changed = applyCharacterActionEventSourceMapping(editorProjectStore.getSnapshot()!.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      eventId: EVENT_ID,
    }, { reverse: false });
    await act(async () => editorProjectStore.updateProject(changed, '切换动作方向'));
    // The lane paints from its project prop, so re-render it with the toggled
    // mapping before the late pointer-up.
    await act(async () => lane.draw());
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2000, 2042, 2250, 2500]);
    const undoAfterChange = editorProjectStore.history.getSnapshot().undoCount;
    await act(async () => lane.dispatchPointer(from, 'pointerup', (2250 + 21) * pixelsPerMs));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoAfterChange);
    expect(rotationTrack(editorProjectStore.getSnapshot()!.project, rig.characterId, rig.armId)
      .keys.map((key) => key.timeMs)).toEqual([0, 42, 250, 500]);
  } finally {
    await lane.cleanup();
  }
});
