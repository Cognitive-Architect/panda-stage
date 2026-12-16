// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SeriesDeliveryPanel } from '../../src/renderer/shell/SeriesDeliveryPanel';
import type { SeriesDeliveryAction } from '../../src/shared/series-delivery-api';
import { SeriesDeliveryResponseSchema } from '../../src/shared/series-delivery-response';

it('rejects a success envelope without any defined series reply', () => {
  expect(SeriesDeliveryResponseSchema.safeParse({ ok: true, value: {} }).success).toBe(false);
  expect(SeriesDeliveryResponseSchema.safeParse({ ok: true, value: { batchId: crypto.randomUUID(),
    results: [{ jobId: crypto.randomUUID(), error: 'x' }] } }).success).toBe(false);
});

it('keeps same-project cuts independent and invalidates previous sources when paths change', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const projectId = crypto.randomUUID(), main = crypto.randomUUID(), teaser = crypto.randomUUID();
  const request = vi.fn(async (action: SeriesDeliveryAction) => {
    if (action.kind === 'list-source') return SeriesDeliveryResponseSchema.parse({ ok: true, value: {
      root: action.root, projectId, name: '一集', updatedAt: '2026-12-16T00:00:00Z', sequences: [
        { id: main, name: '正片', selectedRange: { startMs: 1000, endMs: 2000 } }, { id: teaser, name: '预告' },
      ],
    } });
    if (action.kind === 'preview') return SeriesDeliveryResponseSchema.parse({ ok: true, value: { batchId: action.batch.batchId, results: [] } });
    throw new Error('Unexpected operation');
  });
  vi.stubGlobal('pandaStage', { exportPreparation: { seriesDelivery: request } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const button = (text: string) => Array.from(host.querySelectorAll('button')).find(item => item.textContent === text)!;
  const field = (text: string) => Array.from(host.querySelectorAll('label')).find(item => item.textContent?.startsWith(text))!
    .querySelector('input, textarea')! as HTMLInputElement | HTMLTextAreaElement;
  const write = async (input: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  try {
    await act(async () => root.render(createElement(SeriesDeliveryPanel, { roots: ['D:/One.pandastage'] })));
    await act(async () => button('读取已保存工程与序列').click());
    await act(async () => button('再交付本工程另一剪法').click());
    await act(async () => (field('只交付保存的选区（1–2 秒）') as HTMLInputElement).click());
    await write(field('输出目录'), 'D:/Output');
    await act(async () => button('预览输出路径和冲突').click());
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'preview', batch: expect.objectContaining({
      sources: [expect.objectContaining({ projectId, sequenceId: main, selectedRange: true }),
        expect.objectContaining({ projectId, sequenceId: teaser, selectedRange: undefined })],
    }) }));
    await write(field('已保存工程路径，每行一个'), 'D:/Changed.pandastage');
    expect(button('预览输出路径和冲突').disabled).toBe(true);
    expect(host.querySelectorAll('select').length).toBe(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
