// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ArsenalShelf } from '../../src/renderer/features/assets/ArsenalShelf';
import { FlaSymbolBrowser } from '../../src/renderer/features/assets/FlaSymbolBrowser';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject } from './domain/testProject';
import type { ResourceLibraryNativeRequest } from '../../src/shared/resource-library-api';
import type { Invoke } from '../../src/renderer/features/assets/FlaPictureGrid';
import type { ArsenalCard, ArsenalCollectionResult } from '../../src/shared/fla-library-api';

it('opens a root-qualified collection without previewing foreign cards, and returns to the previous shelf query', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const local: ArsenalCard = { id: crypto.randomUUID(), source: 'director', candidate: {
    relativePath: 'same.fla', libraryItemName: '同名角色', sourceVersion: 'v1', code: '0000ABCD',
  }, frameCount: 2, frameIndex: 0, decision: 'keep', favorite: true, approved: false, tags: [], note: '' };
  const foreign = { ...local, id: crypto.randomUUID() };
  const selected = { id: crypto.randomUUID(), name: '我的跨库集合', group: 'active' as const, query: '当前过滤' };
  const result: ArsenalCollectionResult = { kind: 'collections', collections: [selected], selected, rows: [
    { root: '/A', currentRoot: true, card: local, explicit: true, dynamic: false },
    { root: '/B', currentRoot: false, card: foreign, explicit: false, dynamic: true },
  ], next: null };
  const invoke = vi.fn<Invoke>(async op => {
    if (op.kind !== 'shelf') throw Error('unexpected preview');
    if (op.action.type === 'collections') return { kind: 'collections', collections: [selected], rows: [], next: null };
    if (op.action.type === 'collection-read') return result;
    if (op.action.type === 'list') return { kind: 'shelf', items: [local], next: null };
    if (op.action.type === 'cover') return null;
    throw Error('unexpected action');
  });
  const onPick = vi.fn(), onQuery = vi.fn();
  const el = document.body.appendChild(document.createElement('div'));
  const navigation = el.appendChild(document.createElement('aside'));
  const content = el.appendChild(document.createElement('div'));
  const root = createRoot(content);
  const click = async (title: string) => {
    const button = [...el.querySelectorAll('button')].find(row => row.textContent?.includes(title));
    if (!button) throw Error('Missing ' + title);
    await act(async () => button.click());
  };
  try {
    const props = { invoke, query: '当前过滤', onQuery, onPick, isSelected: () => false, locked: false, revision: 0 };
    await act(async () => root.render(createElement(ArsenalShelf, { ...props, navigationTarget: navigation })));
    expect(navigation.querySelector('select[aria-label="选集分类"]')).not.toBeNull();
    expect(navigation.textContent).toContain('跨库集合');
    await click('跨库集合');
    await click('我的跨库集合');
    expect(navigation.textContent).toContain('我的跨库集合');
    expect(el.textContent).toContain('/A / same.fla');
    // Collapsing the left rail moves existing controls back to the center,
    // preserving the collection selection and no additional native request.
    const before = invoke.mock.calls.length;
    await act(async () => root.render(createElement(ArsenalShelf, props)));
    expect(navigation.textContent).toBe('');
    expect(content.textContent).toContain('我的跨库集合');
    expect(content.textContent).toContain('/A / same.fla');
    expect(invoke.mock.calls.length).toBe(before);
    expect(el.textContent).toContain('/B / same.fla');
    expect(el.textContent).toContain(selected.id);
    expect(el.textContent).toContain('请切到原素材目录继续');
    expect([...el.querySelectorAll('button')].filter(row => row.textContent === '在当前原选集查找')).toHaveLength(1);
    expect(onPick).not.toHaveBeenCalled();
    await click('返回原选集');
    expect(onQuery).not.toHaveBeenCalled();
    await click('跨库集合');
    await click('我的跨库集合');
    await click('在当前原选集查找');
    expect(onQuery).toHaveBeenCalledWith('#0000ABCD');
    expect(onPick).not.toHaveBeenCalled();
    expect(invoke.mock.calls.some(([op]) => op.kind === 'motion' || op.kind === 'inspect')).toBe(false);
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});


it('routes wide browser collections through the source rail without opening an unrelated image preview', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const selected = { id: crypto.randomUUID(), name: '本次集合', group: 'active' as const, query: '' };
  const library = vi.fn(async (req: ResourceLibraryNativeRequest) => {
    if (req.kind !== 'fla-symbols') throw Error('unexpected request');
    const op = req.operation;
    if (op.kind === 'shelf' && op.action.type === 'list') return { status: 'fla-symbols', result: { kind: 'shelf', items: [], next: null } };
    if (op.kind === 'shelf' && op.action.type === 'collections') return { status: 'fla-symbols', result: { kind: 'collections', collections: [selected], rows: [], next: null } };
    if (op.kind === 'shelf' && op.action.type === 'collection-read') return { status: 'fla-symbols', result: { kind: 'collections', collections: [selected], selected, rows: [], next: null } };
    return { status: 'fla-symbols', result: { kind: 'page', items: [], next: null, scanned: 0, skipped: 0 } };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library } });
  editorProjectStore.open('D:/collections.pandastage', buildProject());
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const button = (name: string) => [...host.querySelectorAll('button')].find(row => row.getAttribute('aria-label') === name || row.textContent?.includes(name))!;
  try {
    await act(async () => root.render(createElement(FlaSymbolBrowser, {
      libraryToken: 'token', directory: '原画', snapshot: editorProjectStore.getSnapshot()!, lastSearch: { current: { phrase: '', deep: false } },
      onClose: vi.fn(), setBusy: vi.fn(),
    })));
    await act(async () => button('展开百宝阁').click());
    await act(async () => button('选集与集合').click());
    const rail = host.querySelector('.arsenal-sources')!;
    expect(rail.textContent).toContain('跨库集合');
    await act(async () => button('跨库集合').click());
    const collection = [...rail.querySelectorAll('button')].find(row => row.textContent?.includes('本次集合'))!;
    await act(async () => collection.click());
    const chosen = [...rail.querySelectorAll('button')].find(row => row.textContent?.includes('本次集合'))!;
    await act(async () => chosen.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(host.querySelector('.arsenal-preview')).toBeNull();
    expect(host.querySelector('[aria-label="跨库集合"]')?.textContent).toContain('本次集合');
  } finally { await act(async () => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});
