// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { SeriesBatchReceipt, SeriesSceneCoverage } from '../../src/shared/series-production-api';
import { SeriesRoughCutReviewPanel } from '../../src/renderer/shell/SeriesRoughCutReviewPanel';

it.each(['saved-active-cut', 'saved-default-cut'] as const)(
  'hands only real saved appearances to the native Player (%s) without turning pending takes into repairs', async (clock) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const batchId = crypto.randomUUID(), episodeId = crypto.randomUUID(), projectId = crypto.randomUUID();
  const shotId = crypto.randomUUID(), sequenceId = crypto.randomUUID();
  const savedModel = 'a'.repeat(64);
  const takeId = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const range = { sourceInMs: 60, sourceOutMs: 860, positionedLines: 0, pendingLineIds: [] };
  const appearance = { ...range, startMs: 1300, endMs: 2100, occurrenceId: second, takeId,
    voice: 'pending' as const, pendingLineIds: [crypto.randomUUID()], omittedPendingLines: 0 };
  const sceneCoverage: SeriesSceneCoverage = { clock, audioReview: 'not-listened', sequenceId, savedModel,
    omittedScenes: 0, omittedOccurrences: 0,
    scenes: [{ shotId, label: '同镜两次', status: 'on-cut', occurrences: [
      { ...appearance, startMs: 500, endMs: 1300, occurrenceId: first, voice: 'positioned', positionedLines: 1, pendingLineIds: [] },
      appearance,
      { ...appearance, startMs: 2100, endMs: 2900, occurrenceId: crypto.randomUUID(), voice: 'gap' },
      { ...appearance, startMs: 2900, endMs: 3700, occurrenceId: crypto.randomUUID(), voice: 'take-unavailable' },
    ] }],
  };
  const cut = { projectRoot: 'saved.pandastage', projectId, savedAt: 'saved-time', kind: 'editable-rough-cut' as const, shotIds: [shotId] };
  const info = { episodeId, name: '测试集', state: 'completed' as const };
  const invoke = vi.fn<Parameters<typeof SeriesRoughCutReviewPanel>[0]['invoke']>();
  const result: SeriesBatchReceipt = {
    batchId, templateVersionId: crypto.randomUUID(), episodes: [{ ...info, operationId: crypto.randomUUID(), productionOrder: 1, storyStart: 0, storyEnd: 1 }],
    review: { localProviderCalls: 0, untrackedSpend: 'unknown', restart: [],
      episodes: [{ ...info, cut, coverage: 'tracked', recovery: 'not-pending', gaps: [], sceneCoverage }] },
  };
  invoke.mockResolvedValueOnce({ ...result, review: result.review && { ...result.review,
    episodes: result.review.episodes.map(row => ({ ...row, sceneCoverage: undefined })) } }).mockResolvedValue(result);
  const onOpenScene = vi.fn(), onOpen = vi.fn(), onContinue = vi.fn();
  const button = (label: string) => [...host.querySelectorAll('button')].find(row => row.textContent === label)!;
  try {
    await act(async () => root.render(createElement(SeriesRoughCutReviewPanel, {
      batchId, episodes: result.episodes, busy: false, invoke, onOpenScene, onOpen, onContinue,
    })));
    await act(async () => button('核对最新已保存粗剪').click());
    await act(async () => button('逐场核对当前剪辑').click());
    const targets = [...host.querySelectorAll('button')].filter(row => row.textContent === '定位此出镜并暂停');
    expect(targets).toHaveLength(2);
    await act(async () => targets[1]!.click());
    expect(onOpenScene).toHaveBeenCalledExactlyOnceWith({
      projectRoot: cut.projectRoot, projectId, savedAt: cut.savedAt, savedModel, episodeId, sequenceId, shotId, occurrenceId: second,
      takeId, startMs: appearance.startMs, endMs: appearance.endMs, sourceInMs: range.sourceInMs, sourceOutMs: range.sourceOutMs,
    });
    expect(onOpen).not.toHaveBeenCalled();
    expect(onContinue).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('未试听');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('shows counts and only links unverified Agent units to their known saved source shots', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const batchId = crypto.randomUUID(), episodeId = crypto.randomUUID(), projectId = crypto.randomUUID();
  const shotId = crypto.randomUUID(), otherShot = crypto.randomUUID(), operationId = crypto.randomUUID();
  const cut = { projectRoot: 'saved.pandastage', projectId, savedAt: 'saved-time',
    kind: 'editable-rough-cut' as const, shotIds: [shotId] };
  const info = { episodeId, name: '测试集', state: 'partial' as const };
  const result: SeriesBatchReceipt = {
    batchId, templateVersionId: crypto.randomUUID(), episodes: [{ ...info, operationId, productionOrder: 1, storyStart: 0, storyEnd: 1 }],
    review: { localProviderCalls: 0, untrackedSpend: 'unknown',
      episodes: [{ ...info, cut, coverage: 'tracked', recovery: 'not-pending', gaps: [] }],
      restart: [{ episodeId, operationId, status: 'unknown', eligible: ['failed'],
        units: [{ id: 'complete', state: 'verified', shotIds: [shotId] }, { id: 'unknown', state: 'unknown', shotIds: [otherShot] },
          { id: 'failed', state: 'failed', shotIds: [shotId, shotId, otherShot] }] }],
    },
  };
  const invoke = vi.fn<Parameters<typeof SeriesRoughCutReviewPanel>[0]['invoke']>().mockResolvedValue(result);
  const onOpen = vi.fn();
  try {
    await act(async () => root.render(createElement(SeriesRoughCutReviewPanel, {
      batchId, episodes: result.episodes, busy: false, invoke, onOpen, onContinue: vi.fn(),
    })));
    await act(async () => [...host.querySelectorAll('button')].find(row => row.textContent === '核对最新已保存粗剪')!.click());
    expect(host.textContent).toContain('已核对 1/3 项');
    const links = [...host.querySelectorAll('button')].filter(row => row.textContent?.startsWith('查看关联镜头'));
    expect(links).toHaveLength(1);
    await act(async () => links[0]!.click());
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(cut.projectRoot, { projectId, shotId });
    expect(invoke).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove(); vi.unstubAllGlobals();
  }
});
