// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { FlaSymbolBrowser } from '../../src/renderer/features/assets/FlaSymbolBrowser';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { ResourceLibraryNativeRequest } from '../../src/shared/resource-library-api';
import { buildProject } from './domain/testProject';

it('keeps the exact video and interval when adopting a preview, with a separate audition for audio', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const video = { relativePath: '夜市/风车.gif', sourceVersion: 'v1' };
  const sound = { relativePath: '街道/叫卖.wav', sourceVersion: 'v2' };
  const library = vi.fn(async (request: ResourceLibraryNativeRequest) => {
    if (request.kind === 'media-import') return { status: 'media-import', result: { ok: true, status: 'cancelled' } };
    if (request.kind !== 'fla-symbols') throw Error('Unexpected operation.');
    const op = request.operation;
    if (op.kind === 'media') return { status: 'fla-symbols', result: { kind: 'media', skipped: 0, next: null,
      items: [{ ...video, kind: 'video' }, { ...sound, kind: 'audio' }] } };
    if (op.kind === 'media-preview') return { status: 'fla-symbols', result: { kind: 'media-preview',
      ...(op.sourceVersion === 'v2' ? { audioBase64: 'AAAA', mimeType: 'audio/wav' }
        : { pngBase64: op.referenceRange ? 'BBBB' : 'AAAA', durationMs: op.referenceRange ? 500 : 2000, frameCount: 10 }) } };
    return { status: 'fla-symbols', result: { kind: 'page', items: [], next: null, scanned: 0, skipped: 0 } };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library } });
  editorProjectStore.open('D:/test.pandastage', buildProject());
  const snapshot = editorProjectStore.getSnapshot()!;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const button = (name: string) => Array.from(host.querySelectorAll('button')).find(item =>
    item.getAttribute('aria-label') === name || item.textContent?.trim() === name)!;
  const change = async (name: string, value: string) => act(async () => {
    const input = host.querySelector<HTMLInputElement>('input[aria-label="' + name + '"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  try {
    await act(async () => root.render(createElement(FlaSymbolBrowser, {
      libraryToken: 'token', snapshot, directory: '原画', lastSearch: { current: { phrase: '', deep: false } },
      onClose: vi.fn(), setBusy: vi.fn(),
    })));
    await act(async () => button('展开百宝阁').click());
    await act(async () => button('影音').click());
    await act(async () => button('风车.gif').click());
    expect(host.querySelector('img')?.getAttribute('src')).toContain('AAAA');
    await act(async () => button('选段').click());
    await change('开始秒数', '0.5');
    await change('结束秒数', '1');
    await act(async () => button('预览选段').click());
    expect(host.querySelector('img')?.getAttribute('src')).toContain('BBBB');
    expect(library.mock.calls.some(([r]) => r.kind === 'media-import')).toBe(false);
    await act(async () => button('导入选段').click());
    expect(library).toHaveBeenLastCalledWith({ kind: 'media-import', libraryToken: 'token', ...video, scope: {
      projectId: snapshot.project.id, projectRoot: snapshot.projectRoot, baseRevision: snapshot.revision,
      openInstanceId: editorProjectStore.getProjectInstanceId() }, referenceRange: { startMs: 500, endMs: 1000 } });
    await act(async () => button('叫卖.wav').click());
    expect(button('试听')).toBeTruthy();
    expect(host.querySelector('img')).toBeNull();
    await act(async () => root.render(createElement(FlaSymbolBrowser, {
      libraryToken: 'token', snapshot, directory: '原画', lastSearch: { current: { phrase: '', deep: false } },
      onClose: vi.fn(), setBusy: vi.fn(), docked: true,
    })));
    expect(host.querySelector<HTMLElement>('[aria-label="影音列表"]')?.hidden).toBe(true);
    expect(button('返回影音列表')).toBeTruthy();
    await act(async () => button('导入素材').click());
    expect(library).toHaveBeenLastCalledWith({ kind: 'media-import', libraryToken: 'token', ...sound, scope: expect.any(Object) });
    await act(async () => button('返回影音列表').click());
    expect(host.querySelector<HTMLElement>('[aria-label="影音列表"]')?.hidden).toBe(false);
    expect(button('叫卖.wav')).toBeTruthy();
  } finally { await act(async () => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});
