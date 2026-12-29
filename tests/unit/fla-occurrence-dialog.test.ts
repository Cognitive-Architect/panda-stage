// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { FlaOccurrenceDialog, type GraphicChoices } from '../../src/renderer/features/assets/FlaOccurrenceDialog';

it('lets the same scene frame be picked by its scaled picture or by an exact occurrence, never by name', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const pick = vi.fn();
  const motion = vi.fn();
  const list: GraphicChoices['list'] = {
    kind: 'occurrences', frameIndex: 6,
    items: ['左', '右'].map((layer, i) => ({
      name: '冰球', layer, address: `scene:1/layer-${i}-frame-6/0`, unitId: 'unit-' + i,
      firstFrame: i ? 21 : 4, x: i ? 1470 : 430, y: 542,
    })).reverse(),
  };
  const show = (pngBase64: string) => act(async () => {
    root.render(createElement(FlaOccurrenceDialog, { list, pngBase64, pick, motion, close: vi.fn() }));
  });
  try {
    await show('AAAA');
    const stage = host.querySelector<HTMLImageElement>('.fla-pick-stage');
    expect(stage).toBeTruthy();
    expect(host.textContent).toContain('第 7 帧');
    expect(host.textContent).toContain('元件第 22 帧起');
    expect(host.querySelector('[aria-label^="出场 1"]')?.getAttribute('title')).toBe('scene:1/layer-0-frame-6/0');
    expect(pick).not.toHaveBeenCalled();
    Object.defineProperties(stage!, { naturalWidth: { value: 1920 }, naturalHeight: { value: 1080 } });
    stage!.getBoundingClientRect = () => new DOMRect(40, 50, 960, 540);
    stage!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 775, clientY: 321 }));
    expect(pick).toHaveBeenCalledExactlyOnceWith({ x: 1470, y: 542 });
    const right = list.items.find(row => row.layer === '右')!;
    await act(async () => root.render(createElement(FlaOccurrenceDialog, {
      list: { ...list, items: [right] }, pngBase64: 'AAAA', pick, motion, close: vi.fn(),
    })));
    host.querySelector<HTMLButtonElement>('[aria-label="选取此出场的动作段"]')!.click();
    expect(motion).toHaveBeenCalledExactlyOnceWith(right.unitId);
    expect(pick).toHaveBeenCalledTimes(1);
    await show('');
    expect(host.querySelector('.fla-pick-stage')).toBeNull();
    host.querySelector<HTMLButtonElement>('[aria-label^="出场 1"]')!.click();
    expect(pick).toHaveBeenLastCalledWith('unit-1');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
