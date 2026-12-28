// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { FlaSymbolBrowser } from '../../src/renderer/features/assets/FlaSymbolBrowser';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { ResourceLibraryNativeRequest } from '../../src/shared/resource-library-api';
import { buildProject } from './domain/testProject';
import { LIBRARY_FRAME_SIDE } from '../../src/shared/fla-library-api';

vi.mock('../../src/renderer/features/assets/arsenalReference', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/renderer/features/assets/arsenalReference')>(),
  stageReference: () => 'AAAA',
  framePixels: () => new Uint8Array(LIBRARY_FRAME_SIDE ** 2 * 4).fill(17),
}));

it('restores early pinned positive/negative refs and temporary choices after more than eight searches without loading old covers', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const images = ['face.png', 'coat.png', 'new-coat.png', 'stale.png'].map((relativePath, i) =>
    ({ relativePath, sourceVersion: 'v' + i, related: [] }));
  const library = vi.fn(async (request: ResourceLibraryNativeRequest) => {
    if (request.kind !== 'fla-symbols') throw Error('Unexpected operation.');
    const op = request.operation;
    if (op.kind === 'visual') return { status: 'fla-symbols', result: { kind: 'pictures',
      method: op.references ? 'color-layout' : 'browse', items: images, scanned: 4, skipped: 0, next: null } };
    if (op.kind === 'thumbnail') return { status: 'fla-symbols', result: { kind: 'thumbnail', pngBase64: 'AAAA' } };
    if (op.kind === 'history-check') return { status: 'fla-symbols', result: { kind: 'history-check', sources: op.sources.map(row =>
      ({ ...row, status: row.relativePath === 'stale.png' ? 'restricted' : 'current' })) } };
    return { status: 'fla-symbols', result: null };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library } });
  editorProjectStore.open('D:/history.pandastage', buildProject());
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll('button')].find(row =>
    row.getAttribute('aria-label') === label || row.textContent?.trim() === label)!;
  const crop = async (name: string, aspect: string, y: number, avoid = false) => {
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
    const add = [...preview.querySelectorAll('button')].find(row => row.textContent?.trim() ===
      (avoid ? '加入或替换此关注点反例' : '加入或替换此关注点参考'))!;
    await act(async () => add.click());
  };
  const groupQueries = () => library.mock.calls.flatMap(([req]) => req.kind === 'fla-symbols' && req.operation.kind === 'visual' && req.operation.references ?
    [req.operation] : []);
  try {
    await act(async () => root.render(createElement(FlaSymbolBrowser, { libraryToken: 'token', directory: '原画',
      snapshot: editorProjectStore.getSnapshot()!, lastSearch: { current: { phrase: '', deep: false } }, onClose: vi.fn(), setBusy: vi.fn() })));
    await act(async () => button('浏览图片').click());
    await crop('face.png', 'appearance', 0);
    await crop('coat.png', 'outfit', 25, true);
    await act(async () => button('按参考组查找').click());
    expect(groupQueries()[0]?.references).toMatchObject([
      { relativePath: 'face.png', sourceVersion: 'v0', aspect: 'appearance' },
      { relativePath: 'coat.png', sourceVersion: 'v1', aspect: 'outfit', avoid: true },
    ]);
    await act(async () => button('face.png').click());
    await act(async () => button('临时保留').click());
    await act(async () => button('stale.png').click());
    await act(async () => button('临时排除').click());
    await crop('new-coat.png', 'outfit', 50, true);
    await act(async () => button('按参考组查找').click());
    await crop('coat.png', 'appearance', 75);
    await act(async () => button('按参考组查找').click());
    expect(groupQueries()).toHaveLength(3);
    // Preserve an early and a middle round even after more than eight searches.
    for (let i = 0; i < 9; i++) await act(async () => button('按参考组查找').click());
    const older = host.querySelector<HTMLSelectElement>('select[aria-label="较早的查找轮次"]')!;
    expect([...older.options].map(row => row.value)).toContain('1');
    await act(async () => { older.value = '1'; older.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(host.querySelector('[aria-label="已恢复查询与候选"]')?.textContent).toContain('第 1 轮');
    library.mockClear();
    await act(async () => { older.value = '2'; older.dispatchEvent(new Event('change', { bubbles: true })); });
    const restored = host.querySelector('[aria-label="已恢复查询与候选"]')!;
    expect(restored.textContent).toContain('正例 · 按外观 · face.png');
    expect(restored.textContent).toContain('反例 · 按服装 · coat.png');
    expect(restored.textContent).toContain('face.png · 当前可读 ·临时保留');
    expect(restored.textContent).toContain('stale.png · 预览权限已撤回 ·临时排除');
    expect(library.mock.calls.some(([req]) => req.kind === 'fla-symbols' && req.operation.kind === 'thumbnail')).toBe(false);
    expect(restored.querySelector('[title="stale.png"]')?.querySelector('button')?.disabled).toBe(true);
    // Branch by choosing a new negative reference; old positive stays bound.
    const focus = restored.querySelector<HTMLSelectElement>('select[aria-label="历史候选关注点"]')!;
    await act(async () => { focus.value = 'outfit'; focus.dispatchEvent(new Event('change', { bubbles: true })); });
    const replacement = restored.querySelector('[title="new-coat.png"]')!;
    await act(async () => [...replacement.querySelectorAll('button')].find(row => row.textContent === '设为反例')!.click());
    await act(async () => button('按参考组查找').click());
    expect(groupQueries().at(-1)).toMatchObject({ historyGuard: true, references: [
      { relativePath: 'face.png', sourceVersion: 'v0', aspect: 'appearance', region: { x: 0, y: 0, width: 1, height: 0.25 } },
      { relativePath: 'new-coat.png', sourceVersion: 'v2', aspect: 'outfit', avoid: true },
    ] });
    await crop('face.png', 'identity', 0);
    await crop('coat.png', 'mood', 25, true);
    expect(host.querySelector('[aria-label="多图参考组"]')?.textContent).toContain('身份线索（推测）');
    expect(host.querySelector('[aria-label="多图参考组"]')?.textContent).toContain('气质线索（推测）');
    await act(async () => button('按参考组查找').click());
    expect(groupQueries().at(-1)).toMatchObject({ references: expect.arrayContaining([
      expect.objectContaining({ relativePath: 'face.png', aspect: 'identity', region: { x: 0, y: 0, width: 1, height: .25 } }),
      expect.objectContaining({ relativePath: 'coat.png', aspect: 'mood', avoid: true }),
    ]) });
    expect(library.mock.calls.some(([req]) => req.kind === 'fla-symbols' && req.operation.kind === 'shelf')).toBe(false);
  } finally { await act(async () => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});


it('restores a temporary crop using the exact reduced pixels and refuses replay after project changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const images = [{ relativePath: 'face.png', sourceVersion: 'v0', related: [] }];
  const library = vi.fn(async (request: ResourceLibraryNativeRequest) => {
    if (request.kind !== 'fla-symbols') throw Error('Unexpected operation.');
    const op = request.operation;
    if (op.kind === 'visual') return { status: 'fla-symbols', result: { kind: 'pictures', method: 'color-layout', items: images, scanned: 1, skipped: 0, next: op.pixels ? 1 : null } };
    if (op.kind === 'thumbnail') return { status: 'fla-symbols', result: { kind: 'thumbnail', pngBase64: 'AAAA' } };
    if (op.kind === 'history-check') return { status: 'fla-symbols', result: { kind: 'history-check', sources: op.sources.map(row => ({ ...row, status: 'current' })) } };
    return { status: 'fla-symbols', result: null };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library } });
  editorProjectStore.open('D:/history.pandastage', buildProject());
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll('button')].find(row =>
    row.getAttribute('aria-label') === label || row.textContent?.trim() === label)!;
  const props = () => ({ libraryToken: 'token', directory: '原画', snapshot: editorProjectStore.getSnapshot()!,
    lastSearch: { current: { phrase: '', deep: false } }, onClose: vi.fn(), setBusy: vi.fn() });
  const takeSample = async () => {
    await act(async () => button('从画布找图').click());
    const image = host.querySelector('.arsenal-preview img') as HTMLImageElement;
    const viewport = host.querySelector('.arsenal-preview .arsenal-viewport') as HTMLElement;
    Object.defineProperties(image, { naturalWidth: { value: 100 }, naturalHeight: { value: 100 } });
    Object.defineProperties(viewport, { clientWidth: { value: 100 }, clientHeight: { value: 100 } });
    await act(async () => image.dispatchEvent(new Event('load', { bubbles: true })));
  };
  try {
    await act(async () => root.render(createElement(FlaSymbolBrowser, props())));
    await act(async () => button('浏览图片').click());
    await takeSample();
    await act(async () => button('搜全图').click());
    const pixelQueries = () => library.mock.calls.flatMap(([req]) => req.kind === 'fla-symbols' && req.operation.kind === 'visual' && req.operation.pixels ? [req.operation] : []);
    expect(pixelQueries()).toHaveLength(1);
    await act(async () => button('回到第 2 轮').click());
    expect(host.querySelector('[aria-label="已恢复查询与候选"]')?.textContent).toContain('本次会话取样可用');
    await act(async () => button('按原条件重新查找').click());
    expect(pixelQueries()[1]).toMatchObject({ historyGuard: true, pixels: pixelQueries()[0]!.pixels });
    editorProjectStore.open('D:/other.pandastage', buildProject());
    await act(async () => root.render(createElement(FlaSymbolBrowser, props())));
    await act(async () => button('继续查找').click());
    expect(pixelQueries()).toHaveLength(2);
    await act(async () => button('回到第 2 轮').click());
    expect(host.querySelector('[aria-label="已恢复查询与候选"]')?.textContent).toContain('取样已失效');
    expect(button('按原条件重新查找').disabled).toBe(true);
    expect(pixelQueries()).toHaveLength(2);
    await takeSample();
    editorProjectStore.open('D:/replacement.pandastage', buildProject());
    await act(async () => root.render(createElement(FlaSymbolBrowser, props())));
    await act(async () => button('搜全图').click());
    expect(pixelQueries()).toHaveLength(2);
    expect(host.textContent).toContain('临时取样已失效');
  } finally { await act(async () => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});
