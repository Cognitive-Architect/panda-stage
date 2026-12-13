import { evaluateShotAtTime } from '../../domain/evaluate-shot-at-time';
import { prepareShotCamera } from '../../domain/shot-camera';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { isDesktopAutomationPaused } from './desktopAutomationPause';
import { shotStore } from '../stores/shotStore';

type QueryTarget = Extract<DesktopAutomationRendererRequest['command'], { name: 'query' }>['target'];

function page<T extends { name: string }>(items: readonly T[], input: { offset?: number; limit?: number; search?: string }) {
  const { offset = 0, limit = 25, search } = input;
  const term = search?.toLowerCase();
  const matches = term ? items.filter(item => item.name.toLowerCase().includes(term)) : items;
  return { items: matches.slice(offset, offset + limit), offset, total: matches.length,
    nextOffset: offset + limit < matches.length ? offset + limit : null };
}

/** Read the live formal snapshot; a requested target never changes editor navigation. */
export function queryDesktopProject(sessionId: string, target: QueryTarget): DesktopAutomationResult {
  const snapshot = editorProjectStore.getSnapshot();
  const instanceId = editorProjectStore.getProjectInstanceId();
  if (!snapshot || instanceId === null) {
    return target.kind === 'project' ? { ok: true, data: { sessionId, project: null, paused: isDesktopAutomationPaused() } }
      : { ok: false, code: 'NO_PROJECT', message: 'Open a Project before querying its contents.' };
  }
  const { project, revision, dirty } = snapshot;
  const identity = { session: { sessionId, projectId: project.id, instanceId }, revision, dirty };
  const ok = (data: Record<string, unknown>): DesktopAutomationResult => ({ ok: true, data: { ...identity, ...data } });
  switch (target.kind) {
    case 'project':
      return ok({ project: { id: project.id, name: project.name, schemaVersion: project.schemaVersion,
        fps: project.fps, width: project.width, height: project.height,
        shotCount: project.shots.length, assetCount: project.assets.length, characterCount: project.characters.length,
        currentShotId: shotStore.getCurrentShotId() }, paused: isDesktopAutomationPaused() });
    case 'shots':
      return ok(page(project.shots.map(({ id, name, durationMs }, index) => ({ id, name, durationMs, index })), target));
    case 'assets':
      return ok(page(project.assets.map(({ id, kind, name }) => ({ id, kind, name })), target));
    case 'characters':
      return ok(page(project.characters.map(({ id, mode, name }) => ({ id, mode, name })), target));
  }
  if (!('shotId' in target)) return { ok: false, code: 'NOT_FOUND', message: 'Query target not found.' };
  const shot = project.shots.find(({ id }) => id === target.shotId);
  if (!shot) return { ok: false, code: 'NOT_FOUND', message: 'Shot not found in this Project.' };
  if (target.kind === 'shot') {
    return ok({ shot: { id: shot.id, name: shot.name, durationMs: shot.durationMs,
      backgroundLayerId: shot.backgroundLayerId, layerCount: shot.layers.length,
      dialogueCount: shot.dialogues.length, timelineEventCount: shot.timelineEvents.length,
      audioClipCount: shot.audioClips.length, cameraMode: shot.camera?.mode ?? 'static' } });
  }
  if (target.kind === 'layers') {
    return ok({ shotId: shot.id, ...page(shot.layers.map(({ id, name, zIndex, source, locked, visible }) =>
      ({ id, name, zIndex, source, locked, visible })), target) });
  }
  const layer = shot.layers.find(({ id }) => id === target.layerId);
  if (!layer) return { ok: false, code: 'NOT_FOUND', message: 'Object not found in the specified Shot.' };
  const { id, name, source, parentLayerId, visualPlaceholder, x, y, scaleX, scaleY, rotationDeg, flipX, opacity, visible, locked } = layer;
  const object = { id, name, source, parentLayerId: parentLayerId ?? null, placeholder: visualPlaceholder === true, locked,
    authored: { x, y, scaleX, scaleY, rotationDeg, flipX, opacity, visible },
    motionTrackCount: layer.shotMotion?.tracks.length ?? 0 };
  if (target.timeMs === undefined) return ok({ shotId: shot.id, object });
  try {
    const evaluatedShot = evaluateShotAtTime(shot, target.timeMs, project);
    const evaluatedLayer = evaluatedShot.layers.find(entry => entry.id === id);
    if (!evaluatedLayer) return { ok: false, code: 'NOT_FOUND', message: 'Object not found in the evaluated Shot.' };
    const { x, y, scaleX, scaleY, rotationDeg, flipX, opacity, visible, currentExpressionId, characterBonePose,
      effectiveCameraSpace, assetId } = evaluatedLayer;
    const timeMs = evaluatedShot.timeMs;
    return ok({ shotId: shot.id, object: { ...object, timeDomain: 'shot-local', timeMs,
      evaluated: { x, y, scaleX, scaleY, rotationDeg, flipX, opacity, visible, currentExpressionId, assetId,
        ...(characterBonePose ? { characterBonePose } : {}), cameraSpace: effectiveCameraSpace ?? 'world' } },
    camera: prepareShotCamera(project, shot, 'static')(timeMs) ?? null });
  } catch {
    return { ok: false, code: 'COMMAND_FAILED', message: 'Could not evaluate the requested Shot and time.' };
  }
}
