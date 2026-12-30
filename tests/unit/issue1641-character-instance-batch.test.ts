// @vitest-environment happy-dom
import { act, createElement, useContext } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { CharacterMotionService, CharacterService, LayerService, characterBonePoseValues } from '../../src/domain';
import { CharacterMotionGesture } from '../../src/renderer/features/canvas/characterMotionGesture';
import { IDS } from './domain/testProject';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import {
  CanvasPropertyPreviewContext, CanvasPropertyPreviewProvider, type CanvasPropertyPreview,
} from '../../src/renderer/features/properties/CanvasPropertyPreview';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';
import { applyCharacterInstanceBatchEdit, projectCharacterInstanceBatchFields } from
  '../../src/renderer/features/characters/characterInstanceBatchEdit';

afterEach(() => {
  selectionStore.clear();
  editorProjectStore.clear();
  timelineUiStore.setCharacterMotionAutoKey(false);
  vi.unstubAllGlobals();
});

it('moves and hides only the independent mouth on this instance without enabling replacement or keys', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) } });
  const { project, characterId, shotId, layerId, partIds } = buildBoneFixture();
  const partId = partIds[1]!, id = crypto.randomUUID();
  const configured = new CharacterService().setMouthPoseSet(project, characterId, {
    poses: [{ id, name: '嘴', source: { kind: 'image', assetId: IDS.assetChar }, target: { kind: 'mouth', partId } }],
    driveMode: 'mouth-poses', restPoseId: id, analyzerMapping: { open: id, rest: id, wide: id, closed: id, round: id },
  });
  editorProjectStore.open('D:/mouth-instance', configured);
  shotStore.select(shotId);
  timelineUiStore.resetForShot();
  timelineUiStore.setCharacterMotionAutoKey(false);
  selectionStore.select(layerId);
  selectionStore.enterCharacterInstanceEdit(layerId);
  selectionStore.selectCharacterInstanceItem('part', partId);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement<RightInspectorProps>(RightInspector, { layerListDocked: true })));
    const current = () => editorProjectStore.getSnapshot()!.project;
    const overrides = () => current().shots.find(s => s.id === shotId)!.layers.find(l => l.id === layerId)!.characterPartOverrides;
    expect(host.querySelector('[data-testid="character-instance-source"]')).toBeNull();
    const gesture = new CharacterMotionGesture(editorProjectStore,
      { shotId, layerId, partId, timeMs: 0, editScope: 'instance', autoKey: false }, () => true);
    act(() => gesture.commit({ 'transform.offsetX': 12, 'transform.offsetY': -3 }));
    const visible = () => host.querySelector<HTMLSelectElement>('[aria-label="部件显隐"]');
    expect(visible()?.value).toBe('1');
    visible()!.closest('details')!.open = true;
    act(() => {
      visible()!.value = '0';
      visible()!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(visible()?.value).toBe('0');
    expect(overrides()).toMatchObject({ [partId]: { visible: false, adjustment: { offsetX: 12, offsetY: -3 } } });
    expect(Object.keys(overrides()!)).toEqual([partId]);
    expect(current().characters).toEqual(configured.characters);
    act(() => editorProjectStore.undo());
    expect(visible()?.value).toBe('1');
    act(() => timelineUiStore.setCharacterMotionAutoKey(true));
    expect(visible()).toBeNull();
    expect(host.querySelector<HTMLInputElement>('[data-testid="character-part-transform-panel"] input')?.disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('shows a true mixed Part selection and previews and commits relative changes only on A', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) } });
  const fixture = buildBoneFixture();
  const B = new LayerService().createFromAdaptiveCharacter(
    fixture.project, fixture.shotId, fixture.characterId, { x: 900, y: 450 },
  );
  const ids = fixture.partIds.slice(0, 2);
  const raw = [100.1234567, 220.7654321];
  const base = ids.reduce((p, partId, idx) => new CharacterMotionService().apply(p, {
    shotId: fixture.shotId, layerId: fixture.layerId, partId, timeMs: 0, autoKey: false, editScope: 'instance',
  }, { 'transform.offsetX': raw[idx]! }), B.project);
  editorProjectStore.open('D:/s03-batch', base);
  shotStore.select(fixture.shotId);
  timelineUiStore.resetForShot();
  timelineUiStore.setCharacterMotionAutoKey(false);
  selectionStore.select(fixture.layerId);
  selectionStore.enterCharacterInstanceEdit(fixture.layerId);
  selectionStore.selectCharacterInstanceItem('part', ids[0]!);
  selectionStore.selectCharacterInstanceItem('part', ids[1]!, { toggle: true });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let preview: CanvasPropertyPreview | null = null;
  function PreviewProbe() { preview = useContext(CanvasPropertyPreviewContext); return null; }
  const capture = () => preview ?? (() => { throw new Error('Expected a Stage preview'); })();
  const before = editorProjectStore.getSnapshot()!;
  const values = (project: typeof base) => ids.map(id => project.shots.find(s => s.id === fixture.shotId)!
    .layers.find(l => l.id === fixture.layerId)!.characterPartOverrides?.[id]?.adjustment?.offsetX);
  try {
    await act(async () => root.render(createElement(CanvasPropertyPreviewProvider, { children: [
      createElement<RightInspectorProps>(RightInspector, { key: 'inspector', layerListDocked: true }),
      createElement(PreviewProbe, { key: 'preview' }),
    ] })));
    const input = host.querySelector<HTMLInputElement>('[data-testid="character-instance-property-transform.offsetX"]')!;
    expect(input.value).toBe('');
    expect(input.placeholder).toBe('—');
    const button = input.parentElement!.querySelector<HTMLButtonElement>('button')!;
    let pointerCaptured = false;
    Object.assign(button, {
      setPointerCapture: () => { pointerCaptured = true; },
      hasPointerCapture: () => pointerCaptured,
      releasePointerCapture: () => { pointerCaptured = false; },
      getClientRects: () => [new DOMRect(0, 0, 28, 28)],
    });
    const drag = (type: string, x: number) => button.dispatchEvent(new PointerEvent(type, {
      bubbles: true, pointerType: 'mouse', isPrimary: true, button: 0, pointerId: 19, clientX: x,
    }));
    act(() => drag('pointerdown', 10));
    act(() => drag('pointermove', 110));
    expect(values(capture().project)).toEqual(raw.map(x => x + 50));
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    act(() => drag('pointerup', 110));
    const edited = editorProjectStore.getSnapshot()!.project;
    expect(preview).toBeNull();
    expect(values(edited)).toEqual(raw.map(x => x + 50));
    expect(edited.characters).toEqual(before.project.characters);
    expect(edited.shots.flatMap(s => s.layers).find(l => l.id === B.layer.id)?.characterPartOverrides).toBeUndefined();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    act(() => editorProjectStore.undo());
    expect(values(editorProjectStore.getSnapshot()!.project)).toEqual(raw);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('keeps staged Bone tools at hand during multi-selection and respects base-relative key limits', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) } });
  const fixture = buildBoneFixture();
  const first = 'f3ff8cc4-c98b-4c92-b779-7607bdcc70c1';
  const second = 'f3ff8cc4-c98b-4c92-b779-7607bdcc70c2';
  const original = withBones(fixture.project, fixture.characterId, [
    { id: first, name: 'Root', parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
    { id: second, name: 'Child', parentBoneId: first, restLocal: { x: 15, y: 0, rotationDeg: 0 } },
  ]);
  const sibling = new LayerService().createFromAdaptiveCharacter(
    original, fixture.shotId, fixture.characterId, { x: 900, y: 450 },
  );
  editorProjectStore.open('D:/s04-batch', sibling.project);
  shotStore.select(fixture.shotId);
  timelineUiStore.resetForShot();
  selectionStore.select(fixture.layerId);
  selectionStore.enterCharacterInstanceEdit(fixture.layerId);
  selectionStore.setCharacterInstanceTool('bones');
  selectionStore.selectCharacterInstanceItem('bone', first);
  selectionStore.selectCharacterInstanceItem('bone', second, { toggle: true });
  const selection = selectionStore.getCharacterInstanceSelection()!;
  const off = { shotId: fixture.shotId, layerId: fixture.layerId, timeMs: 500, autoKey: false, selection };
  const on = { ...off, autoKey: true };
  const property = 'transform.rotationDeg';
  const staticCandidate = applyCharacterInstanceBatchEdit(sibling.project, off, property, 'absolute', 30);
  expect(staticCandidate.characters).toEqual(sibling.project.characters);
  const getLayer = (project: typeof staticCandidate, layerId: string) =>
    project.shots.find(shot => shot.id === fixture.shotId)!.layers.find(layer => layer.id === layerId)!;
  expect(getLayer(staticCandidate, fixture.layerId).shotMotion).toBeUndefined();
  expect(getLayer(staticCandidate, sibling.layer.id).characterBoneBasePose).toBeUndefined();
  expect(getLayer(staticCandidate, fixture.layerId).characterBoneBasePose?.[second]?.rotationDeg).toBe(30);
  const field = projectCharacterInstanceBatchFields(staticCandidate, on).find(field => field.property === property)!;
  expect([field.min, field.max]).toEqual([-210, 150]);
  const keyed = applyCharacterInstanceBatchEdit(staticCandidate, on, property, 'absolute', 120);
  expect(getLayer(keyed, fixture.layerId).characterBoneBasePose).toEqual(getLayer(staticCandidate, fixture.layerId).characterBoneBasePose);
  expect(characterBonePoseValues(keyed, { ...on, boneId: second })[property]).toBe(120);

  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const snapshot = editorProjectStore.getSnapshot();
  try {
    await act(async () => root.render(createElement<RightInspectorProps>(RightInspector, {
      layerListDocked: true,
    })));
    expect(host.querySelector('[data-testid="character-instance-property-transform.rotationDeg"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="character-professional-assembly-entry"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="character-tool-open-templates"]')).not.toBeNull();
    const bodyPose = host.querySelector<HTMLButtonElement>('[data-testid="character-tool-open-body-pose"]')!;
    await act(async () => bodyPose.click());
    expect(host.querySelector('[data-task-id="body-pose"]')).not.toBeNull();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
