// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DirectorStyleControls } from '../../src/renderer/features/shots/DirectorStyleControls';
import { AutoScenePanel } from '../../src/renderer/features/shots/AutoScenePanel';
import { GenesisScriptContext, type GenesisScriptActions } from '../../src/renderer/features/shots/GenesisScriptContext';
import { planScriptPerformance } from '../../src/domain';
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

it('distinguishes returning to raw script from clearing A/B to saved defaults', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = { ...buildProject(), directorPreferences: { series: {
    rhythm: { pace: 0.8, reactionMs: 390 }, camera: { mode: 'style' as const, cameraZoom: 1.8, composition: 'offset' as const },
  } } };
  editorProjectStore.open('/raw-vs-default.pandastage', project);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const changes = vi.fn();
  function Harness() {
    const [direction, setDirection] = useState<ScriptDirection | undefined>();
    const [raw, setRaw] = useState(false);
    return createElement(DirectorStyleControls, { project, direction, raw, change: (value: ScriptDirection | undefined, rawScript?: true) => {
      changes(value, rawScript); setDirection(value); setRaw(rawScript === true);
    }, plan: null, disabled: false });
  }
  try {
    await act(async () => root.render(createElement(Harness)));
    const click = (label: string) => act(async () => {
      const button = [...host.querySelectorAll('button')].find(row => row.textContent === label)!;
      expect(button.disabled).toBe(false); button.click();
    });
    expect(host.textContent).toContain('默认继承已认可偏好');
    await click('看 B');
    expect(changes).toHaveBeenLastCalledWith(expect.objectContaining({ styleId: 'exaggerated' }), undefined);
    await click('还原原稿排练');
    expect(changes).toHaveBeenLastCalledWith(undefined, true);
    expect(host.textContent).toContain('原稿，不继承已保存偏好');
    await click('恢复默认继承');
    expect(changes).toHaveBeenLastCalledWith(undefined, undefined);
    expect(host.textContent).toContain('默认继承已认可偏好');
    expect(editorProjectStore.getSnapshot()!.project.directorPreferences).toEqual(project.directorPreferences);
  } finally { await act(async () => root.unmount()); editorProjectStore.clear(); host.remove(); vi.unstubAllGlobals(); }
});


it('replans the actual workbench draft when raw and inherited modes have the same absent styleId', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = { ...buildProject(), directorPreferences: { series: {
    rhythm: { pace: 0.8, reactionMs: 390 }, camera: { mode: 'style' as const, cameraZoom: 1.8, composition: 'offset' as const },
  } } };
  editorProjectStore.open('/raw-draft.pandastage', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const nativePlan = vi.fn<GenesisScriptActions['plan']>(async input => ({ ok: true, token: crypto.randomUUID(),
    plan: planScriptPerformance(input.project, input.script, { direction: input.direction,
      inheritDirectorPreferences: input.inheritDirectorPreferences }) }));
  const actions: GenesisScriptActions = { plan: nativePlan, commit: vi.fn(), preview: () => true };
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 180)); });
  const click = async (name: string) => {
    await act(async () => [...host.querySelectorAll('button')].find(row => row.textContent === name)!.click());
    await settle();
  };
  try {
    await act(async () => root.render(createElement(GenesisScriptContext.Provider, { value: actions },
      createElement(AutoScenePanel, { snapshot, onBack: () => undefined }))));
    const field = host.querySelector<HTMLTextAreaElement>('[data-testid="auto-scene-input"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field,
        '镜头：原稿与默认\n背景：背景\n出场：熊猫\n时长：4s\n对白：\n熊猫：你好。');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle();
    expect(nativePlan.mock.calls.at(-1)?.[0].inheritDirectorPreferences).toBeUndefined();
    const before = nativePlan.mock.calls.length;
    await click('还原原稿排练');
    expect(nativePlan.mock.calls.length).toBeGreaterThan(before);
    expect(nativePlan.mock.calls.at(-1)?.[0]).toMatchObject({ inheritDirectorPreferences: false, direction: undefined });
    const rawCalls = nativePlan.mock.calls.length;
    await click('恢复默认继承');
    expect(nativePlan.mock.calls.length).toBeGreaterThan(rawCalls);
    expect(nativePlan.mock.calls.at(-1)?.[0].inheritDirectorPreferences).toBeUndefined();
    expect(nativePlan.mock.calls.at(-1)?.[0].direction).toBeUndefined();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally { await act(async () => root.unmount()); editorProjectStore.clear(); host.remove(); vi.unstubAllGlobals(); }
});

it('manages the same saved family in the workbench without removing unrelated preferences or old shots', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const raw = buildProject();
  const project = { ...raw, directorPreferences: { personal: { camera: { mode: 'style' as const, cameraZoom: 1.65 },
    editing: { tailMs: 210 } } } };
  editorProjectStore.open('/managed-memory.pandastage', project);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const render = () => act(async () => root.render(createElement(DirectorStyleControls, {
    project: editorProjectStore.getSnapshot()!.project, direction: undefined, change: vi.fn(), plan: null, disabled: false,
  })));
  const button = (label: string) => [...host.querySelectorAll('button')].find(row => row.textContent === label)!;
  const click = async (label: string) => {
    await act(async () => { expect(button(label).disabled).toBe(false); button(label).click(); });
    await render();
  };
  const scope = async (value: string) => act(async () => {
    const select = [...host.querySelectorAll('label')].find(row => row.firstChild?.textContent === '认可范围')!.querySelector('select')!;
    select.value = value; select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  try {
    await render();
    await scope('personal');
    await click('缩小范围');
    expect(editorProjectStore.getSnapshot()!.project.directorPreferences?.personal).toEqual({ editing: { tailMs: 210 } });
    await scope('episode');
    await click('停止推荐');
    expect(host.textContent).toContain('已停止推荐，保留原认可');
    await click('取消此项认可');
    expect(host.textContent).toContain('已撤回认可，保留原记录');
    await click('生成此项备份');
    const beforeDelete = editorProjectStore.getSnapshot()!.project.directorPreferences;
    await click('删除此项记录');
    expect(editorProjectStore.getSnapshot()!.project.directorPreferences?.episode).toBeUndefined();
    await click('恢复此项备份');
    expect(editorProjectStore.getSnapshot()!.project.directorPreferences).toEqual(beforeDelete);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(raw.shots);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(5);
  } finally { await act(async () => root.unmount()); editorProjectStore.clear(); host.remove(); vi.unstubAllGlobals(); }
});
