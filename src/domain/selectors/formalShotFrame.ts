import type { DialogueSilence } from '../../shared/dialogue-silence';
import { evaluatePreparedShotAtTime, normalizeShotTimeMs, type EvaluatedShot } from '../evaluate-shot-at-time';
import type { Project, Shot } from '../models';
import { prepareShotCached } from '../prepared-shot';
import { resolveExportFrameAuthoringTime } from '../timeline/frame-grid';
import { editorialSpeechShot } from './editorialSpeech';
import { projectShotDialogueVisual } from './temporalRender';

/** Shared authoring-clock and occurrence-specific Dialogue projection for Export and frame inspection. */
export function evaluateExportShotAtTime(
  project: Project,
  shot: Shot,
  requestedTimeMs: number,
  activeDialogueId?: string | null,
  dialogueSilence?: DialogueSilence,
  outputLayerId?: string,
  compositionSampleTimeMs?: number,
  occurrenceId?: string,
): EvaluatedShot {
  const visual = projectShotDialogueVisual(
    project,
    shot,
    evaluatePreparedShotAtTime(prepareShotCached(project, shot), requestedTimeMs, {
      graphicFrameTimeMs: resolveExportFrameAuthoringTime(requestedTimeMs, shot.durationMs),
      compositionSampleTimeMs,
    }),
    activeDialogueId,
    dialogueSilence,
    editorialSpeechShot(project, shot, normalizeShotTimeMs(requestedTimeMs, shot.durationMs), occurrenceId),
  );
  return outputLayerId ? {
    ...visual,
    backgroundLayerId: null,
    layers: visual.layers.filter(({ id }) => id === outputLayerId),
  } : visual;
}
