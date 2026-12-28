// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ArsenalDossier } from '../../src/renderer/features/assets/ArsenalDossier';
import { arsenalDossierFields, type FlaLibraryOperation, type FlaLibraryResult } from '../../src/shared/fla-library-api';

it('displays unknown until typed evidence is entered and sends correction against the exact previous record', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const anchor = { relativePath: '椅子.png', sourceVersion: 'v1' };
  type Report = Extract<FlaLibraryResult, { kind: 'material-dossier' }>;
  let current: NonNullable<Report['fields'][number]['current']> | undefined;
  const history: NonNullable<Report['fields'][number]['current']>[] = [];
  const invoke = vi.fn(async (operation: FlaLibraryOperation): Promise<FlaLibraryResult> => {
    if (operation.kind === 'shelf' && operation.action.type === 'material-dossier-record') {
      const action = operation.action;
      if (current) history.push(current);
      current = { id: '00000000-0000-4000-8000-00000000000' + (history.length + 1),
        entry: action.entry, basis: action.basis, note: action.note, enteredBy: 'director', recordedAt: 1,
        ...(action.priorId && { priorId: action.priorId }) };
      return { kind: 'material-dossier-recorded' };
    }
    return { kind: 'material-dossier', category: 'prop', previousVersionRecords: 0, previous: [],
      fields: arsenalDossierFields.prop.map(field => field === 'seatHeightPx' && current
        ? { field, status: current.basis, current, history: [...history] } : { field, status: 'unknown', history: [] }) };
  });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ArsenalDossier, { anchor, invoke, locked: false })));
    const button = (label: string) => Array.from(host.querySelectorAll('button')).find(row => row.textContent === label)!;
    await act(async () => button('能力档案').click());
    expect(host.querySelectorAll('dd')).toHaveLength(5);
    expect(host.textContent).toContain('未知（未记录）');
    const enter = async (value: string, note: string) => act(async () => {
      host.querySelector<HTMLInputElement>('input[name=value]')!.value = value;
      host.querySelector<HTMLInputElement>('input[name=note]')!.value = note;
      host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await enter('42', '量取坐面');
    expect(host.textContent).toContain('42 · 导演观察记录');
    await enter('46', '修正测量');
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: { type: 'material-dossier-record', anchor, category: 'prop',
      entry: { field: 'seatHeightPx', value: 46 }, basis: 'observed', note: '修正测量', priorId: '00000000-0000-4000-8000-000000000001' } });
    expect(host.textContent).toContain('46 · 导演观察记录');
    expect(host.textContent).toContain('此前依据 · 1 条');
    expect(host.textContent).toContain('42 · 导演观察记录');
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
