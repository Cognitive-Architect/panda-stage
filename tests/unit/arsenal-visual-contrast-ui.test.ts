// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ArsenalPreview } from '../../src/renderer/features/assets/ArsenalPreview';
import { FlaPictureGrid, initialView } from '../../src/renderer/features/assets/FlaPictureGrid';
import type { LibraryVisualContrast } from '../../src/shared/fla-library-api';

it('pins a manually chosen retain crop, then submits a separate change crop without automatic identity assignment', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host), onContrast = vi.fn(), onFind = vi.fn();
  const choose = (name: string) => [...host.querySelectorAll('button')].find(row => row.textContent?.trim() === name)!;
  try {
    await act(async () => root.render(createElement(ArsenalPreview, { label: '参考图', png: 'AAAA', cropping: true,
      onClose: vi.fn(), onContrast, onFind })));
    const viewport = host.querySelector<HTMLDivElement>('.arsenal-viewport')!;
    const image = host.querySelector('img')!;
    Object.defineProperties(image, { naturalWidth: { value: 100 }, naturalHeight: { value: 100 } });
    Object.defineProperties(viewport, { clientWidth: { value: 100 }, clientHeight: { value: 100 } });
    viewport.setPointerCapture = vi.fn();
    image.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 100, height: 100, bottom: 100, right: 100, toJSON() {} });
    await act(async () => image.dispatchEvent(new Event('load', { bubbles: true })));
    const drag = async (y: number) => {
      await act(async () => {
        viewport.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: 0, clientY: y }));
        viewport.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1, clientX: 100, clientY: y + 50 }));
      });
    };
    await drag(0);
    expect(choose('保留此选区').disabled).toBe(false);
    await act(async () => choose('保留此选区').click());
    expect(host.textContent).toContain('已记保留区');
    const aspect = host.querySelector<HTMLSelectElement>('select[aria-label="找图关注点"]')!;
    await act(async () => { aspect.value = 'color'; aspect.dispatchEvent(new Event('change', { bubbles: true })); });
    await drag(50);
    await act(async () => choose('变化此选区并查找').click());
    const face = { x: 0, y: 0, width: 1, height: 0.5 }, outfit = { x: 0, y: 0.5, width: 1, height: 0.5 };
    expect(onContrast).toHaveBeenCalledExactlyOnceWith([
      { aspect: 'appearance', region: face, candidateRegion: face },
      { aspect: 'color', region: outfit, candidateRegion: outfit, avoid: true },
    ]);
    expect(onFind).not.toHaveBeenCalled();
    const terms = onContrast.mock.calls[0]![0] as LibraryVisualContrast[];
    const page = { kind: 'pictures' as const, method: 'color-layout' as const, scanned: 1, skipped: 0, next: null,
      items: [{ relativePath: 'different.png', sourceVersion: 'pinned', related: [], comparisons: terms.map((term, i) => ({
        ...term, kind: 'reference' as const, similarity: i ? 0 : 1, avoid: !!term.avoid,
        weight: 1, basis: i ? 'palette' as const : 'whole-appearance' as const,
      })) }] };
    await act(async () => root.render(createElement(FlaPictureGrid, { page, view: initialView, invoke: vi.fn(),
      select: vi.fn(), more: vi.fn(), locked: false, busy: false, show: true })));
    expect(host.textContent).toContain('保留 · 外观相似 · 1.00');
    expect(host.textContent).toContain('变化 · 配色 · 0.00');
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
