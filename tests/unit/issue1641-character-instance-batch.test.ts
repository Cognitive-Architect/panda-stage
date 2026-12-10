// @vitest-environment happy-dom
import { act, createElement, useContext } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { CharacterMotionService, LayerService } from '../../src/domain';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import {
  CanvasPropertyPreviewContext, CanvasPropertyPreviewProvider, type CanvasPropertyPreview,
} from '../../src/renderer/features/properties/CanvasPropertyPreview';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';

afterEach(() => {
  selectionStore.clear();
  editorProjectStore.clear();
  timelineUiStore.setCharacterMotionAutoKey(false);
  vi.unstubAllGlobals();
});

it('shows a true mixed Part selection and previews and commits relative changes only on A', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) } });
  const fixture = buildBoneFixture();
  const B = new LayerService().createFromAdaptiveCharacter(
    fixture.project, fixture.shotId, fixture.characterId, { x: 900, y: 450 },
  );
  const ids = fixture.partIds.slice(0, 2);
  const raw = [100.1234567, 220.7654321];
  const base = ids.reduce((p, partId, idx) => new CharacterMotionService().apply(p, {
    shotId: fixture.shotId, layerId: fixture.layerId, partId, timeMs: 0, autoKey: false, editScope: 'instance',
  }, { 'transform.offsetX': raw[idx]! }), B.project);
  editorProjectStore.open('D:/s03-batch', base);
  shotStore.select(fixture.shotId);
  timelineUiStore.resetForShot();
  timelineUiStore.setCharacterMotionAutoKey(false);
  selectionStore.select(fixture.layerId);
  selectionStore.enterCharacterInstanceEdit(fixture.layerId);
  selectionStore.selectCharacterInstanceItem('part', ids[0]!);
  selectionStore.selectCharacterInstanceItem('part', ids[1]!, { toggle: true });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let preview: CanvasPropertyPreview | null = null;
  function PreviewProbe() { preview = useContext(CanvasPropertyPreviewContext); return null; }
  const capture = () => preview ?? (() => { throw new Error('Expected a Stage preview'); })();
  const before = editorProjectStore.getSnapshot()!;
  const values = (project: typeof base) => ids.map(id => project.shots.find(s => s.id === fixture.shotId)!
    .layers.find(l => l.id === fixture.layerId)!.characterPartOverrides?.[id]?.adjustment?.offsetX);
  try {
    await act(async () => root.render(createElement(CanvasPropertyPreviewProvider, { children: [
      createElement<RightInspectorProps>(RightInspector, { key: 'inspector', embedded: true, layerListDocked: true, shellMode: 'landscape' }),
      createElement(PreviewProbe, { key: 'preview' }),
    ] })));
    const input = host.querySelector<HTMLInputElement>('[data-testid="character-instance-property-transform.offsetX"]')!;
    expect(input.value).toBe('');
    expect(input.placeholder).toBe('—');
    const button = input.parentElement!.querySelector<HTMLButtonElement>('button')!;
    let pointerCaptured = false;
    Object.assign(button, {
      setPointerCapture: () => { pointerCaptured = true; },
      hasPointerCapture: () => pointerCaptured,
      releasePointerCapture: () => { pointerCaptured = false; },
      getClientRects: () => [new DOMRect(0, 0, 28, 28)],
    });
    const drag = (type: string, x: number) => button.dispatchEvent(new PointerEvent(type, {
      bubbles: true, pointerType: 'mouse', isPrimary: true, button: 0, pointerId: 19, clientX: x,
    }));
    act(() => drag('pointerdown', 10));
    act(() => drag('pointermove', 110));
    expect(values(capture().project)).toEqual(raw.map(x => x + 50));
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    act(() => drag('pointerup', 110));
    const edited = editorProjectStore.getSnapshot()!.project;
    expect(preview).toBeNull();
    expect(values(edited)).toEqual(raw.map(x => x + 50));
    expect(edited.characters).toEqual(before.project.characters);
    expect(edited.shots.flatMap(s => s.layers).find(l => l.id === B.layer.id)?.characterPartOverrides).toBeUndefined();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    act(() => editorProjectStore.undo());
    expect(values(editorProjectStore.getSnapshot()!.project)).toEqual(raw);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
