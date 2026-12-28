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
      rows: [...['A', 'B'].map(shotId => ({ shotId, layerId: 'layer-' + shotId, shotName: '镜' + shotId, label: '部件' })),
        { shotId: 'B', layerId: 'protected', shotName: '镜B', label: '手调部件', blocked: '已锁定' }] };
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
    await click('选择所有可返工匹配项');
    await click('建立试演');
    expect(responses).toHaveBeenCalledWith(expect.objectContaining({ kind: 'start', shotIds: ['A', 'B'], variants: [
      { label: '新画稿', operations: [
        expect.objectContaining({ shotId: 'A', input: expect.objectContaining({ targets: [{ layerId: 'layer-A' }] }) }),
        expect.objectContaining({ shotId: 'B', input: expect.objectContaining({ targets: [{ layerId: 'layer-B' }] }) }),
      ] },
    ] }));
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

it.each([true,false])('uses exact paused contact frames on the native replacement path (manual registration: %s)', async (calibrated) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const images = ['original', 'replacement'].map((id, i) => ({ id, kind: 'image' as const, name: id,
    usage: 'prop' as const, width: 8 + (calibrated ? i * 4 : 0), height: 8 + (calibrated ? i * 6 : 0), sha256: 'f'.repeat(64), relativePath: id + '.png', mimeType: 'image/png' as const, keywords: [] }));
  type Task = Parameters<ComponentProps<typeof ShotArtworkReturnControls>['handle']>[0];
  type Action = Parameters<Parameters<Task>[0]>[0];
  const run = vi.fn(async (action: Action): Promise<Record<string, unknown>> => {
    if (action.kind === 'artwork-return-impact') return { revision: 5, referenceOnly: [], dimensions: { old: [8, 8], new: calibrated ? [12, 14] : [8,8] }, rows: [
      { shotId: 'A', layerId: 'prop', shotName: '镜A', label: '道具', ...(!calibrated && {reviewNotice:'原握持尚不能核实，需人工核对'}), reviewFrames: [{ label: '握住', timeMs: 125 }] },
    ] };
    if (action.kind === 'start') return { setId: 'set', candidates: [{ id: 'old' }, { id: 'new' }] };
    if (action.kind === 'preview') return { status: 'previewed' };
    if (action.kind === 'confirm') return { status: 'confirmed', directorReviewStatus: 'recorded' };
    throw Error('unexpected');
  });
  let settled: Promise<void> | undefined;
  const click = async (text: string) => { const button = [...host.querySelectorAll('button')].find(btn => btn.textContent === text)!;
    expect(button.disabled).toBe(false); await act(async () => { button.click(); await settled; }); };
  try {
    await act(async () => root.render(createElement(ShotArtworkReturnControls, { assets: images, revision: 5, pending: false, handle: task => { settled = task(run); } })));
    await act(async () => [...host.querySelectorAll('select')].forEach((select, index) => { select.value = images[index]!.id; select.dispatchEvent(new Event('change', { bubbles: true })); }));
    const detail = host.querySelector('details details')! as HTMLDetailsElement;
    if(calibrated) {
      await act(async () => { detail.open = true; detail.dispatchEvent(new Event('toggle')); });
      const values = ['1,2', '4,2', '4,6', '7,6'];
      await act(async () => [...detail.querySelectorAll('input')].forEach((input, i) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input, values[i]); input.dispatchEvent(new Event('input', { bubbles: true }));
      }));
    }
    const expectedCalibration = calibrated ? {calibration:{ original: [{ x: 1, y: 2 }, { x: 4, y: 2 }], replacement: [{ x: 4, y: 6 }, { x: 7, y: 6 }] }} : {};
    await click('查找同源镜头');
    if(!calibrated) expect(host.textContent).toContain('需人工核对');
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ kind: 'artwork-return-impact', input: { originalAssetId: 'original', replacementAssetId: 'replacement',
      ...expectedCalibration } }));
    await act(() => host.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    await click('建立试演');
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ kind: 'start', variants: [{ label: '新画稿', operations: [{ name: 'shot.artwork-return', shotId: 'A',
      input: {originalAssetId:'original',replacementAssetId:'replacement', targets: [{ layerId: 'prop' }], ...expectedCalibration } }] }] }));
    const confirm=()=>[...host.querySelectorAll('button')].find(row=>row.textContent==='采用所选 1 镜')!;
    expect(confirm().disabled).toBe(true);
    await click('原画 · 握住');
    expect(confirm().disabled).toBe(true);
    await click('新画稿 · 握住');
    expect(run).toHaveBeenCalledWith({ kind: 'preview', setId: 'set', candidateId: 'new', shotId: 'A', auditLocation: { revision: 5, timeMs: 125, layerIds: ['prop'] } });
    await click('采用所选 1 镜');
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ kind: 'confirm', setId: 'set', candidateId: 'new' }));
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});
