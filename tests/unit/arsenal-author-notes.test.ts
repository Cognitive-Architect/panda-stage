// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ArsenalMaterialLinks } from '../../src/renderer/features/assets/ArsenalMaterialLinks';
import { ArsenalAuthorNotes } from '../../src/renderer/features/assets/ArsenalAuthorNotes';
import { ArsenalAuthorField, type FlaLibraryOperation, type FlaLibraryResult } from '../../src/shared/fla-library-api';

it('shows unknown license conflict and raw text safely, then records exact original quote without executing it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const anchor = { relativePath: '酒楼.fla', sourceVersion: 'source' };
  const doc = { relativePath: '酒楼.txt', sourceVersion: 'doc', sha256: 'a'.repeat(64),
    text: '<script>run()</script>\n授权：仅阅读', scope: 'same-stem' as const, claims: [] };
  let confirmed = false;
  const invoke = vi.fn(async (operation: FlaLibraryOperation): Promise<FlaLibraryResult> => {
    if (operation.kind === 'shelf' && operation.action.type === 'material-author-record') {
      confirmed = true;
      return { kind: 'material-author-recorded' };
    }
    return { kind: 'material-author', documents: [doc], incomplete: false,
      fields: ArsenalAuthorField.options.map(field => field === 'rights' && confirmed
        ? { field, status: 'reported', value: '仅阅读' } : { field, status: 'unknown', reason: field === 'license' ? 'conflict' : 'missing' }) };
  });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ArsenalAuthorNotes, { anchor, invoke, locked: false })));
    const button = (label: string) => Array.from(host.querySelectorAll('button')).find(row => row.textContent === label)!;
    await act(async () => button('作者说明与授权').click());
    expect(host.textContent).toContain('未知（说明冲突）');
    expect(host.querySelector('pre')?.textContent).toBe(doc.text);
    expect(host.querySelector('script')).toBeNull();
    const select = host.querySelector<HTMLSelectElement>('select[name=field]')!;
    const input = host.querySelector<HTMLInputElement>('input[name=value]')!;
    await act(async () => {
      select.value = 'rights';
      input.value = '仅阅读';
      host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: { type: 'material-author-record', anchor,
      document: { relativePath: doc.relativePath, sourceVersion: doc.sourceVersion },
      documentDigest: doc.sha256, field: 'rights', value: '仅阅读' } });
    expect(host.textContent).toContain('原文摘录已保留；未改变授权');
    expect(host.textContent).toContain('作者声明（未核验）：仅阅读');
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('invalidates an open author report when the sibling association is detached or restored', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const anchor = { relativePath: '酒楼.fla', sourceVersion: 'source' };
  const file = { relativePath: '酒楼.txt', sourceVersion: 'doc' };
  const doc = { ...file, sha256: 'a'.repeat(64), text: '授权：旧说明', scope: 'same-stem' as const, claims: [] };
  let detached = false;
  const invoke = vi.fn(async (operation: FlaLibraryOperation): Promise<FlaLibraryResult> => {
    if (operation.kind === 'shelf' && operation.action.type === 'material-author') return {
      kind: 'material-author', documents: detached ? [] : [doc], incomplete: false,
      fields: ArsenalAuthorField.options.map(field => ({ field, status: 'unknown', reason: 'missing' })),
    };
    if (operation.kind === 'shelf' && operation.action.type === 'material-detach') detached = true;
    if (operation.kind === 'shelf' && operation.action.type === 'material-attach') detached = false;
    return { kind: 'material-links', materials: [{ ...file, kind: 'description', detached, comparisons: [] }] };
  });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ArsenalMaterialLinks, { anchor, invoke, locked: false })));
    const button = (label: string) => Array.from(host.querySelectorAll('button')).find(row => row.textContent === label)!;
    await act(async () => button('作者说明与授权').click());
    expect(host.querySelector('pre')?.textContent).toBe(doc.text);
    await act(async () => button('关联材料').click());
    await act(async () => button('解除关联').click());
    expect(host.querySelector('pre')).toBeNull();
    expect(button('作者说明与授权').getAttribute('aria-expanded')).toBe('false');
    await act(async () => button('作者说明与授权').click());
    expect(host.textContent).toContain('未找到可读的作者资料。');
    await act(async () => button('恢复关联').click());
    expect(button('作者说明与授权').getAttribute('aria-expanded')).toBe('false');
    await act(async () => button('作者说明与授权').click());
    expect(host.querySelector('pre')?.textContent).toBe(doc.text);
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
