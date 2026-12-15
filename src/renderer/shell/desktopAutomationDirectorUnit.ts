import { evaluateShotAtTime, type Project, type Shot } from '../../domain';
import type { DirectorUnitRevision } from '../../shared/desktop-automation-revision-api';
import { prepareDirectorReview } from './desktopAutomationDirector';

export class DirectorUnitBudgetError extends Error {}

function observe(project: Project, shot: Shot, target: DirectorUnitRevision['target']) {
  if (target.kind === 'shot-title') return shot.name;
  if (target.kind === 'dialogue-text') {
    const line = shot.dialogues.find(line => line.id === target.dialogueId);
    if (!line) throw new Error('The protected dialogue target is not in this Shot.');
    if (line.audioClipId || line.preparedAudio || shot.dialogueAnchors?.some(anchor => anchor.dialogueId === line.id)) {
      throw new Error('Use the existing linked voice and dialogue workflow before revising this line.');
    }
    return line.text;
  }
  const layer = shot.layers.find(layer => layer.id === target.layerId);
  if (!layer || target.timeMs >= shot.durationMs) throw new Error('A real layer and playable frame are required.');
  if (layer.source.kind !== 'asset' && layer.source.kind !== 'character' ||
      shot.layers.some(entry => entry.parentLayerId === layer.id || entry.parentKeys?.some(key => key.parentLayerId === layer.id)) ||
      layer.parentLayerId || layer.parentKeys?.length || shot.camera?.mode && shot.camera.mode !== 'static' ||
      shot.camera?.autoFraming || shot.dialogueAnchors?.some(anchor => anchor.target.kind === 'motion' && anchor.target.layerId === layer.id)) {
    throw new Error('Parented, camera-linked, or anchored edits require separate impact review.');
  }
  if (layer.maskTargets?.length) throw new Error('Coverage mask edits require separate impact review.');
  const active = evaluateShotAtTime(shot, target.timeMs, project).layers.find(entry => entry.id === layer.id);
  if (!active) throw new Error('The selected layer has no formal pose at this frame.');
  return JSON.stringify({ x: active.x, y: active.y, scaleX: active.scaleX, scaleY: active.scaleY,
    rotationDeg: active.rotationDeg, opacity: active.opacity, visible: active.visible });
}

/** Simulate only the declared local edit; selection is explicit and does not mutate drafts or GUI state. */
export function planDesktopDirectorUnit(project: Project, input: DirectorUnitRevision,
  edit: (target: DirectorUnitRevision['target'], value: string | number) => Project) {
  const started = performance.now();
  const shot = project.shots.find(row => row.id === input.shotId);
  if (!shot || shot.sharedSceneLink) {
    throw new Error('Requires an unshared, explicitly identified local Shot.');
  }
  if (input.candidates.length > input.budget.maxCandidates) throw new DirectorUnitBudgetError('The candidate budget was exceeded before any edit.');
  const before = observe(project, shot, input.target);
  let selected = project;
  const candidates = input.candidates.map(candidate => {
    const next = edit(input.target, candidate.value);
    const nextShot = next.shots.find(row => row.id === shot.id)!;
    const after = observe(next, nextShot, input.target);
    if (candidate.id === input.select) selected = next;
    return { id: candidate.id, changed: next !== project, after };
  });
  const after = candidates.find(candidate => candidate.id === input.select)!.after;
  const authoredReview = selected === project ? undefined : prepareDirectorReview(project, selected, [shot.id], input.goal);
  const review = authoredReview && input.target.kind === 'root-key' ? { ...authoredReview,
    exactFrame: { shotId: shot.id, layerId: input.target.layerId, timeMs: input.target.timeMs },
  } : authoredReview;
  const planningMs = performance.now() - started;
  if (planningMs > input.budget.maxPlanningMs) throw new DirectorUnitBudgetError('The planning time budget was exceeded. No Project edit was made.');
  const verify = (current: Project) => {
    const actualShot = current.shots.find(row => row.id === shot.id);
    if (!actualShot) throw new Error('The formal Shot was unavailable after commit.');
    return observe(current, actualShot, input.target);
  };
  return { project: selected, review, verify,
    evidence: { shotId: shot.id, goal: input.goal, target: input.target, before, after, candidates, selected: input.select,
      verification: input.target.kind === 'root-key' ? 'native-evaluation' : 'formal-value', scope: 'local-shot', fromMs: 0, toMs: shot.durationMs, planningMs } };
}
