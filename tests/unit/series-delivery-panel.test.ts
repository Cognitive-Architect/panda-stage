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
    if (action.kind === 'preview') return SeriesDeliveryResponseSchema.parse({ ok: true, value: { batchId: action.batch.batchId,
      results: [{ jobId: crypto.randomUUID(), projectRoot: 'D:/Copy.pandastage', projectName: '一集副本', sequenceName: '正片',
        presetName: '竖版', format: 'mp4', error: 'DISK_FULL', diagnosticCode: 'ENOSPC' }] } });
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
    expect(host.textContent).toContain('一集副本 · 正片 · 竖版 · MP4 · 磁盘空间不足');
    expect(host.textContent).not.toContain('DISK_FULL');
    const technical = Array.from(host.querySelectorAll('details')).find(details => details.querySelector('summary')?.textContent === '技术详情');
    expect(technical?.open).toBe(false);
    expect(technical?.querySelector('code')?.textContent).toBe('ENOSPC');
    await write(field('已保存工程路径，每行一个'), 'D:/One.pandastage\nD:/Copy.pandastage');
    await act(async () => button('读取已保存工程与序列').click());
    await act(async () => button('预览输出路径和冲突').click());
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'preview', batch: expect.objectContaining({
      sources: [
        expect.objectContaining({ projectId, projectRoot: 'D:/One.pandastage', sequenceId: main }),
        expect.objectContaining({ projectId, projectRoot: 'D:/Copy.pandastage', sequenceId: main }),
      ],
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

it('keeps an unconfirmed retarget receipt on refresh, but drops the draft on a batch change', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const projectId = crypto.randomUUID(), batchA = crypto.randomUUID(), batchB = crypto.randomUUID();
  const jobs = [crypto.randomUUID(), crypto.randomUUID()];
  const request = vi.fn(async (action: SeriesDeliveryAction) => {
    if (action.kind === 'retarget') return { ok: false, message: '模拟同一操作的回执丢失' };
    if (action.kind !== 'status') throw new Error('Unexpected operation');
    const index = action.batchId === batchA ? 0 : 1;
    return { ok: true, value: { items: [{ jobId: jobs[index], projectId, projectName: index ? '乙' : '甲', state: 'paused',
      series: { batchId: action.batchId, sourceUpdatedAt: '2026-12-16T00:00:00Z' },
      outputPath: index ? 'D:/b.mp4' : 'D:/a.mp4' }] } };
  });
  vi.stubGlobal('pandaStage', { exportPreparation: { seriesDelivery: request } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const button = (text: string) => Array.from(host.querySelectorAll('button')).find(item => item.textContent === text);
  const write = async (label: string, value: string) => act(async () => {
    const input = Array.from(host.querySelectorAll('label')).find(item => item.textContent?.startsWith(label))!.querySelector('input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  try {
    await act(async () => root.render(createElement(SeriesDeliveryPanel)));
    await write('交付批次 ID', batchA);
    await act(async () => button('查看批次')!.click());
    await act(async () => button('仅给这份换目标')!.click());
    await write('新路径', 'D:/replacement.mp4');
    expect(button('确认安全目标并重试')?.disabled).toBe(false);
    await act(async () => button('确认安全目标并重试')!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('回执丢失');
    await act(async () => button('查看批次')!.click());
    expect(button('确认安全目标并重试')?.disabled).toBe(false);
    await act(async () => button('确认安全目标并重试')!.click());
    const attempts = request.mock.calls.map(([action]) => action).filter(action => action.kind === 'retarget');
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toEqual(attempts[1]);
    expect(attempts[1]?.request.outputPath).toBe('D:/replacement.mp4');
    await write('交付批次 ID', batchB);
    await act(async () => button('查看批次')!.click());
    expect(host.textContent).toContain('D:/b.mp4');
    expect(button('确认安全目标并重试')).toBeUndefined();
    expect(request.mock.calls.map(([action]) => action.kind)).toEqual(['status', 'retarget', 'status', 'retarget', 'status']);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('requires a different master confirmation for every saved cut, range and output profile', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const projectId = crypto.randomUUID(), cut = crypto.randomUUID();
  let savedSignature = 'a'.repeat(64);
  const request = vi.fn(async (action: SeriesDeliveryAction) => {
    if (action.kind === 'list-source') return { ok: true, value: {
      root: action.root, projectId, name: '一集', updatedAt: '2026-12-16T00:00:00Z', sourceSignature: savedSignature,
      sequences: [{ id: cut, name: '正片', selectedRange: { startMs: 1000, endMs: 2000 } }],
    } };
    if (action.kind === 'preview') return { ok: true, value: { batchId: action.batch.batchId, results: [] } };
    throw Error('Unexpected operation');
  });
  vi.stubGlobal('pandaStage', { exportPreparation: { seriesDelivery: request } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const button = (name: string) => [...host.querySelectorAll('button')].find(item => item.textContent === name)!;
  const label = (name: string) => [...host.querySelectorAll('label')].find(item => item.textContent?.startsWith(name))!;
  const click = async (item: HTMLElement) => act(async () => item.click());
  const input = (name: string) => label(name).querySelector('input')!;
  const last = () => {
    const action = request.mock.lastCall?.[0];
    if (action?.kind !== 'preview') throw Error('No preview request');
    return action.batch.sources[0]!.presets.map(row => [row.label, row.approval?.kind]);
  };
  try {
    await act(async () => root.render(createElement(SeriesDeliveryPanel, { roots: ['D:/One.pandastage'] })));
    await click(button('读取已保存工程与序列'));
    await act(async () => {
      const directory = input('输出目录');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(directory, 'D:/Output');
      directory.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(input('输出竖版'));
    await click(input('确认横版为本机母版'));
    await click(button('预览输出路径和冲突'));
    expect(last()).toEqual([['横版', 'master']]);

    await click(input('输出竖版'));
    await click(button('预览输出路径和冲突'));
    expect(last()).toEqual([['横版', 'master'], ['竖版', 'rough-cut']]);

    await click(input('只交付保存的选区'));
    await click(button('预览输出路径和冲突'));
    expect(last()).toEqual([['横版', 'rough-cut'], ['竖版', 'rough-cut']]);
    await click(input('确认横版为本机母版'));
    await act(async () => {
      const fps = label('帧率').querySelector('select')!;
      fps.value = '30';
      fps.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click(button('预览输出路径和冲突'));
    expect(last()).toEqual([['横版', 'rough-cut'], ['竖版', 'rough-cut']]);

    await click(input('确认横版为本机母版'));
    savedSignature = 'b'.repeat(64);
    await click(button('读取已保存工程与序列'));
    await click(button('预览输出路径和冲突'));
    expect(last()).toEqual([['横版', 'rough-cut'], ['竖版', 'rough-cut']]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('retains per-delivery handback receipts and only offers trace for the verified row', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const [{ DEFAULT_EXPORT_OUTPUT_CONFIGURATION }, { QueueReceiptSchema }] = await Promise.all([
    import('../../src/shared/export-output-profile'), import('../../src/shared/export-queue'),
  ]);
  const batchId = crypto.randomUUID();
  const rows = ['甲集', '乙集'].map((projectName, index) => QueueReceiptSchema.parse({
    jobId: crypto.randomUUID(), projectName, projectId: crypto.randomUUID(), revision: 0,
    capturedAt: '2026-12-20T00:00:00.000Z', dirty: false, outputPath: 'D:/' + projectName + '.mp4',
    state: 'completed', format: 'mp4', attempts: 1,
    series: { batchId, requestFingerprint: 'a'.repeat(64), projectRoot: 'D:/' + projectName + '.pandastage',
      sourceUpdatedAt: '2026-12-20T00:00:00.000Z', sourceSignature: 'b'.repeat(64), sequenceName: '正片',
      presetId: crypto.randomUUID(), presetName: '横版', output: DEFAULT_EXPORT_OUTPUT_CONFIGURATION,
      libraryVersions: [], productionOrder: index, priority: index },
  }));
  let masterRechecks = 0;
  let failRecheck: (() => void) | undefined;
  const request = vi.fn(async (action: SeriesDeliveryAction) => {
    if (action.kind === 'status') return { ok: true, value: { items: rows } };
    if (action.kind !== 'inspect-artifact') throw new Error('Unexpected operation');
    const row = rows.find(candidate => candidate.jobId === action.jobId)!;
    const good = row === rows[1];
    if (good && ++masterRechecks === 2) return await new Promise<{ ok: false; message: string }>(resolve => {
      failRecheck = () => resolve({ ok: false, message: '交付任务已变化，请重新核对这一份。' });
    });
    return SeriesDeliveryResponseSchema.parse({ ok: true, value: { jobId: row.jobId, state: row.state,
      outputPath: row.outputPath, series: row.series, verification: good ? 'verified' : 'changed-or-unavailable',
      ...(good && { media: { width: 64, height: 36, fps: 24, durationMs: 250, video: 'h264', audio: 'aac', frames: 6, warnings: [] } }),
      handback: { savedProject: { status: good ? 'missing' : 'frozen-version' },
        file: good ? 'original-verified' : 'missing', disposition: good ? 'local-master' : 'rough-cut',
        audioTrack: good ? 'recorded-present' : 'unknown', listening: 'unverified', unresolvedAnchors: 'not-certified' },
    } });
  });
  vi.stubGlobal('pandaStage', { exportPreparation: { seriesDelivery: request } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const btn = (label: string) => [...host.querySelectorAll('button')].filter(item => item.textContent === label);
  try {
    await act(async () => root.render(createElement(SeriesDeliveryPanel, {
      renderTrace: inspection => createElement('span', { 'data-frozen-trace': inspection.jobId }, '回查冻结出镜'),
    })));
    await act(async () => btn('查看批次')[0]!.click());
    await act(async () => btn('核对本集交回')[0]!.click());
    expect(host.textContent).toContain('影片文件缺失');
    expect(host.textContent).toContain('保存版与此任务的冻结来源一致');
    expect(host.querySelector('[data-frozen-trace]')).toBeNull();
    await act(async () => btn('核对本集交回')[1]!.click());
    expect(host.querySelectorAll('[aria-label="本机交回检查"]')).toHaveLength(2);
    expect(host.textContent).toContain('缺少原生工程');
    expect(host.textContent).toContain('影片文件缺失');
    expect(host.querySelector('[data-frozen-trace]')?.getAttribute('data-frozen-trace')).toBe(rows[1]!.jobId);
    await act(async () => btn('核对本集交回')[1]!.click());
    expect(host.querySelector('[data-frozen-trace]')).toBeNull();
    expect(host.querySelectorAll('[aria-label="本机交回检查"]')).toHaveLength(1);
    expect(host.textContent).toContain('影片文件缺失');
    await act(async () => failRecheck!());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('交付任务已变化');
    expect(host.querySelector('[data-frozen-trace]')).toBeNull();
    expect(host.textContent).not.toContain('缺少原生工程');
    expect(host.textContent).toContain('影片文件缺失');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
