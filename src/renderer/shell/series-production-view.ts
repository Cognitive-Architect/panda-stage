import type { SeriesBatchReceipt, SeriesProductionPlan } from '../../shared/series-production-api';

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
