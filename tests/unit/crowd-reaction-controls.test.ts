// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CrowdReactionControls } from '../../src/renderer/features/actions/CrowdReactionControls';
import { crowdReactionFixture } from '../helpers/crowdReactionFixture';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';

it('uses the native workbench for six chosen participants, shows an independent exception and commits only after preview', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { project, ids, actionId } = crowdReactionFixture(12);
  editorProjectStore.open('crowd.pandastage', project);
  shotStore.select(project.shots[0]!.id);
  timelineUiStore.seek(frameTimeMs(8), project.shots[0]!.durationMs);
  const before = editorProjectStore.getSnapshot()!;
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host), preview = vi.fn();
  const actors = ids.slice(0, 6).map(id => project.shots[0]!.layers.find(row => row.id === id)!);
  const button = (text: string) => [...host.querySelectorAll('button')].find(row => row.textContent === text)!;
  try {
    await act(async () => root.render(createElement(CrowdReactionControls, { project: before.project, shot: before.project.shots[0]!, onPreview: preview })));
    for (const actor of actors) await act(() => [...host.querySelectorAll('label')].find(row => row.textContent === actor.name)!.querySelector('input')!.click());
    for (const actor of actors.filter((_, i) => i !== 2)) {
      const select = [...host.querySelectorAll('select')].find(row => row.getAttribute('aria-label') === actor.name + '的反应')!;
      await act(() => { select.value = actionId; select.dispatchEvent(new Event('change', { bubbles: true })); });
    }
    const hero = [...host.querySelectorAll('select')].find(row => row.getAttribute('aria-label') === actors[5]!.name + '的反应')!;
    await act(() => { hero.value = 'excluded'; hero.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(() => button('试演群演错峰').click());
    expect(preview).toHaveBeenCalledOnce();
    expect(preview.mock.calls[0]![0].shots[0].layers.find((row: { id: string }) => row.id === actors[5]!.id)).toEqual(actors[5]);
    expect(host.textContent).toContain(actors[2]!.name + '：不参与');
    expect(editorProjectStore.getSnapshot()).toBe(before);
    await act(() => timelineUiStore.seek(frameTimeMs(9), project.shots[0]!.durationMs));
    expect(button('采纳群演试演')).toBeUndefined();
    expect(host.textContent).toContain('播放帧已变化');
    expect(editorProjectStore.getSnapshot()).toBe(before);
    await act(() => { hero.value = actionId; hero.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(() => timelineUiStore.seek(frameTimeMs(8), project.shots[0]!.durationMs));
    expect(button('采纳群演试演')).toBeUndefined();
    await act(() => button('试演群演错峰').click());
    const candidate = preview.mock.calls[1]![0];
    await act(() => button('采纳群演试演').click());
    expect(editorProjectStore.getSnapshot()!.project).toEqual(candidate);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents.filter(row => row.type === 'character-action')).toHaveLength(5);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const first = editorProjectStore.getSnapshot()!.project;
    const firstShot = first.shots[0]!;
    const controller = firstShot.layers.find(row => row.id === firstShot.layers.find(layer => layer.id === actors[0]!.id)!.parentLayerId)!;
    await act(async () => root.render(createElement(CrowdReactionControls, { project: first, shot: firstShot, onPreview: preview })));
    expect([...host.querySelectorAll('label')].filter(row => actors.some(actor => actor.name === row.textContent))
      .every(row => row.querySelector('input')?.checked === false)).toBe(true);
    const controllerSelect = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith('群演控制层'))!.querySelector('select')!;
    expect(controllerSelect.value).toBe(controller.id);
    const secondActors = ids.slice(6).map(id => firstShot.layers.find(row => row.id === id)!);
    for (const actor of secondActors) await act(() => [...host.querySelectorAll('label')].find(row => row.textContent === actor.name)!.querySelector('input')!.click());
    for (const actor of secondActors.filter((_, i) => i !== 3)) {
      const select = [...host.querySelectorAll('select')].find(row => row.getAttribute('aria-label') === actor.name + '的反应')!;
      await act(() => { select.value = actionId; select.dispatchEvent(new Event('change', { bubbles: true })); });
    }
    await act(() => button('试演群演错峰').click());
    expect(preview).toHaveBeenCalledTimes(3);
    expect(host.textContent).toContain(secondActors[3]!.name + '：不参与');
    await act(() => button('采纳群演试演').click());
    const twice = editorProjectStore.getSnapshot()!.project.shots[0]!;
    expect(twice.timelineEvents.filter(row => ids.slice(0, 6).includes(row.layerId))).toEqual(
      firstShot.timelineEvents.filter(row => ids.slice(0, 6).includes(row.layerId)));
    expect(twice.timelineEvents.filter(row => row.type === 'character-action')).toHaveLength(10);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
  } finally {
    await act(async () => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals();
  }
});
