// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { LocalResourceLibraryDialog } from '../../src/renderer/features/assets/LocalResourceLibraryDialog';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { ResourceLibraryNativeRequest, ResourceLibraryNativeResponse } from '../../src/shared/resource-library-api';
import { buildProject, IDS } from './domain/testProject';

const token = '10000000-0000-4000-8000-000000000050';
const entryId = '10000000-0000-4000-8000-000000000051';
const version = '10000000-0000-4000-8000-000000000052';

it('chooses a directory, publishes explicitly, and hands the selected version to the normal import preview', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const entry = { id: entryId, kind: 'character' as const, name: '邮差', category: '演员', tags: ['双皮肤'],
    favorite: false, sourceProjectId: IDS.project, definitionId: IDS.character,
    versions: [{ id: version, publishedAt: '2026-12-16T15:15:00.000Z' }] };
  const submit = vi.fn<(request: ResourceLibraryNativeRequest) => Promise<ResourceLibraryNativeResponse>>(async request => {
    if (request.kind === 'resume') return { status: 'cancelled' };
    if (request.kind === 'choose') return { status: 'catalog', directoryName: 'Library', libraryToken: token, entries: [] };
    if (request.kind === 'publish') return { status: 'entry', entry };
    if (request.kind === 'select') return { status: 'source', selection: { ok: true, status: 'selected',
      sourceToken: token, sourceProjectName: entry.name, items: [] } };
    return { status: 'error', message: 'Unexpected request in test.' };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: submit } });
  editorProjectStore.open('D:/actor.pandastage', buildProject());
  const snapshot = editorProjectStore.getSnapshot()!;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const onSelect = vi.fn();
  const button = (label: string) => Array.from(document.querySelectorAll('button')).find(item => item.textContent?.trim() === label)!;
  try {
    await act(async () => root.render(createElement(LocalResourceLibraryDialog, { snapshot, onClose: vi.fn(), onSelect })));
    await act(async () => button('选择资源库目录').click());
    expect(submit).toHaveBeenNthCalledWith(1, { kind: 'resume' });
    expect(submit).toHaveBeenNthCalledWith(2, { kind: 'choose' });
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    await act(async () => button('发布新版本').click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'publish', libraryToken: token,
      characterId: IDS.character, scope: expect.objectContaining({ projectRoot: 'D:/actor.pandastage' }) }));
    await act(async () => button('预览并导入').click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'select', entryId, libraryToken: token }));
    expect(onSelect).toHaveBeenCalledWith({ sourceToken: token, sourceProjectName: '邮差', items: [] });
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
