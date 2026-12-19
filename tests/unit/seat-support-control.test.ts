// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SeatSupportControl } from '../../src/renderer/features/properties/SeatSupportControl';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { seatSupportFixture } from '../helpers/seatSupportFixture';

it('compares both reactions in the real preview callback before one native write', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container), onPreview = vi.fn();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    const { project, input } = seatSupportFixture();
    editorProjectStore.open('/fixture', project);
    const snapshot = editorProjectStore.getEditingSnapshot()!;
    const shot = snapshot.project.shots.find(row => row.id === input.shotId)!;
    shotStore.select(shot.id);
    const layer = shot.layers.find(row => row.id === input.layerId)!;
    await act(async () => root.render(createElement(SeatSupportControl, { snapshot, shot, layer, onPreview, suspended: false })));
    const choose = async (label: string, value: string) => {
      const control = [...container.querySelectorAll('label')].find(node => node.firstChild?.textContent === label)?.querySelector('select');
      expect(control).toBeTruthy();
      await act(async () => {
        control!.value = value;
        control!.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };
    await choose('角色臀点', input.hipMarkId);
    await choose('角色背点', input.backMarkId);
    await choose('支撑家具', input.seatLayerId);
    await choose('座面线', input.seatMarkId);
    await choose('靠背标记', input.chairBackMarkId);
    const click = async (label: string) => act(async () =>
      [...container.querySelectorAll('button')].find(button => button.textContent === label)!.click());
    await click('检查支撑与反应');
    await click('原速预览反应');
    await choose('抽椅反应', 'stumble');
    await click('检查支撑与反应');
    await click('原速预览反应');
    expect(onPreview).toHaveBeenCalledTimes(2);
    expect(onPreview.mock.calls[0]?.[0]).not.toEqual(onPreview.mock.calls[1]?.[0]);
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    await click('写入可编辑支撑键');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
