// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { LocalResourceLibraryDialog } from '../../src/renderer/features/assets/LocalResourceLibraryDialog';
import { MuseSearchPanel } from '../../src/renderer/features/assets/MuseSearchPanel';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { ResourceLibraryNativeRequest, ResourceLibraryNativeResponse } from '../../src/shared/resource-library-api';
import { buildProject } from './domain/testProject';

it('reports read failures separately from bounded unopened versions and retries the same source', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const token = '10000000-0000-4000-8000-000000000050';
  const library = vi.fn<(request: ResourceLibraryNativeRequest) => Promise<ResourceLibraryNativeResponse>>(async request => {
    if (request.kind !== 'muse-search') throw new Error('expected search');
    return { status: 'muse-search', museSearch: { searchId: token, revision: request.scope.baseRevision,
      filters: request.search.filters, rows: [], appearanceMode: 'not-requested', rhythmMode: 'not-measured',
      historyUnavailable: 0, libraryVersionsUnsearched: request.search.kind === 'start' ? 3 : 0,
      libraryVersionsUnavailable: 1, historyChoices: [], truncated: false } };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library } });
  editorProjectStore.open('D:/actor.pandastage', buildProject());
  const snapshot = editorProjectStore.getSnapshot()!;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const find = (label: string) => [...host.querySelectorAll('button')].find(button => button.textContent === label)!;
  try {
    await act(async () => root.render(createElement(MuseSearchPanel, {
      snapshot, libraryToken: token, close: vi.fn(), inspectLibrary: vi.fn(), scope: () => ({
        projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision,
        openInstanceId: editorProjectStore.getProjectInstanceId()!,
      }),
    })));
    await act(async () => find('联查所选来源').click());
    expect(host.textContent).toContain('未打开 3 个库版本的细项');
    expect(host.textContent?.match(/暂时读不到 1 个库版本/g)).toHaveLength(1);
    await act(async () => find('沿用来源继续筛选').click());
    expect(host.textContent).not.toContain('未打开');
    expect(host.textContent?.match(/暂时读不到 1 个库版本/g)).toHaveLength(1);
    expect(library).toHaveBeenLastCalledWith(expect.objectContaining({ search: expect.objectContaining({ kind: 'continue', searchId: token }) }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it.each([
  { switchEntry: false, stale: true },
  { switchEntry: true, stale: true },
  { switchEntry: true, stale: false },
])('settles the original range after switching library entry = $switchEntry with stale = $stale', async ({ switchEntry, stale }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const token = '10000000-0000-4000-8000-000000000050';
  const [shotId, layerId, eventId] = Array.from({ length: 3 }, () => crypto.randomUUID()) as [string, string, string];
  const range = { seriesId: 'series', resourceRecordId: 'one', shotId, layerId, eventId, startMs: 100, endMs: 300 };
  const other = { ...range, resourceRecordId: 'two' };
  const entry = { id: crypto.randomUUID(), kind: 'whole-shot' as const, name: '本地镜头', category: '', tags: [],
    favorite: false, sourceProjectId: crypto.randomUUID(), definitionId: shotId,
    versions: [{ id: crypto.randomUUID(), publishedAt: '2026-12-16T15:15:00.000Z' }] };
  let finish!: (reply: ResourceLibraryNativeResponse) => void;
  const library = vi.fn<(request: ResourceLibraryNativeRequest) => Promise<ResourceLibraryNativeResponse>>(async request => {
    if (request.kind === 'resume') return { status: 'catalog', directoryName: 'Library', libraryToken: token, entries: [entry] };
    if (request.kind === 'muse-open-history') return new Promise<ResourceLibraryNativeResponse>(resolve => { finish = resolve; });
    if (request.kind !== 'muse-search') throw new Error('expected search');
    return { status: 'muse-search', museSearch: { searchId: token, revision: request.scope.baseRevision,
      filters: request.search.filters, appearanceMode: 'not-requested', rhythmMode: 'not-measured',
      historyUnavailable: 0, historyChoices: [{ label: '第一条旧作', range }, { label: '第二条旧作', range: other }], truncated: false,
      rows: [{ key: 'library', name: entry.name, kind: entry.kind, labels: [], matches: [],
        locator: { scope: 'library', entryId: entry.id, versionId: entry.versions[0]!.id, definitionId: shotId, uses: [] },
        appearance: { mode: 'not-measured' as const, reason: '' }, rhythm: { mode: 'not-measured' as const, reason: '' },
      }, ...[range, other].map(({ seriesId, resourceRecordId, ...use }, index) => ({
        key: resourceRecordId, name: index ? '保留的表演' : '第一段表演', kind: 'character-action' as const,
        labels: [], matches: [], locator: { scope: 'history' as const, canOpenFrame: !index, seriesId, resourceRecordId, episodeId: 'episode',
          projectId: request.scope.project.id, use: { ...use, shotName: index ? '第二镜' : '第一镜' } },
        appearance: { mode: 'not-measured' as const, reason: '' }, rhythm: { mode: 'not-measured' as const, reason: '' },
      }))],
    } };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library } });
  editorProjectStore.open('D:/actor.pandastage', buildProject());
  const snapshot = editorProjectStore.getSnapshot()!;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(LocalResourceLibraryDialog, { snapshot, onClose: vi.fn(), onSelect: vi.fn() })));
    const input = document.querySelector<HTMLInputElement>('input[placeholder="如：老板，西装"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '保留输入');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const buttons = () => [...document.querySelectorAll('button')];
    await act(async () => buttons().find(button => button.textContent === '联查所选来源')!.click());
    const choices = () => [...document.querySelectorAll<HTMLInputElement>('fieldset input')];
    await act(async () => choices()[0]!.click());
    await act(async () => choices()[1]!.click());
    await act(async () => buttons().find(button => button.textContent === '联查所选来源')!.click());
    await act(async () => buttons().find(button => button.textContent?.startsWith('第一镜 ·'))!.click());
    expect(library).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: 'muse-open-history', searchId: token, rowKey: 'one', frameMs: 100,
    }));
    if (switchEntry) {
      await act(async () => buttons().find(button => button.textContent === '查看库中版本')!.click());
      expect(buttons().find(button => button.textContent === entry.name)?.getAttribute('aria-pressed')).toBe('true');
    }
    if (stale) {
      await act(async () => finish({ status: 'muse-history-stale', message: '旧定位已失效。' }));
      expect(choices().map(input => input.checked)).toEqual([true]);
      expect(document.body.textContent).toContain('旧定位已失效');
      expect(document.body.textContent).not.toContain('第一段表演');
      expect(document.body.textContent).not.toContain('第一条旧作');
    } else {
      await act(async () => finish({ status: 'muse-history-unavailable', message: '仍可查阅表演，整镜原帧暂不可用。' }));
      expect(choices().map(input => input.checked)).toEqual([true, true]);
      expect(document.body.textContent).toContain('整镜原帧暂不可用');
      expect(document.body.textContent).toContain('第一段表演');
      expect(document.body.textContent).toContain('第一条旧作');
    }
    expect(document.body.textContent).toContain('保留的表演');
    expect(document.body.textContent).toContain('第二镜 · 100–300 ms · 仅可查阅表演');
    expect(buttons().some(button => button.textContent?.includes('查看片段原帧'))).toBe(false);
    expect(document.body.textContent).toContain('第二条旧作');
    expect(input.value).toBe('保留输入');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
