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
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
