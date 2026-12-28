// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ArsenalActor } from '../../src/renderer/features/assets/ArsenalActor';
import type { Invoke } from '../../src/renderer/features/assets/FlaPictureGrid';

it('switches the actual native profile ordering while leaving adoption to an explicit choice', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const anchor = { relativePath: 'a.fla', sourceVersion: 'v1', libraryItemName: '剑客 背面', code: '11111111' };
  const first = { ...anchor, variant: '背面' }, alternative = { ...anchor, libraryItemName: '剑客 挥剑', code: '22222222', variant: '挥剑' };
  const invoke = vi.fn<Invoke>(async op => op.kind === 'profile' ? {
    kind: 'profile', label: '剑客', total: 2, next: null, items: op.purpose === 'variant' ? [alternative, first] : [first, alternative],
    ...(op.purpose ? { purpose: op.purpose, rankingBasis: op.purpose === 'variant' ? 'different-author-name-first' : 'exact-selected-first' } : {}),
  } : null);
  const pick = vi.fn(), host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ArsenalActor, { anchor, selected: anchor,
      busy: false, query: '', invoke, onPick: pick, onClose: vi.fn() })));
    expect(host.querySelector('[data-profile-code]')?.getAttribute('data-profile-code')).toBe(anchor.code);
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="造型排序目的"]')!;
    await act(async () => { select.value = 'variant'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(invoke).toHaveBeenCalledWith(expect.objectContaining({ kind: 'profile', code: anchor.code, purpose: 'variant', offset: 0 }));
    expect(host.querySelector('[data-profile-code]')?.getAttribute('data-profile-code')).toBe(alternative.code);
    expect(host.textContent).toContain('身份和动作仍需核对');
    expect(pick).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-profile-code="22222222"]')!.click());
    expect(pick).toHaveBeenCalledWith(expect.objectContaining({ code: '22222222', sourceVersion: 'v1' }));
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
