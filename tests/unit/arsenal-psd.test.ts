// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { FlaSymbolBrowser } from '../../src/renderer/features/assets/FlaSymbolBrowser';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import type { ResourceLibraryNativeRequest } from '../../src/shared/resource-library-api';
import { buildProject, IDS } from './domain/testProject';

it('previews the chosen PSD layers and sends only their original paths from the current picker', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const item = { relativePath: '节庆/灯笼.psd', sourceVersion: 'v3' };
  const layer = { name: '灯面', width: 8, height: 8, left: 6, top: 2, pngBase64: 'AAAA' };
  const psd = { layers: [
    { ...layer, groups: ['后景'], layerPath: [1, 0] },
    { ...layer, groups: ['前景'], layerPath: [0, 0], left: 4 },
  ], omitted: [{ name: '草稿', reason: '隐藏图层' }] };
  const library = vi.fn(async (request: ResourceLibraryNativeRequest) => {
    if (request.kind !== 'fla-symbols') throw Error('Unexpected operation.');
    const op = request.operation;
    if (op.kind === 'media' && op.filter === 'psd') return { status: 'fla-symbols',
      result: { kind: 'media', skipped: 0, next: null, items: [{ ...item, kind: 'psd' }] } };
    if (op.kind === 'media-preview') return { status: 'fla-symbols',
      result: { kind: 'media-preview', width: 20, height: 20, psd } };
    return { status: 'fla-symbols', result: { kind: 'page', items: [], next: null, scanned: 0, skipped: 0 } };
  });
  const project = buildProject();
  const layerId = crypto.randomUUID(), characterId = crypto.randomUUID();
  const importLayeredPsd = vi.fn(async (req: { operationId: string; baseRevision: number; appendLayerId?: string }) => ({
    ok: true, savedRevision: req.baseRevision + 1, operationId: req.operationId, project: { ...project, name: req.appendLayerId ? '试灯追加' : '试灯' },
    layerId, characterId, matchedSlots: [], skinPartIds: [], warnings: [], omitted: [],
  }));
  vi.stubGlobal('pandaStage', { projectResourceImport: { library }, autorig: { importLayeredPsd } });
  editorProjectStore.open('D:/test.pandastage', project);
  shotStore.select(IDS.shot);
  const snapshot = editorProjectStore.getSnapshot()!;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const click = (name: string) => act(async () => {
    const button = [...host.querySelectorAll('button')].find(el => el.getAttribute('aria-label') === name || el.textContent?.trim() === name);
    expect(button, name).toBeTruthy();
    button!.click();
  });
  try {
    await act(async () => root.render(createElement(FlaSymbolBrowser, { libraryToken: 'token',
      snapshot, directory: '节庆', lastSearch: { current: { phrase: '', deep: false } }, onClose: vi.fn(), setBusy: vi.fn(),
    })));
    await click('展开百宝阁');
    await click('分层');
    await click('灯笼.psd');
    expect(host.querySelectorAll('svg image')).toHaveLength(2);
    const all = host.querySelector<HTMLInputElement>('[aria-label="全选图层"]')!;
    await act(async () => all.click());
    expect(host.querySelectorAll('svg image')).toHaveLength(0);
    expect([...host.querySelectorAll('button')].find(el => el.textContent?.trim() === '分层入镜')?.disabled).toBe(true);
    await act(async () => all.click());
    expect(host.querySelectorAll('svg image')).toHaveLength(2);
    await click('只选 后景 / 灯面');
    expect(host.querySelectorAll('svg image')).toHaveLength(1);
    expect(host.querySelector('svg image')!.getAttribute('x')).toBe('6');
    expect(importLayeredPsd).not.toHaveBeenCalled();
    await click('分层入镜');
    expect(importLayeredPsd).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      shotId: IDS.shot, layerPaths: [[1, 0]], librarySource: { libraryToken: 'token', ...item }, name: '灯笼',
    }));
    expect(importLayeredPsd.mock.calls[0]![0]).not.toHaveProperty('sourcePath');
    expect(editorProjectStore.getSnapshot()!.project.name).toBe('试灯');
    await click('只选 前景 / 灯面');
    await click('追加到原分层组');
    expect(importLayeredPsd.mock.calls[1]![0]).toMatchObject({ appendLayerId: layerId, layerPaths: [[0,0]], librarySource: { libraryToken: 'token', ...item } });
    expect(editorProjectStore.getSnapshot()!.project.name).toBe('试灯追加');
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.name).toBe('试灯');
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.name).toBe(project.name);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
