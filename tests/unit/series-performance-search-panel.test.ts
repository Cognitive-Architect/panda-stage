// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SeriesPerformanceSearchPanel } from '../../src/renderer/shell/SeriesPerformanceSearchPanel';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it('keeps search text while invalidating displayed and unfinished observations on a permission change', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const invoke = vi.fn();
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: invoke } });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const props = {
    editor: { projectRoot: '/example.pandastage', projectId: 'project', revision: 0, openInstanceId: 7, episodeId: 'target' },
    seriesId: 'series', episodeId: 'target', onSourceInvalidated: vi.fn(),
  };
  const mount = (permissionEpoch: number) =>
    act(async () => root.render(createElement(SeriesPerformanceSearchPanel, { ...props, permissionEpoch })));
  const found = { ok: true, data: { rows: [{
    sourceEpisodeId: 'source', episodeLabel: '原剧', projectId: 'source-project', resourceRecordId: 'action',
    purpose: '练习片段', reason: '理由', conditions: '室内', scope: 'series', status: 'verified',
    source: { actorName: '演员', layerName: '角色图层', shotName: '旧镜', actionName: '走路',
      startMs: 100, endMs: 200, identities: [], expressionEventCount: 0,
      context: { manualCameraAtStart: { zoom: 1 }, authoredAudio: [{ name: '脚步' }],
        occurrence: { startMs: 100, token: 'approved-example' } } },
  }], nextOffset: null, sourceOffset: 0, nextSourceOffset: null } };
  const submit = () => act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true })));
  try {
    await mount(0);
    const field = container.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '练习');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    invoke.mockResolvedValueOnce(found);
    await submit();
    expect(container.textContent).toContain('音轨 脚步');
    expect(container.textContent).toContain('理由 · 适用条件：室内');
    invoke.mockResolvedValueOnce({ ...found, data: { ...found.data, rows: found.data.rows.map(row => ({
      ...row, purpose: '', reason: '同一事实', conditions: ' 同一事实 ',
    })) } });
    await submit();
    expect(container.textContent?.match(/同一事实/gu)).toHaveLength(1);
    const still = deferred<{ ok: true; data: { png: string } }>();
    invoke.mockReturnValueOnce(still.promise);
    const readFrame = [...container.querySelectorAll('button')].find(row => row.textContent === '回看这次出镜首帧')!;
    await act(async () => readFrame.click());

    await mount(1);
    expect(container.textContent).not.toContain('音轨 脚步');
    expect(field.value).toBe('练习');
    await act(async () => still.resolve({ ok: true, data: { png: 'data:image/png;base64,fixture' } }));
    expect(container.querySelector('img')).toBeNull();

    const search = deferred<typeof found>();
    invoke.mockReturnValueOnce(search.promise);
    await submit();
    await mount(2);
    await act(async () => search.resolve(found));
    expect(container.textContent).not.toContain('可核对');
    expect(field.value).toBe('练习');
    invoke.mockResolvedValueOnce(found);
    await submit();
    expect(container.textContent).toContain('可核对');

    invoke.mockResolvedValueOnce({ ok: false, code: 'REVISION_CONFLICT', message: '认可已失效，请重新查找。' });
    await act(async () => [...container.querySelectorAll('button')].find(row => row.textContent === '回看这次出镜首帧')!.click());
    expect(container.textContent).toContain('认可已失效，请重新查找。');
    expect(container.textContent).not.toContain('可核对');
    expect(container.textContent).not.toContain('音轨 脚步');
    expect(field.value).toBe('练习');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
