// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  CharacterMotionService,
  characterBoneMotionValues,
  ProjectSchema,
  applyCharacterActionEventSourceMapping,
  duplicateCharacterActionForInstance,
  upsertCharacterActionEvent,
  type CharacterBone,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { PendingDialoguePlacementProvider } from '../../src/renderer/features/timeline/PendingDialoguePlacement';
import { TimelineDock } from '../../src/renderer/features/timeline/TimelineDock';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildBoneFixture, withBones, withClip } from '../helpers/boneTreeFixtures';
import { IDS } from './domain/testProject';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

const BONE_ROOT = '00000000-0000-4000-8000-000000000301';
const BONE_CHILD = '00000000-0000-4000-8000-000000000302';
const ACTION_ID = '71000000-0000-4000-8000-000000000230';
const COPY_ID = '71000000-0000-4000-8000-000000000231';
const EVENT_ID = '71000000-0000-4000-8000-000000000232';

function rootBone(): CharacterBone {
  return {
    id: BONE_ROOT,
    name: '躯干',
    parentBoneId: null,
    restLocal: { x: 320, y: 320, rotationDeg: 0 },
    length: 90,
  };
}

function childBone(): CharacterBone {
  return {
    id: BONE_CHILD,
    name: '上臂',
    parentBoneId: BONE_ROOT,
    restLocal: { x: 90, y: 0, rotationDeg: 0 },
  };
}

interface CopyLaneFixture {
  project: Project;
  layerId: string;
  durationMs: number;
}

/**
 * #1539 R03 fixture: the base Layer Clip authors no Bone key at all, so the row
 * can only exist because the displayed instance copy owns Bone source keys. The
 * copy is trimmed to 250–1000 ms and played at 2x, so every projection is a
 * real mapping instead of the identity.
 */
function copyLaneFixture(
  options: { playbackRate?: number; reverse?: boolean; overlapping?: boolean } = {},
): CopyLaneFixture {
  const base = buildBoneFixture(3);
  let project = withBones(base.project, base.characterId, [rootBone(), childBone()]);
  project = withClip(project, base.shotId, base.layerId);
  // One Part key keeps the historical Part lane selectable in the same lane.
  project = new CharacterMotionService().apply(project, {
    shotId: IDS.shot,
    layerId: base.layerId,
    partId: base.partIds[0]!,
    timeMs: 750,
    autoKey: true,
  }, { 'transform.rotationDeg': 15 });
  project = ProjectSchema.parse({
    ...project,
    characters: project.characters.map((character) => character.id !== base.characterId ? character : {
      ...character,
      actions: [{
        id: ACTION_ID,
        name: '挥臂',
        kind: 'layered' as const,
        tracks: [{
          partId: base.partIds[0]!,
          property: 'transform.rotationDeg' as const,
          keys: [0, 1000].map((timeMs) => ({
            timeMs, value: timeMs / 20, interpolationToNext: 'linear' as const,
          })),
        }],
        boneTracks: [{
          boneId: BONE_CHILD,
          property: 'transform.rotationDeg' as const,
          keys: [0, 500, 1000].map((timeMs) => ({
            timeMs, value: timeMs / 10, interpolationToNext: 'linear' as const,
          })),
        }],
      }],
    }),
  });
  const withEvent = upsertCharacterActionEvent(project, IDS.shot, base.layerId, {
    actionId: ACTION_ID, startMs: 2000, endMs: 3000,
  }, () => EVENT_ID);
  const copied = duplicateCharacterActionForInstance(withEvent, {
    shotId: IDS.shot, layerId: base.layerId, eventId: EVENT_ID,
  }, () => COPY_ID).project;
  let mapped = applyCharacterActionEventSourceMapping(copied, {
    shotId: IDS.shot, layerId: base.layerId, eventId: EVENT_ID,
  }, {
    sourceStartMs: 250,
    sourceEndMs: 1000,
    playbackRate: options.playbackRate ?? 2,
    ...(options.reverse ? { reverse: true } : {}),
  });
  if (options.overlapping) {
    const sibling = upsertCharacterActionEvent(mapped, IDS.shot, base.layerId, {
      actionId: ACTION_ID, startMs: 2000, endMs: 3000, priority: 10,
    });
    mapped = duplicateCharacterActionForInstance(sibling, {
      shotId: IDS.shot, layerId: base.layerId,
      eventId: sibling.shots[0]!.timelineEvents.at(-1)!.id,
    }).project;
  }
  return {
    project: mapped,
    layerId: base.layerId,
    durationMs: base.project.shots.find(({ id }) => id === IDS.shot)!.durationMs,
  };
}

function Harness(): React.ReactElement {
  return createElement(
    PendingDialoguePlacementProvider,
    null,
    createElement(TimelineDock),
  );
}

it.each([false, true])('dispatches Bone dragging to the explicitly selected copy (overlapping=%s, #1541 R01)', async (overlapping) => {
  const fixture = copyLaneFixture({ overlapping });
  editorProjectStore.open('D:/bone-copy-lane-test', fixture.project);
  shotStore.select(IDS.shot);
  selectionStore.select(fixture.layerId);
  timelineUiStore.setExpanded(true);
  timelineUiStore.seek(2100, fixture.durationMs);
  timelineUiStore.selectCharacterActionSegment({ layerId: fixture.layerId, eventId: EVENT_ID, actionId: COPY_ID });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const dispatchPointer = (target: EventTarget, type: string, clientX: number) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'pointerType', { configurable: true, value: 'mouse' });
    Object.defineProperty(event, 'pointerId', { configurable: true, value: 11 });
    Object.defineProperty(event, 'button', { configurable: true, value: 0 });
    Object.defineProperty(event, 'clientX', { configurable: true, value: clientX });
    target.dispatchEvent(event);
  };
  const clientWidthSpy = vi.spyOn(HTMLDivElement.prototype, 'clientWidth', 'get')
    .mockReturnValue(3000);
  const layer = () => editorProjectStore.getSnapshot()!.project.shots[0]!.layers
    .find(({ id }) => id === fixture.layerId)!;
  const copyAction = (): LayeredCharacterAction => {
    const layerValue = layer();
    const characterId = layerValue.source.kind === 'character' ? layerValue.source.characterId : '';
    const character = editorProjectStore.getSnapshot()!.project.characters
      .find(({ id }) => id === characterId)!;
    const action = (character.actions ?? []).find(({ id }) => id === COPY_ID);
    if (!action || !('kind' in action)) throw new Error('Missing instance copy');
    return action as LayeredCharacterAction;
  };
  const copyBoneKeys = () => (copyAction().boneTracks ?? [])
    .filter((track) => track.boneId === BONE_CHILD && track.property === 'transform.rotationDeg')
    .flatMap((track) => track.keys.map((key) => key.timeMs));
  const clipBoneTracks = () => (layer().animationClip?.version === 1 ? layer().animationClip!.tracks : [])
    .filter((track) => track.target.kind === 'character-bone');
  const boneRow = () => host.querySelector<HTMLElement>(
    `[data-testid="character-bone-lane"][data-bone-id="${BONE_CHILD}"]`,
  );
  const markers = () => [...(boneRow()?.querySelectorAll<HTMLButtonElement>(
    '.character-motion-keys button[data-time-ms]',
  ) ?? [])];
  const marker = (timeMs: number) => {
    const found = markers().find((entry) => Number(entry.dataset.timeMs) === timeMs);
    if (!found) throw new Error(`Missing Bone marker ${timeMs}`);
    return found;
  };
  try {
    await act(async () => root.render(createElement(Harness)));
    // The base Clip never authored this Bone, so the row exists only because the
    // displayed copy owns Bone source keys.
    expect(boneRow()).not.toBeNull();
    expect(clipBoneTracks()).toEqual([]);
    expect(copyBoneKeys()).toEqual([0, 500, 1000]);
    // 2x from source 250: source 500 → Shot 2125, the reachable hold 1000 → 2375.
    expect(markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2125, 2375]);

    // Copy the copy's own 500 ms source pose and paste it at Shot 2250 (source
    // 750). The write must land in the copy and never in the base Layer Clip.
    await act(async () => marker(2125).click());
    const copyBtn = host.querySelector<HTMLButtonElement>('[data-testid="character-motion-copy-pose"]')!;
    const pasteBtn = host.querySelector<HTMLButtonElement>('[data-testid="character-motion-paste-pose"]')!;
    expect(copyBtn.disabled).toBe(false);
    await act(async () => copyBtn.click());
    await act(async () => timelineUiStore.seek(2250, fixture.durationMs));
    await act(async () => pasteBtn.click());
    expect(copyBoneKeys()).toEqual([0, 500, 750, 1000]);
    expect(clipBoneTracks()).toEqual([]);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

    // Easing resolves through the copy's source identity, not the Clip.
    await act(async () => marker(2125).click());
    const easingSelect = host.querySelector<HTMLSelectElement>('[data-testid="character-motion-easing"]');
    expect(easingSelect).not.toBeNull();
    await act(async () => {
      easingSelect!.value = 'ease-in-out';
      easingSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(copyAction().boneTracks!
      .find((track) => track.boneId === BONE_CHILD && track.property === 'transform.rotationDeg')!
      .keys.find((key) => key.timeMs === 500)!.interpolationToNext).toBe('ease-in-out');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    expect(clipBoneTracks()).toEqual([]);

    // Undo restores the copy's previous easing; the Clip is still untouched.
    await act(async () => editorProjectStore.undo());
    expect(copyAction().boneTracks!
      .find((track) => track.boneId === BONE_CHILD && track.property === 'transform.rotationDeg')!
      .keys.find((key) => key.timeMs === 500)!.interpolationToNext).toBe('linear');
    expect(clipBoneTracks()).toEqual([]);

    // Drag the projected 2125 ms marker to 2200 ms. At 2x that is a 150 ms source
    // move, quantized to 4 source frames (167 ms), so the copy's own 500 ms source
    // key becomes 667 ms.
    const markerEl = marker(2125);
    const pxPerMs = Number.parseFloat(markerEl.style.left) / 2125;
    await act(async () => dispatchPointer(markerEl, 'pointerdown', 2125 * pxPerMs));
    await act(async () => dispatchPointer(markerEl, 'pointermove', 2200 * pxPerMs));
    await act(async () => dispatchPointer(markerEl, 'pointerup', 2200 * pxPerMs));
    expect(copyBoneKeys()).toEqual([0, 667, 750, 1000]);
    expect(clipBoneTracks()).toEqual([]);
  } finally {
    clientWidthSpy.mockRestore();
    await act(async () => root.unmount());
    host.remove();
    selectionStore.clear();
    editorProjectStore.clear();
    timelineUiStore.setExpanded(true);
    timelineUiStore.seek(0, 3000);
  }
});

afterEach(() => {
  selectionStore.clear();
  editorProjectStore.clear();
});

// A Bone copy edit must also be usable through the service API the lane calls,
// so the three states (`undefined`/`null`/explicit) stay distinguishable.
it('reads a Bone pose from the displayed copy and keeps `actionEdit: null` on the Clip', () => {
  const fixture = copyLaneFixture();
  const input = { shotId: IDS.shot, layerId: fixture.layerId, boneId: BONE_CHILD, timeMs: 2125 };
  const fromCopy = characterBoneMotionValues(fixture.project, input);
  const explicit = characterBoneMotionValues(fixture.project, {
    ...input, actionEdit: { eventId: EVENT_ID, actionId: COPY_ID },
  });
  expect(fromCopy).toEqual(explicit);
  // The base Clip has no Bone key at all, so a `null` target is the neutral pose.
  const baseClip = characterBoneMotionValues(fixture.project, { ...input, actionEdit: null });
  expect(baseClip['transform.rotationDeg']).toBe(0);
  expect(fromCopy['transform.rotationDeg']).not.toBe(0);
  // A stale identity is refused instead of silently writing the base Clip.
  expect(() => characterBoneMotionValues(fixture.project, {
    ...input, actionEdit: { eventId: EVENT_ID, actionId: ACTION_ID },
  })).toThrow();
});

it('keeps the source identity of a reversed Bone row while dragging', async () => {
  const fixture = copyLaneFixture({ playbackRate: 1, reverse: true });
  editorProjectStore.open('D:/bone-copy-reverse-lane-test', fixture.project);
  shotStore.select(IDS.shot);
  selectionStore.select(fixture.layerId);
  timelineUiStore.setExpanded(true);
  timelineUiStore.seek(2100, fixture.durationMs);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const clientWidthSpy = vi.spyOn(HTMLDivElement.prototype, 'clientWidth', 'get').mockReturnValue(3000);
  const dispatchPointer = (target: EventTarget, type: string, clientX: number) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'pointerType', { configurable: true, value: 'mouse' });
    Object.defineProperty(event, 'pointerId', { configurable: true, value: 12 });
    Object.defineProperty(event, 'button', { configurable: true, value: 0 });
    Object.defineProperty(event, 'clientX', { configurable: true, value: clientX });
    target.dispatchEvent(event);
  };
  const copyKeyTimes = () => {
    const layerValue = editorProjectStore.getSnapshot()!.project.shots[0]!.layers
      .find(({ id }) => id === fixture.layerId)!;
    const characterId = layerValue.source.kind === 'character' ? layerValue.source.characterId : '';
    const character = editorProjectStore.getSnapshot()!.project.characters
      .find(({ id }) => id === characterId)!;
    const action = (character.actions ?? []).find(({ id }) => id === COPY_ID) as LayeredCharacterAction;
    return (action.boneTracks ?? [])
      .filter((track) => track.boneId === BONE_CHILD && track.property === 'transform.rotationDeg')
      .flatMap((track) => track.keys.map((key) => key.timeMs));
  };
  try {
    await act(async () => root.render(createElement(Harness)));
    const markers = () => [...host.querySelectorAll<HTMLButtonElement>(
      `[data-testid="character-bone-lane"][data-bone-id="${BONE_CHILD}"] ` +
      '.character-motion-keys button[data-time-ms]',
    )];
    // Reversed at 1x: source 1000 is the first reachable frame (Shot 2000) and
    // source 500 lands on Shot 2500; source 250 sits on the exclusive end.
    expect(markers().map((entry) => Number(entry.dataset.timeMs))).toEqual([2000, 2500]);
    const dragged = markers().find((entry) => Number(entry.dataset.timeMs) === 2500)!;
    const pxPerMs = Number.parseFloat(dragged.style.left) / 2500;
    await act(async () => dispatchPointer(dragged, 'pointerdown', 2500 * pxPerMs));
    await act(async () => dispatchPointer(dragged, 'pointermove', 2600 * pxPerMs));
    await act(async () => dispatchPointer(dragged, 'pointerup', 2600 * pxPerMs));
    // +100 ms of Shot time is -100 ms of source time on a reversed segment,
    // quantized to 2 source frames, so the copy's 500 ms source key moves
    // backwards to 417 ms.
    expect(copyKeyTimes()).toEqual([0, 417, 1000]);
    expect(copyKeyTimes()).not.toContain(500);
  } finally {
    clientWidthSpy.mockRestore();
    await act(async () => root.unmount());
    host.remove();
    selectionStore.clear();
    editorProjectStore.clear();
    timelineUiStore.setExpanded(true);
    timelineUiStore.seek(0, 3000);
  }
});
