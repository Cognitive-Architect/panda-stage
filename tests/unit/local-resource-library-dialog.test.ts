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

it('discards a delayed purge preview after deselection and requires a named confirmation for a fresh one', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const entry = { id: entryId, kind: 'character' as const, name: '邮差', category: '演员', tags: [],
    favorite: false, retired: true, sourceProjectId: IDS.project, definitionId: IDS.character,
    versions: [{ id: version, publishedAt: '2026-12-16T15:15:00.000Z' }] };
  const plan = { status: 'purge-plan' as const, plan: { entryId, versionId: version, retired: true,
    knownProjectCount: 1, unavailableProjectCount: 0, registryAvailable: true, activeSelection: false,
    canPurge: true, references: [] } };
  let complete: (value: ResourceLibraryNativeResponse) => void = () => undefined;
  const delayed = new Promise<ResourceLibraryNativeResponse>(resolve => { complete = resolve; });
  let checks = 0;
  const submit = vi.fn<(request: ResourceLibraryNativeRequest) => Promise<ResourceLibraryNativeResponse>>(async request => {
    if (request.kind === 'resume') return { status: 'catalog', directoryName: 'Library', libraryToken: token, entries: [entry] };
    if (request.kind === 'purge-plan') return ++checks === 1 ? delayed : plan;
    if (request.kind === 'purge') return { status: 'purged', entryId, entry: null, residual: false };
    return { status: 'error', message: 'Unexpected request in test.' };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: submit } });
  editorProjectStore.open('D:/actor.pandastage', buildProject());
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const button = (label: string) => Array.from(document.querySelectorAll('button')).find(item => item.textContent?.trim() === label);
  const retired = () => Array.from(document.querySelectorAll('label')).find(label => label.textContent === '显示退役')!
    .querySelector('input')!;
  try {
    await act(async () => root.render(createElement(LocalResourceLibraryDialog, {
      snapshot: editorProjectStore.getSnapshot()!, onClose: vi.fn(), onSelect: vi.fn(),
    })));
    await act(async () => retired().click());
    await act(async () => button('邮差（已退役）')!.click());
    await act(async () => button('检查永久清理')!.click());
    await act(async () => retired().click());
    await act(async () => complete(plan));
    expect(button('确认永久删除此版本')).toBeUndefined();
    await act(async () => retired().click());
    await act(async () => button('邮差（已退役）')!.click());
    await act(async () => button('检查永久清理')!.click());
    await act(async () => button('确认永久删除此版本')!.click());
    expect(document.body.textContent).toContain('永久删除「邮差」第 1 版');
    expect(submit.mock.calls.some(([request]) => request.kind === 'purge')).toBe(false);
    await act(async () => button('永久删除')!.click());
    expect(submit).toHaveBeenLastCalledWith({ kind: 'purge', libraryToken: token, entryId, versionId: version, confirmPermanent: true });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it('opens exact first and last action uses, and resets the name draft when selecting through search', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const secondId = '10000000-0000-4000-8000-000000000053';
  const onClose = vi.fn();
  let failFrame = false;
  const firstEvent = '10000000-0000-4000-8000-000000000054';
  const lastEvent = '10000000-0000-4000-8000-000000000055';
  const firstEntry = { id: entryId, kind: 'whole-shot' as const, name: '镜头 A', category: '', tags: [],
    favorite: false, sourceProjectId: IDS.project, definitionId: IDS.shot,
    versions: [{ id: version, publishedAt: '2026-12-16T15:15:00.000Z' }] };
  const secondEntry = { ...firstEntry, id: secondId, name: '镜头 B' };
  let finishFrame: ((response: ResourceLibraryNativeResponse) => void) | undefined;
  let delayFrame = false;
  const submit = vi.fn<(request: ResourceLibraryNativeRequest) => Promise<ResourceLibraryNativeResponse>>(async request => {
    if (request.kind === 'resume') return { status: 'catalog', directoryName: 'Library', libraryToken: token, entries: [firstEntry, secondEntry] };
    if (request.kind === 'muse-search') return { status: 'muse-search', museSearch: {
      searchId: version, revision: request.scope.baseRevision, historyChoices: [], historyUnavailable: 0,
      appearanceMode: 'not-requested', rhythmMode: 'not-measured', filters: request.search.filters, truncated: false,
      rows: [{ key: 'actionB', name: '拍桌', kind: 'part', labels: [], matches: [],
        appearance: { mode: 'not-measured', reason: '' }, rhythm: { mode: 'not-measured', reason: '' },
        locator: { scope: 'library', entryId: secondId, versionId: version, definitionId: IDS.shot,
          subObjectId: firstEvent, uses: [{ shotId: IDS.shot, layerId: IDS.layerChar, eventId: firstEvent, shotName: '镜头 B', startMs: 0, endMs: 42 },
            { shotId: IDS.shot, layerId: IDS.layerChar, eventId: lastEvent, shotName: '镜头 B', startMs: 958, endMs: 1000 }] } }],
    } };
    if (request.kind === 'muse-open-library-use') {
      if (failFrame) return { status: 'error', message: '库中原帧暂不可用，请恢复库版本后重试。' };
      if (delayFrame) return await new Promise<ResourceLibraryNativeResponse>(resolve => { finishFrame = resolve; });
      return { status: 'muse-frame', image: 'data:image/png;base64,AAAA' };
    }
    return { status: 'error', message: 'Unexpected request in test.' };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: submit } });
  editorProjectStore.open('D:/actor.pandastage', buildProject());
  const snapshot = editorProjectStore.getSnapshot()!;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const button = (label: string) => Array.from(document.querySelectorAll('button')).find(item => item.textContent?.trim() === label)!;
  const editName = () => Array.from(document.querySelectorAll('label')).find(label => label.textContent === '名称')!.querySelector('input')!;
  try {
    await act(async () => root.render(createElement(LocalResourceLibraryDialog, { snapshot, onClose, onSelect: vi.fn() })));
    await act(async () => button('镜头 A').click());
    expect(editName().value).toBe(firstEntry.name);
    const include = document.querySelector<HTMLInputElement>('input[placeholder="如：老板，西装"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(include, '红领带');
      include.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const scroller = document.querySelector<HTMLElement>('.project-resource-import-body')!;
    await act(async () => button('联查所选来源').click());
    const first = button('镜头 B · 0–42 ms · 查看库中片段原帧');
    scroller.scrollTop = 420;
    await act(async () => first.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'muse-open-library-use',
      searchId: version, rowKey: 'actionB', useIndex: 0 }));
    expect(document.querySelector('figure img')?.getAttribute('alt')).toBe('镜头 B · 0 ms');
    expect(document.activeElement).toBe(button('关闭片段原帧'));
    scroller.scrollTop = 12;
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(first);
    expect(scroller.scrollTop).toBe(420);
    expect(include.value).toBe('红领带');
    const last = button('镜头 B · 958–1000 ms · 查看库中片段原帧');
    await act(async () => last.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'muse-open-library-use',
      searchId: version, rowKey: 'actionB', useIndex: 1 }));
    expect(document.querySelector('figure img')?.getAttribute('alt')).toBe('镜头 B · 958 ms');
    await act(async () => button('关闭片段原帧').click());
    expect(document.activeElement).toBe(last);
    failFrame = true;
    await act(async () => last.click());
    expect(document.querySelector('[role=alert]')?.textContent).toContain('库中原帧暂不可用');
    expect(last.isConnected).toBe(true);
    failFrame = false;
    await act(async () => button('查看该部件所属的库版本').click());
    expect(editName().value).toBe(secondEntry.name);
    expect(button('保存名称').disabled).toBe(true);
    delayFrame = true;
    await act(async () => button('镜头 B · 958–1000 ms · 查看库中片段原帧').click());
    await act(async () => button('镜头 A').click());
    await act(async () => finishFrame!({ status: 'muse-frame', image: 'data:image/png;base64,AAAA' }));
    expect(document.querySelector('figure img')).toBeNull();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it('scopes an approved old-shot report to the current project instance and mounted library', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const approved = '10000000-0000-4000-8000-000000000055';
  const nextToken = '10000000-0000-4000-8000-000000000056';
  const entry = { id: entryId, kind: 'character' as const, name: '邮差', category: '', tags: [],
    favorite: false, sourceProjectId: IDS.project, definitionId: IDS.character,
    versions: [{ id: version, publishedAt: '2026-12-16T15:15:00.000Z' },
      { id: approved, publishedAt: '2026-12-16T15:17:00.000Z', review: 'approved' as const }] };
  const submit = vi.fn<(request: ResourceLibraryNativeRequest) => Promise<ResourceLibraryNativeResponse>>(async request => {
    if (request.kind === 'resume') return { status: 'catalog', directoryName: 'Library A', libraryToken: token, entries: [entry] };
    if (request.kind === 'choose') return { status: 'catalog', directoryName: 'Library B', libraryToken: nextToken, entries: [entry] };
    if (request.kind === 'sync' && request.impactScope) return { status: 'sync-plan', sync: {
      characterId: IDS.character, entryId, installedVersionId: version, availableVersionId: approved,
      mode: 'follow', structuralChange: false, changes: [], occurrenceImpact: { scope: request.impactScope,
        rows: [{ shotId: IDS.shot, shotName: '甲目录的原镜名', layerId: IDS.layerChar, layerName: '旧演员', motionEventCount: 1, parts: [] }] },
    } };
    return { status: 'error', message: 'Unexpected request.' };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: submit } });
  const base = buildProject();
  const project = { ...base, characters: base.characters.map(character => ({ ...character,
    importProvenance: { sourceProjectId: IDS.project, sourceDefinitionId: IDS.character,
      library: { entryId, versionId: version, mode: 'follow' as const } } })) };
  editorProjectStore.open('D:/original.pandastage', project);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const render = () => root.render(createElement(LocalResourceLibraryDialog, {
    snapshot: editorProjectStore.getSnapshot()!, onClose: vi.fn(), onSelect: vi.fn(),
  }));
  const button = (label: string) => Array.from(document.querySelectorAll('button')).find(item => item.textContent?.trim() === label)!;
  const report = () => document.querySelector('[aria-label="认可版旧镜影响"]');
  try {
    await act(async () => render());
    await act(async () => button('看认可版对旧镜的影响').click());
    expect(report()?.textContent).toContain('甲目录的原镜名');
    await act(async () => button('重新定位目录').click());
    expect(report()).toBeNull();
    expect(document.body.textContent).toContain('Library B');
    await act(async () => button('看认可版对旧镜的影响').click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'sync', libraryToken: nextToken }));
    expect(report()).not.toBeNull();
    const original = editorProjectStore.getSnapshot()!;
    await act(async () => {
      editorProjectStore.open('D:/same-id-copy.pandastage', project);
      render();
    });
    expect(editorProjectStore.getSnapshot()).toMatchObject({ revision: original.revision, project: { id: original.project.id } });
    expect(report()).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
