// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterPartGraphicEntry } from '../../src/renderer/features/characters/CharacterPartGraphicEntry';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';
import { IDS } from './domain/testProject';

it('opens one real Part instance, transforms a child in one undo, and exits to the original Part selection', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fixture = characterPartAnimationFixture();
  editorProjectStore.open('D:/native-graphic-inspector', fixture.project);
  shotStore.select(IDS.shot);
  timelineUiStore.resetForShot();
  selectionStore.select(fixture.layerId);
  selectionStore.enterCharacterInstanceEdit(fixture.layerId);
  selectionStore.selectCharacterPart(fixture.graphicPartId);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(CharacterPartGraphicEntry)));
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="enter-character-part-graphic"]')!.click());
    const tree = host.querySelector('[data-testid="nested-graphic-structure"]')!;
    expect(tree).not.toBeNull();
    expect(tree.querySelector('[aria-label*="共享"]')).toBeNull();
    expect(selectionStore.getStructuredEditScope()?.partOccurrence?.partId).toBe(fixture.graphicPartId);
    for (const node of ['group', 'Arm']) {
      const row = [...tree.querySelectorAll<HTMLElement>('[role="treeitem"]')].find(element => element.getAttribute('aria-label') === node);
      const chevron = row?.querySelector<HTMLButtonElement>('button');
      if (row?.getAttribute('aria-expanded') === 'false') act(() => chevron?.click());
    }
    const bitmapRow = [...tree.querySelectorAll<HTMLElement>('[role="treeitem"]')].find(element => element.textContent?.includes('Leaf'))!;
    expect(bitmapRow).toBeDefined();
    act(() => bitmapRow.click());
    const form = host.querySelector<HTMLFormElement>('[data-testid="fla-child-transform"]')!;
    expect(form).not.toBeNull();
    act(() => {
      form.querySelector<HTMLInputElement>('input[name="x"]')!.value = '85';
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    const current = editorProjectStore.getSnapshot()!.project;
    const layer = current.shots[0]!.layers.find(layer => layer.id === fixture.layerId)!;
    const visual = layer.characterPartOverrides?.[fixture.graphicPartId]?.visual?.source;
    expect(visual).toMatchObject({ instanceTransformOverrides: { '0': { '["group-0","arm-0","leaf-0"]': { tx: 85 } } } });
    expect(current.animations).toEqual(fixture.project.animations);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    act(() => tree.querySelector<HTMLButtonElement>('[aria-label="返回角色部件"]')!.click());
    expect(selectionStore.getStructuredEditScope()).toBeNull();
    expect(selectionStore.getSelectedCharacterPartId()).toBe(fixture.graphicPartId);
    expect(selectionStore.getCharacterInstanceEditScope()?.layerId).toBe(fixture.layerId);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    selectionStore.clear();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
