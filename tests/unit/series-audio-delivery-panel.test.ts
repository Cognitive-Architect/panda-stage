// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SeriesAudioDeliveryPanel } from '../../src/renderer/shell/SeriesAudioDeliveryPanel';
import type { SeriesDeliveryAction } from '../../src/shared/series-delivery-api';

it('previews and explicitly submits only the chosen saved sequence audio buses', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const sequenceId = crypto.randomUUID();
  const source = { root: '/projects/team.pandastage', name: '场景', projectId: crypto.randomUUID(),
    updatedAt: '2026-12-01T07:00:00Z', sourceSignature: 'a'.repeat(64), sequences: [{ id: sequenceId, name: '对话' }] };
  const request = vi.fn(async (action: SeriesDeliveryAction) => action.kind === 'audio-stems'
    ? { ok: true, value: { batchId: action.batchId, results: [] } }
    : { ok: false, message: 'Unexpected route' });
  vi.stubGlobal('pandaStage', { exportPreparation: { seriesDelivery: request } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const button = (text: string) => Array.from(host.querySelectorAll('button')).find(item => item.textContent === text)!;
  try {
    await act(async () => root.render(createElement(SeriesAudioDeliveryPanel, {
      source, sequenceId, directory: '/deliveries', selectedRange: true,
    })));
    expect(button('冻结并提交选定音轨').disabled).toBe(true);
    for (const text of ['拟音', '环境', '音乐']) {
      const checkbox = [...host.querySelectorAll('label')].find(item => item.textContent === text)!.querySelector('input')!;
      await act(async () => checkbox.click());
    }
    await act(async () => button('核对分轨目标').click());
    const [first] = request.mock.calls.map(([action]) => action);
    expect(first).toMatchObject({ kind: 'audio-stems', mode: 'preview', projectRoot: source.root, sequenceId,
      expectedSourceSignature: source.sourceSignature, selectedRange: true, buses: ['dialogue', 'mix'] });
    await act(async () => button('冻结并提交选定音轨').click());
    expect(request).toHaveBeenLastCalledWith({ ...first, mode: 'submit' });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
