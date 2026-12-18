import type { Project } from '../../domain';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { executeDesktopAutomation } from './desktopAutomationCommands';
import { editorProjectStore } from '../stores/EditorProjectStore';

type Apply = Extract<DesktopAutomationRendererRequest['command'], { name: 'resource.apply' }>;
type HistoryUse = NonNullable<Apply['historicalUse']>;
type Selection = Apply['resources'][number];
type Report = Record<string, unknown>;
export function validateHistoricalUse(project: Project, resource: Selection, placement: HistoryUse['placement']): string | null {
  if (placement.kind === 'new-shot') {
    return (resource.kind === 'whole-shot' || (resource.kind === 'shot-template' && resource.templateMode !== 'retain'))
      ? null : 'Select a whole Shot or a Shot template with instantiate, not retain.';
  }
  const intended = placement.kind === 'recipe' ? 'action-recipe' : placement.kind === 'segment' ? 'animation-segment' : placement.kind;
  if (resource.kind !== intended) return 'The selected resource kind does not match its placement.';
  const shot = project.shots.find(item => item.id === placement.shotId);
  if (!shot) return 'The explicit target Shot no longer exists.';
  const timeMs = placement.kind === 'motion-preset' ? placement.timeMs : placement.startMs;
  if (timeMs >= shot.durationMs || (placement.kind === 'character-action' && placement.endMs > shot.durationMs)) {
    return 'The requested usage lies outside the target Shot.';
  }
  if ('layerId' in placement) {
    const layer = shot.layers.find(item => item.id === placement.layerId);
    if (!layer || layer.locked || shot.backgroundLayerId === layer.id) return 'Select an editable, non-background target layer.';
    if (placement.kind === 'character-action' &&
        (layer.source.kind !== 'character' || layer.source.characterId !== resource.actionTarget?.characterId)) {
      return 'The selected action target must exactly match the target layer’s Character ID.';
    }
  }
  return null;
}

export function finishHistoricalUse(request: DesktopAutomationRendererRequest, command: Apply,
  historicalUse: HistoryUse, receipt: Report, importRevision: number, canStart: () => boolean): Report {
  const resource = command.resources[0]!;
  const { placement } = historicalUse;
  const source = { seriesId: historicalUse.seriesId, resourceRecordId: historicalUse.resourceRecordId, root: historicalUse.sourceRoot,
    projectId: receipt.sourceProjectId, updatedAt: receipt.sourceProjectUpdatedAt, kind: resource.kind, resourceId: resource.id };
  const target = { projectId: command.session.projectId, ...placement };
  const notApplied = (message: string, importedResourceId?: string) => ({
    status: 'imported-not-applied', source, target, importRevision, ...(importedResourceId ? { importedResourceId } : {}),
    message, retryImport: false,
  });
  if (source.projectId !== historicalUse.sourceProjectId || source.updatedAt !== historicalUse.sourceProjectUpdatedAt) {
    return notApplied('The import receipt has no matching source evidence.');
  }

  if (placement.kind === 'new-shot') {
    const rows = (resource.kind === 'whole-shot' ? receipt.wholeShotResults : receipt.shotTemplateResults) as
      { sourceId: string; targetId: string; mode?: string }[] | undefined;
    const created = rows?.filter(row => row.sourceId === resource.id &&
      (resource.kind === 'whole-shot' || row.mode === 'instantiate'));
    if (created?.length !== 1) return notApplied('The import receipt did not identify a single created Shot.');
    return { status: 'applied', source, target: { ...target, shotId: created[0]!.targetId }, importRevision,
      appliedRevision: importRevision, durable: true, importedResourceId: created[0]!.targetId };
  }
  const list = (key: string) => receipt[key] as string[] | undefined;
  const action = (receipt.importedActions as { sourceId: string; characterId: string; actionId: string; reused?: true }[] | undefined)
    ?.find(item => item.sourceId === resource.id && item.characterId === resource.actionTarget?.characterId);
  const importedResourceId = placement.kind === 'segment' ? list('importedAnimationSegmentIds')?.[0]
    : placement.kind === 'motion-preset' ? list('importedMotionPresetIds')?.[0]
      : placement.kind === 'recipe' ? list('importedActionRecipeIds')?.[0] : action?.actionId;
  if (!importedResourceId) return notApplied('The formal import receipt did not report the selected resource ID.');

  const snapshot = editorProjectStore.getSnapshot();
  if (!snapshot || snapshot.project.id !== command.session.projectId ||
      editorProjectStore.getProjectInstanceId() !== command.session.instanceId || snapshot.revision !== importRevision ||
      Date.now() >= request.deadlineMs || !canStart()) {
    return notApplied('The import is saved, but the target editor changed or timed out before the follow-on placement.', importedResourceId);
  }
  const invalid = validateHistoricalUse(snapshot.project, resource, placement);
  if (invalid) return notApplied(invalid, importedResourceId);
  // The imported Action can be reused even when a prior placement was later edited.
  // Only an unmodified playback arrangement can acknowledge the original request.
  if (action?.reused && placement.kind === 'character-action') {
    const inRange = snapshot.project.shots.find(shot => shot.id === placement.shotId)?.timelineEvents.filter(event =>
      event.type === 'character-action' && event.layerId === placement.layerId && event.actionId === importedResourceId &&
      event.startMs === placement.startMs && event.endMs === placement.endMs) ?? [];
    const event = inRange.length === 1 ? inRange[0] : undefined;
    if (event?.type === 'character-action') {
      const { id, type, layerId, actionId, startMs, endMs, name, playbackRate = 1,
        sourceStartMs = 0, loop = false, reverse = false, sourceEndBehavior = 'hold',
        amplitudeScale = 1, directionSign = 1, priority = 0, weight = 1, blendMode = 'override',
        fadeInMs = 0, fadeOutMs = 0, ...other } = event;
      void id; void type; void layerId; void actionId; void startMs; void endMs; void name;
      const exact = playbackRate === (placement.playbackRate ?? 1) && sourceStartMs === 0 &&
        !loop && !reverse && sourceEndBehavior === 'hold' && amplitudeScale === 1 &&
        directionSign === 1 && priority === 0 && weight === 1 && blendMode === 'override' &&
        fadeInMs === 0 && fadeOutMs === 0 && Object.values(other).every(value => value === undefined);
      if (exact) return { status: 'no-change', source, target, importRevision, importedResourceId,
        appliedRevision: snapshot.revision, durable: !snapshot.dirty, placementReceipt: { eventId: event.id, changed: false } };
    }
    if (inRange.length) return notApplied('The existing Action placement differs from the requested playback; inspect it before replacing it.', importedResourceId);
  }
  const common = { session: command.session, expectedRevision: importRevision, shotId: placement.shotId };
  const followUp: DesktopAutomationRendererRequest['command'] = placement.kind === 'segment'
    ? { ...common, name: 'animation-segment.place', segmentId: importedResourceId, startTimeMs: placement.startMs }
    : placement.kind === 'motion-preset'
      ? { ...common, name: 'motion-preset.apply', layerId: placement.layerId, timeMs: placement.timeMs, presetId: importedResourceId }
      : placement.kind === 'recipe'
        ? { ...common, name: 'recipe.apply', layerId: placement.layerId, startMs: placement.startMs,
          recipeId: importedResourceId, bindings: placement.bindings }
        : { ...common, name: 'action.edit', layerId: placement.layerId, edit: { kind: 'place',
          actionId: importedResourceId, startMs: placement.startMs, endMs: placement.endMs, playbackRate: placement.playbackRate } };
  const applied: DesktopAutomationResult = executeDesktopAutomation({ ...request, command: followUp }, () => false);
  if (!applied.ok) return notApplied(applied.message, importedResourceId);
  return { status: applied.data.changed ? 'applied' : 'no-change', source, target, importRevision,
    importedResourceId, appliedRevision: applied.data.revision, durable: !applied.data.dirty, placementReceipt: applied.data };
}
