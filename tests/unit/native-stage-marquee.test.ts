/* @vitest-environment happy-dom */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { buildEditorStageRenderModel } from '../../src/domain/selectors/stageRenderModel';
import { marqueeHits, useStageMarquee } from '../../src/renderer/features/canvas/useStageMarquee';
import { buildProject, IDS } from './domain/testProject';

it('selects the projected and rotated visible objects, not the unprojected pose or background', () => {
  const project = buildProject();
  const model = buildEditorStageRenderModel(project, project.shots[0]!);
  const view = { width: 1920, height: 1080, camera: { centerX: 500, centerY: 600, zoom: 1, rotationDeg: 90 } };
  const pick = (x: number, y: number) => marqueeHits(model.layers, view, { x, y, width: 4, height: 6 });
  expect(pick(960, 540)).toEqual([IDS.layerAsset, IDS.layerChar]);
  expect(pick(1600, 540)).toEqual([]);
  expect(pick(500, 600)).toEqual([IDS.layerAsset]);
});

it('owns a single pointer, commits the final scaled release once and discards interrupted drags', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const finish = vi.fn();
  function Harness({ context }: { context: string }) {
    const marquee = useStageMarquee(context, 1920, 1080);
    return createElement('div', {
      onPointerDownCapture: (event: React.PointerEvent<HTMLDivElement>) => marquee.begin(event, () => true, finish),
    }, createElement('div', { hidden: true, ref: marquee.outline }));
  }
  try {
    act(() => root.render(createElement(Harness, { context: 'one' })));
    const node = host.firstElementChild as HTMLDivElement;
    const border = node.firstElementChild as HTMLDivElement;
    node.getBoundingClientRect = () => new DOMRect(100, 50, 960, 540);
    node.setPointerCapture = vi.fn();
    node.hasPointerCapture = () => true;
    node.releasePointerCapture = vi.fn();
    const pointer = (type: string, x = 120, id = 4) => node.dispatchEvent(new PointerEvent(type, {
      bubbles: true, pointerId: id, pointerType: 'mouse', button: 0, clientX: x, clientY: x, shiftKey: true,
    }));
    pointer('pointerdown');
    pointer('pointermove', 160);
    expect(border.hidden).toBe(false);
    expect(border.style.width).toBe('80px');
    pointer('pointerup', 180, 7);
    expect(finish).not.toHaveBeenCalled();
    pointer('pointerup', 180);
    pointer('pointerup', 200);
    expect(finish).toHaveBeenCalledExactlyOnceWith({ x: 40, y: 140, width: 120, height: 120 }, 'add');
    for (const interrupt of [
      () => pointer('pointercancel'),
      () => pointer('lostpointercapture'),
      () => window.dispatchEvent(new Event('blur')),
      () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })),
      () => act(() => root.render(createElement(Harness, { context: 'two' }))),
    ]) {
      pointer('pointerdown');
      pointer('pointermove', 160);
      expect(border.hidden).toBe(false);
      interrupt();
      expect(border.hidden).toBe(true);
      pointer('pointerup', 180);
      expect(finish).toHaveBeenCalledOnce();
    }
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
