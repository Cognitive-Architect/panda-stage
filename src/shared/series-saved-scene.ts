import { occurrenceId } from '../domain/composition-audio-occurrences';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { Project } from '../domain/models/project';
import { editorialClock, editorialSequence, editorialView } from '../domain/selectors/editorialClock';
import { mapProjectTime } from '../domain/selectors/projectTime';
import { stableReceiptJson } from '../domain/scene/stable-receipt-json';
import type { SeriesSceneCoverage } from './series-production-api';

type Appearance = SeriesSceneCoverage['scenes'][number]['occurrences'][number];
export type SavedSeriesScene = Pick<Appearance, 'takeId' | 'startMs' | 'endMs' | 'sourceInMs' | 'sourceOutMs'> & {
  projectRoot: string; projectId: string; savedAt: string; savedModel: string; episodeId: string;
  sequenceId: string; shotId: string; occurrenceId: string;
};

/** Bind the exact saved Project model, not its filename, mtime or raw media bytes. */
export const savedSeriesSceneModel = (project: Project): string =>
  bytesToHex(sha256(new TextEncoder().encode(stableReceiptJson(project))));

export const defaultSeriesCutId = (projectId: string): string =>
  occurrenceId(projectId, [], 'episode-default-cut');

/** Only the actually saved default cut can stand in for a missing selection. */
export function savedSeriesCutView(project: Project): Project {
  if (project.activeEditorialSequenceId || !project.seriesTemplate?.episode) return project;
  const defaultId = defaultSeriesCutId(project.id);
  return editorialSequence(project, defaultId)?.occurrences.length ? editorialView(project, defaultId) : project;
}

export function resolveSavedSeriesScene(snapshot: { project: Project; projectRoot: string; dirty: boolean }, target: SavedSeriesScene) {
  const { project, projectRoot, dirty } = snapshot;
  if (dirty || projectRoot !== target.projectRoot || project.id !== target.projectId ||
      project.updatedAt !== target.savedAt || project.seriesTemplate?.episode?.episodeId !== target.episodeId) return;

  const previewProject = savedSeriesCutView(project);
  if (previewProject.activeEditorialSequenceId !== target.sequenceId || !editorialSequence(previewProject)) return;
  const { spans, durationMs } = editorialClock(previewProject);
  const position = mapProjectTime(previewProject, target.startMs);
  const span = position.shotIndex === null ? undefined : spans[position.shotIndex];
  if (!span?.occurrence || span.occurrence.id !== target.occurrenceId || span.occurrence.exchange?.gap ||
      span.shot.id !== target.shotId || span.startMs !== target.startMs || span.endMs !== target.endMs ||
      span.sourceInMs !== target.sourceInMs || span.sourceOutMs !== target.sourceOutMs || target.startMs >= durationMs) return;
  const set = project.shotTakes?.find(takeSet => takeSet.shotId === target.shotId);
  const takeId = span.occurrence.takeId ?? set?.activeId;
  if (takeId !== target.takeId || takeId && !set?.takes.some(take => take.id === takeId) ||
      savedSeriesSceneModel(project) !== target.savedModel) return;
  return { ...position, previewProject };
}
