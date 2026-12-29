// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { shotAudition } from '../../src/domain/scene/shotAudition';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { ShotMixControl } from '../../src/renderer/features/shots/ShotMixControl';
import { buildProject, IDS } from './domain/testProject';

vi.mock('../../src/renderer/features/shots/GenesisTrialPlayback', () => ({ GenesisTrialPlayback: () => null }));

it.each([false, true])('requires another look before adopting a mix after a live edit (undone: %s)', async undo => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject(), a = project.shots[0]!, b = structuredClone(a);
  b.layers[2]!.x += 35;
  const activeId = crypto.randomUUID(), choice = { kind: 'take' as const, id: crypto.randomUUID() };
  project.shotTakes = [{ shotId: a.id, activeId, takes: [
    { id: activeId, name: '甲', overrides: [] },
    { id: choice.id, name: '乙', overrides: shotTakeOverrides(a, b) },
  ] }];
  editor.open('C:/trial.pandastage', project);
  const node = document.createElement('div');
  document.body.append(node);
  const close = vi.fn();
  const root = createRoot(node);
  function Live() {
    const current = useSyncExternalStore(editor.subscribe, editor.getEditingSnapshot)!;
    return createElement(ShotMixControl, {
      pair: shotAudition(current.project, a.id, choice)!, root: current.projectRoot, choice, close,
    });
  }
  const button = (name: string) => [...node.querySelectorAll('button')].find(b => b.textContent === name);
  const set = (name: string, value: string) => act(async () => {
    const el = node.querySelector<HTMLInputElement | HTMLSelectElement>('[aria-label="' + name + '"]')!;
    const select = el instanceof HTMLSelectElement;
    Object.getOwnPropertyDescriptor(select ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(select ? 'change' : 'input', { bubbles: true }));
  });
  try {
    await act(async () => root.render(createElement(Live)));
    await set('画面对象', IDS.layerChar);
    await act(async () => button('只借位置')!.click());
    await set('混搭名称', '局部');
    expect(button('采用局部')?.disabled).toBe(false);
    await act(async () => {
      const moved = structuredClone(editor.getSnapshot()!.project);
      moved.shots[0]!.layers[2]!.x += 5;
      editor.updateProject(moved, '手改');
      if (undo) editor.undo();
    });
    const current = editor.getSnapshot()!;
    await act(async () => button('采用局部')?.click());
    expect(editor.getSnapshot()).toBe(current);
    expect(close).not.toHaveBeenCalled();
    expect(button('另存候选')?.disabled ?? true).toBe(true);
    await act(async () => button('重新对照')!.click());
    expect(editor.getSnapshot()).toBe(current);
    await act(async () => button('采用局部')!.click());
    expect(close).toHaveBeenCalledOnce();
    expect(editor.getSnapshot()!.revision).toBe(current.revision + 1);
    expect(editor.getSnapshot()!.project.shots[0]!.layers[2]!.x).toBe(b.layers[2]!.x);
  } finally {
    await act(async () => root.unmount());
    editor.clear();
    node.remove();
    vi.unstubAllGlobals();
  }
});
