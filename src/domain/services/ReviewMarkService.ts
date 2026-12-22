import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../layer-parent-space';
import type { Project } from '../models/project';
import { ReviewMarkSchema, type ReviewMark } from '../models/reviewMark';
import type { Shot } from '../models/shot';
import { describeStageLayerTarget, resolveStagePickOccurrence, stagePickTakeId, verifyStagePickTarget, type StagePickToken } from './StagePickService';

type ReviewEdit =
  | (Pick<ReviewMark, 'tool' | 'points' | 'timeMs' | 'range' | 'camera' | 'occurrence' | 'text'> & { action: 'add'; layerId?: string })
  | { action: 'text'; id: string; text: string }
  | { action: 'target'; id: string; layerId: string }
  | { action: 'remove'; id: string };

function position(project: Project, shot: Shot, timeMs: number, layerId: string) {
  const layer = evaluateShotAtTime(shot, timeMs, project).layers.find(row => row.id === layerId);
  if (!layer) return null;
  const matrix = evaluatedLayerWorldMatrix(layer);
  return { x: matrix.tx, y: matrix.ty };
}

function resolveShotForMark(project: Project, shot: Shot, occurrence: ReviewMark['occurrence']) {
  if (!occurrence) return shot;
  return resolveStagePickOccurrence(project, shot.id, occurrence).shot;
}

/** Resolve by identity, never by a similar name or a nearby drawing. */
export function reviewPosition(project: Project, shot: Shot, mark: ReviewMark) {
  let activeShot = shot;
  if (mark.occurrence) {
    try { activeShot = resolveShotForMark(project, shot, mark.occurrence); }
    catch { return { status: 'missing', current: null }; }
  }
  if (mark.timeMs > activeShot.durationMs) return { status: 'outside-shot', current: null };
  if (!mark.target) return { status: 'stage', current: null };
  const current = position(project, activeShot, mark.timeMs, mark.target.layerId);
  if (!current) return { status: 'missing', current };
  const delta = { x: current.x - mark.target.position.x, y: current.y - mark.target.position.y };
  return { status: 'linked', current, delta, moved: Math.hypot(delta.x, delta.y) > 1e-6 };
}

export function createPickedReviewMark(project: Project, shotId: string, instanceId: number, pick: StagePickToken, text: string) {
  const { layerId, timeMs, throughCamera } = pick;
  const { description } = describeStageLayerTarget({ project, shotId, layerId, timeMs, throughCamera, location: pick });
  const { occurrence, editablePivot } = description;
  const check = verifyStagePickTarget(project, pick, {
    projectId: project.id, instanceId, shotId, layerId, timeMs, throughCamera,
    sequenceId: occurrence?.sequenceId, occurrenceId: occurrence?.occurrenceId,
    takeId: stagePickTakeId(project, shotId, occurrence),
  });
  if (!check.valid) throw new Error('点选目标已变化，请重新点选后再批注。');
  const { x, y } = editablePivot.stage;
  const radius = Math.min(project.width, project.height) / 16;
  const next = editReviewMarks(project, shotId, {
    action: 'add', tool: 'ellipse', timeMs, layerId, text, camera: throughCamera,
    points: [{ x: x - radius, y: y - radius }, { x: x + radius, y: y + radius }],
    occurrence: occurrence && { sequenceId: occurrence.sequenceId, occurrenceId: occurrence.occurrenceId, takeId: occurrence.takeId },
  });
  const mark = next.shots.find(row => row.id === shotId)?.reviewMarks?.at(-1);
  if (next === project || !mark) throw new Error('无法在所选位置创建批注。');
  return { project: next, value: mark };
}

export function editReviewMarks(project: Project, shotId: string, edit: ReviewEdit): Project {
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot) return project;
  const original = shot.reviewMarks ?? [];
  let reviewMarks: ReviewMark[];
  if (edit.action === 'add') {
    const { timeMs, points, tool, range, layerId, camera, occurrence } = edit;
    const first = points[0];
    const resolvedShot = resolveShotForMark(project, shot, occurrence);
    if (timeMs > resolvedShot.durationMs || !first || !points.some(p => p.x !== first.x || p.y !== first.y)) return project;
    const layer = resolvedShot.layers.find(row => row.id === layerId);
    const origin = layer && position(project, resolvedShot, timeMs, layer.id);
    if (layerId && !origin) return project;
    const mark = ReviewMarkSchema.parse({ id: crypto.randomUUID(), tool, timeMs, points,
      ...(edit.text && { text: edit.text }),
      ...(range && { range }), ...(camera && { camera }), ...(occurrence && { occurrence }),
      ...(layer && origin && { target: { layerId: layer.id, name: layer.name, position: origin } }),
    });
    reviewMarks = [...original, mark];
  } else {
    const found = original.find(mark => mark.id === edit.id);
    if (!found) return project;
    if (edit.action === 'remove') reviewMarks = original.filter(mark => mark !== found);
    else if (edit.action === 'target') {
      const resolvedShot = resolveShotForMark(project, shot, found.occurrence);
      const layer = resolvedShot.layers.find(row => row.id === edit.layerId);
      const origin = layer && position(project, resolvedShot, found.timeMs, layer.id);
      if (!layer || !origin) return project;
      if (found.target?.layerId === layer.id) return project;
      const updated = ReviewMarkSchema.parse({ ...found, target: { layerId: layer.id, name: layer.name, position: origin } });
      reviewMarks = original.map(mark => mark === found ? updated : mark);
    } else {
      const text = edit.text.trim();
      if (text === (found.text ?? '')) return project;
      const updated = ReviewMarkSchema.parse({ ...found, text });
      reviewMarks = original.map(mark => mark === found ? updated : mark);
    }
  }
  const next = { ...shot, reviewMarks: reviewMarks.length ? reviewMarks : undefined };
  return { ...project, updatedAt: new Date().toISOString(), shots: project.shots.map(row => row === shot ? next : row) };
}
