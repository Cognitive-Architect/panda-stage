// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { useAssetBrowserSelection } from '../../src/renderer/features/assets/useAssetBrowserSelection';

it('keeps the grid selection stable across unrelated edits and clears it on a project switch', () => {
  const root = createRoot(document.createElement('div'));
  const items = ['face', 'body'];
  let selection!: ReturnType<typeof useAssetBrowserSelection<string>>;
  function Browser({ project }: { project: string }) {
    selection = useAssetBrowserSelection(project, items);
    return null;
  }
  const show = (project: string) => act(() => root.render(createElement(Browser, { project })));
  try {
    show('first');
    const empty = selection.selectedIds;
    show('first');
    expect(selection.selectedIds).toBe(empty);
    act(() => selection.select('body'));
    const selected = selection.selectedIds;
    expect([...selected]).toEqual(['body']);
    show('first');
    expect(selection.selectedIds).toBe(selected);
    show('second');
    expect(selection.selectedIds.size).toBe(0);
  } finally { act(() => root.unmount()); }
});
