// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  CharacterPartAttachmentEventService, LayerMotionService, ProjectSchema, frameTimeMs,
  type CharacterPartAttachmentEvent,
} from '../../src/domain';
import { PendingDialoguePlacementProvider } from '../../src/renderer/features/timeline/PendingDialoguePlacement';
import { TimelineDock, type TimelineDockProps } from '../../src/renderer/features/timeline/TimelineDock';
import { clearDopeSheetClipboard } from '../../src/renderer/features/timeline/dopeSheetEditing';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { applyMixedTimelineShift, planMixedTimelineShift } from '../../src/renderer/features/timeline/timelineMixedShift';
import {
  attachmentTimeRef, collectPartAttachmentClipboard, commitPartAttachmentPaste,
} from '../../src/renderer/features/timeline/timelinePartAttachmentEditing';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { IDS } from './domain/testProject';

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  editorProjectStore.clear();
  clearDopeSheetClipboard();
  timelineUiStore.resetForShot();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function openFixture(options = { keys: false }) {
  const fixture = buildBoneFixture(2);
  const { shotId, layerId, partIds } = fixture;
  const service = new CharacterPartAttachmentEventService();
  let project = fixture.project;
  for (const [partId, frame] of [[partIds[0]!, 12], [partIds[0]!, 24], [partIds[1]!, 12]] as const) {
    project = service.setInherit(project, { shotId, layerId, partId, timeMs: frameTimeMs(frame) });
  }
  if (options.keys) {
    project = ProjectSchema.parse({ ...project, shots: project.shots.map((shot) => ({
      ...shot, layers: shot.layers.map((layer) => layer.id === IDS.layerAsset ? { ...layer, cameraSpace: 'screen' } : layer),
    })) });
    project = new LayerMotionService().applyTransform(project, {
      shotId, layerId: IDS.layerAsset, autoKey: true, timeMs: frameTimeMs(12),
    }, { x: 451 });
  }
  editorProjectStore.open('/virtual/attachment', project);
  shotStore.select(shotId);
  timelineUiStore.resetForShot();
  timelineUiStore.setExpanded(true);
  const scope = `${editorProjectStore.getProjectInstanceId()}:${shotId}`;
  timelineUiStore.setTrackExpanded(scope, layerId, true);
  return fixture;
}

function points(): CharacterPartAttachmentEvent[] {
  return editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents.filter(
    (event): event is CharacterPartAttachmentEvent => event.type === 'character-part-attachment',
  );
}

it('uses the mounted formal lane, keeps stable selection, pastes a new ID, and deletes in one undo', () => {
  const { layerId, partIds } = openFixture();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  unmount = () => { act(() => root.unmount()); host.remove(); };
  act(() => root.render(createElement(PendingDialoguePlacementProvider, null,
    createElement<TimelineDockProps>(TimelineDock, { presentation: 'desktop' }))));
  const marker = () => [...host.querySelectorAll<HTMLButtonElement>('[data-testid="timeline-part-attachment-point"]')];
  expect(host.querySelectorAll('[data-testid="timeline-part-attachment-row"]')).toHaveLength(2);
  expect(host.querySelector(`[data-track-content="layer-summary"][data-layer-id="${layerId}"] [data-time-ms="500"]`)).toBeNull();
  expect(marker()).toHaveLength(3);
  expect(marker()[0]!.dataset.attachmentKind).toBe('inherit');
  act(() => marker()[0]!.click());
  expect(selectionStore.getSelectedTimeItems()).toEqual([attachmentTimeRef(points()[0]!)]);
  expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(500);
  const press = (key: string, ctrlKey = false) => act(() => {
    marker()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey, bubbles: true, cancelable: true }));
  });
  press('c', true);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  act(() => timelineUiStore.seek(1667, 3000));
  press('v', true);
  expect(marker()).toHaveLength(4);
  const created = points().find(({ startMs }) => startMs === 1667)!;
  expect(created.partId).toBe(partIds[0]);
  expect(selectionStore.getSelectedTimeItems()).toEqual([attachmentTimeRef(created)]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  press('Delete');
  expect(marker()).toHaveLength(3);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
  act(() => editorProjectStore.undo());
  expect(points().find(({ id }) => id === created.id)).toEqual(created);
  expect(marker()).toHaveLength(4);
});

it('moves selected point channels in one official batch, retains IDs, and rejects stale or occupied targets', () => {
  const { shotId, layerId } = openFixture({ keys: true });
  const before = editorProjectStore.getSnapshot()!;
  const [originalA, occupiedA, originalB] = points() as [CharacterPartAttachmentEvent, CharacterPartAttachmentEvent, CharacterPartAttachmentEvent];
  const attachRefs = [attachmentTimeRef(originalA), attachmentTimeRef(originalB)];
  expect(() => planMixedTimelineShift(before.project, shotId, attachRefs, 500)).toThrow();
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  const sourceLayer = before.project.shots[0]!.layers.find(({ id }) => id === IDS.layerAsset)!;
  const animatedTrack = sourceLayer.shotMotion!.tracks[0]!;
  const timeRefs = [...attachRefs, { kind: 'property-key' as const, layerId: IDS.layerAsset,
    target: animatedTrack.target, property: animatedTrack.property, timeMs: 500 }];
  const planned = planMixedTimelineShift(before.project, shotId, timeRefs, -126);
  expect(planned.effectiveDeltaMs).toBe(-125);
  expect(planned.frameSnapped).toBe(true);
  expect(editorProjectStore.getSnapshot()).toBe(before);
  selectionStore.selectTimeItems(attachRefs);
  const committed = applyMixedTimelineShift(timeRefs, -126);
  expect(committed.effectiveDeltaMs).toBe(planned.effectiveDeltaMs);
  expect(points().find(({ id }) => id === originalA.id)).toMatchObject({ layerId, startMs: 375, endMs: 375 });
  expect(points().find(({ id }) => id === originalB.id)).toMatchObject({ startMs: 375, endMs: 375 });
  expect(points().find(({ id }) => id === occupiedA.id)).toEqual(occupiedA);
  expect(selectionStore.getSelectedTimeItems()).toEqual(attachRefs);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(() => applyMixedTimelineShift(attachRefs, 42, {
    expectedSession: { snapshot: before, instanceId: editorProjectStore.getProjectInstanceId(), shotId },
  })).toThrow();
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
});

it('remaps clipboard to an explicit valid Part, preserving frame spacing and rejecting the whole colliding paste', () => {
  const { shotId, layerId, partIds } = openFixture();
  const [first, second] = points() as [CharacterPartAttachmentEvent, CharacterPartAttachmentEvent];
  const initial = editorProjectStore.getSnapshot()!;
  const shot = initial.project.shots.find(({ id }) => id === shotId)!;
  const instanceId = editorProjectStore.getProjectInstanceId();
  const clipboard = collectPartAttachmentClipboard(shot, [attachmentTimeRef(first), attachmentTimeRef(second)]);
  const target = { layerId, partId: partIds[1]! };
  expect(() => commitPartAttachmentPaste(initial, instanceId, shot, clipboard, 0, { target })).toThrow();
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  const pasted = commitPartAttachmentPaste(initial, instanceId, shot, clipboard, 42, { target });
  expect(pasted).toHaveLength(2);
  expect(points().filter((entry) => pasted.some((ref) => ref.eventId === entry.id)).map((entry) =>
    ({ partId: entry.partId, time: entry.startMs }))).toEqual([
    { partId: partIds[1], time: 42 }, { partId: partIds[1], time: 542 },
  ]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(commitPartAttachmentPaste(initial, instanceId, shot, clipboard, 583, { target })).toEqual([]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
});

it('shifts point-only selections one common frame across different millisecond rounding phases', () => {
  const { shotId, layerId, partIds } = openFixture();
  const before = editorProjectStore.getSnapshot()!;
  const service = new CharacterPartAttachmentEventService();
  let project = before.project;
  for (const timeMs of [0, 42]) {
    project = service.setInherit(project, { shotId, layerId, partId: partIds[0]!, timeMs });
  }
  editorProjectStore.open('/virtual/part-attachment-rounding', project);
  shotStore.select(shotId);
  const refs = points().filter(({ startMs }) => startMs < 83).map(attachmentTimeRef);
  const plan = applyMixedTimelineShift(refs, 42);
  expect(plan.crossTypePlan?.deltaFrames).toBe(1);
  expect(refs.map(({ eventId }) => points().find(({ id }) => id === eventId)?.startMs)).toEqual([42, 83]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
});
