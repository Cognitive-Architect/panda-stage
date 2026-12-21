// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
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

it('removes a stale historical position without clearing unrelated results or the search input', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const token = '10000000-0000-4000-8000-000000000050';
  const [shotId, layerId, eventId] = Array.from({ length: 3 }, () => crypto.randomUUID()) as [string, string, string];
  const range = { seriesId: 'series', resourceRecordId: 'one', shotId, layerId, eventId, startMs: 100, endMs: 300 };
  const other = { ...range, resourceRecordId: 'two' };
  const library = vi.fn<(request: ResourceLibraryNativeRequest) => Promise<ResourceLibraryNativeResponse>>(async request => {
    if (request.kind === 'muse-open-history') return { status: 'muse-history-stale', message: '旧定位已失效。' };
    if (request.kind !== 'muse-search') throw new Error('expected search');
    return { status: 'muse-search', museSearch: { searchId: token, revision: request.scope.baseRevision,
      filters: request.search.filters, appearanceMode: 'not-requested', rhythmMode: 'not-measured',
      historyUnavailable: 0, historyChoices: [{ label: '第一条旧作', range }, { label: '第二条旧作', range: other }], truncated: false,
      rows: [range, other].map(({ seriesId, resourceRecordId, ...use }, index) => ({
        key: resourceRecordId, name: index ? '保留的表演' : '失效的表演', kind: 'character-action',
        labels: [], matches: [], locator: { scope: 'history', seriesId, resourceRecordId, episodeId: 'episode',
          projectId: request.scope.project.id, use: { ...use, shotName: index ? '第二镜' : '第一镜' } },
        appearance: { mode: 'not-measured', reason: '' }, rhythm: { mode: 'not-measured', reason: '' },
      })),
    } };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library } });
  editorProjectStore.open('D:/actor.pandastage', buildProject());
  const snapshot = editorProjectStore.getSnapshot()!;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(MuseSearchPanel, {
      snapshot, libraryToken: token, close: vi.fn(), inspectLibrary: vi.fn(), scope: () => ({
        projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision,
        openInstanceId: editorProjectStore.getProjectInstanceId()!,
      }),
    })));
    const input = host.querySelector<HTMLInputElement>('input[type="text"], input:not([type])')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '保留输入');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const buttons = () => [...host.querySelectorAll('button')];
    await act(async () => buttons().find(button => button.textContent === '联查所选来源')!.click());
    await act(async () => buttons().find(button => button.textContent?.startsWith('第一镜 ·'))!.click());
    expect(host.textContent).toContain('旧定位已失效');
    expect(host.textContent).not.toContain('失效的表演');
    expect(host.textContent).not.toContain('第一条旧作');
    expect(host.textContent).toContain('保留的表演');
    expect(host.textContent).toContain('第二条旧作');
    expect(input.value).toBe('保留输入');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
