import type { MuseSearchRow } from '../../../shared/muse-search-api';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';

export type MuseSearchEditorBinding = { projectId: string; projectRoot: string; revision: number; openInstanceId: number };
type ProjectLocator = Extract<MuseSearchRow['locator'], { scope: 'project' }>;

export function matchesMuseSearchEditor(binding: MuseSearchEditorBinding, current: EditorProjectSnapshot | null, openInstanceId: number | null) {
  return current?.project.id === binding.projectId && current.projectRoot === binding.projectRoot &&
    current.revision === binding.revision && openInstanceId === binding.openInstanceId;
}

export function museSearchJump(
  binding: MuseSearchEditorBinding, current: EditorProjectSnapshot | null, openInstanceId: number | null,
  locator: ProjectLocator, use: ProjectLocator['uses'][number],
) {
  if (!current || !matchesMuseSearchEditor(binding, current, openInstanceId) || locator.projectId !== binding.projectId) return null;
  const shot = current.project.shots.find(row => row.id === use.shotId);
  if (!shot || use.layerId && !shot.layers.some(layer => layer.id === use.layerId && layer.source.kind === use.layerKind)) return null;
  if (use.eventId) {
    const event = shot.timelineEvents.find(row => row.id === use.eventId);
    if (event?.type !== 'character-action' || event.layerId !== use.layerId ||
      event.startMs !== use.startMs || event.endMs !== use.endMs) return null;
  }
  const timeMs = use.frameMs ?? use.startMs;
  if (!Number.isInteger(timeMs) || timeMs < 0 || timeMs >= shot.durationMs) return null;
  return { shotId: shot.id, layerId: use.layerId, timeMs, durationMs: shot.durationMs };
}
