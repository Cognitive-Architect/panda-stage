// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { GraphicPaletteButton } from '../../src/renderer/features/properties/GraphicPaletteDialog';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { buildSourceGraphicMultiFrameFixture } from '../helpers/nativeGraphicExposureFixtures';
import { buildSourceGraphicFixture, placeGraphicLayer, SOURCE_RECT_PATH } from '../helpers/nativeGraphicProject';
import { LayerService, resolveInstanceDrawings } from '../../src/domain';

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
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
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
    await act(async () => { find('元件配色').click(); });
    await act(async () => { find('隐藏 来源图层').click(); });
    expect(find('显示 来源图层')).toBeTruthy();
    expect(find('应用配色').disabled).toBe(false);
    await act(async () => { find('显示 来源图层').click(); });
    expect(find('应用配色').disabled).toBe(true);
    await act(async () => { find('取消配色').click(); });
    expect(editor.getSnapshot()).toBe(snapshot);
    await open();
    await act(async () => { find('取消配色').click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(35); });
    expect(document.activeElement).toBe(find('元件配色'));
    expect(document.querySelector('dialog[open]')).toBeNull();
    expect(editor.getSnapshot()).toBe(snapshot);
    await open();
    await act(async () => {
      const field = document.querySelector<HTMLInputElement>('[aria-label="配色名称"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '落雨后');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    await act(async () => { find('应用配色').click(); });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    const next = editor.getSnapshot()!.project.shots[0]!.layers.find(l => l.id === placed.layerId)!;
    const overrides = resolveInstanceDrawings(next.flaGraphicInstanceShapeOverrides)!;
    expect(Object.values(overrides['0']!)[0]!.regions[0]!.fill.color).toBe('#81182B');
    expect(next.flaGraphicPaletteSteps?.[0]?.recipeName).toBe('落雨后');
    const second = placeGraphicLayer(editor.getSnapshot()!.project, shotId, definition.id);
    editor.open('D:/test/second.pandastage', second.project);
    const reopened = editor.getSnapshot()!;
    const other = reopened.project.shots[0]!.layers.find(l => l.id === second.layerId)!;
    await act(async () => { root.render(createElement(GraphicPaletteButton, {
      snapshot: reopened, target: { animation: definition, layer: other, shotId, layerId: other.id }, disabled: false,
    })); });
    await act(async () => { find('元件配色').click(); });
    const recipes = document.querySelector<HTMLSelectElement>('[aria-label="套用配色"]')!;
    expect(recipes.options[1]?.textContent).toContain('落雨后');
    await act(async () => {
      recipes.value = recipes.options[1]!.value;
      recipes.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(find('应用配色').disabled).toBe(false);
    expect(editor.getSnapshot()).toBe(reopened);
    await act(async () => { find('应用配色').click(); });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots[0]!.layers.find(l => l.id === other.id)!.flaGraphicInstanceShapeOverrides).toBeUndefined();
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    editor.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('loads a complete saved chain, adjusts only its second step, and commits the independent look in one undo', async () => {
  const fixture = buildSourceGraphicFixture();
  const { project, shotId, definitionId } = fixture;
  const definition = project.animations.find(row => row.id === definitionId)!;
  if (!('kind' in definition) || definition.kind !== 'fla-graphic') throw Error('Expected graphic');
  const a = placeGraphicLayer(project, shotId, definition.id);
  const b = placeGraphicLayer(a.project, shotId, definition.id);
  const service = new LayerService(), read = async () => undefined;
  const target = { shotId, animationId: definition.id, layerId: a.layerId };
  const one = await service.planGraphicPalette(b.project, { ...target, recipeName: '第一步', colors: [{ from: '#CC5533', to: '#81182B' }] }, read);
  const two = await service.planGraphicPalette(one.project, { ...target, recipeName: '第二步', colors: [{ from: '#81182B', to: '#225588' }] }, read);
  editor.open('D:/recipe-chain', two.project);
  const snapshot = editor.getSnapshot()!;
  const original = snapshot.project.shots[0]!.layers.find(row => row.id === a.layerId)!;
  const layer = snapshot.project.shots[0]!.layers.find(row => row.id === b.layerId)!;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { readCanvasImage: vi.fn().mockResolvedValue({ ok: false }) } });
  vi.useFakeTimers();
  const select = (label: string) => document.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`)!;
  const button = (label: string) => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
  try {
    await act(async () => { root.render(createElement(GraphicPaletteButton, { snapshot,
      target: { animation: definition, layer, shotId, layerId: b.layerId }, disabled: false })); });
    await act(async () => button('元件配色').click());
    await act(async () => { select('套用整套加工').value = '0'; select('套用整套加工').dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(button('应用配色').disabled).toBe(false);
    await act(async () => { select('加工步骤').value = '1'; select('加工步骤').dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => {
      const input = document.querySelector<HTMLInputElement>('[aria-label="步骤新色 1"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '#113355');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(editor.getSnapshot()).toBe(snapshot);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    expect(button('应用配色').disabled).toBe(false);
    await act(async () => button('应用配色').click());
    const next = editor.getSnapshot()!.project.shots[0]!.layers.find(row => row.id === b.layerId)!;
    expect(next.flaGraphicPaletteSteps).toMatchObject([{ recipeName: '第一步', colors: [{ to: '#81182B' }] },
      { recipeName: '第二步', colors: [{ to: '#113355' }] }]);
    expect(editor.getSnapshot()!.project.shots[0]!.layers.find(row => row.id === a.layerId)).toEqual(original);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots[0]!.layers.find(row => row.id === b.layerId)).toEqual(layer);
  } finally {
    await act(async () => root.unmount()); host.remove(); editor.clear(); vi.useRealTimers(); vi.unstubAllGlobals();
  }
});


it('previews an editable saved extraction offset and adopts the target only in one undo', async () => {
  const { project, shotId, definitionId } = buildSourceGraphicFixture();
  const definition = project.animations.find(row => row.id === definitionId)!;
  if (!('kind' in definition) || definition.kind !== 'fla-graphic') throw Error('Expected graphic');
  const a = placeGraphicLayer(project, shotId, definitionId), b = placeGraphicLayer(a.project, shotId, definitionId);
  const extracted = new LayerService().extractFlaGraphicShapeRegion(b.project, {
    shotId, layerId: a.layerId, frameOrdinal: 0, nodePath: SOURCE_RECT_PATH, regionRef: 'reg-rect', mode: 'instance', displayName: '独立袖口',
  });
  editor.open('D:/recipe-extraction', extracted.project);
  const snapshot = editor.getSnapshot()!;
  const original = snapshot.project.shots[0]!.layers.find(row => row.id === a.layerId)!;
  const layer = snapshot.project.shots[0]!.layers.find(row => row.id === b.layerId)!;
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { readCanvasImage: vi.fn().mockResolvedValue({ ok: false }) } });
  vi.useFakeTimers();
  const find = (label: string) => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
  try {
    await act(async () => root.render(createElement(GraphicPaletteButton, { snapshot,
      target: { animation: definition, layer, shotId, layerId: b.layerId }, disabled: false })));
    await act(async () => find('元件配色').click());
    await act(async () => {
      const recipes = document.querySelector<HTMLSelectElement>('[aria-label="套用整套加工"]')!;
      recipes.value = '0'; recipes.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(400));
    await act(async () => {
      const field = document.querySelector<HTMLInputElement>('[aria-label="拆件横向位移"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '25');
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(find('应用配色').disabled).toBe(false);
    expect(editor.getSnapshot()).toBe(snapshot);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    await act(async () => find('应用配色').click());
    const next = editor.getSnapshot()!.project.shots[0]!.layers.find(row => row.id === b.layerId)!;
    expect(next.flaGraphicPaletteSteps?.[0]?.extraction?.offsetX).toBe(25);
    expect(next.flaGraphicInstanceTransformOverrides?.['0']?.[JSON.stringify(extracted.extractedNodePath)]).toMatchObject({ tx: 145 });
    expect(editor.getSnapshot()!.project.shots[0]!.layers.find(row => row.id === a.layerId)).toEqual(original);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots[0]!.layers.find(row => row.id === b.layerId)).toEqual(layer);
  } finally {
    await act(async () => root.unmount()); host.remove(); editor.clear(); vi.useRealTimers(); vi.unstubAllGlobals();
  }
});
