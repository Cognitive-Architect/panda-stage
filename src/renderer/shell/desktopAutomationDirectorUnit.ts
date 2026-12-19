import type { Project } from '../../domain';
import { observeDirectorRootTrackEvidence, observeDirectorUnitTarget } from '../../domain/services/observeDirectorUnitTarget';
import type { DirectorUnitRevision } from '../../shared/desktop-automation-revision-api';
import { prepareDirectorReview } from './desktopAutomationDirector';

export class DirectorUnitBudgetError extends Error {}

/** Simulate only the declared local edit; selection is explicit and does not mutate drafts or GUI state. */
export function planDesktopDirectorUnit(project: Project, input: DirectorUnitRevision,
  edit: (target: DirectorUnitRevision['target'], value: string | number) => Project) {
  const started = performance.now();
  const shot = project.shots.find(row => row.id === input.shotId);
  if (!shot || shot.sharedSceneLink) {
    throw new Error('Requires an unshared, explicitly identified local Shot.');
  }
  if (input.candidates.length > input.budget.maxCandidates) throw new DirectorUnitBudgetError('The candidate budget was exceeded before any edit.');
  const before = observeDirectorUnitTarget(project, input);
  let selected = project;
  const candidates = input.candidates.map(candidate => {
    const next = edit(input.target, candidate.value);
    const after = observeDirectorUnitTarget(next, input);
    if (candidate.id === input.select) selected = next;
    return { id: candidate.id, changed: next !== project, after };
  });
  const after = candidates.find(candidate => candidate.id === input.select)!.after;
  const authoredReview = selected === project ? undefined : prepareDirectorReview(project, selected, [shot.id], input.goal);
  const review = authoredReview && input.target.kind === 'root-key' ? { ...authoredReview,
    exactFrame: { shotId: shot.id, layerId: input.target.layerId, timeMs: input.target.timeMs },
  } : authoredReview;
  const rootNoChangeEvidence = selected === project ? observeDirectorRootTrackEvidence(project, input) : undefined;
  const planningMs = performance.now() - started;
  if (planningMs > input.budget.maxPlanningMs) throw new DirectorUnitBudgetError('The planning time budget was exceeded. No Project edit was made.');
  const verify = (current: Project) => observeDirectorUnitTarget(current, input);
  return { project: selected, review, verify,
    evidence: { shotId: shot.id, goal: input.goal, target: input.target, before, after, candidates, selected: input.select,
      ...(rootNoChangeEvidence && { rootNoChangeEvidence }),
      verification: input.target.kind === 'root-key' ? 'native-evaluation' : 'formal-value', scope: 'local-shot', fromMs: 0, toMs: shot.durationMs, planningMs } };
}
