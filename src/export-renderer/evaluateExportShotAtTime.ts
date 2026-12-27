import type { EvaluatedShot, Project, Shot } from '../domain';
import { normalizeShotTimeMs } from '../domain/evaluate-shot-at-time';
import { evaluateExportShotAtTime } from '../domain/selectors/formalShotFrame';
import type { DialogueSilence } from '../shared/dialogue-silence';
import { evaluateSubtitleAtTime, type SubtitleCue } from '../shared/preview/subtitle-engine';

export interface ExportFrameEvaluation {
  readonly subtitle: SubtitleCue | null;
  readonly evaluatedShot: EvaluatedShot;
}

export { evaluateExportShotAtTime };

/**
 * Evaluates a formal export frame in a single Shot evaluation pass:
 * normalizes `requestedTimeMs` purely for subtitle selection, then runs the
 * formal authoring-clock Shot evaluation + dialogue projection + draw filter.
 */
export function evaluateFormalExportFrame(
  project: Project,
  shot: Shot,
  requestedTimeMs: number,
  subtitleCues: readonly SubtitleCue[],
  dialogueSilence?: DialogueSilence,
  outputLayerId?: string,
  compositionSampleTimeMs?: number,
  occurrenceId?: string,
): ExportFrameEvaluation {
  const subtitle = evaluateSubtitleAtTime(
    subtitleCues,
    normalizeShotTimeMs(requestedTimeMs, shot.durationMs),
  );
  const evaluatedShot = selectExportDrawingLayers(
    evaluateExportShotAtTime(
      project,
      shot,
      requestedTimeMs,
      undefined,
      dialogueSilence,
      outputLayerId,
      compositionSampleTimeMs,
      occurrenceId,
    ),
  );
  return { subtitle, evaluatedShot };
}

/** Apply the draw filter only after layer inheritance and dialogue evaluation. */
export function selectExportDrawingLayers(shot: EvaluatedShot): EvaluatedShot {
  return { ...shot, layers: shot.layers.filter(({ visible, control }) => visible && !control) };
}
