import type { EvaluatedLayer } from '../evaluate-shot-at-time';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { resolveLayerVisualParts } from '../selectors/visualParts';

/** Check actual authored Part visibility, not coverage by other pixels. */
export function hasVisibleMappedPalm(project: Project, shot: Shot, performer: EvaluatedLayer,
  partId: string, timeMs: number) {
  return resolveLayerVisualParts(project, shot, performer, timeMs, undefined,
    { collectCandidates: false, omitTemporalEffects: true }).parts.some(part =>
    'characterPartId' in part.source && part.source.characterPartId === partId &&
    part.visible !== false && (part.opacity ?? 1) > 0);
}
