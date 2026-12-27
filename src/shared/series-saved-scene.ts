import { z } from 'zod';
import { occurrenceId } from '../domain/composition-audio-occurrences';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { Project } from '../domain/models/project';
import { editorialClock, editorialSequence, editorialView } from '../domain/selectors/editorialClock';
import { projectEditorialPresentation } from '../domain/services/EditorialPresentationService';
import { mapProjectTime } from '../domain/selectors/projectTime';
import { stableReceiptJson } from '../domain/scene/stable-receipt-json';
import type { DeliveryReviewRangeCoverage } from './delivery-provenance';
export const SavedSeriesSceneSchema = z.strictObject({
  projectRoot: z.string().min(1), projectId: z.uuid(), savedAt: z.string(), savedModel: z.hash('sha256'),
  episodeId: z.uuid(), sequenceId: z.uuid(), shotId: z.uuid(), occurrenceId: z.uuid(), takeId: z.uuid().optional(),
  startMs: z.int().nonnegative(), endMs: z.int().nonnegative(),
  sourceInMs: z.int().nonnegative(), sourceOutMs: z.int().nonnegative(),
}).refine(row => row.endMs > row.startMs && row.sourceOutMs > row.sourceInMs);

// A delivery can also come from an ordinary saved project without a series template.
// Keep the original episode locator strict. A review always pins both clocks.
export const SavedReviewSceneSchema = z.strictObject({
  ...SavedSeriesSceneSchema.shape, episodeId: z.uuid().optional(), profileId: z.uuid().optional(),
  reviewPosition: z.strictObject({ sequenceTimeMs: z.int().nonnegative(), sourceTimeMs: z.int().nonnegative() }),
}).refine(row => row.startMs <= row.reviewPosition.sequenceTimeMs && row.reviewPosition.sequenceTimeMs < row.endMs &&
  row.sourceInMs <= row.reviewPosition.sourceTimeMs && row.reviewPosition.sourceTimeMs < row.sourceOutMs);
type SavedReviewScene = z.infer<typeof SavedReviewSceneSchema>;
export type SavedSeriesScene = z.infer<typeof SavedSeriesSceneSchema> | SavedReviewScene;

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

  const previewProject = 'reviewPosition' in target ? reviewView(project, target.sequenceId, target.profileId) : savedSeriesCutView(project);
  if (!previewProject || previewProject.activeEditorialSequenceId !== target.sequenceId || !editorialSequence(previewProject)) return;
  const span = savedAppearance(previewProject, target);
  if (!span || span.startMs !== target.startMs || span.endMs !== target.endMs ||
      span.sourceInMs !== target.sourceInMs || span.sourceOutMs !== target.sourceOutMs) return;
  const review = 'reviewPosition' in target ? target.reviewPosition : undefined;
  const position = matchAppearance(previewProject, target.occurrenceId, review?.sequenceTimeMs ?? target.startMs, review?.sourceTimeMs);
  if (!position || savedSeriesSceneModel(project) !== target.savedModel) return;
  return { ...position, previewProject };
}

function reviewView(project: Project, sequenceId: string, profileId?: string) {
  const sequence = editorialSequence(project, sequenceId);
  if (!sequence) return;
  if (!profileId) return editorialView(project, sequenceId);
  if (sequence.presentations?.some(row => row.id === profileId))
    return projectEditorialPresentation(project, sequenceId, profileId).project;
}

function savedAppearance(view: Project, target: Pick<SavedSeriesScene, 'occurrenceId' | 'shotId' | 'takeId'>) {
  const span = editorialClock(view).spans.find(item => item.occurrence?.id === target.occurrenceId);
  if (!span?.occurrence || span.occurrence.exchange?.gap || span.shot.id !== target.shotId) return;
  const set = view.shotTakes?.find(row => row.shotId === target.shotId);
  const takeId = span.occurrence.takeId ?? set?.activeId;
  if (takeId === target.takeId && (!takeId || set?.takes.some(take => take.id === takeId))) return span;
}

function matchAppearance(view: Project, occurrenceId: string, at: number, local?: number) {
  const position = mapProjectTime(view, at);
  if (position.projectTimeMs !== at) return;
  if (position.occurrenceId === occurrenceId && (local === undefined || local === position.shotLocalTimeMs)) return position;
  if (local !== undefined && position.transition?.outgoingOccurrenceId === occurrenceId &&
      position.transition.outgoingTimeMs === local) return position;
}

/** Bind only the visible page of verified declarations. The same Shot can
 * appear many times and a single appearance can contain many decisions. */
export function savedReviewTargets(project: Project, projectRoot: string, sequenceId: string,
  coverage: Pick<DeliveryReviewRangeCoverage, 'ranges' | 'rangeOffset'>, profileId?: string) {
  if (!coverage.ranges.some(row => row.status === 'bound' && row.declaration.disposition === 'unresolved')) return [];
  const view = reviewView(project, sequenceId, profileId);
  if (!view) return [];
  const savedModel = savedSeriesSceneModel(project);
  return coverage.ranges.flatMap(({ declaration, position, status }, index) => {
    if (status !== 'bound' || !position || position.occurrenceId !== declaration.occurrenceId ||
        position.frameIndex !== declaration.startFrame || declaration.disposition !== 'unresolved') return [];
    const { shotId, occurrenceId, takeId, sequenceTimeMs, sourceTimeMs } = position;
    const span = savedAppearance(view, position);
    if (!span || !matchAppearance(view, occurrenceId, sequenceTimeMs, sourceTimeMs)) return [];
    const scene: SavedReviewScene = {
      projectRoot, projectId: project.id, episodeId: project.seriesTemplate?.episode?.episodeId, savedAt: project.updatedAt,
      savedModel, sequenceId, profileId, occurrenceId, shotId, takeId, startMs: span.startMs, endMs: span.endMs,
      sourceInMs: span.sourceInMs, sourceOutMs: span.sourceOutMs, reviewPosition: { sequenceTimeMs, sourceTimeMs },
    };
    return [{ rangeIndex: coverage.rangeOffset + index, scene }];
  });
}
