// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { PropReboundControl } from '../../src/renderer/features/properties/PropReboundControl';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { propReboundDraft, propReboundFixture } from '../helpers/propReboundFixture';

it('lets the inspector choose a marked table and plate, check the plan and commit once', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    editorProjectStore.open('/fixture', propReboundFixture());
    const snapshot = editorProjectStore.getEditingSnapshot()!;
    const shot = snapshot.project.shots[0]!;
    shotStore.select(shot.id);
    const layer = shot.layers.find(item => item.id === propReboundDraft.layerId)!;
    selectionStore.setSelectedLayerIds([layer.id], layer.id);
    await act(async () => root.render(createElement(PropReboundControl, { shot, layer, snapshot, suspended: false })));
    const [table, plate] = container.querySelectorAll('select');
    const select = async (node: HTMLSelectElement, value: string) => act(async () => {
      node.value = value;
      node.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await select(table!, [propReboundDraft.table!.layerId, propReboundDraft.table!.markId].join(':'));
    await select(plate!, [propReboundDraft.plate.layerId, propReboundDraft.plate.markId].join(':'));
    const click = async (label: string) => act(async () =>
      [...container.querySelectorAll('button')].find(button => button.textContent === label)!.click());
    await click('检查落点和时序');
    expect(container.querySelector('[role="status"]')?.textContent).toContain('第 24 帧落盘');
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    // A pending stale handler cannot commit the previous prop after the
    // real selected target changes before the inspector rerenders.
    selectionStore.setSelectedLayerIds([propReboundDraft.plate.layerId], propReboundDraft.plate.layerId);
    await click('写入可编辑位移键');
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    selectionStore.setSelectedLayerIds([layer.id], layer.id);
    await click('写入可编辑位移键');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find(item => item.id === layer.id)?.shotMotion?.tracks).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
