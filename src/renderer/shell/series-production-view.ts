import type { SeriesBatchAction, SeriesBatchReceipt, SeriesProductionPlan } from '../../shared/series-production-api';

export function visibleSeriesPlan({ draftPlanInput, previewPlan, savedPlan, receipt }: {
  draftPlanInput: string; previewPlan?: { input: string; plan: SeriesProductionPlan };
  savedPlan?: SeriesProductionPlan; receipt?: SeriesBatchReceipt;
}) {
  if (receipt) return savedPlan ?? receipt.planning;
  return previewPlan?.input === draftPlanInput ? previewPlan.plan : undefined;
}

export function seriesPlanFocus(plan: SeriesProductionPlan | undefined, row: SeriesBatchReceipt['episodes'][number] | undefined) {
  const priority = plan?.brief.priority;
  if (priority?.kind !== 'shot' || !row?.projectId || !row.projectRoot ||
    row.state !== 'completed' && row.state !== 'partial' || priority.episodeId !== row.episodeId) return undefined;
  const shotId = plan?.episodes.find(item => item.episodeId === row.episodeId)?.shots
    .find(shot => shot.block === priority.block)?.shotId;
  return shotId ? { shotId, projectId: row.projectId, projectRoot: row.projectRoot } : undefined;
}

/** A handoff is evidence for one settled episode receipt, not for its whole batch forever. */
export function seriesHandoffStamp(receipt: SeriesBatchReceipt | undefined, episodeId: string) {
  const episode = receipt?.episodes.find(row => row.episodeId === episodeId);
  if (!receipt || !episode) return undefined;
  return JSON.stringify([receipt.batchId, episode.episodeId, episode.projectRoot, episode.projectId,
    episode.projectUpdatedAt, episode.operationId, episode.state, episode.sourceId,
    receipt.quota?.episodes.find(row => row.episodeId === episodeId),
    receipt.quota?.operations.filter(row => row.episodeId === episodeId)]);
}

export function exactSeriesHandoff(receipt: SeriesBatchReceipt | undefined,
  query: Extract<SeriesBatchAction, { kind: 'takeover' }>, response: SeriesBatchReceipt) {
  const value = response.takeover;
  const episode = receipt?.episodes.find(row => row.episodeId === query.episodeId);
  const stamp = seriesHandoffStamp(receipt, query.episodeId);
  if (!episode || !value || !stamp || receipt?.batchId !== query.batchId || response.batchId !== query.batchId ||
      episode.projectRoot !== query.projectRoot || episode.projectId !== query.projectId ||
      value.episodeId !== query.episodeId || value.projectId !== query.projectId || value.state !== episode.state ||
      value.saved.previousReceiptAt !== episode.projectUpdatedAt ||
      (value.latestRequest?.operationId ?? value.originalOperationId) !== episode.operationId) return undefined;
  return { stamp, value };
}


/** The batch's canonical quota projection is also the handoff's quota display. */
export function seriesHandoffQuotaMatches(receipt: SeriesBatchReceipt | undefined, value: NonNullable<SeriesBatchReceipt['takeover']>) {
  const totals = receipt?.quota?.episodes.find(row => row.episodeId === value.episodeId)?.totals;
  const operations = receipt?.quota?.operations.filter(row => row.episodeId === value.episodeId);
  const expected = totals ? [totals, operations] : undefined;
  const observed = value.quota ? [value.quota.totals, value.quota.operations] : undefined;
  return JSON.stringify(expected) === JSON.stringify(observed);
}
