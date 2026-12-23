// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DirectorStyleControls } from '../../src/renderer/features/shots/DirectorStyleControls';
import type { ScriptDirection } from '../../src/domain/models/directorStyle';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject } from './domain/testProject';

it('sets one camera preference with creator controls, temporarily ignores and restores it without changing persistent data', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject();
  editorProjectStore.open('/episode.pandastage', project);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  let preview: ScriptDirection | undefined;
  function Harness() {
    const [direction, set] = useState<ScriptDirection>();
    return createElement(DirectorStyleControls, { project: editorProjectStore.getSnapshot()!.project, direction,
      change: value => { preview = value; set(value); }, plan: null, disabled: false });
  }
  try {
    await act(async () => root.render(createElement(Harness)));
    const click = (label: string) => act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === label)!.click());
    expect(host.textContent).toContain('保留原机位，不生成运镜');
    await click('明确认可并保存此项');
    expect(editorProjectStore.getSnapshot()!.project.directorPreferences).toEqual({ episode: { camera: { mode: 'keep-native' } } });
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(project.shots);
    const stored = editorProjectStore.getSnapshot()!;
    await click('临时忽略此镜此项');
    expect(preview?.preferences).toMatchObject({ baseStyle: 'inherit', ignore: [{ block: 1, families: ['camera'] }] });
    await click('恢复此镜继承');
    expect(preview?.preferences?.ignore).toEqual([]);
    expect(editorProjectStore.getSnapshot()).toBe(stored);
  } finally {
    await act(async () => root.unmount());
    editorProjectStore.clear(); host.remove(); vi.unstubAllGlobals();
  }
});

it('reopens the exact saved camera fields, no-op saves, and never writes stale preference drafts across revisions or instances', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const base = buildProject();
  const project = { ...base, directorPreferences: { episode: { camera: {
    mode: 'style' as const, cameraZoom: 1.82, composition: 'reaction' as const,
  } } } };
  editorProjectStore.open('/episode.pandastage', project);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const render = () => act(async () => root.render(createElement(DirectorStyleControls, {
    project: editorProjectStore.getSnapshot()!.project, direction: undefined, change: vi.fn(), plan: null, disabled: false,
  })));
  const click = (label: string) => act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === label)!.click());
  const input = (label: string) => {
    const node = [...host.querySelectorAll('label')].find(row =>
      row.firstChild?.textContent === label)?.querySelector<HTMLInputElement>('input');
    if (!node) throw new Error(`Missing input: ${label}`);
    return node;
  };
  const select = (label: string) => {
    const node = [...host.querySelectorAll('label')].find(row =>
      row.firstChild?.textContent === label)?.querySelector<HTMLSelectElement>('select');
    if (!node) throw new Error(`Missing select: ${label}`);
    return node;
  };
  const changeZoom = (zoom: string) => act(async () => {
    const node = input('景别倍率');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, zoom);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
  try {
    await render();
    expect(select('运镜').value).toBe('style');
    expect(input('景别倍率').value).toBe('1.82');
    expect(select('构图').value).toBe('reaction');
    const initial = editorProjectStore.getSnapshot()!;
    await click('明确认可并保存此项');
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    await changeZoom('2.1');
    expect(input('景别倍率').value).toBe('2.1');
    editorProjectStore.editProject(current => ({ ...current, directorPreferences: { ...current.directorPreferences,
      episode: { camera: { mode: 'style', cameraZoom: 1.3, composition: 'wide' } },
    } }), 'Agent 外部变更');
    const updated = editorProjectStore.getSnapshot()!;
    await click('明确认可并保存此项');
    expect(editorProjectStore.getSnapshot()).toBe(updated);
    expect(host.textContent).toContain('当前工程或偏好已变化');
    await render();
    expect(input('景别倍率').value).toBe('1.3');
    expect(select('构图').value).toBe('wide');
    await changeZoom('1.9');
    // An unrelated change does not invalidate the exact preference draft
    // once the component has received the new authoritative snapshot.
    editorProjectStore.editProject(current => ({ ...current, name: '外部更新工程名' }), '其他编辑');
    await render();
    expect(input('景别倍率').value).toBe('1.9');
    await click('明确认可并保存此项');
    expect(editorProjectStore.getSnapshot()!.project.directorPreferences?.episode?.camera).toMatchObject({ cameraZoom: 1.9, composition: 'wide' });

    // Opening another copy with the same project ID is still a new instance.
    const other = { ...project, directorPreferences: { episode: { camera: {
      mode: 'style' as const, cameraZoom: 1.55, composition: 'offset' as const,
    } } } };
    editorProjectStore.open('/another-copy.pandastage', other);
    const switched = editorProjectStore.getSnapshot()!;
    await click('明确认可并保存此项');
    expect(editorProjectStore.getSnapshot()).toBe(switched);
    await render();
    expect(input('景别倍率').value).toBe('1.55');
    expect(select('构图').value).toBe('offset');
    await click('明确认可并保存此项');
    expect(editorProjectStore.getSnapshot()).toBe(switched);
  } finally {
    await act(async () => root.unmount());
    editorProjectStore.clear(); host.remove(); vi.unstubAllGlobals();
  }
});
