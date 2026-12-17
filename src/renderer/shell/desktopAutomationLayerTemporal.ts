import { LayerService, ProjectSchema, TimelineEventSchema, evaluateShotAtTime, type Project } from '../../domain';
import { deleteExpressionEvent, upsertExpressionEventAtTime } from '../../domain/services/ExpressionEventService';
import { clearGraphicFrameAtTime, findGraphicFrameKey, setGraphicFrameAtTime, syncGraphicPlaybackForward } from '../../domain/services/GraphicFrameEventService';
import { resolveTimelineFrameTime } from '../../domain/timeline/frame-grid';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'layer.temporal.edit' }>;

export function applyDesktopLayerTemporal(project: Project, { shotId, layerId, edit }: Command) {
  const shot = project.shots.find(item => item.id === shotId);
  const layer = shot?.layers.find(item => item.id === layerId);
  if (!shot || !layer) throw new Error('The object is not in the specified Shot.');
  if (layer.locked) throw new Error('The Layer is locked.');
  const address = { shotId, layerId, editKind: edit.kind };
  const timeMs = 'timeMs' in edit ? resolveTimelineFrameTime(edit.timeMs, shot.durationMs) : undefined;
  if ('timeMs' in edit && (edit.timeMs >= shot.durationMs || timeMs === undefined || timeMs >= shot.durationMs)) {
    throw new Error('Choose a frame strictly inside the Shot.');
  }

  let updated: Project;
  let stoppedAt: string | undefined;
  const layers = new LayerService();
  switch (edit.kind) {
    case 'expression.set':
      updated = upsertExpressionEventAtTime(project, shotId, layerId, edit.expressionId, edit.timeMs);
      break;
    case 'expression.remove':
      updated = deleteExpressionEvent(project, shotId, layerId, edit.eventId);
      break;
    case 'flip.set': {
      const existing = shot.timelineEvents.find(item => item.type === 'flip' && item.layerId === layerId && item.startMs === timeMs!);
      if (existing && existing.type === 'flip' && existing.flipped === edit.flipped) {
        updated = project;
      } else {
        const event = TimelineEventSchema.parse({
          id: existing?.id ?? crypto.randomUUID(), type: 'flip', layerId, startMs: timeMs!, endMs: timeMs!, axis: 'horizontal', flipped: edit.flipped,
        });
        updated = ProjectSchema.parse({
          ...project,
          shots: project.shots.map(candidate => candidate.id !== shotId ? candidate : {
            ...candidate,
            timelineEvents: existing
              ? candidate.timelineEvents.map(item => item.id === existing.id ? event : item)
              : [...candidate.timelineEvents, event],
          }),
        });
      }
      break;
    }
    case 'graphic-frame.set':
      updated = setGraphicFrameAtTime(project, shotId, layerId, edit.animationId, edit.sourceFrameIndex, edit.timeMs);
      break;
    case 'graphic-frame.remove':
      updated = clearGraphicFrameAtTime(project, shotId, layerId, edit.animationId, edit.timeMs, edit.eventId);
      break;
    case 'graphic-playback.sync':
      updated = syncGraphicPlaybackForward(project, shotId, layerId, edit.animationId, edit.timeMs, edit.endMs, edit.settings);
      break;
    case 'animation.playback':
      updated = layers.updateAnimationPlayback(project, shotId, layerId, edit);
      break;
    case 'animation.source-loop': {
      const result = layers.applySourceLoop(project, shotId, layerId, {
        ...edit, throughLayerId: edit.throughLayerId ?? layerId, closingReference: edit.closingReference ?? false,
      });
      updated = result.project;
      stoppedAt = result.stoppedAt;
      break;
    }
  }

  const resultShot = updated.shots.find(item => item.id === shotId)!;
  const current = resultShot.layers.find(item => item.id === layerId)!;
  const frame = edit.kind === 'graphic-frame.set' ? findGraphicFrameKey(resultShot, layerId, edit.animationId, timeMs!) : undefined;
  const expression = edit.kind === 'expression.set' ? resultShot.timelineEvents
    .filter(item => item.type === 'expression' && item.layerId === layerId && item.startMs === timeMs)
    .sort((a, b) => a.id.localeCompare(b.id)).at(-1) : undefined;
  const sync = edit.kind === 'graphic-playback.sync' ? resultShot.timelineEvents.find(item =>
    item.type === 'graphic-playback' && item.layerId === layerId && item.startMs === timeMs) : undefined;
  const event = frame ?? expression ?? sync;
  const evaluated = edit.kind === 'expression.set' ? evaluateShotAtTime(resultShot, timeMs!, updated).layers.find(item => item.id === layerId) : undefined;
  return { project: updated, value: { ...address, ...(timeMs === undefined ? {} : { timeMs }),
    ...(event ? { event } : {}), ...(evaluated?.currentExpressionId ? { expressionId: evaluated.currentExpressionId } : {}),
    ...(current.source.kind === 'animation' ? { animationId: current.source.animationId, startTimeMs: current.startTimeMs,
      playback: current.animationPlayback, sourceRange: current.animationSourceRange ?? null, stoppedAt: stoppedAt ?? null } : {}) } };
}
