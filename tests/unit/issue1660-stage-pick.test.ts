// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { StageHit } from '../../src/renderer/features/actions/actionWorkbench';
import { EditorShell } from '../../src/renderer/shell/EditorShell';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

const pick = vi.hoisted(() => ({ accept: undefined as ((hit: StageHit) => void) | undefined }));

// Drive the real EditorShell and tool form through the Dockview visibility
// boundary; keep the last callback to model a delayed pointer event.
vi.mock('../../src/renderer/shell/EditorWorkbench', async () => {
  const { createElement: h, useLayoutEffect } = await import('react');
  const { useActionWorkbench } = await import('../../src/renderer/features/actions/actionWorkbench');
  type Props = Parameters<typeof import('../../src/renderer/shell/EditorWorkbench').EditorWorkbench>[0];
  return {
    EditorWorkbench({ controls, onPanelVisibilityChange, panels }: Props) {
      const workbench = useActionWorkbench();
      useLayoutEffect(() => {
        pick.accept = workbench?.stagePick?.accept;
      }, [workbench]);
      useLayoutEffect(() => {
        controls.current = {
          show: (id) => onPanelVisibilityChange(id, true),
          close: (id) => onPanelVisibilityChange(id, false),
        };
        onPanelVisibilityChange('stage', true);
        onPanelVisibilityChange('props', true);
        return () => { controls.current = null; };
      }, [controls, onPanelVisibilityChange]);
      return h('div', null,
        h('button', { onClick: () => workbench?.openTool?.('radial-burst') }, '打开径向爆炸'),
        h('button', { onClick: () => controls.current?.close('stage') }, '隐藏画布'),
        h('button', { onClick: () => controls.current?.show('stage') }, '显示画布'),
        panels.props);
    },
  };
});

it('cancels only the unfinished stage pick on hide and permits a new Inspector pick to show the stage', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const ipc = new Proxy({}, { get: (_, key) => String(key).startsWith('on')
    ? () => () => undefined
    : async () => ({ ok: true, projects: [], entries: [] }) });
  vi.stubGlobal('pandaStage', new Proxy({}, { get: () => ipc }));
  editorProjectStore.open('D:/issue1660-stage-pick.pandastage', buildProject());
  shotStore.select(IDS.shot);
  selectionStore.select(IDS.layerAsset);
  const before = editorProjectStore.getSnapshot();
  const history = editorProjectStore.history.getSnapshot();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find(({ textContent }) => textContent === label);
    expect(button, label).toBeDefined();
    await act(async () => button!.click());
  };
  const centerX = () => host.querySelector<HTMLInputElement>('[data-testid="radial-burst-center-x"]')!.value;
  try {
    await act(async () => root.render(createElement(EditorShell)));
    await act(async () => vi.dynamicImportSettled());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="return-to-editor"]')!.click());
    await click('打开径向爆炸');
    await act(async () => vi.dynamicImportSettled());
    await click('拾取中心');
    expect(pick.accept).toBeDefined();
    await act(async () => pick.accept!({ point: { x: 875, y: 410 } }));
    expect(centerX()).toBe('875');

    await click('拾取中心');
    const stale = pick.accept!;
    await click('隐藏画布');
    expect(pick.accept).toBeUndefined();
    await click('显示画布');
    expect(pick.accept).toBeUndefined();
    await act(async () => stale({ point: { x: 40, y: 50 } }));
    expect(centerX()).toBe('875');

    await click('隐藏画布');
    await click('拾取中心');
    const fresh = pick.accept!;
    expect(fresh).toBeDefined();
    await act(async () => stale({ point: { x: 60, y: 70 } }));
    expect(centerX()).toBe('875');
    await act(async () => fresh({ point: { x: 830, y: 440 } }));
    expect(centerX()).toBe('830');
    expect(pick.accept).toBeUndefined();
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot()).toEqual(history);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    selectionStore.clear();
    window.localStorage.clear();
    vi.unstubAllGlobals();
  }
});
