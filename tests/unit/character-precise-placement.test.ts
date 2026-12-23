// @vitest-environment happy-dom
import { act, createElement, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterService, ShotService } from '../../src/domain';
import { CharacterManager, type CharacterWorkspaceView } from '../../src/renderer/features/characters/CharacterManager';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { buildProject, IDS } from './domain/testProject';

it('chooses precise staging from the real character library; cancels or rejects stale targets before one atomic placement', async () => {
  const first = new CharacterService().createAdaptiveParts(buildProject(), { name: '小冉', parts: adaptivePartsFixture(IDS.assetChar).slice(0, 3) });
  const actor = first.characters.at(-1)!;
  const project = new ShotService().create(first, { name: '另一镜', durationMs: 2000 });
  editor.open('/placement', project); shotStore.select(IDS.shot); timelineUiStore.returnToStart(2000);
  vi.stubGlobal('pandaStage', { assets: { readThumbnail: vi.fn(async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'missing' } })) } });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  function Harness() {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot);
    const [view, setView] = useState<CharacterWorkspaceView>('list');
    return createElement(CharacterManager, { snapshot, view, onViewChange: setView });
  }
  try {
    await act(async () => root.render(createElement(Harness)));
    const clickMenu = async () => {
      const row = container.querySelector<HTMLButtonElement>(`[data-character-id="${actor.id}"]`)!;
      await act(async () => row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
      await act(async () => document.querySelector<HTMLElement>('[data-asset-command="place-precise"]')!.click());
    };
    const click = async (id: string) => act(async () => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click());
    const before = editor.getSnapshot()!;
    await clickMenu(); await click('confirm-dialog-cancel');
    expect(editor.getSnapshot()).toBe(before);
    await clickMenu(); await act(async () => shotStore.select(project.shots.at(-1)!.id));
    await click('confirm-dialog-confirm');
    expect(editor.getSnapshot()).toBe(before);
    await act(async () => shotStore.select(IDS.shot));
    await clickMenu();
    const set = async (label: string, value: string) => {
      const item = [...document.querySelectorAll('[role=dialog] label')].find(row => row.firstChild?.textContent === label)!;
      const control = item.querySelector<HTMLInputElement | HTMLSelectElement>('input,select')!;
      await act(async () => {
        // React's value tracker must observe the event, not the test setter.
        const proto = control instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLSelectElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(control, value);
        control.dispatchEvent(new Event(control instanceof HTMLInputElement ? 'input' : 'change', { bubbles: true }));
      });
    };
    await set('起点 X', '300'); await set('起点 Y', '450'); await set('大小（%）', '70');
    await set('相对图层', IDS.layerAsset); await set('前后关系', 'in-front-of');
    await click('confirm-dialog-confirm');
    const after = editor.getSnapshot()!, shot = after.project.shots.find(row => row.id === IDS.shot)!;
    const placed = shot.layers.find(row => row.source.kind === 'character' && row.source.characterId === actor.id)!;
    expect(placed).toMatchObject({ x: 300, y: 450, scaleX: .7, scaleY: .7, zIndex: shot.layers.find(row => row.id === IDS.layerAsset)!.zIndex + 1 });
    expect(selectionStore.getSelectedLayerId()).toBe(placed.id);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true); expect(editor.getSnapshot()!.project).toEqual(before.project);
    expect(editor.redo()).toBe(true); expect(editor.getSnapshot()!.project).toEqual(after.project);
  } finally {
    await act(async () => root.unmount()); container.remove(); editor.clear(); vi.unstubAllGlobals();
  }
});
