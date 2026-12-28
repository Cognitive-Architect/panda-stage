// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { FlaSymbolBrowser } from '../../src/renderer/features/assets/FlaSymbolBrowser';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import type { ResourceLibraryNativeRequest } from '../../src/shared/resource-library-api';
import { buildProject, IDS } from './domain/testProject';

it('plays and trims the exact numbered images and adopts an explicit order from the current catalog', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject();
  const frames = [8, 10, 11, 12].map(number => ({
    number, relativePath: '夜市/风车_' + number + '.png', sourceVersion: 'v' + number,
  }));
  const summary = { prefix: '风车_', count: 4, first: 8, last: 12, missing: 1, duplicates: 0, issues: [{ kind: 'gap', start: 9, end: 9 }] };
  const library = vi.fn(async (request: ResourceLibraryNativeRequest) => {
    if (request.kind === 'sequence-import') return { status: 'media-import', result: {
      ok: true, status: 'completed', project: { ...project, name: '入镜' }, baseRevision: 0, savedRevision: 1, projectChanged: true, results: [],
    } };
    if (request.kind !== 'fla-symbols') throw Error('Unexpected operation.');
    const op = request.operation;
    if (op.kind === 'media') return { status: 'fla-symbols', result: { kind: 'media', skipped: 0, next: null,
      items: op.filter === 'sequence' ? [{ ...frames[0], kind: 'sequence', sequence: summary }, {
        relativePath: '另一组/风车_101.png', sourceVersion: 'v101', kind: 'sequence',
        sequence: { ...summary, first: 101, last: 105 },
      }, { relativePath: '夜市/风车-8.png', sourceVersion: 'other', kind: 'sequence', sequence: { ...summary, prefix: '风车-' } }] : [] } };
    if (op.kind === 'media-preview' && op.sequence) return { status: 'fla-symbols',
      result: { kind: 'media-preview', sequence: { ...summary, frames, next: null } } };
    if (op.kind === 'thumbnail') return { status: 'fla-symbols', result: { kind: 'thumbnail', pngBase64: 'AAAA' } };
    return { status: 'fla-symbols', result: { kind: 'page', items: [], next: null, scanned: 0, skipped: 0 } };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library } });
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
    await click('影音');
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>('[aria-label="影音类型"]')!;
      select.value = 'sequence';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const list = host.querySelector('[aria-label="序列列表"]')!;
    expect(list.textContent).toContain('夜市');
    expect(list.textContent).toContain('另一组');
    expect(list.textContent).toContain('夜市 · 风车_8.png');
    expect(list.textContent).toContain('夜市 · 风车-8.png');
    await click('夜市/风车_8.png');
    expect(host.textContent).toContain('缺 1');
    expect(host.querySelector('img')?.alt).toBe('风车_8.png');
    const change = (name: string, value: string) => act(async () => {
      const input = host.querySelector<HTMLInputElement>('input[aria-label="' + name + '"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('播放序列');
    await click('暂停序列');
    await change('序列帧率', '8');
    await change('序列进度', '2');
    expect(host.querySelector('img')?.alt).toBe('风车_10.png');
    await click('剪辑序列');
    await click('设为首帧');
    await click('倒序');
    await click('移除此帧');
    expect(library.mock.calls.filter(([a]) => a.kind === 'sequence-import')).toHaveLength(0);
    await click('动画入镜');
    const imports = library.mock.calls.filter(([a]) => a.kind === 'sequence-import');
    expect(imports).toHaveLength(1);
    expect(imports[0]![0]).toMatchObject({ libraryToken: 'token', imageSequence: {
      placement: { shotId: IDS.shot }, fps: 8, frames: [frames[3], frames[2]],
    } });
    expect(imports[0]![0]).not.toHaveProperty('paths');
    expect(editorProjectStore.getSnapshot()!.project.name).toBe('入镜');
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.name).toBe(project.name);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
