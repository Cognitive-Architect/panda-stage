// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { RightInspector } from '../../src/renderer/shell/RightInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

it('projects empty and selected objects into one docked inspector without a Project or History write', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', {
    assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) },
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const project = buildProject();
  const onClose = vi.fn();
  const query = (name: string) => container.querySelector(`[data-testid="${name}"]`);
  try {
    editorProjectStore.open('D:/docked-properties-test', project);
    shotStore.select(IDS.shot);
    selectionStore.clear();
    const before = editorProjectStore.getSnapshot();
    const history = editorProjectStore.history.getSnapshot();
    await act(async () => root.render(createElement(RightInspector, { layerListDocked: true, onClose })));
    expect(query('right-inspector-empty-state')?.textContent?.trim()).toBe('在画布或图层列表中选择对象。');
    expect(query('right-inspector-transform-section')).toBeNull();

    await act(async () => selectionStore.select(IDS.layerAsset));
    expect(query('right-inspector-empty-state')).toBeNull();
    expect(query('right-inspector-selection-summary')?.textContent).toContain(
      project.shots[0]!.layers.find(({ id }) => id === IDS.layerAsset)!.name,
    );
    expect(query('right-inspector-transform-section')?.hasAttribute('open')).toBe(true);
    expect(query('right-inspector-appearance-section')?.hasAttribute('open')).toBe(false);
    expect(query('right-inspector-layer-section')?.hasAttribute('open')).toBe(false);

    await act(async () => selectionStore.clear());
    expect(query('right-inspector-empty-state')?.textContent?.trim()).toBe('在画布或图层列表中选择对象。');
    const close = query('inspector-inline-close') as HTMLButtonElement | null;
    expect(close?.getAttribute('aria-label')).toBe('关闭属性');
    await act(async () => close?.click());
    expect(onClose).toHaveBeenCalledOnce();
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot()).toEqual(history);
  } finally {
    await act(async () => root.unmount());
    editorProjectStore.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});
