// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ArsenalRelatedMaterials } from '../../src/renderer/features/assets/ArsenalRelatedMaterials';
import type { FlaLibraryOperation, FlaLibraryResult } from '../../src/shared/fla-library-api';

it('requires exact target resolution and keeps proposed compatibility separate from author and use evidence', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const anchor = { relativePath: '酒楼.png', sourceVersion: 'source' };
  const target = { relativePath: '桌椅.png', sourceVersion: 'target' };
  const used = { id: '00000000-0000-4000-8000-000000000002', target: { relativePath: '街声/夜市.wav', sourceVersion: 'version' },
    origin: 'used' as const, status: 'available' as const, use: { projectId: '00000000-0000-4000-8000-000000000003',
      shotId: '00000000-0000-4000-8000-000000000004', revision: 3,
      sourceAssetId: '00000000-0000-4000-8000-000000000005', targetAssetId: '00000000-0000-4000-8000-000000000006',
      sourceObjectId: '00000000-0000-4000-8000-000000000007', targetObjectId: '00000000-0000-4000-8000-000000000008' } };
  const items: Extract<FlaLibraryResult, { kind: 'material-related' }>['items'] = [];
  const invoke = vi.fn(async (operation: FlaLibraryOperation): Promise<FlaLibraryResult> => {
    if (operation.kind === 'shelf') {
      const action = operation.action;
      if (action.type === 'material-related-target') return { kind: 'material-related-target', target };
      if (action.type === 'material-related-add') {
        items.push({ id: '00000000-0000-4000-8000-000000000001', target, origin: 'suggestion', status: 'available', reason: '待试' });
        return { kind: 'material-related-recorded' };
      }
      if (action.type === 'material-related-reject') {
        items[0] = { ...items[0]!, status: 'rejected' };
        return { kind: 'material-related-recorded' };
      }
    }
    return { kind: 'material-related', items: [...items], incomplete: false };
  });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ArsenalRelatedMaterials, { anchor, invoke, locked: false })));
    const button = (label: string) => Array.from(host.querySelectorAll('button')).find(row => row.textContent === label)!;
    await act(async () => button('配套素材').click());
    expect(host.textContent).toContain('尚无明确配套记录');
    const input = host.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, target.relativePath);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button('核对配套原件').click());
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: { type: 'material-related-target', anchor, relativePath: target.relativePath } });
    const reason = host.querySelector<HTMLInputElement>('input[name=value]')!;
    await act(async () => { reason.value = '待试'; host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: { type: 'material-related-add', anchor, target,
      origin: { kind: 'suggestion', reason: '待试' } } });
    expect(host.textContent).toContain('待试搭配（推测）');
    await act(async () => button('拒绝推荐').click());
    expect(host.textContent).toContain('已拒绝推荐');
    items.push(used);
    await act(async () => button('配套素材').click());
    await act(async () => button('配套素材').click());
    const row = [...host.querySelectorAll('.arsenal-material-link')].find(node => node.textContent?.includes('夜市.wav'));
    expect(row?.querySelector('strong')?.textContent).toBe('夜市.wav');
    expect(row?.textContent).toContain('已保存同镜头共用');
    const details = row?.querySelector('details');
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain(used.use.projectId);
    expect(details?.textContent).toContain(used.use.shotId);
    expect(details?.textContent).toContain(used.target.sourceVersion);
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});


it('discovers from the anchor only, then allows dismissal of author candidates without changing actual use', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const anchor = { relativePath: '酒楼.png', sourceVersion: 'source' };
  const candidate = { id: '00000000-0000-4000-8000-000000000001', target: { relativePath: '桌椅.png', sourceVersion: 'v1' },
    origin: 'author' as const, status: 'available' as const, author: { relativePath: '酒楼.txt', sourceVersion: 'txt-v1',
      sha256: 'a'.repeat(64), quote: '桌椅.png' } };
  let status: 'available' | 'rejected' = 'available', discovered = false;
  const invoke = vi.fn(async (operation: FlaLibraryOperation): Promise<FlaLibraryResult> => {
    if (operation.kind === 'shelf') {
      if (operation.action.type === 'material-related-discover') discovered = true;
      if (operation.action.type === 'material-related-reject') {
        status = operation.action.rejected ? 'rejected' : 'available';
        return { kind: 'material-related-recorded' };
      }
    }
    return { kind: 'material-related', items: discovered ? [{ ...candidate, status }] : [], incomplete: false };
  });
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll('button')].find(row => row.textContent === label)!;
  try {
    await act(async () => root.render(createElement(ArsenalRelatedMaterials, { anchor, invoke, locked: false })));
    await act(async () => button('配套素材').click());
    await act(async () => button('发现并保存配套线索').click());
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: { type: 'material-related-discover', anchor } });
    expect(host.textContent).toContain('作者原文列出');
    expect(host.textContent).toContain('桌椅.png');
    await act(async () => button('拒绝推荐').click());
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: { type: 'material-related-reject', anchor, id: candidate.id, rejected: true } });
    await act(async () => button('发现并保存配套线索').click());
    expect(host.textContent).toContain('已拒绝推荐');
    expect(button('拒绝推荐')).toBeUndefined();
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});


it('never shows a late discovery from the previous source after a different anchor is selected', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const anchor = { relativePath: '旧酒楼.png', sourceVersion: 'before' };
  const replacement = { relativePath: '新酒楼.png', sourceVersion: 'after' };
  let complete!: (value: FlaLibraryResult) => void;
  const pending = new Promise<FlaLibraryResult>(resolve => { complete = resolve; });
  const invoke = vi.fn(async (operation: FlaLibraryOperation): Promise<FlaLibraryResult> => {
    if (operation.kind === 'shelf' && operation.action.type === 'material-related-discover') return pending;
    return { kind: 'material-related', items: [], incomplete: false };
  });
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll('button')].find(row => row.textContent === label)!;
  try {
    await act(async () => root.render(createElement(ArsenalRelatedMaterials, { anchor, invoke, locked: false })));
    await act(async () => button('配套素材').click());
    await act(async () => button('发现并保存配套线索').click());
    await act(async () => root.render(createElement(ArsenalRelatedMaterials, { anchor: replacement, invoke, locked: false })));
    await act(async () => complete({ kind: 'material-related', incomplete: false, items: [{
      id: '00000000-0000-4000-8000-000000000001', target: { relativePath: '旧桌椅.png', sourceVersion: 'v1' },
      origin: 'suggestion', status: 'available', reason: '旧结果',
    }] }));
    expect(host.textContent).not.toContain('旧桌椅.png');
    await act(async () => button('配套素材').click());
    expect(invoke).toHaveBeenLastCalledWith({ kind: 'shelf', action: { type: 'material-related', anchor: replacement } });
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
