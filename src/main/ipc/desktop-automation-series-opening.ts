import type { EvaluatedShot } from '../../domain/evaluate-shot-at-time';
import { evaluateShotAtTime, evaluatedLayerWorldMatrix, prepareShotCamera, type Project, type Shot } from '../../domain';
import { applyDesktopStagingEdit } from '../../renderer/shell/desktopAutomationStaging';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';
import type { DesktopSeriesCommand } from '../../shared/desktop-automation-series-api';

type OpeningSession = NonNullable<Extract<DesktopSeriesCommand, { action: 'query' }>['openingSession']>;
type Position = { x: number; y: number; visible: boolean };
type LayerEdit = Extract<DesktopAutomationRendererRequest['command'], { name: 'layer.edit' }>;
export type LiveSeriesSnapshot = {
  project: Project; revision: number; dirty: boolean; openInstanceId?: number | null;
};

export function openingShotFacts(project: Project, shot: Shot, timeMs: number, layerIds: Set<string>, frame: EvaluatedShot) {
  return {
    camera: { mode: shot.camera?.mode ?? 'static', view: prepareShotCamera(project, shot, 'static')(timeMs) ?? null },
    scene: { sharedSceneId: shot.sharedSceneLink?.sharedSceneId ?? null, backgroundLayerId: shot.backgroundLayerId },
    dialogues: shot.dialogues.filter(line => line.startMs <= timeMs && timeMs < line.endMs &&
      (line.speakerType === 'narrator' || Boolean(line.speakerLayerId && layerIds.has(line.speakerLayerId))))
      .slice(0, 12).map(({ id, text, startMs, endMs, speakerLayerId }) => ({ id, text: text.slice(0, 256), startMs, endMs, speakerLayerId })),
    actions: frame.layers.flatMap(layer => {
      if (!layerIds.has(layer.id)) return [];
      const actionId = layer.layeredCharacterAction?.action.id ?? layer.characterAction?.id;
      if (!actionId) return [];
      const event = shot.timelineEvents.find(event => event.type === 'character-action' &&
        event.layerId === layer.id && event.actionId === actionId && event.startMs <= timeMs && timeMs < event.endMs);
      return [{ layerId: layer.id, actionId, ...(event ? { eventId: event.id, startMs: event.startMs, endMs: event.endMs } : {}) }];
    }).slice(0, 24),
  };
}

export function suggestOpeningEdits(input: { current: Project; shot: Shot; layerId: string;
  session: OpeningSession; previous: Position; live: Position; changes: readonly string[] }) {
  const { current, shot, layerId, session, previous, live, changes } = input;
  const layer = shot.layers.find(row => row.id === layerId);
  if (!layer || layer.locked || layerId === shot.backgroundLayerId ||
    Object.values(shot.sharedSceneLink?.memberLayerIds ?? {}).includes(layerId)) return [];
  const { expectedRevision, ...identity } = session;
  const proposed: LayerEdit[] = [];
  const target = { name: 'layer.edit' as const, session: identity, expectedRevision, shotId: shot.id, layerId };
  // No conversion guesses for parented placements or screen-space overlays.
  if ((changes.includes('x') || changes.includes('y')) && !layer.parentLayerId &&
    !layer.parentAttachment && !layer.parentSpaceOffset && !layer.parentKeys?.length &&
    layer.cameraSpace !== 'screen') {
    proposed.push({ ...target, edit: { kind: 'transform', scope: 'base', mode: 'absolute',
      transform: { ...(changes.includes('x') ? { x: layer.x + previous.x - live.x } : {}),
        ...(changes.includes('y') ? { y: layer.y + previous.y - live.y } : {}) } } });
  }
  if (changes.includes('visible')) {
    proposed.push({ ...target, edit: { kind: 'visibility', scope: 'base', visible: previous.visible } });
  }
  return proposed.flatMap(command => {
    try {
      const candidate = applyDesktopStagingEdit(current, command, id => {
        if (!current.assets.some(asset => asset.id === id)) throw new Error('Unknown Project Asset.');
      }).project;
      const edited = candidate.shots.find(item => item.id === shot.id);
      const result = edited && evaluateShotAtTime(edited, 0, candidate).layers.find(item => item.id === layerId);
      if (!result || candidate === current) return [];
      if (command.edit.kind === 'visibility') return result.visible === previous.visible
        ? [{ kind: 'match-previous-visibility', timeMs: 0, previewOnly: true, command }] : [];
      const world = evaluatedLayerWorldMatrix(result);
      return Math.abs(world.tx - previous.x) <= 1e-6 && Math.abs(world.ty - previous.y) <= 1e-6 ?
        [{ kind: 'match-previous-position', timeMs: 0, previewOnly: true, command }] : [];
    } catch {
      // The formal native edit owns locks, inherited geometry and motion guards.
      return [];
    }
  });
}
