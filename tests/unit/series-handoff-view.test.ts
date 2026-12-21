import { expect, it } from 'vitest';
import { exactSeriesHandoff, seriesHandoffQuotaMatches, seriesHandoffStamp } from '../../src/renderer/shell/series-production-view';
import type { SeriesBatchReceipt } from '../../src/shared/series-production-api';

it('does not keep a handoff attached to a changed receipt in the same batch', () => {
  const episode = { episodeId: 'episode-1', operationId: 'original', name: '第 1 集',
    productionOrder: 1, storyStart: 0, storyEnd: 1, state: 'completed' as const,
    projectRoot: 'D:/episode-1.pandastage', projectId: 'project-1', projectUpdatedAt: 'first-save' };
  const receipt: SeriesBatchReceipt = { batchId: 'batch', templateVersionId: 'v1',
    episodes: [episode, { ...episode, episodeId: 'episode-2' }] };
  const stamp = seriesHandoffStamp(receipt, episode.episodeId);
  expect(stamp).toBeDefined();
  expect(seriesHandoffStamp(structuredClone(receipt), episode.episodeId)).toBe(stamp);
  expect(seriesHandoffStamp({ ...receipt, episodes: [episode, { ...receipt.episodes[1]!, operationId: 'unrelated' }] },
    episode.episodeId)).toBe(stamp);
  for (const changed of [{ operationId: 'next' }, { projectUpdatedAt: 'next-save' }, { state: 'running' as const }]) {
    expect(seriesHandoffStamp({ ...receipt, episodes: [{ ...episode, ...changed }, receipt.episodes[1]!] }, episode.episodeId))
      .not.toBe(stamp);
  }
});

it('accepts the Main handoff-only envelope and rejects the old operation after a continuation', () => {
  const episode = { episodeId: 'episode-1', operationId: 'old', name: '第一集',
    productionOrder: 1, storyStart: 0, storyEnd: 1, state: 'completed' as const,
    projectRoot: 'D:/episode-1.pandastage', projectId: 'project-1', projectUpdatedAt: 'first-save' };
  const receipt: SeriesBatchReceipt = { batchId: 'batch', templateVersionId: 'v1', episodes: [episode] };
  const query = { kind: 'takeover' as const, batchId: receipt.batchId, episodeId: episode.episodeId,
    projectRoot: episode.projectRoot, projectId: episode.projectId };
  const response: SeriesBatchReceipt = { ...receipt, episodes: [], takeover: {
    authority: 'local-desktop', episodeId: episode.episodeId, projectId: episode.projectId,
    originalOperationId: 'old', originalInput: { script: '原稿', allowPartial: true }, priorOperationIds: [],
    state: 'completed', next: 'review-saved-edits',
    saved: { updatedAt: 'editor-save', previousReceiptAt: 'first-save', state: 'changed-since-receipt', shotIds: [] },
    historicalGaps: [],
  } };
  expect(exactSeriesHandoff(receipt, query, response)?.value).toEqual(response.takeover);
  expect(exactSeriesHandoff({ ...receipt, episodes: [{ ...episode, operationId: 'next' }] }, query, response)).toBeUndefined();
});

it('compares handoff quota with the canonical episode totals and scoped operations', () => {
  const metric = { kind: 'model-call' as const };
  const totals = [{ metric, limit: 10, used: 0, reserved: 6, unknown: 0, available: 4, episodeHeadroom: 4 }];
  const operation = { episodeId: 'episode-1', operationId: 'reservation', executorId: 'other',
    state: 'reserved' as const, amounts: [{ metric, units: 6 }] };
  const quota = { authority: 'local-single-main' as const, external: 'paused' as const };
  const value = { episodeId: 'episode-1', quota: { ...quota, totals, operations: [operation] } } as NonNullable<SeriesBatchReceipt['takeover']>;
  const batch: SeriesBatchReceipt = { batchId: 'batch', templateVersionId: 'v1', episodes: [], quota: {
    ...quota, providerInvocations: 0, batch: totals,
    episodes: [{ episodeId: value.episodeId, authorizedForLocalAllocation: true, totals }],
    operations: [{ ...operation, episodeId: 'episode-2' }, operation],
  } };
  expect(seriesHandoffQuotaMatches(batch, value)).toBe(true);
  expect(seriesHandoffQuotaMatches(batch, { ...value, quota: { ...value.quota!, operations: [] } })).toBe(false);
  expect(seriesHandoffQuotaMatches(batch, { ...value, quota: { ...value.quota!, totals: [{
    ...totals[0]!, reserved: 0, available: 10, episodeHeadroom: 10,
  }] } })).toBe(false);
});
