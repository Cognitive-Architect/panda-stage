// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { SeriesBatchAction, SeriesBatchReceipt } from '../../src/shared/series-production-api';
import { SeriesBatchPanel } from '../../src/renderer/shell/SeriesBatchPanel';

it('keeps a takeover refresh when an older background batch response finally arrives', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const episodeId = crypto.randomUUID(), projectId = crypto.randomUUID(), batchId = crypto.randomUUID();
  const operationId = crypto.randomUUID(), projectRoot = 'episode.pandastage';
  const finished = { episodeId, projectId, projectRoot, operationId, projectUpdatedAt: 'saved',
    name: '第一集', state: 'completed' as const, productionOrder: 1, storyStart: 0, storyEnd: 1 };
  const totals = (available: number) => [{ metric: { kind: 'model-call' as const }, limit: 10, used: 0, reserved: 10 - available,
    unknown: 0, available, episodeHeadroom: available }];
  const authority = { authority: 'local-single-main' as const, external: 'paused' as const };
  const receipt = (available: number): SeriesBatchReceipt => ({
    batchId, templateVersionId: 'v1', episodes: [finished, { ...finished, episodeId: crypto.randomUUID(), name: '第二集', state: 'running' }],
    quota: { ...authority, providerInvocations: 0, batch: totals(available),
      episodes: [{ episodeId, authorizedForLocalAllocation: true, totals: totals(available) }], operations: [] },
  });
  const stale = receipt(10), current = receipt(4);
  const takeover: NonNullable<SeriesBatchReceipt['takeover']> = {
    authority: 'local-desktop', episodeId, projectId, originalOperationId: operationId, originalInput: { script: '原剧本保留', allowPartial: true },
    priorOperationIds: [], state: 'completed', next: 'review-saved-edits',
    saved: { updatedAt: 'saved', previousReceiptAt: 'saved', state: 'matches-receipt', shotIds: [] },
    historicalGaps: [], quota: { ...authority, totals: totals(4), operations: [] },
  };
  let release!: (value: { ok: true; value: SeriesBatchReceipt }) => void;
  const slow = new Promise<{ ok: true; value: SeriesBatchReceipt }>(resolve => { release = resolve; });
  let status = 0;
  const call = vi.fn(async (action: SeriesBatchAction) => {
    if (action.kind === 'takeover') return { ok: true, value: { ...current, episodes: [], takeover } };
    if (++status === 2) return slow;
    return { ok: true, value: status === 1 ? stale : current };
  });
  vi.stubGlobal('pandaStage', { project: { seriesProduction: call } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const click = async (label: string) => act(async () =>
    [...host.querySelectorAll('button')].find(button => button.textContent === label)!.click());
  try {
    await act(async () => root.render(createElement(SeriesBatchPanel, {
      directory: 'D:/episodes', template: { templateRoot: 'template.pandastage', name: '模板', shotCount: 1, assetCount: 0, characterCount: 0 },
      defaults: { resourceMode: 'independent', bindings: {}, storyNote: undefined }, onOpen: vi.fn(),
    })));
    await act(async () => {
      const panel = host.querySelector('details')!;
      panel.open = true;
      panel.dispatchEvent(new Event('toggle'));
    });
    await click('查询批次');
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    expect(status).toBe(2);
    await click('查看本集交接');
    expect(status).toBe(3);
    expect(host.textContent).toContain('可分配 4 / 10');
    expect(host.textContent).toContain('原剧本保留');
    await act(async () => release({ ok: true, value: stale }));
    expect(host.textContent).toContain('可分配 4 / 10');
    expect(host.textContent).not.toContain('可分配 10 / 10');
    expect(host.textContent).toContain('原剧本保留');
  } finally {
    await act(async () => root.unmount());
    host.remove(); vi.useRealTimers(); vi.unstubAllGlobals();
  }
});
