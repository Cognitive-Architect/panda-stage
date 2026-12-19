// @vitest-environment happy-dom
import { act, createElement, Fragment, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { duplicateCharacterActionForInstance, ProjectSchema, saveCharacterBodyPose, upsertCharacterActionEvent } from '../../src/domain';
import { RightInspector, getRightInspectorLayerSummary, getRightInspectorSelection, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import { LayerBackgroundControl, type LayerBackgroundControlProps } from '../../src/renderer/features/properties/LayerBackgroundControl';
import { LayerTransformPanel, type LayerTransformPanelProps } from '../../src/renderer/features/properties/LayerTransformPanel';
import { CharacterMotionLane } from '../../src/renderer/features/timeline/CharacterMotionLane';
import { CharacterMotionGesture } from '../../src/renderer/features/canvas/characterMotionGesture';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { AnimationCurveDraftDispatch } from '../../src/renderer/features/timeline/AnimationCurveDraft';
import { buildLegPairFixture, LEG_PAIR_BONE_IDS } from '../helpers/boneTreeFixtures';
import { addTestAnimation, characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';
import { buildProject, IDS } from './domain/testProject';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
afterEach(() => { selectionStore.clear(); editorProjectStore.clear(); timelineUiStore.setCharacterMotionAutoKey(false); });
function props(node: Element) {
  return (node as unknown as Record<string, Record<string, (event: unknown) => void>>)[Object.keys(node).find(k => k.startsWith('__reactProps$'))!]!;
}
it('reuses existing Image/Graphic asset thumbnails and keeps the frozen Part source after library edits', () => {
  const data = characterPartAnimationFixture();
  editorProjectStore.open('D:/test-motion-thumbnail', data.project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const layer = snapshot.project.shots[0]!.layers.find(candidate => candidate.id === data.layerId)!;
  expect(getRightInspectorLayerSummary(snapshot, layer, data.imagePartId).asset?.id).toBe(IDS.assetChar);
  const graphicAssetId = snapshot.project.animations[0]!.frames[0]!.assetId;
  expect(getRightInspectorLayerSummary(snapshot, layer, data.graphicPartId).asset?.id).toBe(graphicAssetId);
  new CharacterMotionGesture(editorProjectStore, { shotId: IDS.shot, layerId: data.layerId, partId: data.imagePartId, timeMs: 500, autoKey: true }, () => true).commit({ 'transform.rotationDeg': 90 });
  const frozen = structuredClone(editorProjectStore.getSnapshot()!);
  const character = frozen.project.characters.find(candidate => candidate.id === data.characterId)!;
  if (character.mode === 'adaptive-parts') character.parts = [];
  const frozenLayer = frozen.project.shots[0]!.layers.find(candidate => candidate.id === data.layerId)!;
  expect(getRightInspectorLayerSummary(frozen, frozenLayer, data.imagePartId).asset?.id).toBe(IDS.assetChar);
});

it.each([{ compact: true, presentation: 'landscape' as const }, { compact: true, presentation: 'portrait' as const }, { compact: false }])('keeps normal background quiet and preserves failure/locked feedback (%j)', async options => {
  const data = characterPartAnimationFixture();
  editorProjectStore.open('D:/test-background-feedback', data.project);
  shotStore.select(IDS.shot); selectionStore.selectBackground(); timelineUiStore.seek(0, 3000);
  const element = document.createElement('div'); document.body.append(element);
  const root = createRoot(element);
  const render = () => root.render(createElement(Fragment, null,
    createElement<LayerBackgroundControlProps>(LayerBackgroundControl, options),
    createElement<LayerTransformPanelProps>(LayerTransformPanel, { compact: options.compact, backgroundLayerSelected: true }),
  ));
  try {
    await act(async () => render());
    expect(getRightInspectorSelection(editorProjectStore.getSnapshot(), IDS.shot, IDS.layerBg).message).toBe('');
    expect(element.querySelector('[data-testid="layer-background-guidance"]')).toBeNull();
    expect(element.querySelector('[data-testid="layer-transform-guidance"]')).toBeNull();
    expect(element.querySelector('[data-testid="layer-transform-status"]')!.textContent).toBe('');
    await act(async () => element.querySelector<HTMLButtonElement>('[data-testid="select-current-shot-background"]')!.click());
    expect(element.querySelector('[data-testid="layer-background-guidance"]')).toBeNull();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    const failure = vi.spyOn(selectionStore, 'selectBackground').mockImplementationOnce(() => { throw new Error('选择背景失败，请重试。'); });
    await act(async () => element.querySelector<HTMLButtonElement>('[data-testid="select-current-shot-background"]')!.click());
    expect(element.querySelector('[data-testid="layer-background-guidance"]')!.textContent).toBe('选择背景失败，请重试。');
    failure.mockRestore();
    await act(async () => element.querySelector<HTMLButtonElement>('[data-testid="select-current-shot-background"]')!.click());
    expect(element.querySelector('[data-testid="layer-background-guidance"]')).toBeNull();
    await act(async () => {
      const project = structuredClone(editorProjectStore.getSnapshot()!.project);
      project.shots[0]!.layers.find(layer => layer.id === IDS.layerBg)!.locked = true;
      editorProjectStore.open('D:/test-background-feedback-locked', project);
      shotStore.select(IDS.shot); selectionStore.selectBackground();
    });
    expect(element.querySelector('[data-testid="layer-background-guidance"]')!.textContent).toBe('背景已锁定。');
    expect(element.querySelector('[data-testid="layer-transform-guidance"]')!.textContent).toBe('背景已锁定。');
  } finally { vi.restoreAllMocks(); await act(async () => root.unmount()); element.remove(); }
});
function Harness({ toolbarHost }: { toolbarHost?: HTMLElement }) {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!;
  const ui = useSyncExternalStore(timelineUiStore.subscribe, timelineUiStore.getSnapshot);
  const layerId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedLayerId);
  return createElement(Fragment, null,
    createElement(CharacterMotionLane, { project: snapshot.project, shot: snapshot.project.shots[0]!, layerId, currentTimeMs: ui.currentTimeMs, pixelsPerMs: 1, toolbarHost }),
    createElement<RightInspectorProps>(RightInspector, {  }),
  );
}

it.each([
  { mode: 'single-image', head: false, nodes: ['root'] },
  { mode: 'composite', head: false, nodes: ['root', 'body', 'face'] },
  { mode: 'composite', head: true, nodes: ['root', 'body', 'face', 'head'] },
] as const)('shows $mode nodes in Inspector and Timeline (head=$head)', async ({ mode, head, nodes }) => {
  const base = buildProject();
  const project = mode === 'single-image' ? base : ProjectSchema.parse({
    ...base,
    characters: [{
      ...base.characters[0], mode, bodyAssetId: IDS.assetChar2,
      facePlacement: { offsetX: 0, offsetY: 0, scale: 1 },
      ...(head ? { head: {
        assetId: IDS.assetChar2, placement: { offsetX: 0, offsetY: 0, scale: 1 }, pivot: { x: 0, y: 0 },
      } } : {}),
    }],
  });
  editorProjectStore.open('D:/character-node-inspector.pandastage', project);
  shotStore.select(IDS.shot);
  selectionStore.select(IDS.layerChar);
  const before = editorProjectStore.getSnapshot();
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(createElement(Harness)));
    const selector = element.querySelector<HTMLSelectElement>('.character-motion-controls select')!;
    const rows = Array.from(element.querySelectorAll<HTMLElement>('[data-testid="character-node-lane"]'));
    expect(rows.map((row) => row.dataset.characterNodeId)).toEqual(nodes);
    expect(Array.from(selector.options, (option) => option.value)).toEqual(nodes);
    expect(selector.value).toBe('root');
    const autoKeyButton = element.querySelector<HTMLButtonElement>('.character-motion-controls button');
    if (mode === 'single-image') {
      expect(autoKeyButton).toBeNull();
      expect(element.querySelector('.character-motion-keys')).toBeNull();
    } else {
      expect(autoKeyButton).not.toBeNull();
      expect(autoKeyButton!.disabled).toBe(true);
      expect(element.querySelector('[data-character-node-id="face"] .character-motion-keys')).not.toBeNull();
    }

    for (const row of rows) {
      const nodeId = row.dataset.characterNodeId;
      await act(async () => row.querySelector('button')!.click());
      expect(selectionStore.getSelectedCharacterNodeId()).toBe(nodeId);
      expect(selector.value).toBe(nodeId);
      expect(row.dataset.selectedPart).toBe('true');
      if (mode === 'composite') {
        expect(element.querySelector<HTMLButtonElement>('.character-motion-controls button')!.disabled).toBe(nodeId !== 'face');
      }
      if (nodeId === 'face') {
        expect(element.querySelector('[data-testid="character-part-transform-panel"]')).not.toBeNull();
      } else if (nodeId !== 'root') {
        expect(element.querySelector('[data-testid="right-inspector-transform-section"]')).toBeNull();
      }
    }
    await act(async () => {
      selector.value = 'root';
      selector.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(rows[0]!.dataset.selectedPart).toBe('true');
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally {
    await act(async () => root.unmount());
    element.remove();
  }
});

it('puts root and part transforms before optional actions and retains the selected action draft', async () => {
  const data = characterPartAnimationFixture();
  const project = ProjectSchema.parse({
    ...data.project,
    characters: data.project.characters.map((character) => character.id === data.characterId
      ? {
        ...character,
        actions: [{
          id: '71000000-0000-4000-8000-000000000001',
          name: '挥手',
          animationId: data.project.animations[0]!.id,
          placement: { offsetX: 0, offsetY: 0, scale: 1 },
        }],
      }
      : character),
  });
  const actionId = '71000000-0000-4000-8000-000000000001';
  const initialEvent = upsertCharacterActionEvent(project, IDS.shot, data.layerId, { actionId, startMs: 0, endMs: 500 });
  const authored = upsertCharacterActionEvent(initialEvent, IDS.shot, data.layerId, { actionId, startMs: 1_000, endMs: 1_500 });
  editorProjectStore.open('D:/character-action-with-clip.pandastage', authored);
  shotStore.select(IDS.shot);
  selectionStore.select(data.layerId);

  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(createElement<RightInspectorProps>(RightInspector, {


    })));
    const actions = () => element.querySelector<HTMLDetailsElement>('[data-testid="character-action-at-time"]')!;
    const transform = () => element.querySelector<HTMLDetailsElement>('[data-testid="right-inspector-transform-section"]')!;
    const before = editorProjectStore.getSnapshot();
    expect(transform().open).toBe(true);
    expect(transform().compareDocumentPosition(actions()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(actions().open).toBe(false);
    await act(async () => selectionStore.selectCharacterPart(data.imagePartId));
    expect(transform().open).toBe(true);
    expect(transform().compareDocumentPosition(actions()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(actions().open).toBe(false);
    await act(async () => {
      actions().open = true;
      actions().querySelector<HTMLButtonElement>('[aria-label="编辑动作段 挥手"]')!.click();
    });
    const start = actions().querySelector<HTMLInputElement>('[aria-label="动作开始时间"]')!;
    expect(document.activeElement).toBe(start);
    await act(async () => { props(start).onChange!({ target: { value: '125' } }); actions().open = false; });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    await act(async () => { actions().open = true; });
    expect(start.value).toBe('125');
    const update = [...actions().querySelectorAll('button')].find(b => b.textContent === '更新')!;
    await act(async () => update.click());
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents.find(event => event.type === 'character-action')?.startMs).toBe(125);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const second = authored.shots[0]!.timelineEvents.find(event => event.type === 'character-action' && event.startMs === 1000)!;
    await act(async () => selectionStore.selectCharacterAction(second.id));
    const context = actions().querySelector('[data-testid="character-action-inspector-context"]')!;
    expect(context.textContent).toContain('挥手');
    expect(context.textContent).toContain('00:01.000 – 00:01.500');
    expect(actions().querySelectorAll('[aria-label="角色动作段"] > li')).toHaveLength(1);
    expect(actions().querySelector<HTMLInputElement>('[aria-label="动作开始时间"]')!.value).toBe('1000');
    await act(async () => context.querySelector<HTMLButtonElement>('button')!.click());
    expect(selectionStore.getSelectedCharacterActionId()).toBeNull();
    expect(actions().querySelectorAll('[aria-label="角色动作段"] > li')).toHaveLength(2);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  } finally {
    await act(async () => root.unmount());
    element.remove();
  }
});

it('keeps the chosen private segment in Stage, Inspector and timeline instead of editing the first overlapping copy', async () => {
  const data = characterPartAnimationFixture();
  const shared = crypto.randomUUID();
  const eventA = crypto.randomUUID(), eventB = crypto.randomUUID();
  let project = ProjectSchema.parse({ ...data.project, characters: data.project.characters.map(character =>
    character.id !== data.characterId ? character : { ...character, actions: [{
      id: shared, name: 'Wave', kind: 'layered', tracks: [{
        partId: data.imagePartId, property: 'transform.rotationDeg',
        keys: [0, 500, 1000].map(timeMs => ({ timeMs, value: timeMs / 50, interpolationToNext: 'linear' })),
      }],
    }] }) });
  project = upsertCharacterActionEvent(project, IDS.shot, data.layerId, { actionId: shared, startMs: 0, endMs: 1500 }, () => eventA);
  project = upsertCharacterActionEvent(project, IDS.shot, data.layerId, { actionId: shared, startMs: 0, endMs: 1000 }, () => eventB);
  const first = duplicateCharacterActionForInstance(project, { shotId: IDS.shot, layerId: data.layerId, eventId: eventA });
  const second = duplicateCharacterActionForInstance(first.project, { shotId: IDS.shot, layerId: data.layerId, eventId: eventB });
  const actions = () => editorProjectStore.getSnapshot()!.project.characters.find(character => character.id === data.characterId)!.actions!;
  editorProjectStore.open('D:/selected-part-source', second.project);
  shotStore.select(IDS.shot);
  selectionStore.select(data.layerId);
  selectionStore.selectCharacterAction(eventB);
  selectionStore.selectCharacterPart(data.imagePartId);
  timelineUiStore.seek(500, 3000);
  timelineUiStore.setCharacterMotionAutoKey(true);
  const before = actions();
  const address = { shotId: IDS.shot, layerId: data.layerId, partId: data.imagePartId, timeMs: 500, autoKey: true };
  const host = document.createElement('div'), toolbar = document.createElement('div');
  document.body.append(host, toolbar);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(Harness, { toolbarHost: toolbar })));
    expect(host.querySelector(`[data-event-id="${eventB}"][data-source-frame-time-ms="500"]`)).not.toBeNull();
    expect(host.querySelector(`[data-event-id="${eventA}"][data-source-frame-time-ms="500"]`)).toBeNull();
    const stale = new CharacterMotionGesture(editorProjectStore, address, () => true);
    await act(async () => selectionStore.selectCharacterAction(eventA));
    expect(() => stale.commit({ 'transform.rotationDeg': 70 })).toThrow(/已变化/);
    expect(actions()).toBe(before);
    await act(async () => selectionStore.selectCharacterAction(eventB));
    expect(() => new CharacterMotionGesture(editorProjectStore, { ...address, timeMs: 1250 }, () => true)).toThrow();
    await act(async () => new CharacterMotionGesture(editorProjectStore, address, () => true)
      .commit({ 'transform.rotationDeg': 70 }));
    const input = host.querySelector<HTMLInputElement>('[aria-label="旋转 °"]')!;
    expect(input.value).toBe('70');
    await act(async () => { input.focus(); props(input).onChange!({ target: { value: '80' } }); });
    await act(async () => input.blur());
    const privateId = second.actionId;
    expect(actions().find(action => action.id === privateId)).toMatchObject({ tracks: [{ keys: [
      expect.objectContaining({ timeMs: 0 }),
      expect.objectContaining({ timeMs: 500, value: 80 }),
      expect.objectContaining({ timeMs: 1000 }),
    ] }] });
    expect(actions().filter(action => action.id !== privateId)).toEqual(before.filter(action => action.id !== privateId));
    const key = host.querySelector<HTMLButtonElement>(`button[data-event-id="${eventB}"][data-source-frame-time-ms="500"]`)!;
    await act(async () => key.click());
    const remove = toolbar.querySelector<HTMLButtonElement>('[data-testid="character-motion-delete-key"]:not(:disabled)')!;
    await act(async () => remove.click());
    expect(actions().find(action => action.id === privateId)).toMatchObject({ tracks: [{ keys: [
      expect.objectContaining({ timeMs: 0 }), expect.objectContaining({ timeMs: 1000 }),
    ] }] });
    expect(actions().filter(action => action.id !== privateId)).toEqual(before.filter(action => action.id !== privateId));
    await act(async () => { expect(editorProjectStore.undo()).toBe(true); });
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === '基础轨')!.click());
    const base = new CharacterMotionGesture(editorProjectStore, address, () => true);
    await act(async () => base.commit({ 'transform.rotationDeg': 35 }));
    expect(actions().find(action => action.id === privateId)).toMatchObject({ tracks: [{ keys: expect.arrayContaining([
      expect.objectContaining({ timeMs: 500, value: 80 }),
    ]) }] });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    toolbar.remove();
  }
});

async function mount(source: 'image' | 'graphic', autoKey: boolean) {
  const data = characterPartAnimationFixture();
  const character = data.project.characters.find(c => c.id === data.characterId)!;
  if (character.mode === 'adaptive-parts') { character.parts[0]!.displayName = '右手'; character.parts[1]!.displayName = '配件'; }
  editorProjectStore.open('D:/test-motion-inspector', data.project);
  shotStore.select(IDS.shot); selectionStore.select(data.layerId);
  if (!autoKey) expect(selectionStore.enterCharacterInstanceEdit(data.layerId)).toBe(true);
  selectionStore.selectCharacterPart(source === 'image' ? data.imagePartId : data.graphicPartId);
  timelineUiStore.seek(500, 3000); timelineUiStore.setCharacterMotionAutoKey(autoKey);
  const element = document.createElement('div'); document.body.append(element);
  const root = createRoot(element); await act(async () => root.render(createElement(Harness)));
  return { data, element, root };
}
it.each((['image', 'graphic'] as const).flatMap(source => [true, false].map(autoKey => ({ source, autoKey }))))('$source Inspector and Stage share authoring and one-command History (autoKey=$autoKey)', async ({ source, autoKey }) => {
  const { data, element, root } = await mount(source, autoKey);
  try {
    const name = source === 'image' ? '右手' : '配件';
    const identity = element.querySelector('[data-testid="right-inspector-part-context"]')!;
    expect(identity.querySelector('strong')!.textContent).toBe(name);
    expect(identity.querySelector('.character-part-identity-copy > span')!.textContent).toBe(data.project.shots[0]!.layers.find(layer => layer.id === data.layerId)!.name);
    expect(identity.classList.contains('right-inspector-selection')).toBe(false);
    expect(identity.querySelector('svg')).not.toBeNull();
    const selector = element.querySelector<HTMLSelectElement>('.character-motion-controls select')!;
    expect(element.querySelector(`label[for="${selector.id}"]`)!.textContent).toBe('部位');
    expect(selector.title).toBe(name);
    expect(element.querySelector('.character-motion-controls button svg')).not.toBeNull();
    expect(element.querySelector('.character-motion-lane .timeline-lane-label')!.textContent).toBe(name);
    expect(element.querySelector<HTMLSelectElement>('.character-motion-controls select')!.selectedOptions[0]!.textContent).toBe(name);
    expect(element.querySelector('[data-testid="layer-transform-rotation"]')).toBeNull();
    expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
    const input = element.querySelector<HTMLInputElement>('[aria-label="旋转 °"]')!;
    await act(async () => { input.focus(); props(input).onChange!({ target: { value: '90' } }); });
    expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
    const form = element.querySelector('form')!;
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); input.blur(); });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const after = editorProjectStore.getSnapshot()!.project;
    const layer = after.shots[0]!.layers.find(l => l.id === data.layerId)!;
    if (autoKey) {
      expect(layer.shotMotion!.tracks.map(t => t.property)).toEqual(['transform.rotationDeg']);
      expect(layer.shotMotion!.tracks[0]!.keys).toHaveLength(2);
      expect(element.querySelector('.character-motion-keys button[aria-current="true"]')).not.toBeNull();
    } else {
      expect(layer.shotMotion).toBeUndefined();
      expect(after.characters).toEqual(data.project.characters);
      const partId = source === 'image' ? data.imagePartId : data.graphicPartId;
      expect(layer.characterPartOverrides?.[partId]?.adjustment?.rotationDeg).toBe(90);
    }
    const partId = selectionStore.getSelectedCharacterPartId()!;
    await act(async () => new CharacterMotionGesture(editorProjectStore, {
      shotId: IDS.shot, layerId: data.layerId, partId, timeMs: 500, autoKey,
      ...(!autoKey ? { editScope: 'instance' } as const : {}),
    }, () => true).commit({ 'transform.offsetX': 40 }));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    expect(element.querySelector<HTMLInputElement>('[aria-label="位置 X"]')!.value).toBe('40');
    await act(async () => editorProjectStore.undo());
    expect(editorProjectStore.getSnapshot()!.project).toEqual(after);
    await act(async () => editorProjectStore.undo());
    expect(editorProjectStore.getSnapshot()!.project).toEqual(data.project);
    await act(async () => editorProjectStore.redo());
    expect(editorProjectStore.getSnapshot()!.project).toEqual(after);
    const select = element.querySelector<HTMLSelectElement>('.character-motion-controls select')!;
    await act(async () => { select.value = ''; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(selectionStore.getSelectedCharacterPartId()).toBeNull();
    expect(element.querySelector('[data-testid="character-part-transform-panel"]')).toBeNull();
    expect(element.querySelector('[data-testid="layer-transform-rotation"]')).not.toBeNull();
  } finally { await act(async () => root.unmount()); element.remove(); }
});
it('cancels stale Inspector drafts on seek and keeps validation failures out of History', async () => {
  const { element, root } = await mount('image', true);
  try {
    let input = element.querySelector<HTMLInputElement>('[aria-label="旋转 °"]')!;
    await act(async () => { input.focus(); props(input).onChange!({ target: { value: '90' } }); });
    await act(async () => timelineUiStore.seek(250, 3000));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(element.querySelector<HTMLInputElement>('[aria-label="旋转 °"]')!.value).toBe('0');
    input = element.querySelector<HTMLInputElement>('[aria-label="缩放 %"]')!;
    await act(async () => { input.focus(); props(input).onChange!({ target: { value: '0' } }); });
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(element.querySelector('.ui-numeric-field-error')?.textContent).toBeTruthy();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally { await act(async () => root.unmount()); element.remove(); }
});
it('commits uniform scale once on Enter and keeps frozen targets usable after Library Part removal', async () => {
  const { data, element, root } = await mount('graphic', true);
  try {
    const input = element.querySelector<HTMLInputElement>('[aria-label="缩放 %"]')!;
    await act(async () => { input.focus(); props(input).onChange!({ target: { value: '125' } }); });
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    const authored = editorProjectStore.getSnapshot()!.project;
    const clip = authored.shots[0]!.layers.find(l => l.id === data.layerId)!.shotMotion!;
    expect(clip.tracks.map(t => t.property)).toEqual(['transform.scaleX', 'transform.scaleY']);
    expect(clip.tracks.map(t => t.keys[1]!.value)).toEqual([1.25, 1.25]);
    const committed = editorProjectStore.getSnapshot();
    expect(document.activeElement).toBe(input);
    const press = (key: string) => act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));
    await press('Enter');
    await act(async () => props(input).onChange!({ target: { value: '3000' } }));
    await press('Enter');
    expect(editorProjectStore.getSnapshot()).toBe(committed);
    await press('Escape');
    await act(async () => input.blur());
    expect(input.value).toBe('125');
    expect(editorProjectStore.getSnapshot()).toBe(committed);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const updated = structuredClone(authored);
    const character = updated.characters.find(c => c.id === data.characterId)!;
    if (character.mode === 'adaptive-parts') character.parts = character.parts.filter(p => p.partId !== data.graphicPartId);
    await act(async () => { editorProjectStore.updateProject(updated); timelineUiStore.setCharacterMotionAutoKey(false); });
    expect(element.querySelector('[role="alert"]')!.textContent).toContain('开启自动关键帧');
    expect(element.querySelector<HTMLInputElement>('[aria-label="缩放 %"]')!.disabled).toBe(true);
    const history = editorProjectStore.history.getSnapshot().undoCount;
    await act(async () => timelineUiStore.setCharacterMotionAutoKey(true));
    expect(element.querySelector('[role="alert"]')).toBeNull();
    expect(element.querySelector<HTMLInputElement>('[aria-label="缩放 %"]')!.value).toBe('125');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(history);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find(l => l.id === data.layerId)!.shotMotion).toEqual(clip);
  } finally { await act(async () => root.unmount()); element.remove(); }
});
it.each([true, false])('commits numeric steps, direct Enter/blur and Reset once through the same facade without redundant Apply button (autoKey=%s)', async autoKey => {
  const { data, element, root } = await mount('graphic', autoKey);
  const panel = () => element.querySelector('[data-testid="character-part-transform-panel"]')!;
  const button = (label: string) => [...panel().querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === label || b.getAttribute('aria-label') === label)!;
  const input = (label: string) => panel().querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  try {
    expect(element.querySelectorAll('.character-motion-controls')).toHaveLength(1);
    expect(element.querySelector('.character-motion-controls')!.closest('[data-testid="character-motion-inspector-section"]')).not.toBeNull();
    expect(element.querySelectorAll('summary').item(0).textContent).toBe('变换');
    expect(button('应用变换')).toBeUndefined();
    const x = input('位置 X');
    await act(async () => { x.focus(); props(x).onChange!({ target: { value: '12' } }); });
    const step = async (field: HTMLInputElement, key: string) => act(async () => { field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });
    await step(input('缩放 %'), 'ArrowUp');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(input('位置 X')).toBe(x); // Field commits retain keyboard focus across revisions.
    expect(input('缩放 %').value).toBe('101');
    await step(input('旋转 °'), 'ArrowUp');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    expect(input('旋转 °').value).toBe('1');
    await step(input('缩放 %'), 'ArrowDown');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);
    expect(input('缩放 %').value).toBe('100');
    const y = input('位置 Y');
    await act(async () => { y.focus(); props(y).onChange!({ target: { value: '24' } }); });
    // Enter commits once; subsequent blur must NOT create a duplicate History entry.
    await act(async () => y.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    await act(async () => y.blur());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(4);
    const committed = editorProjectStore.getSnapshot()!.project;
    await act(async () => { x.focus(); props(x).onChange!({ target: { value: '80' } }); });
    await act(async () => button('重置变换').click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(5);
    expect(['位置 X', '位置 Y', '缩放 %', '旋转 °'].map(label => input(label).value)).toEqual(['0', '0', '100', '0']);
    const reset = editorProjectStore.getSnapshot()!.project;
    if (!autoKey) expect(reset.shots).toEqual(data.project.shots);
    await act(async () => editorProjectStore.undo());
    expect(editorProjectStore.getSnapshot()!.project).toEqual(committed);
    await act(async () => editorProjectStore.redo());
    expect(editorProjectStore.getSnapshot()!.project).toEqual(reset);
    expect(panel().querySelectorAll('input')).toHaveLength(4);
    expect(panel().textContent).not.toMatch(/水平翻转|不透明度|离开输入框|位置为相对|应用变换/);
  } finally { await act(async () => root.unmount()); element.remove(); }
});
it('submits a field on blur and clamps numeric scale steps without duplicate or out-of-range commands', async () => {
  const { element, root } = await mount('image', true);
  const scale = () => element.querySelector<HTMLInputElement>('[aria-label="缩放 %"]')!;
  const change = async (value: string) => {
    const field = scale();
    await act(async () => { field.focus(); props(field).onChange!({ target: { value } }); });
    await act(async () => field.blur());
  };
  try {
    await change('5');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    await act(async () => scale().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
    expect(scale().value).toBe('5');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    await change('2000');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    await act(async () => scale().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })));
    expect(scale().value).toBe('2000');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
  } finally { await act(async () => root.unmount()); element.remove(); }
});

it('follows the formal Part and Bone targets and returns to the same Character', async () => {
  const data = buildLegPairFixture();
  editorProjectStore.open('D:/test-inspector-bone-context', data.project);
  shotStore.select(data.shotId);
  timelineUiStore.seek(0, data.project.shots[0]!.durationMs);
  selectionStore.select(data.layerId);
  selectionStore.selectCharacterPart(data.partIds[2]!);
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const onPreview = vi.fn();
  try {
    await act(async () => root.render(createElement(AnimationCurveDraftDispatch.Provider, {
      value: onPreview, children: createElement<RightInspectorProps>(RightInspector, {  }),
    })));
    const bonePanel = element.querySelector<HTMLDetailsElement>('[data-testid="character-bone"]')!;
    expect(element.querySelector('[data-testid="character-part-transform-panel"]')).not.toBeNull();
    await act(async () => selectionStore.selectBone(LEG_PAIR_BONE_IDS.leftFoot));
    const boneIdentity = element.querySelector('[data-testid="right-inspector-bone-context"]')!;
    expect(boneIdentity.querySelector('strong')!.textContent).toBe('左脚');
    expect(boneIdentity.textContent).toContain('左小腿');
    expect(element.querySelector('[data-testid="character-bone"]')).toBe(bonePanel);
    expect(bonePanel.open).toBe(true);
    expect(bonePanel.querySelector('select')!.value).toBe(LEG_PAIR_BONE_IDS.leftFoot);
    expect(element.querySelector('[data-testid="layer-transform-panel"]')).toBeNull();
    await act(async () => boneIdentity.querySelector<HTMLButtonElement>('button')!.click());
    expect(selectionStore.getSelectedBoneId()).toBeNull();
    expect(selectionStore.getSelectedLayerId()).toBe(data.layerId);
    expect(element.querySelector('[data-testid="layer-transform-panel"]')).not.toBeNull();
    const tools = element.querySelector<HTMLElement>('[data-testid="character-professional-tools"]')!;
    expect(tools.getAttribute('data-active-task')).toBe('');
    const openTemplates = tools.querySelector<HTMLButtonElement>('[data-testid="character-tool-open-templates"]')!;
    await act(async () => openTemplates.click());
    expect(tools.getAttribute('data-active-task')).toBe('templates');
    const template = tools.querySelector<HTMLElement>('[data-testid="character-motion-templates"]')!;
    const amplitude = template.querySelector<HTMLInputElement>('input[type="number"]')!;
    await act(async () => props(amplitude).onChange!({ target: { value: '155' } }));
    const preview = [...template.querySelectorAll('button')].find(button => button.textContent === '预览')!;
    await act(async () => preview.click());
    expect(onPreview).toHaveBeenLastCalledWith(expect.objectContaining({ layerId: data.layerId }));
    const back = [...tools.querySelectorAll('button')].find(button => button.textContent === '返回角色属性')!;
    await act(async () => back.click());
    expect(tools.getAttribute('data-active-task')).toBe('');
    expect(onPreview).toHaveBeenLastCalledWith(null);
    expect(amplitude.value).toBe('155');
    expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
  } finally {
    await act(async () => root.unmount());
    element.remove();
  }
});


it('hands a missing-leg check to the current-frame native pose tool without editing or moving the playhead', async () => {
  const data = characterPartAnimationFixture();
  const timeMs = 500;
  const saved = saveCharacterBodyPose(addTestAnimation(data.project, data.layerId, data.imagePartId, 'transform.offsetX', 80),
    { shotId: IDS.shot, layerId: data.layerId, timeMs }, '替代姿势', [data.imagePartId]);
  const project = { ...data.project, characters: saved.characters };
  editorProjectStore.open('D:/test-inspector-knee-pose', project);
  shotStore.select(IDS.shot);
  selectionStore.select(data.layerId);
  timelineUiStore.seek(timeMs, project.shots[0]!.durationMs);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const onPreview = vi.fn();
  const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(row => row.textContent === name)!;
  try {
    await act(async () => root.render(createElement(AnimationCurveDraftDispatch.Provider, {
      value: onPreview, children: createElement(RightInspector, {}),
    })));
    const knee = [...host.querySelectorAll('details')].find(row => row.firstElementChild?.textContent === '屈膝试演与单处补图')!;
    await act(async () => { knee.open = true; button('在播放头核对动作与补图').click(); });
    expect(button('在该帧试用已存身体姿势')).toBeDefined();
    await act(async () => timelineUiStore.seek(750, project.shots[0]!.durationMs));
    await act(async () => button('在该帧试用已存身体姿势').click());
    expect(knee.textContent).toContain('播放头或选区已变化');
    const tools = host.querySelector('[data-testid="character-professional-tools"]')!;
    expect(tools.getAttribute('data-active-task')).toBe('');
    await act(async () => timelineUiStore.seek(timeMs, project.shots[0]!.durationMs));
    await act(async () => button('在播放头核对动作与补图').click());
    await act(async () => button('在该帧试用已存身体姿势').click());
    expect(tools.getAttribute('data-active-task')).toBe('body-pose');
    const controls = tools.querySelector('[data-testid="character-body-pose"]')!;
    const location = [...controls.querySelectorAll('label')].find(label => label.textContent?.startsWith('写入位置'))!;
    expect(location.querySelector('select')?.value).toBe('key');
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(timeMs);
    expect(shotStore.getCurrentShotId()).toBe(IDS.shot);
    expect(selectionStore.getSelectedLayerId()).toBe(data.layerId);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(onPreview).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(controls);
    await act(async () => [...controls.querySelectorAll('button')].find(row => row.textContent === '预览')!.click());
    expect(onPreview).toHaveBeenLastCalledWith(expect.objectContaining({ shotId: IDS.shot, layerId: data.layerId, timeMs }));
    expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
    await act(async () => button('应用并落键').click());
    const updated = editorProjectStore.getSnapshot()!.project;
    expect(updated.characters).toEqual(project.characters);
    expect(updated.shots[0]!.layers.find(row => row.id === data.layerId)?.shotMotion?.tracks).toEqual(expect.arrayContaining([
      expect.objectContaining({ property: 'transform.offsetX', keys: expect.arrayContaining([expect.objectContaining({ timeMs, value: 40 })]) }),
    ]));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  } finally { await act(async () => root.unmount()); host.remove(); }
});
