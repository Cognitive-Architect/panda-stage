// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ArsenalMedia, MotionPreview } from '../../src/renderer/features/assets/ArsenalMedia';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { FlaLibraryResultSchema, type FlaLibraryOperation } from '../../src/shared/fla-library-api';
import { buildProject, IDS } from './domain/testProject';

it('plays original frame holds in the media picker and saves the original animation, never its preview images', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const library = vi.fn(async () => ({ status: 'media-import', result: { ok: true, status: 'cancelled' } }));
  vi.stubGlobal('pandaStage', { projectResourceImport: { library } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const item = { relativePath: '夜市/光点.webp', sourceVersion: 'v1', kind: 'video' as const };
  const button = (label: string) => Array.from(host.querySelectorAll('button')).find(b =>
    b.getAttribute('aria-label') === label || b.textContent?.trim() === label);
  const pinned = item.sourceVersion + ':sha256:' + 'a'.repeat(64);
  const invoke = vi.fn(async (op: FlaLibraryOperation) => op.kind === 'media-preview'
    ? FlaLibraryResultSchema.parse({ kind: 'media-preview', animatedImage: 'webp', pngBase64: 'AQ==', videoSourceVersion: pinned,
      playCount: 2, frameCount: 2, durationMs: 350, ...(op.motion ? { motionDurationMs: 350, motionFrames: [
        { durationMs: 100, pngBase64: 'AQ==' }, { durationMs: 250, webpBase64: 'Ag==' },
      ] } : {}) })
    : FlaLibraryResultSchema.parse({ kind: 'media', items: [item], next: null, skipped: 0 }));
  store.open('D:/test.pandastage', buildProject());
  shotStore.select(IDS.shot);
  vi.useFakeTimers();
  try {
    await act(async () => root.render(createElement(ArsenalMedia, {
      query: { search: '' }, libraryToken: 'token', invoke, chosen: item, locked: false, setChosen: vi.fn(),
      onSource: vi.fn(), onBusy: vi.fn(),
    })));
    const img = () => host.querySelector('img')?.getAttribute('src');
    expect(img()).toContain('AQ==');
    expect(button('导入素材')).toBeUndefined();
    expect(button('取声入轨')).toBeUndefined();
    await act(async () => button('试播')!.click());
    await act(async () => vi.advanceTimersByTimeAsync(120));
    expect(img()).toContain('Ag==');
    await act(async () => vi.advanceTimersByTimeAsync(245));
    expect(img()).toContain('AQ==');
    await act(async () => vi.advanceTimersByTimeAsync(340));
    expect(img()).toBe('data:image/webp;base64,Ag==');
    expect(button('重播')).toBeTruthy();
    await act(async () => button('存为动画')!.click());
    expect(library).toHaveBeenLastCalledWith({ kind: 'media-import', libraryToken: 'token', relativePath: item.relativePath,
      sourceVersion: pinned, scope: expect.any(Object), videoFrames: { placement: undefined } });
    await act(async () => button('逐帧入镜')!.click());
    expect(library).toHaveBeenLastCalledWith({ kind: 'media-import', libraryToken: 'token', relativePath: item.relativePath,
      sourceVersion: pinned, scope: expect.any(Object), videoFrames: { placement: { shotId: IDS.shot, startTimeMs: 0 } } });
    const positionMs = { current: 0 };
    await act(async () => root.render(createElement(MotionPreview, {
      item, invoke, locked: false, positionMs, preview: { kind: 'media-preview', pngBase64: 'AQ==', frameCount: 2, durationMs: 350 },
    })));
    await act(async () => button('试播')!.click());
    await act(async () => vi.advanceTimersByTimeAsync(120));
    await act(async () => button('暂停')!.click());
    expect(positionMs.current).toBe(100);
    await act(async () => vi.advanceTimersByTimeAsync(320));
    expect(positionMs.current).toBe(100);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    store.clear();
  }
});
