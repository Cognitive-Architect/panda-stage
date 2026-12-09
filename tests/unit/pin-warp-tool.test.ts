// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { PinWarpControl } from '../../src/renderer/features/properties/PinWarpControl';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { layerStore } from '../../src/renderer/stores/layerStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

describe('Pin Warp selection tool (#1540)', () => {
  it('enters on first bind and switches tools without changing deformation, snapshot or History', () => {
    editorProjectStore.open('D:/pin-tool.pandastage', buildProject());
    selectionStore.select(IDS.layerAsset);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    function Inspector() {
      const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!;
      const shot = snapshot.project.shots[0]!;
      return createElement(PinWarpControl, { shot, layer: shot.layers.find(layer => layer.id === IDS.layerAsset)! });
    }
    const click = (text: string) => act(() => {
      const button = [...container.querySelectorAll('button')].find(button => button.textContent === text);
      expect(button).toBeDefined();
      button!.click();
    });
    try {
      act(() => root.render(createElement(Inspector)));
      expect(selectionStore.isPinWarpEditActive()).toBe(false);
      click('启用控制点变形');
      expect(selectionStore.isPinWarpEditActive()).toBe(true);
      act(() => { layerStore.setPinWarpPin(IDS.layerAsset, 0, 1, { x: 15, y: 40 }); });
      const before = editorProjectStore.getSnapshot();
      const history = editorProjectStore.history.getSnapshot();
      click('退出控制点编辑');
      expect(selectionStore.isPinWarpEditActive()).toBe(false);
      expect(editorProjectStore.getSnapshot()).toBe(before);
      expect(editorProjectStore.history.getSnapshot()).toEqual(history);
      click('编辑控制点');
      expect(selectionStore.isPinWarpEditActive()).toBe(true);
      expect(editorProjectStore.getSnapshot()).toBe(before);
      expect(editorProjectStore.history.getSnapshot()).toEqual(history);
      click('移除变形');
      expect(selectionStore.isPinWarpEditActive()).toBe(false);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('invalidates on target, shot, project-instance and data changes, never selecting illegal targets', () => {
    const project = buildProject();
    editorProjectStore.open('D:/pin-tool-context.pandastage', project);
    selectionStore.select(IDS.layerAsset);
    layerStore.bindPinWarp(IDS.layerAsset, 0);
    selectionStore.setPinWarpEditActive(true);
    selectionStore.select(IDS.layerChar);
    selectionStore.setPinWarpEditActive(true);
    expect(selectionStore.isPinWarpEditActive()).toBe(false);
    selectionStore.select(IDS.layerAsset);
    expect(selectionStore.isPinWarpEditActive()).toBe(false);
    selectionStore.setPinWarpEditActive(true);
    const saved = editorProjectStore.getSnapshot()!.project;
    editorProjectStore.open('D:/pin-tool-context.pandastage', saved);
    expect(selectionStore.getSelectedLayerId()).toBeNull();
    expect(selectionStore.isPinWarpEditActive()).toBe(false);
    selectionStore.select(IDS.layerAsset);
    selectionStore.setPinWarpEditActive(true);
    expect(selectionStore.isPinWarpEditActive()).toBe(true);
    layerStore.setLocked(IDS.layerAsset, true);
    expect(selectionStore.isPinWarpEditActive()).toBe(false);
    selectionStore.setPinWarpEditActive(true);
    expect(selectionStore.isPinWarpEditActive()).toBe(false);
    layerStore.setLocked(IDS.layerAsset, false);
    selectionStore.setPinWarpEditActive(true);
    shotStore.duplicate(IDS.shot);
    expect(selectionStore.isPinWarpEditActive()).toBe(false);
  });
});
