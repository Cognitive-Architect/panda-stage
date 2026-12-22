// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { handoffFixture } from '../helpers/propHandoffFixture';
import { PropGroupControl } from '../../src/renderer/features/properties/PropGroupControl';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { propGroupMembers } from '../../src/domain/services/PropGroupService';

it('uses actual persistent group selection and one native history entry per control operation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const { project, shotId, input } = handoffFixture();
  const initialShot = project.shots.find(row => row.id === shotId)!;
  const source = initialShot.layers.find(row => row.id === input.propId)!.source;
  if (source.kind !== 'asset') throw Error('fixture');
  editor.open('/prop-group.pandastage', project);
  shotStore.select(shotId);
  selectionStore.clear();
  timelineUiStore.seek(0, initialShot.durationMs);
  const draw = async () => {
    const snapshot = editor.getEditingSnapshot()!;
    const shot = snapshot.project.shots.find(row => row.id === shotId)!;
    const layer = shot.layers.find(row => row.id === selectionStore.getSelectedLayerId()) ?? null;
    await act(async () => root.render(createElement(PropGroupControl, { snapshot, shot, layer, timeMs: timelineUiStore.getSnapshot().currentTimeMs, suspended: false })));
    container.querySelector('details')!.open = true;
  };
  const choose = async (value: string) => {
    const select = container.querySelector('select')!;
    await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
  };
  const click = async (label: string) => {
    const button = [...container.querySelectorAll('button')].find(row => row.textContent === label)!;
    expect(button).toBeDefined();
    await act(async () => button.click());
  };
  try {
    await draw();
    await choose(source.assetId);
    await click('铺设道具组');
    const groupId = selectionStore.getSelectedLayerId()!;
    const members = propGroupMembers(editor.getEditingSnapshot()!.project.shots.find(row => row.id === shotId)!, groupId);
    expect(members).toHaveLength(99);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    await draw();
    const member = members[1]!;
    await choose(member.id);
    await draw();
    await click('从当前帧独立');
    expect(editor.history.getSnapshot().undoCount).toBe(2);
    timelineUiStore.seek(500, initialShot.durationMs);
    await draw();
    await click('从当前帧归组');
    expect(editor.history.getSnapshot().undoCount).toBe(3);
    const result = editor.getEditingSnapshot()!.project.shots.find(row => row.id === shotId)!.layers.find(row => row.id === member.id)!;
    expect(result.parentKeys?.map(row => row.parentLayerId)).toEqual([null,groupId]);
  } finally {
    await act(async () => root.unmount());
    editor.clear(); container.remove(); vi.unstubAllGlobals();
  }
});
