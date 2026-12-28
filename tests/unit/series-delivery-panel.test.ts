// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SeriesDeliveryPanel } from '../../src/renderer/shell/SeriesDeliveryPanel';
import { ExportQueueDialog } from '../../src/renderer/shell/ExportQueueDialog';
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
    media: { width: 64, height: 36, fps: 24, durationMs: 250, video: 'h264', audio: 'aac', frames: 6, warnings: [] },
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
      ...(action.audioWindow && { attempts: row.attempts, audioWindow: { ...action.audioWindow, thresholdDbfs: -50,
        status: 'below-threshold', sampleRate: 48000, sampleCount: 12000, peakDbfs: null } }),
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
    await act(async () => btn('核对最后一秒声音')[1]!.click());
    expect(request).toHaveBeenLastCalledWith({ kind: 'inspect-artifact', jobId: rows[1]!.jobId,
      audioWindow: { startMs: 0, endMs: 250 } });
    expect(host.textContent).toContain('完整实测样本低于静音阈值');
    expect(host.textContent).toContain('其他范围、内容及实际听感未核对');

  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('selects one offered saved audition without touching the sibling cut or submitting before its own preview', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const [projectId, main, teaser, occurrenceId, shotId, takeA, takeB] = Array.from({ length: 7 }, () => crypto.randomUUID()) as
    [string, string, string, string, string, string, string];
  let signature = 'a'.repeat(64);
  let auditionEvidence: 'conflict' | 'wrong-take' | 'correct' = 'conflict';
  const request = vi.fn(async (action: SeriesDeliveryAction) => {
    if (action.kind === 'list-source') return SeriesDeliveryResponseSchema.parse({ ok: true, value: {
      root: action.root, projectId, name: '一集', updatedAt: '2026-12-20T00:00:00Z', sourceSignature: signature,
      sequences: [{ id: main, name: '正片', temporaryTakes: [
        { occurrenceId, shotId, shotName: '踢空', occurrenceNumber: 2, takeId: takeA, takeName: '先呆一秒' },
        { occurrenceId, shotId, shotName: '踢空', occurrenceNumber: 2, takeId: takeB, takeName: '反应快' },
      ] }, { id: teaser, name: '预告' }],
    } });
    if (action.kind === 'preview' || action.kind === 'submit') return SeriesDeliveryResponseSchema.parse({ ok: true, value: {
      batchId: action.batch.batchId,
      results: action.batch.sources.flatMap(source => source.presets.map(preset => ({ jobId: crypto.randomUUID(), projectId,
        projectName: '一集', durationMs: 2000, outputPath: 'D:/Output/clip-' + preset.id + '.mp4',
        conflict: Boolean(source.temporaryTake) && auditionEvidence === 'conflict',
        series: { batchId: action.batch.batchId, requestFingerprint: 'c'.repeat(64), projectRoot: source.projectRoot,
          sourceUpdatedAt: source.expectedUpdatedAt, sourceSignature: source.expectedSourceSignature, sequenceId: source.sequenceId,
          sequenceName: '剪法', presetId: preset.id, presetName: preset.label, profileId: preset.profileId,
          approval: preset.approval, selectedRange: source.selectedRange,
          productionOrder: 1, priority: 0, libraryVersions: [], output: preset.output,
          ...(source.temporaryTake ? { temporaryTake: { ...source.temporaryTake,
            takeId: auditionEvidence === 'wrong-take' ? takeB : source.temporaryTake.takeId,
            takeName: '候选', shotId, status: 'unresolved' } } : {}),
        },
      }))),
    } });
    throw new Error('Unexpected operation');
  });
  vi.stubGlobal('pandaStage', { exportPreparation: { seriesDelivery: request } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll('button')].find(row => row.textContent === text)!;
  const dialogField = (label: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!;
  const choose = async (select: HTMLSelectElement, value: string) => act(async () => {
    select.value = value; select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const write = async (input: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const click = (node: HTMLElement) => act(async () => node.click());
  const masters = () => [...host.querySelectorAll('label')].filter(row => row.textContent?.startsWith('确认横版为本机母版'))
    .map(row => row.querySelector('input')!);
  try {
    await act(async () => root.render(createElement(SeriesDeliveryPanel, { roots: ['D:/Episode.pandastage'] })));
    await click(button('读取已保存工程与序列'));
    await click(button('再交付本工程另一剪法'));
    await click(masters()[0]!);
    await click(masters()[1]!);
    const menu = dialogField('未决出镜试映').querySelector('select')!;
    expect([...menu.options].map(item => item.textContent)).toEqual(expect.arrayContaining([
      '沿用保存剪法', '出镜 2 · 踢空 · 先呆一秒', '出镜 2 · 踢空 · 反应快',
    ]));
    await choose(menu, occurrenceId + ':' + takeA);
    expect(masters()).toHaveLength(1);
    expect(masters()[0]!.checked).toBe(true);
    await write(dialogField('输出目录').querySelector('input')!, 'D:/Output');
    expect(button('预览输出路径和冲突').disabled).toBe(true);
    expect(button('冻结并提交').disabled).toBe(true);
    expect(request.mock.calls.filter(([action]) => action.kind !== 'list-source')).toHaveLength(0);
    await write(dialogField('仍待定的原因').querySelector('input')!, '需要试听停顿');
    await click(button('预览输出路径和冲突'));
    expect(button('冻结并提交').disabled).toBe(true); // sibling ready, this audition has a conflict
    auditionEvidence = 'wrong-take';
    await click(button('预览输出路径和冲突'));
    expect(button('冻结并提交').disabled).toBe(true); // same row but not the requested take
    auditionEvidence = 'correct';
    await click(button('预览输出路径和冲突'));
    expect(button('冻结并提交').disabled).toBe(false);
    const sent = request.mock.lastCall![0];
    expect(sent).toMatchObject({ kind: 'preview', batch: { sources: [
      { sequenceId: main, expectedSourceSignature: signature, temporaryTake: { occurrenceId, takeId: takeA, reason: '需要试听停顿' },
        presets: [{ approval: { kind: 'rough-cut' }, output: { audio: true } }, { approval: { kind: 'rough-cut' } }] },
      { sequenceId: teaser, presets: [{ approval: { kind: 'master', approved: true } }, { approval: { kind: 'rough-cut' } }] },
    ] } });
    await click(button('冻结并提交'));
    const submitted = request.mock.lastCall![0];
    if (submitted.kind !== 'submit') throw new Error('Expected explicit submit.');
    await choose(menu, occurrenceId + ':' + takeB);
    expect(button('冻结并提交').disabled).toBe(true);
    expect(request.mock.calls.filter(([action]) => action.kind === 'submit')).toHaveLength(1);
    await write(dialogField('仍待定的原因').querySelector('input')!, '要对比另一种反应');
    await click(button('预览输出路径和冲突'));
    const next = request.mock.lastCall![0];
    if (next.kind !== 'preview') throw new Error('Expected new preview.');
    expect(next.batch.batchId).not.toBe(submitted.batch.batchId);
    expect(next.batch.sources).toHaveLength(1);
    expect(next.batch.sources[0]?.temporaryTake?.takeId).toBe(takeB);
    expect(host.textContent).toContain('不重交上一批其他产物');
    await click(button('冻结并提交'));
    const replacement = request.mock.lastCall![0];
    expect(replacement).toMatchObject({ kind: 'submit', batch: { batchId: next.batch.batchId,
      sources: [{ sequenceId: main, temporaryTake: { takeId: takeB } }],
    } });
    signature = 'b'.repeat(64);
    await click(button('读取已保存工程与序列'));
    expect(dialogField('未决出镜试映').querySelector('select')?.value).toBe('');
    expect(button('冻结并提交').disabled).toBe(true);
    expect(host.textContent).not.toContain('仍待定的原因');
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});

it.each(['series', 'queue'] as const)('opens only the verified pending sample’s original saved occurrence from %s and clears invalid locators', async (entry) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const [{ DEFAULT_EXPORT_OUTPUT_CONFIGURATION }, { QueueReceiptSchema }] = await Promise.all([
    import('../../src/shared/export-output-profile'), import('../../src/shared/export-queue'),
  ]);
  const batchId = crypto.randomUUID(), projectId = crypto.randomUUID(), sequenceId = crypto.randomUUID(),
    occurrenceId = crypto.randomUUID(), shotId = crypto.randomUUID(), sampleTakeId = crypto.randomUUID();
  const rootPath = 'D:/第一集.pandastage';
  const savedAt = '2026-12-20T00:00:00.000Z';
  const sample = { occurrenceId, takeId: sampleTakeId, shotId, takeName: '候选三', reason: '落点待定', status: 'unresolved' as const };
  const row = QueueReceiptSchema.parse({
    jobId: crypto.randomUUID(), projectName: '第一集', projectId, revision: 0, capturedAt: savedAt, dirty: false,
    outputPath: 'D:/第一集-未决试映.mp4', state: 'completed', format: 'mp4', attempts: 1,
    media: { width: 64, height: 36, fps: 24, durationMs: 1000, video: 'h264', audio: 'aac', frames: 24, warnings: [] },
    series: { batchId, projectRoot: rootPath, sourceUpdatedAt: savedAt, sourceSignature: 'a'.repeat(64), requestFingerprint: 'b'.repeat(64),
      sequenceId, sequenceName: '正片', temporaryTake: sample, presetId: crypto.randomUUID(), presetName: '横版',
      output: DEFAULT_EXPORT_OUTPUT_CONFIGURATION, libraryVersions: [], productionOrder: 1, priority: 0, approval: { kind: 'rough-cut' } },
  });
  const originalAppearance = { projectRoot: rootPath, projectId, savedAt, savedModel: 'c'.repeat(64), episodeId: crypto.randomUUID(),
    sequenceId, occurrenceId, shotId, takeId: crypto.randomUUID(), startMs: 500, endMs: 1000, sourceInMs: 0, sourceOutMs: 500 };
  const temporaryDecision = { originalAppearance, sampleTakeId, sampleTakeName: sample.takeName, reason: sample.reason };
  const reviewScene = { ...originalAppearance, occurrenceId: crypto.randomUUID(), startMs: 0, endMs: 500,
    reviewPosition: { sequenceTimeMs: 250, sourceTimeMs: 250 } };
  let state: 'verified' | 'dirty' | 'missing' | 'wrong' = 'verified';
  const request = vi.fn(async (action: SeriesDeliveryAction) => {
    if (action.kind === 'status') return { ok: true, value: { items: [row] } };
    if (action.kind !== 'inspect-artifact') throw Error('Unexpected write');
    return SeriesDeliveryResponseSchema.parse({ ok: true, value: { jobId: row.jobId, state: row.state, outputPath: row.outputPath,
      series: row.series, verification: state === 'missing' ? 'changed-or-unavailable' : 'verified', media: row.media,
      handback: { savedProject: { status: 'frozen-version', editorHasUnsavedChanges: state === 'dirty' }, disposition: 'rough-cut',
        file: state === 'missing' ? 'missing' : 'original-verified', audioTrack: 'recorded-present', listening: 'unverified',
        unresolvedAnchors: 'not-certified',
        frozenCoverage: { status: 'frozen', capturedAt: savedAt, revision: 0, attempts: 1, coverage: {
          wholeFilm: 'not-certified', evidence: 'director-declared-with-media-probe', expectedFrames: 24, recordedFrames: 24,
          fps: 24, rangeTotal: 1, rangeOffset: 0, recordVersion: 1, occurrences: [], ranges: [{
            status: 'bound', sound: 'unverified', declaration: { occurrenceId: reviewScene.occurrenceId,
              note: '再看一下起步', disposition: 'unresolved', startFrame: 6, endFrame: 9,
              pictureViewed: true, soundListened: false, subtitlesChecked: false, cutsChecked: false },
            position: { occurrenceId: reviewScene.occurrenceId, shotId, takeId: reviewScene.takeId, role: 'single',
              frameIndex: 6, outputFrameMs: 250, ...reviewScene.reviewPosition },
          }],
        } },
        reviewTargets: [{ rangeIndex: 0, scene: state === 'wrong' ? { ...reviewScene, occurrenceId } : reviewScene }],
        // Even an inconsistent stale caller receipt cannot offer a locator.
        temporaryDecision: state === 'wrong' ? { ...temporaryDecision, originalAppearance: { ...originalAppearance, projectId: crypto.randomUUID() } } : temporaryDecision },
    } });
  });
  const queue = vi.fn(async () => ({ ok: true, data: { offset: 0, total: 1, items: [row] } }));
  vi.stubGlobal('pandaStage', { exportPreparation: { seriesDelivery: request, queue } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host), onOpenScene = vi.fn(), onClose = vi.fn();
  const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent === label);
  const click = (label: string) => act(async () => { button(label)!.click(); });
  try {
    await act(async () => root.render(entry === 'queue'
      ? createElement(ExportQueueDialog, { onOpenScene, onClose, currentProjectId: crypto.randomUUID(), currentProjectRoot: 'D:/另一个工程.pandastage' })
      : createElement(SeriesDeliveryPanel, { onOpenScene })));
    await click('查看批次'); await click('核对本集交回');
    expect(host.textContent).toContain('候选三 · 落点待定');
    expect(host.textContent).toContain('保存剪辑 500–1000 ms');
    await click('回到原出镜并暂停（不选版）');
    expect(onOpenScene).toHaveBeenCalledExactlyOnceWith(originalAppearance);
    if (entry === 'queue') expect(onClose).toHaveBeenCalledTimes(1);
    expect(originalAppearance.takeId).not.toBe(sampleTakeId);
    await click('回看第 7 帧');
    expect(onOpenScene).toHaveBeenLastCalledWith(reviewScene);
    for (const next of ['dirty', 'missing', 'wrong'] as const) {
      state = next;
      await click('核对本集交回');
      expect(button('回到原出镜并暂停（不选版）')).toBeUndefined();
      expect(button('回看第 7 帧')).toBeUndefined();
    }
    expect(onOpenScene).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.every(([command]) => command.kind === 'status' || command.kind === 'inspect-artifact')).toBe(true);
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
