// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { PlaceEditableSvg } from '../../src/renderer/features/assets/ArsenalSvg';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

const file = { relativePath: '市集/纸鸢.svg', sourceVersion: 'v1' };
const artwork = (extra = '') => '<svg width="90" height="70"><g id="翼"><rect width="24" height="14"/></g>' + extra + '</svg>';

async function renderSvg(read: () => string) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const invoke = vi.fn(async () => ({ kind: 'editable-svg' as const, sourceVersion: 'v1:sha256:chosen', svg: read() }));
  const click = async () => act(async () => {
    host.querySelector('button')!.click();
    await vi.dynamicImportSettled();
  });
  const finish = async () => {
    await act(async () => root.unmount());
    host.remove();
    store.clear();
    vi.unstubAllGlobals();
  };
  store.open('D:/test.pandastage', buildProject());
  shotStore.select(IDS.shot);
  await act(async () => root.render(createElement(PlaceEditableSvg, { file, invoke, locked: false, onBusy: vi.fn() })));
  return { host, invoke, click, finish };
}

it('does not silently drop content and rechecks the exact file before accepting only compatible paths', async () => {
  const ui = await renderSvg(() => artwork('<text>标题</text>'));
  const original = store.getSnapshot()!;
  try {
    expect(ui.invoke).not.toHaveBeenCalled();
    await ui.click();
    expect(ui.host.textContent).toContain('仅放入 1 个图形');
    expect(ui.host.textContent).toContain('不含文字');
    const sample = ui.host.querySelector('[aria-label="可编辑部分"]');
    expect(sample?.querySelectorAll('path')).toHaveLength(1);
    expect(sample?.querySelector('text')).toBeNull();
    expect(store.getSnapshot()!.revision).toBe(original.revision);
    await ui.click();
    expect(ui.invoke).toHaveBeenLastCalledWith({ ...file, kind: 'editable-svg', sourceVersion: 'v1:sha256:chosen' });
    expect(ui.host.textContent).toContain('已入镜');
    expect(ui.host.querySelector('[aria-label="可编辑部分"]')).toBeNull();
    expect(store.getSnapshot()!.project.shots[0]!.layers.at(-1)).toMatchObject({ name: '纸鸢', source: { kind: 'animation' } });
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()!.project).toEqual(original.project);
  } finally { await ui.finish(); }
});

it.each([
  { kind: 'fully editable', svg: artwork() },
  { kind: 'partially editable', svg: artwork('<text>标题</text>') },
])('leaves a newly opened project alone when a $kind SVG finishes reading after switching projects', async ({ svg }) => {
  const replacement = buildProject();
  const ui = await renderSvg(() => {
    store.open('D:/replacement.pandastage', replacement);
    return svg;
  });
  try {
    await ui.click();
    expect(ui.host.querySelector('[aria-label="可编辑部分"]')).toBeNull();
    expect(ui.host.querySelector('[role="alert"]')).toBeTruthy();
    expect(store.getSnapshot()!.project).toEqual(replacement);
  } finally { await ui.finish(); }
});

it('keeps the existing artwork when no paths are editable', async () => {
  const ui = await renderSvg(() => '<svg width="90" height="70"><text>标题</text></svg>');
  const original = store.getSnapshot()!;
  try {
    await ui.click();
    expect(ui.host.querySelector('[role="alert"]')?.textContent).toContain('整图');
    expect(store.getSnapshot()!.revision).toBe(original.revision);
  } finally { await ui.finish(); }
});
