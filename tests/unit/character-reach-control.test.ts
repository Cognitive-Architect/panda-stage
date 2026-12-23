// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterReachControl } from '../../src/renderer/features/properties/CharacterReachControl';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { characterReachFixture } from '../helpers/characterReachFixture';

it('chooses the actual prop grip, previews without writing, and adopts one native undo entry', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container), onPreview = vi.fn();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    const { project, input } = characterReachFixture({ x: -30, y: 50 });
    editorProjectStore.open('/fixture', project);
    const snapshot = editorProjectStore.getEditingSnapshot()!;
    const shot = snapshot.project.shots.find(row => row.id === input.shotId)!;
    shotStore.select(shot.id);
    selectionStore.setSelectedLayerIds([input.layerId]);
    const layer = shot.layers.find(row => row.id === input.layerId)!;
    await act(async () => root.render(createElement(CharacterReachControl, { snapshot, shot, layer, onPreview, suspended: false })));
    const select = [...container.querySelectorAll('label')].find(row => row.firstChild?.textContent === '道具握点')!.querySelector('select')!;
    await act(async () => { select.value = input.targetLayerId + ':' + input.gripMarkId; select.dispatchEvent(new Event('change', { bubbles: true })); });
    const click = (name: string) => act(async () => [...container.querySelectorAll('button')].find(row => row.textContent === name)!.click());
    await click('检查伸手');
    expect(container.querySelector('[role=status]')?.textContent).toContain('手臂调整');
    await click('原速预览伸手');
    expect(onPreview).toHaveBeenCalledOnce();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    selectionStore.setSelectedLayerIds([input.targetLayerId]);
    await click('采用伸手');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    selectionStore.setSelectedLayerIds([input.layerId]);
    await click('采用伸手');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(snapshot.project.shots);
  } finally { await act(async () => root.unmount()); container.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});
