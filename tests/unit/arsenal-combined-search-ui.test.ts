// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { FlaSymbolBrowser } from '../../src/renderer/features/assets/FlaSymbolBrowser';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { ResourceLibraryNativeRequest } from '../../src/shared/resource-library-api';
import { buildProject } from './domain/testProject';

it('shows exact duplicate originals before the independent visual alternatives and never auto-inspects a near result', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const exact = [
    { relativePath: '机甲/甲.fla', sourceVersion: 'v1', libraryItemName: '甲/背面', code: 'AAAAAAAA' },
    { relativePath: '机甲/乙.fla', sourceVersion: 'v2', libraryItemName: '乙/背面', code: 'BBBBBBBB' },
  ];
  const alternative = { relativePath: '机甲/相似.png', sourceVersion: 'v3', score: 0.7, related: ['机甲/丙.fla'] };
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const library = vi.fn(async (request: ResourceLibraryNativeRequest) => {
    if (request.kind !== 'fla-symbols') throw Error('Unexpected operation.');
    const op = request.operation;
    if (op.kind === 'search') return { status: 'fla-symbols', result: { kind: 'page',
      items: op.exactName ? exact : [], next: null, scanned: 2, skipped: 0,
      ...(op.exactName && { coverage: { unit: 'source-window', discovered: 3, parsed: 2, partial: 0, parseFailed: 1, unavailable: 0,
        visualObserved: 1, recognized: 1, actorTrialRecorded: 0, evidenceUnknown: 0, outsideWindow: 'unknown',
        evidenceBasis: 'retained-version-records', currentActorVerification: 'not-measured' } }) } };
    if (op.kind === 'visual') {
      await waiting;
      return { status: 'fla-symbols', result: { kind: 'pictures', items: [alternative], method: 'color-layout',
        limitations: ['TEXT_MODEL_UNAVAILABLE'], scanned: 1, skipped: 0, next: null,
        visualProgress: { unit: 'picture-window', discovered: 2, compared: 1, semanticCompared: 0, notCompared: 1, verificationUnknown: 0, outsideWindow: 'none' } } };
    }
    return { status: 'fla-symbols', result: null };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library } });
  editorProjectStore.open('D:/combined.pandastage', buildProject());
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll('button')].find(row =>
    row.getAttribute('aria-label') === label || row.textContent?.trim() === label);
  const enter = (label: string, value: string) => {
    const input = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  try {
    await act(async () => root.render(createElement(FlaSymbolBrowser, {
      libraryToken: 'token', directory: '原画', snapshot: editorProjectStore.getSnapshot()!,
      lastSearch: { current: { phrase: '', deep: false } }, onClose: vi.fn(), setBusy: vi.fn(),
    })));
    await act(async () => button('原名＋外观')!.click());
    await act(async () => { enter('搜索元件', '背面'); enter('外观描述', '机甲战士'); enter('限制素材路径', '机甲/'); });
    await act(async () => host.querySelector('form.fla-symbol-search')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(library).toHaveBeenCalledWith({ kind: 'fla-symbols', libraryToken: 'token',
      operation: { kind: 'search', search: '背面', exactName: true, pathFilter: '机甲/' } });
    expect(button('甲/背面')?.title).toContain('机甲/甲.fla');
    expect(button('乙/背面')?.title).toContain('机甲/乙.fla');
    expect(button('相似.png')).toBeUndefined();
    expect(host.textContent).toContain('本窗口已发现 3 · 已解析 2');
    expect(host.textContent).toContain('有留存画面 1 · 有演员归认记录 1 · 有原生试演成功记录 0');
    expect(host.textContent).toContain('窗口外范围待查');
    expect(library).toHaveBeenCalledWith({ kind: 'fla-symbols', libraryToken: 'token',
      operation: { kind: 'visual', text: '机甲战士', pathFilter: '机甲/' } });
    await act(async () => release());
    expect(host.textContent).toContain('相似图片（独立方案）');
    expect(host.textContent).toContain('未使用文本模型');
    expect(host.textContent).toContain('已发现 2 · 已比图 1 · 文本识图 0 · 待核对 1');
    expect(button('相似.png')).toBeTruthy();
    expect(library.mock.calls.some(([call]) => call.kind === 'fla-symbols' && call.operation.kind === 'inspect')).toBe(false);
    await act(async () => button('相似.png')!.click());
    expect(library.mock.calls.some(([call]) => call.kind === 'fla-symbols' &&
      call.operation.kind === 'thumbnail' && call.operation.relativePath === alternative.relativePath)).toBe(true);
    expect(library.mock.calls.some(([call]) => call.kind === 'fla-symbols' && call.operation.kind === 'inspect')).toBe(false);
  } finally {
    release(); await act(async () => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals();
  }
});
