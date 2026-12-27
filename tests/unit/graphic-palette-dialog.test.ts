// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { GraphicPaletteButton } from '../../src/renderer/features/properties/GraphicPaletteDialog';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { buildSourceGraphicMultiFrameFixture } from '../helpers/nativeGraphicExposureFixtures';
import { placeGraphicLayer } from '../helpers/nativeGraphicProject';
import { resolveInstanceDrawings } from '../../src/domain';

vi.mock('../../src/renderer/features/properties/FlaGraphicInspectorPreview', () => ({
  FlaGraphicInspectorPreview: () => null,
}));

it('compares a local draft, cancels without a trace and applies a chosen color only to the selected instance', async () => {
  const { project, definition } = buildSourceGraphicMultiFrameFixture();
  const shotId = project.shots[0]!.id;
  const placed = placeGraphicLayer(project, shotId, definition.id);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  editor.open('D:/test/color.pandastage', placed.project);
  const snapshot = editor.getSnapshot()!;
  const layer = snapshot.project.shots[0]!.layers.find(l => l.id === placed.layerId)!;
  const readCanvasImage = vi.fn().mockResolvedValue({ ok: false });
  vi.stubGlobal('pandaStage', { assets: { readCanvasImage } });
  const find = (label: string) => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
  const open = async () => {
    await act(async () => { find('元件配色').click(); });
    expect(document.querySelector('dialog[open]')).toBeTruthy();
    await act(async () => { find('原色 #CC5533').click(); });
    await act(async () => {
      const input = document.querySelector<HTMLInputElement>('[aria-label="新色色值"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '#81182B');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(find('应用配色').disabled).toBe(false);
    expect(editor.getSnapshot()).toBe(snapshot);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
  };
  vi.useFakeTimers();
  try {
    await act(async () => { root.render(createElement(GraphicPaletteButton, {
      snapshot, target: { animation: definition, layer, shotId, layerId: placed.layerId }, disabled: false,
    })); });
    expect(readCanvasImage).not.toHaveBeenCalled();
    await open();
    await act(async () => { find('取消配色').click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(35); });
    expect(document.activeElement).toBe(find('元件配色'));
    expect(document.querySelector('dialog[open]')).toBeNull();
    expect(editor.getSnapshot()).toBe(snapshot);
    await open();
    await act(async () => { find('应用配色').click(); });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    const next = editor.getSnapshot()!.project.shots[0]!.layers.find(l => l.id === placed.layerId)!;
    const overrides = resolveInstanceDrawings(next.flaGraphicInstanceShapeOverrides)!;
    expect(Object.values(overrides['0']!)[0]!.regions[0]!.fill.color).toBe('#81182B');
    expect(editor.undo()).toBe(true);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    editor.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
