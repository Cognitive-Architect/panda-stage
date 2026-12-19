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
