// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { FacePlacementCopyControl } from '../../src/renderer/features/properties/FacePlacementCopyControl';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { facePlacementFixture } from '../helpers/facePlacementFixture';

it('previews a different shot, keeps tuned faces opt-in and never commits against another selection', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    const { project, shotId, layerId, add, adjust } = facePlacementFixture();
    editor.open('/face-follow.pandastage', project);
    shotStore.select(shotId);
    selectionStore.setSelectedLayerIds([layerId], layerId);
    const snapshot = editor.getEditingSnapshot()!, shot = snapshot.project.shots[0]!;
    const layer = shot.layers.find(l => l.id === layerId)!;
    const onPreview = vi.fn();
    const render = async (suspended: boolean) => {
      await act(() => root.render(createElement(FacePlacementCopyControl, { snapshot, shot, layer, onPreview, suspended })));
    };
    const detached = { ...layer, parentLayerId: undefined, parentSpaceOffset: undefined };
    await act(() => root.render(createElement(FacePlacementCopyControl, { snapshot, shot, layer: detached, onPreview, suspended: false })));
    expect(container.childElementCount).toBe(0);
    await render(false);
    const panel = container.querySelector<HTMLDetailsElement>('[data-testid="face-placement-copy"]')!;
    panel.open = true;
    const checkboxes = () => [...panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    const apply = () => [...panel.querySelectorAll('button')].find(b => b.textContent?.includes('采纳'))!;
    expect(checkboxes().map(b => b.checked)).toEqual([true, false]);
    await act(() => panel.querySelector<HTMLButtonElement>('button[aria-label="预览第 2 镜"]')!.click());
    expect(onPreview).toHaveBeenCalledWith(expect.any(Object), add.shotId);
    expect(onPreview.mock.calls[0]?.[0].shots[1].layers).toHaveLength(3);
    expect(editor.getEditingSnapshot()).toBe(snapshot);
    expect(shotStore.getCurrentShotId()).toBe(shotId);
    await render(true);
    expect(apply().disabled).toBe(true);
    await render(false);
    selectionStore.setSelectedLayerIds([shot.layers[0]!.id], shot.layers[0]!.id);
    await act(() => apply().click());
    expect(editor.getEditingSnapshot()).toBe(snapshot);
    selectionStore.setSelectedLayerIds([layerId], layerId);
    await act(() => apply().click());
    const next = editor.getEditingSnapshot()!.project;
    expect(next.shots[1]!.layers[1]!.parentLayerId).toBe(add.bodyLayerId);
    expect(next.shots.find(s => s.id === adjust.shotId)).toEqual(project.shots[2]);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    await act(() => { editor.undo(); });
    expect(editor.getEditingSnapshot()!.project.shots).toEqual(snapshot.project.shots);
  } finally {
    await act(() => root.unmount()); container.remove(); editor.clear(); vi.unstubAllGlobals();
  }
});

it('distinguishes two cast members and previews the checked set in that shot', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    const { project, shotId, layerId } = facePlacementFixture();
    const target = project.shots[1]!;
    target.layers.push({ ...target.layers[0]!, id: crypto.randomUUID(), x: 240, zIndex: 2 });
    editor.open('/face-pair.pandastage', project);
    shotStore.select(shotId);
    selectionStore.setSelectedLayerIds([layerId], layerId);
    const snapshot = editor.getEditingSnapshot()!, shot = snapshot.project.shots[0]!;
    const layer = shot.layers.find(l => l.id === layerId)!;
    const onPreview = vi.fn();
    await act(() => root.render(createElement(FacePlacementCopyControl, { snapshot, shot, layer, onPreview, suspended: false })));
    const [first, second] = container.querySelectorAll('label');
    expect(first!.textContent).not.toBe(second!.textContent);
    const preview = () => container.querySelector<HTMLButtonElement>('button[aria-label^="预览第 2 镜"]')!;
    await act(() => preview().click());
    expect(onPreview.mock.calls[0]?.[0].shots[1].layers).toHaveLength(5);
    await act(() => first!.querySelector('input')!.click());
    await act(() => preview().click());
    expect(onPreview.mock.calls[1]?.[0].shots[1].layers).toHaveLength(4);
  } finally {
    await act(() => root.unmount()); container.remove(); editor.clear(); vi.unstubAllGlobals();
  }
});
