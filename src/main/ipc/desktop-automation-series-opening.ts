import type { EvaluatedShot } from '../../domain/evaluate-shot-at-time';
import { measureShotLayerWorldBounds } from '../../domain/layout/layerAlignDistribute';
import { currentComicGazeOwnership } from '../../domain/services/ComicPerfCueService';
import { firstExportFrameTimeAtOrAfter, frameIndexForTimeMs, frameTimeMs } from '../../domain/timeline/frame-grid';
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

/** Saved native geometry is an observation of this authored shot, not a
 * physical height measurement or inferred story relationship. Gaze only
 * includes an exact current ownership receipt active at the selected time. */
export function observePairContinuity(project: Project, shot: Shot, timeMs: number,
  pair: readonly { identityId: string; layerId: string }[]) {
  const ids = pair.map(row => row.layerId);
  const { measurements } = measureShotLayerWorldBounds(project, shot, timeMs, ids);
  const [a, b] = ids.map(id => measurements.get(id));
  const usable = (row: typeof a) => row && row.cameraSpace === 'world' &&
    !row.evaluated.parentSpaceUnavailable && !row.evaluated.parentAttachmentFallback &&
    row.evaluated.opacity > 0 && row.worldBounds.maxY > row.worldBounds.minY;
  const geometry = a && b && usable(a) && usable(b) &&
    (a.evaluated.effectiveDepth ?? 0) === (b.evaluated.effectiveDepth ?? 0)
    ? { status: 'measured' as const, basis: 'world-layout-bounds-not-physical-height' as const,
      actors: [a, b].map((row, i) => ({ ...pair[i]!, bounds: row.worldBounds,
        origin: { x: row.worldMatrix.tx, y: row.worldMatrix.ty } })),
      firstToSecondHeightRatio: (a.worldBounds.maxY - a.worldBounds.minY) /
        (b.worldBounds.maxY - b.worldBounds.minY),
      centerDeltaX: (b.worldBounds.minX + b.worldBounds.maxX - a.worldBounds.minX - a.worldBounds.maxX) / 2,
      bottomDeltaY: b.worldBounds.maxY - a.worldBounds.maxY }
    : { status: 'unknown' as const, reason: 'unavailable-or-incomparable-layout' as const };

  const gaze = pair.map((actor, index) => {
    const target = pair[1 - index]!;
    const ownership = currentComicGazeOwnership(project, shot, actor.layerId);
    const input = ownership?.input;
    const line = input?.dialogueId && shot.dialogues.find(row => row.id === input.dialogueId);
    if (!ownership || !input || !line || input.listenerLayerId !== actor.layerId) return {
      identityId: actor.identityId, status: 'unknown' as const,
    };
    const first = frameIndexForTimeMs(firstExportFrameTimeAtOrAfter(line.startMs, project.fps), project.fps) +
      (input.mode === 'pause-two' ? 2 : 0);
    const startMs = frameTimeMs(first, project.fps), endMs = frameTimeMs(first + input.holdFrames, project.fps);
    if (timeMs < startMs || timeMs >= endMs || endMs > line.endMs) return {
      identityId: actor.identityId, status: 'unknown' as const,
    };
    return { identityId: actor.identityId, status: 'authored-gaze-receipt' as const,
      ownershipId: ownership.id, dialogueId: line.id, startMs, endMs,
      target: input.targetLayerId === target.layerId ? 'selected-peer' as const : 'other' as const,
      basis: 'verified-authored-keys-not-perceived-line-of-sight' as const };
  });
  const actions = openingShotFacts(project, shot, timeMs, new Set(ids),
    evaluateShotAtTime(shot, timeMs, project)).actions;
  return { status: 'observed' as const, identities: pair, geometry, gaze,
    interaction: { basis: 'native-active-action-receipts' as const, actions,
      contact: 'unknown' as const, comicEffect: 'unknown' as const } };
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
