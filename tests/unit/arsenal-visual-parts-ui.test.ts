// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { FlaSymbolBrowser } from '../../src/renderer/features/assets/FlaSymbolBrowser';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { ResourceLibraryNativeRequest } from '../../src/shared/resource-library-api';
import { buildProject } from './domain/testProject';

it('keeps selected references by independent aspect, replaces only clothing and displays a non-composed suggestion', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const images = ['face.png', 'coat.png', 'pose.png', 'new-coat.png'].map((relativePath, i) =>
    ({ relativePath, sourceVersion: 'v' + i, related: [] }));
  let blockSearch = false, release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const library = vi.fn(async (request: ResourceLibraryNativeRequest) => {
    if (request.kind !== 'fla-symbols') throw Error('Unexpected operation.');
    const op = request.operation;
    if (op.kind === 'visual' && op.references && blockSearch) await waiting;
    if (op.kind === 'visual') return { status: 'fla-symbols', result: { kind: 'pictures',
      method: op.references ? 'color-layout' : 'browse', items: images, scanned: 4, skipped: 0, next: null,
      ...(op.references ? { partSuggestions: op.references.map((row, i) => ({
        referenceIndex: i, reference: { root: '/sources', ...row },
        candidate: { root: '/sources', relativePath: 'outside.png', sourceVersion: 'vp', related: [],
          comparison: { kind: 'reference', referenceIndex: i, aspect: row.aspect, basis: 'whole-appearance',
            weight: 1, avoid: false, similarity: 0.6, region: row.region, candidateRegion: row.region } },
      })) } : {}) } };
    if (op.kind === 'thumbnail') return { status: 'fla-symbols', result: { kind: 'thumbnail', pngBase64: 'AAAA' } };
    return { status: 'fla-symbols', result: null };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library } });
  editorProjectStore.open('D:/parts.pandastage', buildProject());
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll('button')].find(row =>
    row.getAttribute('aria-label') === label || row.textContent?.trim() === label)!;
  const crop = async (name: string, aspect: string, y: number) => {
    await act(async () => button(name).click());
    await act(async () => button('圈选图片').click());
    const preview = document.querySelector('.arsenal-preview')!;
    const viewport = preview.querySelector<HTMLDivElement>('.arsenal-viewport')!, image = preview.querySelector('img')!;
    Object.defineProperties(image, { naturalWidth: { value: 100 }, naturalHeight: { value: 100 } });
    Object.defineProperties(viewport, { clientWidth: { value: 100 }, clientHeight: { value: 100 } });
    viewport.setPointerCapture = vi.fn();
    image.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 100, height: 100, bottom: 100, right: 100, toJSON() {} });
    await act(async () => image.dispatchEvent(new Event('load', { bubbles: true })));
    const focus = preview.querySelector<HTMLSelectElement>('select[aria-label="找图关注点"]')!;
    await act(async () => { focus.value = aspect; focus.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => {
      viewport.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: 0, clientY: y }));
      viewport.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1, clientX: 100, clientY: y + 25 }));
    });
    const add = [...preview.querySelectorAll('button')].find(row => row.textContent?.trim() === '加入或替换此关注点参考')!;
    expect(add.disabled).toBe(false);
    await act(async () => add.click());
  };
  try {
    await act(async () => root.render(createElement(FlaSymbolBrowser, { libraryToken: 'token', directory: '图集',
      snapshot: editorProjectStore.getSnapshot()!, lastSearch: { current: { phrase: '', deep: false } }, onClose: vi.fn(), setBusy: vi.fn() })));
    await act(async () => button('浏览图片').click());
    await crop('face.png', 'appearance', 0);
    await crop('coat.png', 'outfit', 25);
    await crop('pose.png', 'pose', 50);
    await act(async () => button('按参考组查找').click());
    const firstRefs = library.mock.calls.flatMap(([req]) => req.kind === 'fla-symbols' && req.operation.kind === 'visual' && req.operation.references ?
      [req.operation.references] : []).at(-1)!;
    expect(firstRefs.map(row => [row.aspect, row.relativePath, row.region?.y])).toEqual([
      ['appearance', 'face.png', 0], ['outfit', 'coat.png', 0.25], ['pose', 'pose.png', 0.5],
    ]);
    expect(host.textContent).toContain('尚未组合成品');
    const removeCoat = button('移除参考 · 按服装 · coat.png');
    expect(removeCoat?.querySelector('svg')).toBeTruthy();
    expect(removeCoat?.textContent).not.toContain('×');
    // A group query captured the previous references. While it is in flight
    // the edit controls cannot replace/clear any reference or relaunch a group.
    blockSearch = true;
    await act(async () => button('按参考组查找').click());
    expect(button('清空参考组').disabled).toBe(true);
    expect(button('按参考组查找').disabled).toBe(true);
    await act(async () => button('清空参考组').click());
    expect(host.textContent).toContain('face.png');
    blockSearch = false;
    await act(async () => release());
    await crop('new-coat.png', 'outfit', 75);
    expect(host.textContent).not.toContain('尚未组合成品');
    await act(async () => button('按参考组查找').click());
    const secondRefs = library.mock.calls.flatMap(([req]) => req.kind === 'fla-symbols' && req.operation.kind === 'visual' && req.operation.references ?
      [req.operation.references] : []).at(-1)!;
    expect(secondRefs).toEqual([firstRefs[0], { relativePath: 'new-coat.png', sourceVersion: 'v3',
      aspect: 'outfit', region: { x: 0, y: 0.75, width: 1, height: 0.25 } }, firstRefs[2]]);
    const suggestion = [...host.querySelectorAll('button')].find(row => row.textContent?.includes('outside.png ·'));
    expect(suggestion).toBeTruthy();
    await act(async () => suggestion!.click());
    expect(library).toHaveBeenCalledWith({ kind: 'fla-symbols', libraryToken: 'token',
      operation: { kind: 'thumbnail', relativePath: 'outside.png', sourceVersion: 'vp', large: true } });
    expect(library.mock.calls.some(([req]) => req.kind === 'fla-symbols' && req.operation.kind === 'inspect')).toBe(false);
  } finally { release(); await act(async () => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});
