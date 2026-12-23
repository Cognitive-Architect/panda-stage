// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ActorPerformanceOptions } from '../../src/renderer/features/properties/ActorPerformanceOptions';
import { ActionWorkbenchContext } from '../../src/renderer/features/actions/actionWorkbench';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { buildProject, IDS } from './domain/testProject';

it('uses the native entrance preview and per-instance pose from the mixed-actor inspector', async () => {
  editor.open('/performance', buildProject()); shotStore.select(IDS.shot); selectionStore.select(IDS.layerChar);
  timelineUiStore.returnToStart(3000);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container), openPreset = vi.fn(() => true);
  const workbench = { openPreset, openLibrary: vi.fn(), previewPreset: vi.fn(), quickApply: vi.fn(), stagePick: null };
  function Harness() {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot)!;
    const shot = snapshot.project.shots.find(row => row.id === IDS.shot)!;
    const layer = shot.layers.find(row => row.id === IDS.layerChar)!;
    return createElement(ActionWorkbenchContext.Provider, { value: workbench }, createElement(ActorPerformanceOptions, { snapshot, shot, layer, suspended: false }));
  }
  try {
    const before = editor.getSnapshot()!;
    await act(async () => root.render(createElement(Harness)));
    await act(async () => { const details = container.querySelector('details')!; details.open = true; details.dispatchEvent(new Event('toggle')); });
    expect(container.textContent).toContain('缺明确手部握点');
    const click = (name: string) => act(async () => [...container.querySelectorAll('button')].find(row => row.textContent === name)!.click());
    await click('左侧入场试演');
    expect(openPreset).toHaveBeenCalledWith('enter-left', IDS.layerChar, 0);
    expect(editor.getSnapshot()).toBe(before);
    const select = container.querySelector('select')!;
    await act(async () => { select.value = IDS.expressionAngry; select.dispatchEvent(new Event('change', { bubbles: true })); });
    selectionStore.select(IDS.layerAsset);
    await click('在当前帧使用这张姿势图');
    expect(editor.getSnapshot()).toBe(before);
    selectionStore.select(IDS.layerChar);
    await click('在当前帧使用这张姿势图');
    const after = editor.getSnapshot()!;
    expect(after.project.shots[0]!.timelineEvents).toContainEqual(expect.objectContaining({ type: 'expression', layerId: IDS.layerChar, expressionId: IDS.expressionAngry }));
    expect(after.project.characters).toEqual(before.project.characters);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(before.project);
  } finally { await act(async () => root.unmount()); container.remove(); editor.clear(); vi.unstubAllGlobals(); }
});
