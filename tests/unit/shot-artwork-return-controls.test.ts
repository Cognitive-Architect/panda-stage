// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ShotArtworkReturnControls } from '../../src/renderer/shell/ShotArtworkReturnControls';

it('opens both art versions of each selected shot without remounting or losing the grouped selection', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  type Task = Parameters<ComponentProps<typeof ShotArtworkReturnControls>['handle']>[0];
  type Action = Parameters<Parameters<Task>[0]>[0];
  const responses = vi.fn(async (action: Action): Promise<Record<string, unknown>> => {
    if (action.kind === 'artwork-return-impact') return { revision: 3, referenceOnly: [], dimensions: { old: [8, 8], new: [8, 8] },
      rows: ['A', 'B'].map(shotId => ({ shotId, layerId: 'layer-' + shotId, shotName: '镜' + shotId, label: '部件' })) };
    if (action.kind === 'start') return { setId: 'set', candidates: [{ id: 'old' }, { id: 'new' }] };
    if (action.kind === 'preview') return { status: 'previewed', shotId: action.shotId };
    if (action.kind === 'confirm') return { directorReviewStatus: 'recorded' };
    throw new Error('Unexpected action');
  });
  const images = ['original', 'replacement'].map(id => ({ id, kind: 'image' as const, name: id,
    usage: 'prop' as const, width: 8, height: 8, sha256: 'f'.repeat(64), relativePath: id + '.png', mimeType: 'image/png' as const, keywords: [] }));
  let settled: Promise<void> | undefined;
  const click = async (name: string, parent: ParentNode = host) => {
    const button = [...parent.querySelectorAll('button')].find(item => item.textContent === name);
    expect(button).toBeDefined();
    expect(button?.disabled).toBe(false);
    await act(async () => { button!.click(); await settled; });
  };
  try {
    await act(async () => root.render(createElement(ShotArtworkReturnControls, {
      assets: images, revision: 3, pending: false,
      handle: task => { settled = task(responses); },
    })));
    await act(async () => {
      [...host.querySelectorAll('select')].forEach((select, index) => {
        select.value = images[index]!.id;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    });
    await click('查找同源镜头');
    const checkboxes = [...host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
    await act(async () => checkboxes[0]!.click());
    await act(async () => checkboxes[2]!.click());
    await click('建立试演');
    const rows = [...host.querySelectorAll('.rehearsal-workbench-row')].slice(1);
    expect(rows).toHaveLength(2);
    await click('原画', rows[0]); await click('新画稿', rows[0]);
    expect([...host.querySelectorAll('button')].find(button => button.textContent === '采用所选 2 镜')?.disabled).toBe(true);
    await click('原画', rows[1]); await click('新画稿', rows[1]);
    await click('采用所选 2 镜');
    expect(responses.mock.calls.map(([a]) => a).filter(a => a.kind === 'preview')).toMatchObject([
      { shotId: 'A', candidateId: 'old' }, { shotId: 'A', candidateId: 'new' },
      { shotId: 'B', candidateId: 'old' }, { shotId: 'B', candidateId: 'new' },
    ]);
    expect(responses).toHaveBeenCalledWith(expect.objectContaining({ kind: 'confirm', setId: 'set', candidateId: 'new' }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
