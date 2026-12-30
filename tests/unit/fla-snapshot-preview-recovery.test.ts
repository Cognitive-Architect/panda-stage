// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlaStaticSnapshotReview } from '../../src/renderer/fla-import/FlaStaticSnapshotReview';
import { describeFlaUnifiedCandidate, type FlaUnifiedImportItem } from '../../src/renderer/fla-import/fla-unified-import';
import { flaWorkbenchSnapshotIdentityKey, type FlaWorkbenchCandidate } from '../../src/renderer/fla-import/fla-workbench-candidates';
import type { FlaRenderableTargetCatalogEntry, FlaStaticSnapshotPreviewRequest } from '../../src/shared/fla-static-snapshot-api';

const client = vi.hoisted(() => ({ catalog: vi.fn(), preview: vi.fn(), cancel: vi.fn(), commit: vi.fn() }));
vi.mock('../../src/renderer/fla-import/fla-static-snapshot-render', () => ({ flaStaticSnapshotClient: client, listFlaRenderableTargets: client.catalog }));
// Set a smaller capacity, not a different cache. Five catalog entries cross
// the same eviction boundary twice without 100 serial React updates.
const cacheCapacity = vi.hoisted(() => 3);
vi.mock(import('../../src/renderer/fla-import/fla-static-snapshot-candidates'), async (importOriginal) => ({
  ...await importOriginal(),
  FLA_SNAPSHOT_THUMBNAIL_CACHE_CAPACITY: cacheCapacity,
}));

const target = { renderTargetId: `fla-render-target-${'a'.repeat(64)}`, kind: 'scene',
  userLabel: 'Scene', frameCount: 1, selectedFrameIndex: 0, compatibility: ['exact'] };
const noop = () => undefined;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
async function flush() {
  await act(async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
}
async function render(active = true) {
  await act(async () => root.render(createElement(FlaStaticSnapshotReview, {
    active, sessionId: '00000000-0000-4000-8000-000000001107', source: { basename: 'preview.fla', sha256: 'a'.repeat(64) },
    checkedCandidateKeys: new Set<string>(), importLocked: false, onToggleCandidate: noop,
    onCheckCandidates: noop, onClearCandidates: noop, onReconcileCandidates: noop,
    onRegisterImportRunner: noop, onImported: noop,
  })));
  await flush();
}
function ready(request: FlaStaticSnapshotPreviewRequest) {
  return { ok: true, requestId: request.requestId, targetRenderTargetId: target.renderTargetId,
    targetSelectedFrameIndex: 0, width: 12, height: 12, bytes: new Uint8Array([1, 2, 3]), sha256: 'b'.repeat(64) };
}
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.resetAllMocks();
  client.catalog.mockResolvedValue({ ok: true, entries: [{ target, previewSupported: true, isBlank: false }], summary: 'Ready' });
  client.cancel.mockResolvedValue({ accepted: true });
  client.preview.mockImplementation(async (request: FlaStaticSnapshotPreviewRequest) => ready(request));
  let nextUrl = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:preview-${++nextUrl}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(noop);
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 12, height: 12, close: noop })));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: noop } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => callback(new Blob(['png'])));
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe('Snapshot failure recovery (#1107)', () => {
  it('updates an already checked pose after a visibility change and keeps recovery when switching poses', async () => {
    const context = { sessionId: '00000000-0000-4000-8000-000000001107', source: { basename: 'preview.fla', sha256: 'a'.repeat(64) } };
    const entries: FlaRenderableTargetCatalogEntry[] = ['a', 'b'].map(letter => ({
      target: { ...target, kind: 'graphic-symbol', compatibility: ['unknown'], userLabel: letter, sourceLibraryItemName: letter,
        renderTargetId: `fla-render-target-${letter.repeat(64)}` }, isBlank: false, previewSupported: false, unchecked: true,
    }));
    const ids = entries.map(entry => flaWorkbenchSnapshotIdentityKey(context, entry));
    const items = ['甲/眼睛', '乙/眼睛'].map((name, i) => ({ id: String(i).repeat(24), name, occurrence: 1 }));
    let candidates: readonly FlaWorkbenchCandidate[] = [];
    const checked = new Map<string, FlaUnifiedImportItem>();
    const onCandidatesChange = (v: readonly FlaWorkbenchCandidate[]) => { candidates = v; };
    const onCheckCandidates = (values: readonly FlaUnifiedImportItem[]) => values.forEach(v => checked.set(v.key, v));
    client.catalog.mockResolvedValue({ ok: true, entries, summary: 'discovered' });
    let release: (() => void) | undefined;
    client.preview.mockImplementation(async (request: FlaStaticSnapshotPreviewRequest) => {
      if (!release && request.symbolVisibility?.hiddenId === items[1]!.id) {
        await new Promise<void>(resolve => { release = resolve; });
      }
      return request.symbolVisibility?.hiddenId === items[1]!.id
        ? { ok: false, error: { code: 'TARGET_UNSUPPORTED', message: '不可预览' } }
        : { ...ready(request), targetRenderTargetId: request.target.renderTargetId,
            sha256: (request.symbolVisibility?.hiddenId ? 'd' : 'b').repeat(64), symbolChoices: { items, truncated: false },
            ...(request.target.renderTargetId === entries[0]!.target.renderTargetId ? { maskWarning: 'Mask for first pose' } : {}) };
    });
    const show = async (index: number) => {
      await act(async () => root.render(createElement(FlaStaticSnapshotReview, {
        ...context, active: true, deferPreviewScan: true, presentation: 'unified-preview',
        viewportCandidateIdentities: ids, focusedCandidateIdentityKey: ids[index], checkedCandidateKeys: new Set(checked.keys()),
        importLocked: false, onToggleCandidate: noop, onCheckCandidates, onClearCandidates: noop,
        onReconcileCandidates: noop, onRegisterImportRunner: noop, onImported: noop, onCandidatesChange,
      })));
      await flush();
    };
    const hide = async (index: number) => {
      const picker = container.querySelector<HTMLSelectElement>('select[aria-label="隐藏元件"]')!;
      expect(picker.options[1]?.textContent).not.toBe(picker.options[2]?.textContent);
      await act(async () => { picker.value = items[index]!.id; picker.dispatchEvent(new Event('change', { bubbles: true })); });
      await flush();
    };
    await show(0);
    expect(container.querySelector('[data-testid="fla-snapshot-preview-region"]')?.textContent).toContain('Mask for first pose');
    const original = describeFlaUnifiedCandidate(candidates[0]!);
    expect(original.observedSha256).toBe('b'.repeat(64));
    onCheckCandidates([original]);
    await show(0);
    await hide(0);
    expect(checked.get(original.key)?.observedSha256).toBe('d'.repeat(64));
    await hide(1);
    expect(candidates[0]?.selectable).toBe(false);
    await show(1);
    expect(container.querySelector('[data-testid="fla-snapshot-preview-region"]')?.textContent).not.toContain('Mask for first pose');
    await act(async () => release!());
    await flush();
    expect(candidates[0]?.preview.status).toBe('unsupported');
    await show(0);
    const restore = [...container.querySelectorAll('button')].find(button => button.textContent === '恢复原图');
    expect(restore).toBeDefined();
    await act(async () => restore!.click());
    await flush();
    expect(checked.get(original.key)).toEqual(original);
  });

  it('previews one hidden occurrence, then restores the original from the same picker', async () => {
    const hiddenId = 'a'.repeat(24);
    client.preview.mockImplementation(async (request: FlaStaticSnapshotPreviewRequest) => ({
      ...ready(request),
      sha256: (request.symbolVisibility?.hiddenId ? 'd' : 'b').repeat(64),
      ...(request.symbolVisibility ? {
        symbolChoices: { items: [{ id: hiddenId, name: '人物/红脸', occurrence: 2 }], truncated: false },
      } : {}),
    }));
    await render();
    const picker = () => container.querySelector<HTMLSelectElement>('select[aria-label="隐藏元件"]');
    expect(picker()?.textContent).toContain('红脸');
    for (const id of [hiddenId, '']) {
      await act(async () => {
        const select = picker()!;
        select.value = id;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await flush();
      expect(picker()?.value).toBe(id);
      expect(client.preview.mock.calls.at(-1)?.[0].symbolVisibility.hiddenId ?? '').toBe(id);
      expect(container.querySelector('[data-testid="fla-snapshot-preview-image"]')).not.toBeNull();
    }
  });

  it('discloses partial mask and bone output beside the focused native snapshot without disabling import', async () => {
    client.preview.mockImplementation(async (request: FlaStaticSnapshotPreviewRequest) => ({
      ...ready(request), maskWarning: 'Moving windows: MissingWindow', ikPoseWarning: 'Bad armature: 第 1–8 帧',
      projectionWarning: 'Scale9: skewed transform',
    }));
    await render();
    expect(container.querySelector('[data-testid="fla-snapshot-preview-image"]')).not.toBeNull();
    const preview = container.querySelector('[data-testid="fla-snapshot-preview-region"]');
    expect(preview?.textContent).toContain('部分遮罩内容未显示');
    expect(preview?.textContent).toContain('MissingWindow');
    expect(preview?.textContent).toContain('跳过了无法读取的骨架动作');
    expect(preview?.textContent).toContain('Bad armature');
    expect(preview?.textContent).toContain('Scale9: skewed transform');
    expect(container.querySelector('[data-testid="fla-snapshot-preview-status"]')?.textContent).toBe('可导入');
    expect(client.commit).not.toHaveBeenCalled();
  });

  it('shows one centered recovery group with collapsed diagnostics and retries this candidate', async () => {
    client.preview.mockResolvedValueOnce({ ok: false, error: { code: 'RENDERER_CRASH', message: 'ERR_FAILED raster worker' } });
    await render();
    const body = container.querySelector('.fla-preview-failure-body');
    expect(body?.querySelector('svg')).not.toBeNull();
    expect(body?.querySelector('strong')?.textContent).toBe('预览加载失败');
    const retry = body?.querySelector<HTMLButtonElement>('button');
    expect(retry?.textContent).toBe('请重试');
    expect(retry?.getAttribute('aria-label')).toBe('请重试');
    expect(body?.querySelectorAll('button')).toHaveLength(1);
    const details = container.querySelector<HTMLDetailsElement>('[data-testid="fla-snapshot-error-details"]');
    expect(details?.open).toBe(false); expect(details?.textContent).toContain('ERR_FAILED raster worker');
    const visible = container.cloneNode(true) as HTMLElement;
    visible.querySelectorAll('details').forEach((element) => element.remove());
    expect(visible.textContent).not.toContain('ERR_FAILED');
    await act(async () => retry!.click()); await flush();
    expect(container.querySelector('[data-testid="fla-snapshot-preview-failure"]')).toBeNull();
    expect(container.querySelector('[data-testid="fla-snapshot-preview-image"]')).not.toBeNull();
    expect(client.catalog).toHaveBeenCalledOnce();
    expect(client.preview).toHaveBeenCalledTimes(2);
  });

  it('restores focused and non-focused thumbnails after eviction without rerendering the focused PNG', async () => {
    const context = { sessionId: '00000000-0000-4000-8000-000000001107', source: { basename: 'preview.fla', sha256: 'a'.repeat(64) } };
    const entries: FlaRenderableTargetCatalogEntry[] = Array.from({ length: cacheCapacity + 2 }, (_, index) => ({
      target: { ...target, kind: 'graphic-symbol', compatibility: ['unknown'],
        userLabel: `Symbol ${index}`, sourceLibraryItemName: `Symbol ${index}`, renderTargetId: `fla-render-target-${index.toString().padStart(64, '0')}` },
      isBlank: false, previewSupported: false, unchecked: true,
    }));
    const identities = entries.map(entry => flaWorkbenchSnapshotIdentityKey(context, entry));
    const focus = identities[0]!;
    const firstBrowserIdentity = identities[1]!;
    let candidates: readonly FlaWorkbenchCandidate[] = [];
    const onCandidatesChange = (value: readonly FlaWorkbenchCandidate[]) => { candidates = value; };
    client.catalog.mockResolvedValue({ ok: true, entries, summary: 'discovered' });
    client.preview.mockImplementation(async (request: FlaStaticSnapshotPreviewRequest) =>
      ({ ...ready(request), targetRenderTargetId: request.target.renderTargetId, sha256: request.target.renderTargetId.slice(-64) }));
    const show = (start: number, end: number) => act(async () => {
      root.render(createElement(FlaStaticSnapshotReview, {
        ...context, active: true, deferPreviewScan: true, presentation: 'unified-preview',
        viewportCandidateIdentities: identities.slice(start, end),
        focusedCandidateIdentityKey: focus, checkedCandidateKeys: new Set<string>(),
        importLocked: false, onToggleCandidate: noop, onCheckCandidates: noop, onClearCandidates: noop,
        onReconcileCandidates: noop, onRegisterImportRunner: noop, onImported: noop, onCandidatesChange,
      }));
    });
    const current = (identity = firstBrowserIdentity) => candidates.find(candidate => candidate.identityKey === identity)?.preview;
    const fullImage = () => container.querySelector('[data-testid="fla-snapshot-preview-image"]')?.getAttribute('src');
    const count = (index: number) => client.preview.mock.calls.filter(([request]) =>
      request.target.renderTargetId === entries[index]!.target.renderTargetId).length;
    await show(0, 2);
    const focusedOriginal = current(focus)?.previewUrl;
    const firstUrl = current()?.previewUrl;
    const verifiedFocus = entries[0]!.target.renderTargetId.slice(-64);
    const verifiedOther = entries[1]!.target.renderTargetId.slice(-64);
    const fullOriginal = fullImage();
    expect(focusedOriginal).toBeTruthy();
    expect(firstUrl).toBeTruthy();
    expect(fullOriginal).toBeTruthy();

    // The instant IPC/bitmap/canvas mocks settle within act; the next block
    // replaces both original thumbnails via the real viewport worker.
    await show(2, identities.length);
    expect(client.preview).toHaveBeenCalledTimes(cacheCapacity + 2);
    expect(candidates.filter(candidate => candidate.preview.previewUrl)).toHaveLength(cacheCapacity);
    for (const [identity, url, sha256] of [[focus, focusedOriginal, verifiedFocus], [firstBrowserIdentity, firstUrl, verifiedOther]] as const) {
      expect(current(identity)).toMatchObject({ status: 'verified', sha256 });
      expect(current(identity)?.previewUrl).toBeUndefined();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
    }
    expect(fullImage()).toBe(fullOriginal);
    await show(0, 2);
    const restoredFocus = current(focus)?.previewUrl;
    const restoredUrl = current()?.previewUrl;
    expect(restoredFocus).toBeTruthy();
    expect(restoredUrl).toBeTruthy();
    expect(restoredFocus).not.toEqual(focusedOriginal);
    expect(restoredUrl).not.toEqual(firstUrl);
    expect(current(focus)).toMatchObject({ status: 'verified', sha256: verifiedFocus });
    expect(current()).toMatchObject({ status: 'verified', sha256: verifiedOther });
    expect(client.preview).toHaveBeenCalledTimes(cacheCapacity + 3);
    expect(fullImage()).toBe(fullOriginal);
    expect(count(0)).toBe(1);
    expect(count(1)).toBe(2);
    await act(async () => root.render(null));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(restoredUrl);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(restoredFocus);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(fullOriginal);
    expect(vi.mocked(URL.revokeObjectURL).mock.calls.map(([url]) => url).sort())
      .toEqual(vi.mocked(URL.createObjectURL).mock.results.map(({ value }) => value).sort());
  });

  it('pauses raster work while the Graphic route is active, then completes the still-needed Snapshot', async () => {
    await render(false);
    expect(client.preview).not.toHaveBeenCalled();
    await render(true);
    expect(client.preview).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-testid="fla-snapshot-preview-image"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="fla-snapshot-preview-failure"]')).toBeNull();
    expect(client.catalog).toHaveBeenCalledOnce();
  });
});
