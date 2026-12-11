// @vitest-environment happy-dom
import { act, createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { CharacterMotionService, CharacterPartAttachmentEventService, ProjectSchema, evaluateShotAtTime } from '../../src/domain';
import { characterPartGroupPointerIssue } from '../../src/renderer/features/canvas/CanvasStage';
import { ShotLayerListPanel } from '../../src/renderer/features/properties/ShotLayerListPanel';
import { PendingDialoguePlacementProvider } from '../../src/renderer/features/timeline/PendingDialoguePlacement';
import { TimelineDock, type TimelineDockProps } from '../../src/renderer/features/timeline/TimelineDock';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';
import { IDS } from './domain/testProject';

let teardown: (() => void) | undefined;
afterEach(() => {
  teardown?.();
  teardown = undefined;
  editorProjectStore.clear();
  selectionStore.clear();
  timelineUiStore.resetForShot();
  timelineUiStore.setViewMode('dopesheet');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('shares Part and Bone sets across the mounted structure and formal timeline, then restores the outer workspace', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  const { project: original, shotId, layerId, characterId, partIds } = buildBoneFixture(3);
  const boneId = 'a0000000-0000-4000-8000-000000000001';
  let project = withBones(original, characterId, [{ id: boneId, name: '骨架', parentBoneId: null, restLocal: { x: 1, y: 2, rotationDeg: 0 } }]);
  project = ProjectSchema.parse({ ...project, shots: project.shots.map((shot) => shot.id === shotId
    ? { ...shot, camera: { mode: 'manual', keys: [] } } : shot) });
  for (const [index, partId] of partIds.entries()) {
    project = new CharacterMotionService().apply(project, { shotId, layerId, partId, timeMs: 500, autoKey: true, editScope: 'instance' },
      { 'transform.offsetX': 20 + index });
    project = new CharacterPartAttachmentEventService().setInherit(project, { shotId, layerId, partId, timeMs: 1000 });
  }
  editorProjectStore.open('/virtual/instance-workspace', project);
  shotStore.select(shotId);
  selectionStore.select(IDS.layerAsset);
  selectionStore.toggleLayerSelection(layerId);
  const outerLayers = selectionStore.getSelectedLayerIds();
  const outerAnchor = selectionStore.getSelectionAnchorLayerId();
  timelineUiStore.setExpanded(true);
  timelineUiStore.setViewMode('dopesheet');
  timelineUiStore.seek(500, 3000);
  timelineUiStore.setZoom(2, 46);
  const outerKey = `${editorProjectStore.getProjectInstanceId()}:${shotId}`;
  timelineUiStore.setTrackExpanded(outerKey, IDS.layerAsset, true);

  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  teardown = () => { act(() => root.unmount()); host.remove(); };
  act(() => root.render(createElement(Fragment, null,
    createElement(ShotLayerListPanel),
    createElement(PendingDialoguePlacementProvider, null, createElement<TimelineDockProps>(TimelineDock, { presentation: 'desktop' })),
  )));
  const baseline = editorProjectStore.getSnapshot();
  const trackStack = () => host.querySelector('[data-testid=timeline-track-stack]')!;
  expect(trackStack().querySelector('[data-testid=timeline-subtitle-track]')).not.toBeNull();
  expect(trackStack().querySelector('[data-testid=shot-camera-lane]')).not.toBeNull();
  expect(trackStack().querySelectorAll('[data-testid=timeline-part-attachment-row]')).toHaveLength(0);
  act(() => selectionStore.enterCharacterInstanceEdit(layerId));
  expect(trackStack().querySelector('[data-testid=timeline-subtitle-track]')).toBeNull();
  expect(trackStack().querySelector('[data-testid=shot-camera-lane]')).toBeNull();
  expect(trackStack().querySelectorAll('[data-testid=timeline-part-attachment-row]')).toHaveLength(3);
  const partRows = () => [...host.querySelectorAll<HTMLButtonElement>('[data-testid=character-instance-part-row]')];
  act(() => partRows()[0]!.click());
  act(() => partRows()[2]!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })));
  expect(selectionStore.getCharacterInstanceSelection()).toEqual({
    kind: 'part', ids: partIds, primaryId: partIds[2], anchorId: partIds[0],
  });
  expect(partRows().map((node) => node.getAttribute('aria-pressed'))).toEqual(['true', 'true', 'true']);
  act(() => partRows()[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })));
  expect(selectionStore.getCharacterInstanceSelection()?.ids).toEqual([partIds[0], partIds[2]]);
  expect(trackStack().querySelectorAll('[data-testid=timeline-part-attachment-row]')).toHaveLength(2);
  expect(trackStack().querySelectorAll('[data-testid=timeline-property-key]')).toHaveLength(4); // base + keyed per selected Part
  const bone = host.querySelector<HTMLButtonElement>('[data-testid=character-instance-bone-row]')!;
  act(() => bone.click());
  expect(selectionStore.getCharacterInstanceSelection()).toMatchObject({ kind: 'bone', ids: [boneId] });
  expect(selectionStore.getSelectedBoneId()).toBe(boneId);
  expect(selectionStore.getSelectedCharacterPartId()).toBeNull();
  expect(trackStack().querySelectorAll('[data-testid=timeline-part-attachment-row]')).toHaveLength(0);

  act(() => timelineUiStore.setScrollPx(109));
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="返回镜头图层"]')!.click());
  expect(selectionStore.getCharacterInstanceEditScope()).toBeNull();
  expect(selectionStore.getSelectedLayerIds()).toEqual(outerLayers);
  expect(selectionStore.getSelectionAnchorLayerId()).toBe(outerAnchor);
  expect(timelineUiStore.getSnapshot().scrollPx).toBe(46);
  expect(timelineUiStore.getSnapshot().zoom).toBe(2);
  expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(500);
  expect(timelineUiStore.getSnapshot().expandedTracksByScope[outerKey]).toEqual([IDS.layerAsset]);
  expect(trackStack().querySelector('[data-testid=timeline-subtitle-track]')).not.toBeNull();
  expect(editorProjectStore.getSnapshot()).toBe(baseline);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
});

it('reopens the same project path without the previous scoped selection', () => {
  const { project, layerId, shotId, partIds } = buildBoneFixture(3);
  editorProjectStore.open('/virtual/same-project', project);
  shotStore.select(shotId);
  selectionStore.enterCharacterInstanceEdit(layerId);
  selectionStore.selectCharacterInstanceItem('part', partIds[0]!);
  selectionStore.selectCharacterInstanceItem('part', partIds[2]!, { extend: true });
  expect(selectionStore.getCharacterInstanceSelection()?.ids).toEqual(partIds);
  editorProjectStore.open('/virtual/same-project', project);
  expect(selectionStore.getCharacterInstanceEditScope()).toBeNull();
  expect(selectionStore.getCharacterInstanceSelection()).toBeNull();
});

it('refuses a mixed Bone-bound/unbound pointer group while leaving its formal target selection unchanged', () => {
  const fixture = buildBoneFixture(2);
  const { characterId, layerId, partIds, shotId } = fixture;
  const project = withBones(fixture.project, characterId, [{
    id: 'a0000000-0000-4000-8000-000000000002', name: '绑定', parentBoneId: null,
    partId: partIds[0], restLocal: { x: 0, y: 0, rotationDeg: 0 },
  }]);
  editorProjectStore.open('/virtual/bound-pointer', project);
  shotStore.select(shotId);
  expect(selectionStore.enterCharacterInstanceEdit(layerId)).toBe(true);
  selectionStore.selectCharacterInstanceItem('part', partIds[0]!);
  selectionStore.selectCharacterInstanceItem('part', partIds[1]!, { toggle: true });
  const selection = selectionStore.getCharacterInstanceSelection()!;
  const shot = project.shots.find(({ id }) => id === shotId)!;
  const before = editorProjectStore.getSnapshot();
  const address = { shotId, layerId, selection, timeMs: 0, autoKey: false };
  const check = (source: typeof project) => {
    const at = source.shots.find(({ id }) => id === shotId)!;
    return characterPartGroupPointerIssue(source, address, at.layers.find(({ id }) => id === layerId)!,
      evaluateShotAtTime(at, 0, source).layers.find(({ id }) => id === layerId)!);
  };
  expect(shot.layers.some(({ id }) => id === layerId)).toBe(true);
  expect(check(project)).toContain('选区含不支持共同拖动的部件');
  expect(check(fixture.project)).toBeNull();
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(selectionStore.getCharacterInstanceSelection()).toBe(selection);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
});
