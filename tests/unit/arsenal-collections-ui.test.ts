// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ArsenalShelf } from '../../src/renderer/features/assets/ArsenalShelf';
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
  const el = document.body.appendChild(document.createElement('div')), root = createRoot(el);
  const click = async (title: string) => {
    const button = [...el.querySelectorAll('button')].find(row => row.textContent?.includes(title));
    if (!button) throw Error('Missing ' + title);
    await act(async () => button.click());
  };
  try {
    await act(async () => root.render(createElement(ArsenalShelf, { invoke, query: '当前过滤', onQuery, onPick, isSelected: () => false, locked: false, revision: 0 })));
    await click('跨库集合');
    await click('我的跨库集合');
    expect(el.textContent).toContain('/A / same.fla');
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
