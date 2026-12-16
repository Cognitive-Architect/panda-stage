import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { DesktopSeriesCommand } from '../../shared/desktop-automation-series-api';

type ResourceApply = Extract<DesktopAutomationRendererRequest['command'], { name: 'resource.apply' }>;
/** Resolve the authoritative series record just before the editor dispatches its write. */
export async function authorizeDesktopHistoricalSource(command: ResourceApply,
  runSeries: (command: DesktopSeriesCommand) => Promise<DesktopAutomationResult>): Promise<boolean> {
  const expected = command.historicalUse;
  const selected = command.resources[0];
  if (!expected || command.resources.length !== 1 || !selected) return false;
  const located = await runSeries({ name: 'series.continuity', action: 'locate-resource',
    seriesId: expected.seriesId, resourceRecordId: expected.resourceRecordId });
  if (!located.ok || located.data.evidenceStatus !== 'verified') return false;
  const source = located.data.historicalUseSource as {
    seriesId?: string; resourceRecordId?: string; sourceProjectId?: string; sourceProjectUpdatedAt?: string; sourceRoot?: string;
  } | undefined;
  const rows = located.data.resources as { kind: string; id: string }[] | undefined;
  return source?.seriesId === expected.seriesId && source.resourceRecordId === expected.resourceRecordId &&
    source.sourceProjectId === expected.sourceProjectId && source.sourceProjectUpdatedAt === expected.sourceProjectUpdatedAt &&
    source.sourceRoot === expected.sourceRoot && rows?.length === 1 &&
    rows[0]?.kind === selected.kind && rows[0].id === selected.id;
}
