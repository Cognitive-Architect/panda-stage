// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  CharacterMotionService,
  CharacterService,
  LayerService,
  ProjectSchema,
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

const ACTION_A = '71000000-0000-4000-8000-000000000440';
const ACTION_B = '71000000-0000-4000-8000-000000000441';
const COPY_A = '71000000-0000-4000-8000-000000000442';
const COPY_B = '71000000-0000-4000-8000-000000000443';
const EVENT_A = '71000000-0000-4000-8000-000000000444';
const EVENT_B = '71000000-0000-4000-8000-000000000445';

interface OverlapLaneRig {
  project: Project;
  characterId: string;
  layerId: string;
  armId: string;
}

/**
 * #1530 F01: two overlapping private action copies on one Character Layer, each
 * with its own source keys so the lane markers reveal which segment is edited.
 * A: [0, 1000) priority 0 keys 0/42/250/1000; B: [500, 1500) priority 1 keys
 * 0/83/500/1000 (projected onto Shot time by its own offset).
 */
function overlapLaneRig(): OverlapLaneRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const base = new CharacterService().createAdaptiveParts(buildProject(), {
    name: 'Selected segment lane rig',
    parts,
  });
  const characterId = base.characters.at(-1)!.id;
  const armId = parts[0]!.partId;
  const placed = new LayerService().createFromAdaptiveCharacter(base, IDS.shot, characterId, {
    x: 650, y: 450,
  });
  const action = (id: string, name: string, keys: readonly number[]): LayeredCharacterAction => ({
    id, name, kind: 'layered',
    tracks: [{
      partId: armId,
      property: 'transform.rotationDeg',
      keys: keys.map((timeMs) => ({
        timeMs,
        // Non-collinear values, so deleting a middle key really changes the pose.
        value: timeMs === 0 ? 0 : timeMs === 83 ? 40 : timeMs / 10,
        interpolationToNext: 'linear' as const,
      })),
    }],
  });
  let project = ProjectSchema.parse({
    ...placed.project,
    characters: placed.project.characters.map((character) => character.id !== characterId ? character : {
      ...character,
      actions: [action(ACTION_A, '走路', [0, 42, 250, 1000]), action(ACTION_B, '挥手', [0, 83, 500, 1000])],
    }),
  });
  project = upsertCharacterActionEvent(project, IDS.shot, placed.layer.id, {
    actionId: ACTION_A, startMs: 0, endMs: 1000,
  }, () => EVENT_A);
  project = duplicateCharacterActionForInstance(project, {
    shotId: IDS.shot,
    layerId: placed.layer.id,
    eventId: EVENT_A,
  }, () => COPY_A).project;
  project = upsertCharacterActionEvent(project, IDS.shot, placed.layer.id, {
    actionId: ACTION_B, startMs: 500, endMs: 1500, priority: 1,
  }, () => EVENT_B);
  project = duplicateCharacterActionForInstance(project, {
    shotId: IDS.shot,
    layerId: placed.layer.id,
    eventId: EVENT_B,
  }, () => COPY_B).project;
  return { project, characterId, layerId: placed.layer.id, armId };
}

function copyKeys(project: Project, characterId: string, actionId: string, partId: string): number[] {
  return copyTrackKeys(project, characterId, actionId, partId).map((key) => key.timeMs);
}

function copyTrackKeys(project: Project, characterId: string, actionId: string, partId: string) {
  const character = project.characters.find((candidate) => candidate.id === characterId);
  const action = character && character.mode === 'adaptive-parts'
    ? (character.actions ?? []).find((candidate) => candidate.id === actionId)
    : undefined;
  if (!action || !('kind' in action)) throw new Error(`Missing action ${actionId}.`);
  return action.tracks.find((track) => track.partId === partId && track.property === 'transform.rotationDeg')!
    .keys;
}

function armRotation(project: Project, layerId: string, partId: string, timeMs: number): number {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find((layer) => layer.id === layerId)!;
  const part = resolveLayerVisualParts(project, shot, evaluated, timeMs)
    .parts.find((entry) => entry.partId === `${layerId}:${partId}`)!;
  const transform = part.imageTransform!;
  return Math.atan2(transform.b, transform.a) * 180 / Math.PI;
}

async function renderLane(rig: OverlapLaneRig) {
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
  const marker = (timeMs: number) =>
    element.querySelector<HTMLButtonElement>(`.character-motion-keys button[data-time-ms="${timeMs}"]`)!;
  const button = (selector: string) => toolbarHost.querySelector<HTMLButtonElement>(selector)!;
  return { element, toolbarHost, draw, cleanup, markers, marker, button };
}

function openRig(rig: OverlapLaneRig) {
  editorProjectStore.open('D:/selected-segment-lane', rig.project);
  shotStore.select(IDS.shot);
  selectionStore.select(rig.layerId);
  selectionStore.selectCharacterPart(rig.armId);
}

afterEach(() => {
  selectionStore.clear();
  editorProjectStore.clear();
  timelineUiStore.selectCharacterActionSegment(null);
  timelineUiStore.seek(0, 3000);
  vi.unstubAllGlobals();
});

it('edits the explicitly selected overlapping segment instead of the playhead-first default', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = overlapLaneRig();
  openRig(rig);
  timelineUiStore.seek(750, 3000);
  const lane = await renderLane(rig);
  try {
    // Default display: the first active segment A projected onto Shot time.
    // A ends at 1000ms, so its terminal source key has no in-event projection.
    expect(lane.markers().map((entry) => entry.dataset.eventId)).toEqual([EVENT_A, EVENT_A, EVENT_A]);
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([0, 42, 250]);
    // Explicitly select B through the real segment-selection API.
    await act(async () => {
      timelineUiStore.selectCharacterActionSegment({ layerId: rig.layerId, eventId: EVENT_B, actionId: COPY_B });
      lane.draw();
    });
    expect(lane.markers().map((entry) => entry.dataset.eventId)).toEqual([EVENT_B, EVENT_B, EVENT_B]);
    expect(lane.markers().map((entry) => entry.dataset.actionId)).toEqual([COPY_B, COPY_B, COPY_B]);
    // B's own source keys land on 500 / 583 / 1000 Shot time (1500 is its exclusive end).
    expect(lane.markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([500, 583, 1000]);
    const aBefore = copyKeys(rig.project, rig.characterId, COPY_A, rig.armId);
    const sharedBBefore = copyKeys(rig.project, rig.characterId, ACTION_B, rig.armId);
    // Delete B's source 83ms key (projected to Shot 583) through the real toolbar.
    await act(async () => lane.marker(583).click());
    await act(async () => lane.button('[data-testid="character-motion-delete-key"]').click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const after = editorProjectStore.getSnapshot()!.project;
    expect(copyKeys(after, rig.characterId, COPY_B, rig.armId)).toEqual([0, 500, 1000]);
    expect(copyKeys(after, rig.characterId, COPY_A, rig.armId)).toEqual(aBefore);
    expect(copyKeys(after, rig.characterId, ACTION_B, rig.armId)).toEqual(sharedBBefore);
    expect(after.shots[0]!.layers.find((layer) => layer.id === rig.layerId)!.animationClip?.tracks ?? [])
      .toEqual([]);
    // The formal mix at 750ms still shows B's edited source pose, and undo restores it.
    const beforeUndo = armRotation(after, rig.layerId, rig.armId, 750);
    await act(async () => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    const restored = editorProjectStore.getSnapshot()!.project;
    expect(copyKeys(restored, rig.characterId, COPY_B, rig.armId)).toEqual([0, 83, 500, 1000]);
    expect(armRotation(restored, rig.layerId, rig.armId, 750)).not.toBeCloseTo(beforeUndo, 6);
  } finally {
    await lane.cleanup();
  }
});

it('applies easing and a pose paste to the selected second segment only', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = overlapLaneRig();
  openRig(rig);
  timelineUiStore.seek(750, 3000);
  timelineUiStore.selectCharacterActionSegment({ layerId: rig.layerId, eventId: EVENT_B, actionId: COPY_B });
  const lane = await renderLane(rig);
  const easingOf = (project: Project, actionId: string, sourceTimeMs: number) =>
    copyTrackKeys(project, rig.characterId, actionId, rig.armId)
      .find((key) => key.timeMs === sourceTimeMs)?.interpolationToNext;
  try {
    // B's source 83ms key is projected to Shot 583.
    await act(async () => lane.marker(583)!.click());
    const easing = lane.toolbarHost.querySelector<HTMLSelectElement>('[data-testid="character-motion-easing"]');
    expect(easing).not.toBeNull();
    await act(async () => {
      easing!.value = 'ease-in';
      easing!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const eased = editorProjectStore.getSnapshot()!.project;
    expect(easingOf(eased, COPY_B, 83)).toBe('ease-in');
    expect(easingOf(eased, COPY_A, 83)).toBeUndefined();
    expect(copyKeys(eased, rig.characterId, COPY_A, rig.armId))
      .toEqual(copyKeys(rig.project, rig.characterId, COPY_A, rig.armId));
    // Copy the selected segment's pose and paste it inside the same segment.
    await act(async () => lane.button('[data-testid="character-motion-copy-pose"]').click());
    await act(async () => timelineUiStore.seek(1000, 3000));
    await act(async () => lane.draw());
    const copyABefore = copyKeys(editorProjectStore.getSnapshot()!.project, rig.characterId, COPY_A, rig.armId);
    await act(async () => lane.button('[data-testid="character-motion-paste-pose"]').click());
    const pasted = editorProjectStore.getSnapshot()!.project;
    // Shot 1000 inside B is source 500ms; only B's private copy gained it.
    expect(copyKeys(pasted, rig.characterId, COPY_B, rig.armId)).toContain(500);
    expect(copyKeys(pasted, rig.characterId, COPY_A, rig.armId)).toEqual(copyABefore);
    expect(pasted.shots[0]!.layers.find((layer) => layer.id === rig.layerId)?.animationClip?.tracks ?? [])
      .toEqual([]);
  } finally {
    await lane.cleanup();
  }
});

it('cancels edits while an explicit private selection is invalid or outside the playhead', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rig = overlapLaneRig();
  // Seed one base Layer Clip key so the lane still paints a row while the
  // explicit private selection cannot resolve.
  const seeded = new CharacterMotionService().apply(rig.project, {
    shotId: IDS.shot, layerId: rig.layerId, partId: rig.armId, timeMs: 250, autoKey: true, actionEdit: null,
  }, { 'transform.offsetX': 5 });
  openRig({ ...rig, project: seeded });
  timelineUiStore.seek(750, 3000);
  timelineUiStore.selectCharacterActionSegment({ layerId: rig.layerId, eventId: EVENT_B, actionId: COPY_B });
  const lane = await renderLane({ ...rig, project: seeded });
  try {
    expect(lane.markers()[0]!.dataset.eventId).toBe(EVENT_B);
    // Re-point B to another copy: the stored selection no longer names a valid
    // target. The lane shows no instance keys and every write cancels instead of
    // silently addressing the playhead-first default.
    const repointed = ProjectSchema.parse({
      ...editorProjectStore.getSnapshot()!.project,
      shots: editorProjectStore.getSnapshot()!.project.shots.map((shot) => ({
        ...shot,
        timelineEvents: shot.timelineEvents.map((event) =>
          event.type === 'character-action' && event.id === EVENT_B
            ? { ...event, actionId: COPY_A }
            : event),
      })),
    });
    await act(async () => editorProjectStore.updateProject(repointed, '测试重指动作段'));
    await act(async () => lane.draw());
    expect(lane.markers().some((entry) => entry.dataset.eventId !== undefined)).toBe(false);
    const copyABefore = copyKeys(editorProjectStore.getSnapshot()!.project, rig.characterId, COPY_A, rig.armId);
    const historyBefore = editorProjectStore.history.getSnapshot().undoCount;
    await act(async () => lane.marker(250)!.click());
    await act(async () => lane.button('[data-testid="character-motion-delete-key"]').click());
    expect(lane.element.textContent).toContain('所选动作段已变化');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(historyBefore);
    expect(copyKeys(editorProjectStore.getSnapshot()!.project, rig.characterId, COPY_A, rig.armId))
      .toEqual(copyABefore);
    // Removing the selected segment is the same invalid case.
    const withoutB = ProjectSchema.parse({
      ...editorProjectStore.getSnapshot()!.project,
      shots: editorProjectStore.getSnapshot()!.project.shots.map((shot) => ({
        ...shot,
        timelineEvents: shot.timelineEvents.filter((event) => event.id !== EVENT_B),
      })),
    });
    await act(async () => editorProjectStore.updateProject(withoutB, '测试删除动作段'));
    await act(async () => lane.draw());
    await act(async () => lane.marker(250)!.click());
    await act(async () => lane.button('[data-testid="character-motion-delete-key"]')?.click());
    expect(lane.element.textContent).toContain('所选动作段已变化');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(historyBefore + 1);
    // Selecting a segment and then leaving its time range is the inactive case:
    // the lane shows no instance keys and edits cancel instead of retargeting
    // another overlapping segment.
    await act(async () => {
      timelineUiStore.selectCharacterActionSegment({ layerId: rig.layerId, eventId: EVENT_A, actionId: COPY_A });
      timelineUiStore.seek(1200, 3000);
    });
    await act(async () => lane.draw());
    expect(lane.markers().some((entry) => entry.dataset.eventId !== undefined)).toBe(false);
    const historyBeforeInactive = editorProjectStore.history.getSnapshot().undoCount;
    await act(async () => lane.marker(250)!.click());
    await act(async () => lane.button('[data-testid="character-motion-delete-key"]')?.click());
    expect(lane.element.textContent).toContain('所选动作段不在当前播放头范围内');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(historyBeforeInactive);
    // Returning into the selected segment restores its own source keys.
    await act(async () => timelineUiStore.seek(750, 3000));
    await act(async () => lane.draw());
    expect(lane.markers()[0]!.dataset.eventId).toBe(EVENT_A);
  } finally {
    await lane.cleanup();
  }
});
