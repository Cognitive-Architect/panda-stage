import { z } from 'zod';
import { occurrenceId } from '../domain/composition-audio-occurrences';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { Project } from '../domain/models/project';
import { editorialClock, editorialSequence, editorialView } from '../domain/selectors/editorialClock';
import { mapProjectTime } from '../domain/selectors/projectTime';
import { stableReceiptJson } from '../domain/scene/stable-receipt-json';
export const SavedSeriesSceneSchema = z.strictObject({
  projectRoot: z.string().min(1), projectId: z.uuid(), savedAt: z.string(), savedModel: z.hash('sha256'),
  episodeId: z.uuid(), sequenceId: z.uuid(), shotId: z.uuid(), occurrenceId: z.uuid(), takeId: z.uuid().optional(),
  startMs: z.int().nonnegative(), endMs: z.int().nonnegative(),
  sourceInMs: z.int().nonnegative(), sourceOutMs: z.int().nonnegative(),
}).refine(row => row.endMs > row.startMs && row.sourceOutMs > row.sourceInMs);
export type SavedSeriesScene = z.infer<typeof SavedSeriesSceneSchema>;

/** Bind the exact saved Project model, not its filename, mtime or raw media bytes. */
export const savedSeriesSceneModel = (project: Project): string =>
  bytesToHex(sha256(new TextEncoder().encode(stableReceiptJson(project))));

export const defaultSeriesCutId = (projectId: string): string =>
  occurrenceId(projectId, [], 'episode-default-cut');

/** Use the saved first cut only when its native occurrence identity proves it. */
export function savedSeriesCutView(project: Project): Project {
  if (project.activeEditorialSequenceId || !project.seriesTemplate?.episode) return project;
  const defaultId = defaultSeriesCutId(project.id);
  if (editorialSequence(project, defaultId)?.occurrences.length) return editorialView(project, defaultId);
  // A template presentation keeps its own cut ID. The normal first-cut
  // writer uses that ID to seed occurrences, so a sole exact match can be
  // recovered from old saved episodes without picking an arbitrary cut.
  const sceneIds = new Set(project.genesisScriptSources?.flatMap(source => source.shots.map(shot => shot.shotId)));
  const retainedCuts = project.editorialSequences?.filter(sequence => sequence.presentations?.length &&
    sequence.occurrences.some(row => sceneIds.has(row.shotId) && row.id === occurrenceId(sequence.id, [], row.shotId)));
  return retainedCuts?.length === 1 ? editorialView(project, retainedCuts[0]!.id) : project;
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
