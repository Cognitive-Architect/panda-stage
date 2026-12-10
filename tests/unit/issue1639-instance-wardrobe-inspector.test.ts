// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LayerService } from '../../src/domain';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { IDS } from './domain/testProject';

afterEach(() => {
  selectionStore.clear();
  editorProjectStore.clear();
  vi.unstubAllGlobals();
});

describe('#1639 stage instance wardrobe', () => {
  it('opens the real picker in the focused instance, preserves B and the definition, and restores through History', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('pandaStage', { assets: {
      readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })),
      readCanvasImage: vi.fn(async () => ({ ok: true, status: 'missing' })),
    } });
    const fixture = buildBoneFixture();
    const other = new LayerService().createFromAdaptiveCharacter(
      fixture.project, fixture.shotId, fixture.characterId, { x: 900, y: 450 },
    );
    editorProjectStore.open('D:/s01-inspector', other.project);
    shotStore.select(fixture.shotId);
    timelineUiStore.resetForShot();
    timelineUiStore.setCharacterMotionAutoKey(false);
    selectionStore.select(fixture.layerId);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const button = (testId: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
    const layers = () => editorProjectStore.getSnapshot()!.project.shots.find(s => s.id === fixture.shotId)!.layers;
    const initial = editorProjectStore.getSnapshot()!.project;
    const partId = fixture.partIds[0]!;
    try {
      await act(async () => root.render(createElement<RightInspectorProps>(RightInspector, { embedded: true, layerListDocked: true, shellMode: 'landscape' })));
      expect(button('character-instance-edit-enter')).not.toBeNull();
      act(() => selectionStore.selectCharacterPart(partId));
      const unscopedPosition = host.querySelector<HTMLInputElement>('input[aria-label="位置 X"]')!;
      expect(unscopedPosition.disabled).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project).toBe(initial);
      act(() => button('character-instance-edit-enter').click());
      act(() => selectionStore.selectCharacterPart(partId));
      expect(button('character-instance-source-replace')).not.toBeNull();
      await act(async () => button('character-instance-source-replace').click());
      expect(button(`character-swap-candidate-image-${IDS.assetChar2}`)).not.toBeNull();
      act(() => button(`character-swap-candidate-image-${IDS.assetChar2}`).click());
      await act(async () => button('character-swap-confirm').click());
      expect(layers().find(l => l.id === fixture.layerId)?.characterPartOverrides?.[partId]?.visual?.source)
        .toMatchObject({ kind: 'image', assetId: IDS.assetChar2 });
      expect(layers().find(l => l.id === other.layer.id)?.characterPartOverrides).toBeUndefined();
      expect(editorProjectStore.getSnapshot()!.project.characters).toEqual(initial.characters);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

      const position = host.querySelector<HTMLInputElement>('input[aria-label="位置 X"]')!;
      act(() => {
        position.focus();
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setValue.call(position, '42');
        position.dispatchEvent(new InputEvent('input', { bubbles: true }));
        position.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
      expect(layers().find(l => l.id === fixture.layerId)?.characterPartOverrides?.[partId]?.adjustment?.offsetX).toBe(42);
      expect(editorProjectStore.getSnapshot()!.project.characters).toEqual(initial.characters);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);

      act(() => button('character-instance-source-restore').click());
      expect(layers().find(l => l.id === fixture.layerId)?.characterPartOverrides?.[partId]?.visual).toBeUndefined();
      expect(layers().find(l => l.id === fixture.layerId)?.characterPartOverrides?.[partId]?.adjustment?.offsetX).toBe(42);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);
      act(() => editorProjectStore.undo());
      expect(layers().find(l => l.id === fixture.layerId)?.characterPartOverrides?.[partId]?.visual?.source)
        .toMatchObject({ kind: 'image', assetId: IDS.assetChar2 });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
