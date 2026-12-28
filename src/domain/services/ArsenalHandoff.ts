import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { prepareShotCamera } from '../shot-camera';
import { frameIndexForTimeMs } from '../timeline/frame-grid';
import { shotApproval } from './ShotFinalService';
import { readArsenalNotes } from './ArsenalNotes';
import { stagePickSelectionLocation } from './StagePickService';

/** Shot-local evidence. Keep authored layers even when hidden at this instant. */
export function arsenalShotHandoff(project: Project, shot: Shot, timeMs: number) {
  const actors = new Map(project.characters.map(actor => [actor.id, actor]));
  const at = new Map(evaluateShotAtTime(shot, timeMs, project).layers.map(layer => [layer.id, layer]));
  const speakers = new Map<string, number>();
  for (const line of shot.dialogues) if (line.speakerLayerId) {
    speakers.set(line.speakerLayerId, (speakers.get(line.speakerLayerId) ?? 0) + 1);
  }
  const layers = shot.layers.map(layer => {
    const { source } = layer;
    const actor = source.kind === 'character' ? actors.get(source.characterId) : undefined;
    const pose = at.get(layer.id);
    const origin = pose && evaluatedLayerWorldMatrix(pose);
    const parent = resolveLayerParentBindingAtTime(layer, timeMs);
    const archived = [layer.parkedRigPerformance, ...(layer.parkedRigBacklog ?? [])];
    return {
      kind: 'layer' as const, layerId: layer.id, name: layer.name, sourceKind: source.kind,
      locked: layer.locked, visible: !!pose?.visible && pose.opacity > 0,
      placeholder: !!layer.visualPlaceholder || actor?.appearanceStatus === 'placeholder',
      ...(origin && { origin: { x: origin.tx, y: origin.ty, space: pose?.effectiveCameraSpace ?? 'world' } }),
      ...(parent.parentLayerId && { follows: { layerId: parent.parentLayerId, target: parent.parentAttachment?.target,
        fallback: !!pose?.parentAttachmentFallback || !!pose?.parentSpaceUnavailable } }),
      tracks: layer.shotMotion?.tracks.length ?? 0,
      ...(source.kind === 'character' && {
        characterId: source.characterId, actor: actor?.name, skinId: pose?.activeSkinId,
        parts: actor?.mode === 'adaptive-parts' ? actor.parts.length : undefined,
        partOverrides: Object.keys(layer.characterPartOverrides ?? {}).length,
        parkedTracks: archived.reduce((total, entry) => total + (entry?.motion?.tracks.length ?? 0), 0),
        dialogueCount: speakers.get(layer.id) ?? 0,
      }),
      ...('assetId' in source && { assetId: source.assetId }),
      ...(source.kind === 'composition' && { compositionId: source.compositionId }),
      ...(source.kind === 'animation' && { animationId: source.animationId,
        paletteSteps: layer.flaGraphicPaletteSteps?.length ?? 0, hiddenParts: layer.flaGraphicHiddenLayers?.length ?? 0 }),
    };
  });
  const pending = (shot.creativeIntents ?? []).map(({ kind, ...intent }) =>
    ({ ...intent, kind: 'pending' as const, resourceKind: kind }));
  const reviews = (shot.reviewMarks ?? []).map(mark => ({
    kind: 'review' as const, id: mark.id, layerId: mark.target?.layerId, name: mark.target?.name ?? '',
    text: mark.text, timeMs: mark.timeMs, occurrence: mark.occurrence,
  }));
  const notes = readArsenalNotes(project, shot);
  const location = stagePickSelectionLocation(project, shot.id, timeMs);
  return {
    shotId: shot.id, name: shot.name, durationMs: shot.durationMs, timeDomain: 'shot-local',
    timeMs, frameIndex: frameIndexForTimeMs(timeMs), takeId: location.takeId,
    occurrenceStatus: location.occurrenceStatus, occurrenceId: location.represented?.occurrenceId,
    sequenceId: location.represented?.sequenceId,
    approval: shotApproval(project, shot.id) ?? null, storyboard: shot.storyboard, backgroundLayerId: shot.backgroundLayerId,
    ...(shot.direction?.intent && { focus: shot.direction.intent.focus, preserve: shot.direction.intent.preserve ?? [] }),
    camera: { mode: shot.camera?.mode ?? 'static', keyCount: shot.camera?.keys?.length ?? 0,
      view: prepareShotCamera(project, shot, 'static')(timeMs) ?? null },
    counts: { actors: layers.filter(row => row.sourceKind === 'character').length, pending: pending.length,
      lockedLayers: layers.filter(row => row.locked).length, placeholders: layers.filter(row => row.placeholder).length,
      notes: notes.length, reviews: reviews.length, audioClips: shot.audioClips.length, dialogues: shot.dialogues.length },
    rows: [...notes, ...pending, ...reviews, ...layers],
  };
}
