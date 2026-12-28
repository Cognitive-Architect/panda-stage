// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { FlaSymbolBrowser } from '../../src/renderer/features/assets/FlaSymbolBrowser';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { ResourceLibraryNativeRequest } from '../../src/shared/resource-library-api';
import { buildProject } from './domain/testProject';

it.each(['model', 'provider'] as const)('keeps earlier pictures when a continuation changes the %s', async changed => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const oldVersion = 'a'.repeat(64), newVersion = 'b'.repeat(64);
  const old = { relativePath: 'first.png', sourceVersion: 'v1', score: 0.5, related: [] };
  const more = { relativePath: 'next.png', sourceVersion: 'v2', score: 0.8, related: [] };
  const library = vi.fn(async (request: ResourceLibraryNativeRequest) => {
    if (request.kind !== 'fla-symbols') throw Error('Unexpected operation.');
    const op = request.operation;
    if (op.kind === 'visual') return { status: 'fla-symbols', result: {
      kind: 'pictures', method: 'chinese-clip-vit-b-16', scanned: 1, skipped: 0,
      modelVersion: op.fileOffset && changed === 'model' ? newVersion : oldVersion,
      execution: { requestedDevice: 'gpu-preferred', configuredProvider: op.fileOffset && changed === 'provider' ? 'cpu' : 'dml', physicalDeviceVerified: false, gpuFallback: false },
      elapsedMs: 112, reusedFiles: 1,
      next: op.fileOffset ? null : 1, items: [op.fileOffset ? more : old],
    } };
    return { status: 'fla-symbols', result: { kind: 'page', items: [], next: null, scanned: 0, skipped: 0 } };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library } });
  editorProjectStore.open('D:/test.pandastage', buildProject());
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const button = (name: string) => Array.from(host.querySelectorAll('button')).find(item =>
    item.getAttribute('aria-label') === name || item.textContent?.trim() === name);
  try {
    await act(async () => root.render(createElement(FlaSymbolBrowser, {
      libraryToken: 'token', snapshot: editorProjectStore.getSnapshot()!, directory: '原画',
      lastSearch: { current: { phrase: '', deep: false } }, onClose: vi.fn(), setBusy: vi.fn(),
    })));
    await act(async () => button('展开百宝阁')!.click());
    await act(async () => button('浏览图片')!.click());
    expect(button('first.png')).toBeTruthy();
    expect(host.querySelector('[aria-label="图片结果"] .arsenal-method')?.getAttribute('title')).toContain(oldVersion);
    expect(host.querySelector('[aria-label="图片结果"] .arsenal-method')?.textContent).toContain('实际显卡未核对');
    expect(host.querySelector('[aria-label="图片结果"] .arsenal-method')?.textContent).toContain('本批 112 ms');
    await act(async () => button('继续查找')!.click());
    expect(button('first.png')).toBeTruthy();
    expect(button('next.png')).toBeUndefined();
    expect(host.querySelector('[aria-label="图片结果"] .arsenal-method')?.getAttribute('title')).toContain(oldVersion);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('模型版本已变化');
    expect(button('继续查找')).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it('shows actual fallback method and failure reason even for a nonappearance focus', async () => {
  const { FlaPictureGrid, initialView } = await import('../../src/renderer/features/assets/FlaPictureGrid');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(FlaPictureGrid, {
      page: { kind: 'pictures', method: 'color-layout', aspect: 'outfit', limitations: ['IMAGE_MODEL_FAILED'],
        items: [], scanned: 0, skipped: 0, next: null },
      view: initialView, invoke: async () => null, select: vi.fn(), more: vi.fn(),
      locked: false, busy: false, show: true,
    })));
    const method = host.querySelector('.arsenal-method')?.textContent;
    expect(method).toContain('按服装');
    expect(method).toContain('按色彩和构图');
    expect(method).toContain('图像模型推理失败，已回退');
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});
