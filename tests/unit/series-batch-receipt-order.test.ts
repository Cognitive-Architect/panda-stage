// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { SeriesBatchAction, SeriesBatchReceipt } from '../../src/shared/series-production-api';
import type { ProjectTemplateSummary } from '../../src/shared/project-api';
import { SeriesBatchPanel } from '../../src/renderer/shell/SeriesBatchPanel';

async function openPanel(call: (action: SeriesBatchAction) => Promise<unknown>, series?: ProjectTemplateSummary['series']) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  vi.stubGlobal('pandaStage', { project: { seriesProduction: call } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const click = async (label: string, index = 0) => act(async () =>
    [...host.querySelectorAll('button')].filter(button => button.textContent === label)[index]!.click());
  async function enter(id: string) {
    const field = [...host.querySelectorAll('label')].find(label => label.textContent === '批次 ID')!.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, id);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  onTestFinished(async () => {
    await act(async () => root.unmount());
    host.remove(); vi.useRealTimers(); vi.unstubAllGlobals();
  });
  await act(async () => root.render(createElement(SeriesBatchPanel, {
    directory: 'D:/episodes', template: { templateRoot: 'template.pandastage', name: '模板', shotCount: 1, assetCount: 0, characterCount: 0, series },
    defaults: { resourceMode: 'independent', bindings: {}, storyNote: undefined }, onOpen: vi.fn(),
  })));
  await act(async () => {
    const panel = host.querySelector('details')!;
    panel.open = true;
    panel.dispatchEvent(new Event('toggle'));
  });
  return { host, click, enter };
}

it('selects the shared planning-only mode and never submits an assisted production', async () => {
  const spec = { seriesId: crypto.randomUUID(), templateId: crypto.randomUUID(), versionId: crypto.randomUUID(), version: 1,
    retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true }, slots: [] };
  const calls: SeriesBatchAction[] = [];
  const { host, click } = await openPanel(async action => {
    calls.push(action);
    if (action.kind !== 'plan' && action.kind !== 'submit') throw Error('Unexpected production action');
    const brief = action.value.brief!;
    return { ok: true, value: { batchId: action.value.batchId, templateVersionId: spec.versionId, episodes: [], planning: {
      brief, budgetStatus: 'unknown', refine: 'defer', candidateLimit: 1, external: 'paused', commonSlots: [], episodes: [],
    } } };
  }, { kind: 'template', spec, source: { projectId: crypto.randomUUID(), projectName: '模板来源', updatedAt: 'saved' } });
  const field = <T extends HTMLElement>(label: string, selector: string) =>
    [...host.querySelectorAll('label')].find(item => item.firstChild?.textContent === label)!.querySelector<T>(selector)!;
  const setValue = (node: HTMLSelectElement | HTMLInputElement | HTMLTextAreaElement, value: string) =>
    act(async () => {
      if (node instanceof HTMLSelectElement) { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); }
      else {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')!.set!.call(node, value);
        node.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
  await setValue(field<HTMLSelectElement>('分集数', 'select'), '1');
  await setValue(field<HTMLTextAreaElement>('剧本', 'textarea'), '镜头：到家\n时长：3s');
  const mode = field<HTMLSelectElement>('助手制作模式', 'select');
  await setValue(mode, 'assist');
  const submit = () => [...host.querySelectorAll('button')].find(button => button.textContent === '提交 1 集本地制作')!;
  expect(submit().disabled).toBe(true);
  await setValue(field<HTMLInputElement>('制作目标', 'input'), '先核对分镜');
  const authorization = [...host.querySelectorAll('label')].find(item => item.textContent?.includes('所填文本已授权在本机制作，不外发'))!.querySelector('input')!;
  await act(async () => authorization.click());
  expect(submit().disabled).toBe(true);
  await click('核对计划');
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ kind: 'plan', value: { brief: { assistantMode: 'assist' } } });
  expect(host.querySelector('[aria-label="制作计划"]')?.textContent).toContain('辅助（只拟计划）');
  await setValue(mode, 'collaborate');
  expect(submit().disabled).toBe(false);
  await click('提交 1 集本地制作');
  expect(calls[1]).toMatchObject({ kind: 'submit', value: { brief: { assistantMode: 'collaborate' } } });
});

it.each([false, true])('keeps a takeover refresh ahead of an older poll and suspends it for the next lookup (failure: %s)', async failed => {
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
  const stale = receipt(10), current = receipt(4), nextBatch = crypto.randomUUID();
  const next = { ...receipt(2), batchId: nextBatch };
  const takeover: NonNullable<SeriesBatchReceipt['takeover']> = {
    authority: 'local-desktop', episodeId, projectId, originalOperationId: operationId, originalInput: { script: '原剧本保留', allowPartial: true },
    priorOperationIds: [], state: 'completed', next: 'review-saved-edits',
    saved: { updatedAt: 'saved', previousReceiptAt: 'saved', state: 'matches-receipt', shotIds: [] },
    historicalGaps: [], quota: { ...authority, totals: totals(4), operations: [] },
  };
  let release!: (value: { ok: true; value: SeriesBatchReceipt }) => void;
  const slow = new Promise<{ ok: true; value: SeriesBatchReceipt }>(resolve => { release = resolve; });
  let completeLookup!: () => void;
  const lookup = new Promise<void>(resolve => { completeLookup = resolve; });
  let nextStatus = 0;
  let status = 0;
  const call = vi.fn(async (action: SeriesBatchAction) => {
    if (action.kind === 'status' && action.batchId.toLowerCase() === nextBatch) {
      if (++nextStatus === 1) {
        await lookup;
        if (failed) return { ok: false, message: '另一批暂时不可用' };
      }
      return { ok: true, value: next };
    }
    if (action.kind === 'takeover') return { ok: true, value: { ...current, episodes: [], takeover } };
    if (++status === 2) return slow;
    return { ok: true, value: status === 1 ? stale : current };
  });
  const { host, click, enter } = await openPanel(call);
  await enter(batchId);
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
  await enter(nextBatch.toUpperCase());
  await click('查询批次');
  await act(async () => { await vi.advanceTimersByTimeAsync(900); });
  expect(status).toBe(3); // No new A poll during the explicit B lookup.
  await act(async () => completeLookup());
  if (failed) {
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('另一批暂时不可用');
    expect(host.textContent).not.toContain('可分配 4 / 10');
    expect(host.textContent).not.toContain('原剧本保留');
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    expect(status).toBe(3); // A stays suspended if the first lookup of B fails.
    await click('查询批次');
  }
  expect(host.textContent).toContain('可分配 2 / 10');
  expect(host.textContent).not.toContain('可分配 4 / 10');
  expect(host.textContent).not.toContain('原剧本保留');
  await act(async () => { await vi.advanceTimersByTimeAsync(900); });
  expect(nextStatus).toBe(failed ? 3 : 2); // The running B batch resumes polling.
});

it('suspends an episode edit across batch and project switches and restores each script on return', async () => {
  const episodeId = crypto.randomUUID();
  const batch = (name: string): SeriesBatchReceipt => ({
    batchId: crypto.randomUUID(), templateVersionId: crypto.randomUUID(),
    episodes: [{ episodeId, projectId: crypto.randomUUID(), projectRoot: name + '.pandastage', operationId: crypto.randomUUID(),
      projectUpdatedAt: 'saved', name, state: 'completed', productionOrder: 1, storyStart: 0, storyEnd: 1 }],
  });
  const a = batch('A集'), b = batch('B集');
  let current = a;
  const { host, click, enter } = await openPanel(async action => {
    const receipt = 'batchId' in action && action.batchId === b.batchId ? b : current;
    const episode = receipt.episodes[0]!;
    return { ok: true, value: { ...receipt, ...(action.kind === 'inspect-episode' && { editing: {
      episodeId, savedAt: 'saved', sourceId: crypto.randomUUID(), recordings: [],
      shots: [{ id: crypto.randomUUID(), name: episode.name + '私有镜头', dialogues: [] }],
    } }) } };
  });
  const lookup = async (id: string) => { await enter(id); await click('查询批次'); };
  const script = () => host.querySelector<HTMLTextAreaElement>('textarea[rows="4"]');
  async function edit(text: string) {
    await click('局部续作');
    await act(async () => {
      const field = script()!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  await lookup(a.batchId);
  await edit('前集改词');
  expect(host.textContent).toContain('A集私有镜头');
  await lookup(b.batchId);
  expect(host.textContent).not.toContain('A集私有镜头');
  expect(host.textContent).not.toContain('A集.pandastage');
  expect(host.textContent).toContain('B集.pandastage');
  expect(script()).toBeNull();
  await edit('后集改词');
  await lookup(a.batchId);
  expect(host.textContent).not.toContain('B集私有镜头');
  expect(script()?.value).toBe('前集改词');
  current = { ...a, episodes: [{ ...a.episodes[0]!, projectId: crypto.randomUUID() }] };
  await lookup(a.batchId);
  expect(script()).toBeNull();
  current = { ...a, episodes: [{ ...a.episodes[0]!, projectRoot: 'copy.pandastage' }] };
  await lookup(a.batchId);
  expect(script()).toBeNull();
  await lookup(b.batchId);
  expect(script()?.value).toBe('后集改词');
});

it('retries a running batch after temporary polling errors until it completes', async () => {
  const batchId = crypto.randomUUID();
  const running: SeriesBatchReceipt = { batchId, templateVersionId: crypto.randomUUID(), episodes: [{
    episodeId: crypto.randomUUID(), operationId: crypto.randomUUID(), name: '试拍', state: 'running',
    productionOrder: 1, storyStart: 0, storyEnd: 1,
  }] };
  const completed = { ...running, episodes: [{ ...running.episodes[0]!, state: 'completed' as const }] };
  const call = vi.fn().mockResolvedValueOnce({ ok: true, value: running })
    .mockResolvedValueOnce({ ok: false, message: '批次暂时不可用' })
    .mockRejectedValueOnce(new Error('连接中断'))
    .mockResolvedValueOnce({ ok: true, value: running })
    .mockResolvedValue({ ok: true, value: completed });
  const { host, click, enter } = await openPanel(call);
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(900); });
  await enter(batchId);
  await click('查询批次');
  await tick();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('批次暂时不可用');
  await tick();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('连接中断');
  await tick();
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).toContain('正在生产');
  await tick();
  expect(host.textContent).toContain('试拍 · 完成');
  await tick();
  expect(call).toHaveBeenCalledTimes(5);
  expect(call).toHaveBeenLastCalledWith({ kind: 'status', batchId });
});

it('restores each episode script within a batch and refreshes the available shots on return', async () => {
  const receipt: SeriesBatchReceipt = {
    batchId: crypto.randomUUID(), templateVersionId: crypto.randomUUID(),
    episodes: ['甲', '乙'].map((name, i) => ({ episodeId: crypto.randomUUID(), projectId: crypto.randomUUID(),
      projectRoot: name + '.pandastage', operationId: crypto.randomUUID(), sourceId: crypto.randomUUID(), projectUpdatedAt: 'saved',
      name, state: 'completed', productionOrder: i + 1, storyStart: i, storyEnd: i + 1 })),
  };
  let version = '初稿';
  const { host, click, enter } = await openPanel(async action => {
    if (action.kind !== 'inspect-episode') return { ok: true, value: receipt };
    const row = receipt.episodes.find(item => item.episodeId === action.episodeId)!;
    return { ok: true, value: { ...receipt, editing: { episodeId: row.episodeId, savedAt: version, sourceId: row.sourceId,
      recordings: [], shots: [{ id: crypto.randomUUID(), name: row.name + version, dialogues: [] }] } } };
  });
  const script = () => host.querySelector<HTMLTextAreaElement>('textarea[rows="4"]')!;
  await enter(receipt.batchId);
  await click('查询批次');
  await click('局部续作', 0);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(script(), '甲集新词');
    script().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('局部续作', 1);
  expect(script().value).toBe('');
  await click('局部续作', 0);
  expect(script().value).toBe('甲集新词');
  await click('局部续作', 1);
  version = '新版';
  await click('局部续作', 0);
  expect(host.textContent).toContain('甲新版');
  expect(host.textContent).not.toContain('甲初稿');
  expect(script().value).toBe('甲集新词');
});

it('dismisses the previous batch plan when directly recovering a different batch', async () => {
  const batch = (name: string): SeriesBatchReceipt => ({
    batchId: crypto.randomUUID(), templateVersionId: crypto.randomUUID(),
    episodes: [{ episodeId: crypto.randomUUID(), projectId: crypto.randomUUID(), projectRoot: name + '.pandastage',
      operationId: crypto.randomUUID(), projectUpdatedAt: 'saved', name, state: 'completed', productionOrder: 1, storyStart: 0, storyEnd: 1 }],
  });
  const a = batch('甲集'), b = batch('乙集');
  const { host, click, enter } = await openPanel(async action => {
    if (action.kind === 'plan-existing') return { ok: true, value: { ...a, planning: {
      brief: action.brief, budgetStatus: 'unknown', refine: 'after-rough-cuts', candidateLimit: 1, external: 'paused',
      commonSlots: [], episodes: [],
    } } };
    return { ok: true, value: action.kind === 'recover' && action.batchId === b.batchId ? b : a };
  });
  await enter(a.batchId);
  await click('查询批次');
  async function savedGoal() {
    const saved = [...host.querySelectorAll('summary')].find(item => item.textContent === '基于已保存分集重排计划')!.closest('details')!;
    await act(async () => { saved.open = true; saved.dispatchEvent(new Event('toggle')); });
    return saved.querySelector('input')!;
  }
  const goal = await savedGoal();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(goal, '甲集计划');
    goal.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('核对现有粗剪与续作顺序');
  expect(host.querySelector('[aria-label="制作计划"]')?.textContent).toContain('甲集计划');
  await enter(b.batchId);
  await click('恢复待运行分集');
  expect(host.textContent).toContain('乙集 · 完成');
  expect(host.querySelector('[aria-label="制作计划"]')).toBeNull();
  expect((await savedGoal()).value).toBe('');
  await enter(a.batchId);
  await click('查询批次');
  expect((await savedGoal()).value).toBe('甲集计划');
});


it('routes temporary priority and restoration through the same batch command and keeps each production policy visible', async () => {
  const batchId = crypto.randomUUID();
  const episodes: SeriesBatchReceipt['episodes'] = (['quality', 'balanced', 'deadline'] as const).map((productionPolicy, index) => ({
    episodeId: crypto.randomUUID(), operationId: crypto.randomUUID(), name: '第' + (10 + index) + '集',
    state: 'pending', productionOrder: index + 1, storyStart: index, storyEnd: index + 1, productionPolicy,
  }));
  const initial: SeriesBatchReceipt = { batchId, templateVersionId: crypto.randomUUID(), episodes };
  const target = episodes[2]!;
  const call = vi.fn(async (action: SeriesBatchAction) => ({ ok: true, value: action.kind === 'urgent-episode' && action.episodeId
    ? { ...initial, urgentEpisodeId: target.episodeId, episodes: [target, episodes[0], episodes[1]] } : initial }));
  const { host, enter, click } = await openPanel(call);
  await enter(batchId);
  await click('查询批次');
  const rows = () => [...host.querySelectorAll('li')].filter(row => row.textContent?.startsWith('第'));
  expect(rows().map(row => row.textContent)).toEqual([
    expect.stringContaining('第10集 · 待开始 · 质量优先'),
    expect.stringContaining('第11集 · 待开始 · 均衡'),
    expect.stringContaining('第12集 · 待开始 · 截止优先'),
  ]);
  await act(async () => rows()[2]!.querySelector('button')!.click());
  expect(call).toHaveBeenLastCalledWith({ kind: 'urgent-episode', batchId, episodeId: target.episodeId });
  expect(rows()[0]!.textContent).toContain('第12集 · 待开始 · 截止优先 · 临时优先');
  await click('恢复原制作顺序');
  expect(call).toHaveBeenLastCalledWith({ kind: 'urgent-episode', batchId, episodeId: null });
  expect(rows()[0]!.textContent).toContain('第10集 · 待开始 · 质量优先');
  expect(host.textContent).not.toContain('恢复原制作顺序');
});

// #2340 — Return to the same saved comparison after viewing a candidate in the editor.
it('resumes an actor comparison from batch status and adopts only the reviewed copy', async () => {
  const batchId = crypto.randomUUID(), episodeId = crypto.randomUUID(), projectId = crypto.randomUUID();
  const target = { resourceKind: 'actor' as const, layerId: 'hero', shotId: 'shot16', slotId: 'actor',
    oldAssetId: 'old', newAssetId: 'new', shotName: '第16镜', layerName: '李狗蛋' };
  const proof = { episodeId, originalProjectId: projectId, originalSavedDigest: 'saved', targetVersionId: 'v2',
    targetSignature: 'template', templateRoot: 'D:/v2', target, candidateProjectRoot: 'D:/trial', candidateProjectId: 'trial',
    originalWritten: false as const, qualification: 'isolated-editable-scene-not-rendered' as const, candidateSavedDigest: 'copy' };
  const receipt: SeriesBatchReceipt = { batchId, templateVersionId: 'v1', sceneComparisons: [proof],
    episodes: [{ episodeId, projectId, name: '第一集', projectRoot: 'D:/original', operationId: crypto.randomUUID(),
      productionOrder: 1, storyStart: 0, storyEnd: 1, state: 'completed' }] };
  const call = vi.fn(async (action: SeriesBatchAction) => {
    if (action.kind === 'preview-template-upgrade') return { ok: true, value: { ...receipt, templateUpgrade: {
      token: 'token', targetSignature: 'template', targetVersionId: 'v2', rows: [{ episodeId,
        fromVersionId: 'v1', disposition: 'read-only', slotComparisons: [], comparisonTargets: [target],
        savedDigest: 'saved', notices: [] }] } } };
    return { ok: true, value: receipt };
  });
  const { enter, click } = await openPanel(call);
  await enter(batchId);
  await click('查询批次');
  await click('继续试角 · 第一集 · 第16镜 · 李狗蛋');
  expect(call.mock.calls.at(-1)?.[0]).toEqual({ kind: 'preview-template-upgrade', batchId, templateRoot: 'D:/v2',
    expectedVersionId: 'v2', scope: { kind: 'selected', episodeIds: [episodeId] } });
  await click('仅采用此角色出场（存为新演法）');
  expect(call.mock.calls.at(-1)?.[0]).toMatchObject({ kind: 'adopt-template-scene', batchId, episodeId,
    candidateProjectId: 'trial', layerId: 'hero', expectedSavedDigest: 'saved', expectedTargetSignature: 'template' });
  expect(call.mock.calls.some(([action]) => action.kind === 'copy-template-scene')).toBe(false);
});

it('keeps template upgrade on an explicit preview/confirm route and cancel only clears the draft', async () => {
  const batchId = crypto.randomUUID(), oldVersion = crypto.randomUUID(), newVersion = crypto.randomUUID(), episodeId = crypto.randomUUID();
  const receipt: SeriesBatchReceipt = { batchId, templateVersionId: oldVersion, episodes: [{
    episodeId, name: '未开始分集', operationId: crypto.randomUUID(), state: 'pending',
    productionOrder: 1, storyStart: 0, storyEnd: 1, templateVersionId: oldVersion,
  }] };
  const token = 'a'.repeat(64);
  const call = vi.fn(async (action: SeriesBatchAction) => {
    if (action.kind === 'preview-template-upgrade') return { ok: true, value: { ...receipt, templateUpgrade: {
      token, targetVersionId: newVersion, targetSignature: 'b'.repeat(64), rows: [
        { episodeId, fromVersionId: oldVersion, disposition: 'eligible', oldBindings: {}, proposedBindings: {}, notices: [], slotComparisons: [] },
      ],
    } } };
    if (action.kind === 'apply-template-upgrade') return { ok: true, value: { ...receipt, episodes: [
      { ...receipt.episodes[0]!, templateVersionId: newVersion },
    ] } };
    return { ok: true, value: receipt };
  });
  const { host, click, enter } = await openPanel(call);
  await enter(batchId);
  await click('查询批次');
  async function input(label: string, value: string) {
    const field = [...host.querySelectorAll('label')].find(item => item.textContent === label)!.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  await input('新版模板目录', 'D:/new.pandastage-template');
  await input('新版模板版本 ID', newVersion);
  await click('预览模板差异');
  await click('取消预览（保留原版）');
  expect(call.mock.calls.some(([action]) => action.kind === 'apply-template-upgrade')).toBe(false);
  expect(host.querySelector('[aria-label="模板升级预览"]')).toBeNull();
  await click('预览模板差异');
  await click('确认仅升级未开始分集');
  expect(call.mock.calls.at(-1)?.[0]).toEqual({ kind: 'apply-template-upgrade', batchId, templateRoot: 'D:/new.pandastage-template',
    expectedVersionId: newVersion, scope: { kind: 'all-unstarted' }, token });
  expect(host.textContent).toContain(newVersion);
  expect(host.querySelector('[aria-label="模板升级预览"]')).toBeNull();
});

it('shows receipt counts, waits for the pause boundary, and explicitly resumes the displayed original batch', async () => {
  const batchId = crypto.randomUUID();
  const templateVersionId = crypto.randomUUID();
  const episodes = (['completed', 'running', 'pending', 'uncertain'] as const).map((state, index) => ({
    state, episodeId: crypto.randomUUID(), operationId: crypto.randomUUID(), productionOrder: index + 1,
    storyStart: index, storyEnd: index + 1, name: '第' + index + '集',
  }));
  const receipt: SeriesBatchReceipt = { batchId, templateVersionId, episodes };
  const paused: SeriesBatchReceipt = { ...receipt, paused: true, episodes: episodes.map(row =>
    row.state === 'running' ? { ...row, state: 'partial' } : row) };
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const call = vi.fn(async (action: SeriesBatchAction) => {
    if (action.kind === 'pause') {
      await pause;
      return { ok: true, value: paused };
    }
    return { ok: true, value: receipt };
  });
  const { host, click, enter } = await openPanel(call);
  await enter(batchId);
  await click('查询批次');
  expect(host.querySelector('[aria-label="分集制作进度"]')?.textContent).toContain('1 集待核对');
  await click('当前集结算后暂停');
  expect(host.textContent).toContain('等待当前分集结算后确认暂停');
  expect(host.textContent).not.toContain('原批次已暂停');
  await act(async () => release());
  expect(host.textContent).toContain('原批次已暂停');
  expect(host.querySelector('[aria-label="分集制作进度"]')?.textContent).toContain('1 集部分完成');
  await enter(crypto.randomUUID());
  await click('继续此批次');
  expect(call.mock.lastCall?.[0]).toEqual({ kind: 'recover', batchId });
  expect(host.textContent).not.toContain('原批次已暂停');
});
