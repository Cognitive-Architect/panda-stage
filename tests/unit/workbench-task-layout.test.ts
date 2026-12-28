// @vitest-environment happy-dom
import { createDockview } from 'dockview-react';
import { expect, it, vi } from 'vitest';
import { act, createElement, useEffect, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { EditorWorkbench, type WorkbenchControls } from '../../src/renderer/shell/EditorWorkbench';
import { defaultWorkbenchLayout, taskWorkbenchLayout, WORKBENCH_PANELS } from '../../src/renderer/shell/editorWorkbenchLayout';

it('switches the actual Dockview owner from staging to audio and review and returns to the saved topology', () => {
  const host = document.body.appendChild(document.createElement('div'));
  const api = createDockview(host, {
    createComponent: () => ({ element: document.createElement('div'), init() {} }),
    disableFloatingGroups: true,
  });
  try {
    api.layout(1440, 900);
    defaultWorkbenchLayout(api);
    api.getPanel('assets')!.api.setSize({ width: 220 });
    const saved = api.toJSON();
    taskWorkbenchLayout(api, 'audio');
    expect(api.panels.map(panel => panel.id).sort()).toEqual(['assets', 'props', 'stage', 'timeline']);
    expect(api.activePanel?.id).toBe('timeline');
    taskWorkbenchLayout(api, 'review');
    expect(api.panels.map(panel => panel.id).sort()).toEqual(['stage', 'timeline']);
    expect(api.activePanel?.id).toBe('stage');
    api.fromJSON(saved);
    expect(api.panels.map(panel => panel.id).sort()).toEqual([...WORKBENCH_PANELS].sort());
    expect(api.toJSON().grid.root).toEqual(saved.grid.root);
  } finally {
    api.dispose();
    host.remove();
  }
});

it('keeps the mounted stage draft and publishes no stage hide through task switches', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.removeItem('panda-stage:editor-workbench:v1');
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const visibility: boolean[] = [];
  let stageMounts = 0;
  let stageUnmounts = 0;
  function Stage() {
    useEffect(() => { stageMounts++; return () => { stageUnmounts++; }; }, []);
    return createElement('input', { 'data-testid': 'stage-draft', defaultValue: 'original' });
  }
  const controls: { current: WorkbenchControls | null } = { current: null };
  let assemblyProtected = false;
  const render = () => root.render(createElement(EditorWorkbench, {
      controls, canHide: panel => !assemblyProtected || panel !== 'assets',
      onPanelVisibilityChange: (id, visible) => { if (id === 'stage') visibility.push(visible); },
      header: node => node,
      panels: { stage: createElement(Stage), timeline: null, assets: null, layers: null, curve: null, props: null },
    }));
  try {
    await act(async () => render());
    const draft = host.querySelector<HTMLInputElement>('[data-testid="stage-draft"]')!;
    draft.value = 'edited';
    visibility.length = 0;
    for (const label of ['调音', '看片', '排戏']) {
      await act(async () => host.querySelector('[data-testid="workbench-window-menu"]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(node => node.textContent === label)!;
      expect(item).toBeTruthy();
      await act(async () => item.click());
      expect(host.querySelector('[data-testid="stage-draft"]')).toBe(draft);
      expect(draft.value).toBe('edited');
      if (label === '调音') {
        await act(async () => host.querySelector('[data-testid="workbench-window-menu"]')!
          .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
        const reset = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
          .find(node => node.textContent === '恢复默认布局')!;
        expect(reset).toBeTruthy();
        await act(async () => reset.click());
        expect(host.querySelector('[data-workbench-panel="layers"]')?.closest('[hidden]')).toBeTruthy();
      }
      if (label === '看片') {
        await act(async () => controls.current!.show('assets'));
        assemblyProtected = true;
        await act(async () => render());
        await act(async () => host.querySelector('[data-testid="workbench-window-menu"]')!
          .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
        const reset = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
          .find(node => node.textContent === '恢复默认布局')!;
        expect(reset.getAttribute('aria-disabled')).toBe('true');
        await act(async () => reset.click());
        expect(host.querySelector('[data-workbench-panel="assets"]')?.closest('[hidden]')).toBeNull();
        assemblyProtected = false;
        await act(async () => render());
        await act(async () => reset.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
      }

    }
    expect(stageMounts).toBe(1);
    expect(stageUnmounts).toBe(0);
    expect(visibility).not.toContain(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('pauses hidden panel subscriptions and restores its draft with the latest value', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const controls: { current: WorkbenchControls | null } = { current: null };
  let tick = 1;
  const listeners = new Set<() => void>();
  const subscribe = (notify: () => void) => {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
  };
  function Draft() {
    const [text, set] = useState('original');
    const time = useSyncExternalStore(subscribe, () => tick);
    return createElement('button', { 'data-testid': 'draft', onClick: () => set('edited') }, text + time);
  }
  const render = (visible: boolean) => root.render(createElement(EditorWorkbench, {
    controls, canHide: () => true, onPanelVisibilityChange: () => {}, panelVisibility: { props: visible },
    header: node => node,
    panels: { stage: null, timeline: null, assets: null, layers: null, curve: null, props: createElement(Draft) },
  }));
  try {
    await act(async () => render(true));
    const draft = () => host.querySelector<HTMLButtonElement>('[data-testid="draft"]')!;
    await act(async () => draft().click());
    expect(draft().textContent).toBe('edited1');
    await act(async () => render(false));
    expect(listeners.size).toBe(0);
    tick = 2;
    await act(async () => render(true));
    expect(listeners.size).toBe(1);
    expect(draft().textContent).toBe('edited2');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
