import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../layer-parent-space';
import type { Project } from '../models/project';
import { ReviewMarkSchema, type ReviewMark } from '../models/reviewMark';
import type { Shot } from '../models/shot';

type ReviewEdit =
  | (Pick<ReviewMark, 'tool' | 'points' | 'timeMs' | 'range' | 'camera'> & { action: 'add'; layerId?: string })
  | { action: 'text'; id: string; text: string }
  | { action: 'remove'; id: string };

function position(project: Project, shot: Shot, timeMs: number, layerId: string) {
  const layer = evaluateShotAtTime(shot, timeMs, project).layers.find(row => row.id === layerId);
  if (!layer) return null;
  const matrix = evaluatedLayerWorldMatrix(layer);
  return { x: matrix.tx, y: matrix.ty };
}

/** Resolve by identity, never by a similar name or a nearby drawing. */
export function reviewPosition(project: Project, shot: Shot, mark: ReviewMark) {
  if (mark.timeMs > shot.durationMs) return { status: 'outside-shot', current: null };
  if (!mark.target) return { status: 'stage', current: null };
  const current = position(project, shot, mark.timeMs, mark.target.layerId);
  if (!current) return { status: 'missing', current };
  const delta = { x: current.x - mark.target.position.x, y: current.y - mark.target.position.y };
  return { status: 'linked', current, delta, moved: Math.hypot(delta.x, delta.y) > 1e-6 };
}

export function editReviewMarks(project: Project, shotId: string, edit: ReviewEdit): Project {
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot) return project;
  const original = shot.reviewMarks ?? [];
  let reviewMarks: ReviewMark[];
  if (edit.action === 'add') {
    const { timeMs, points, tool, range, layerId, camera } = edit;
    const first = points[0];
    if (timeMs > shot.durationMs || !first || !points.some(p => p.x !== first.x || p.y !== first.y)) return project;
    const layer = shot.layers.find(row => row.id === layerId);
    const origin = layer && position(project, shot, timeMs, layer.id);
    if (layerId && !origin) return project;
    const mark = ReviewMarkSchema.parse({ id: crypto.randomUUID(), tool, timeMs, points,
      ...(range && { range }), ...(camera && { camera }),
      ...(layer && origin && { target: { layerId: layer.id, name: layer.name, position: origin } }),
    });
    reviewMarks = [...original, mark];
  } else {
    const found = original.find(mark => mark.id === edit.id);
    if (!found) return project;
    if (edit.action === 'remove') reviewMarks = original.filter(mark => mark !== found);
    else {
      const text = edit.text.trim();
      if (text === (found.text ?? '')) return project;
      const updated = ReviewMarkSchema.parse({ ...found, text });
      reviewMarks = original.map(mark => mark === found ? updated : mark);
    }
  }
  const next = { ...shot, reviewMarks: reviewMarks.length ? reviewMarks : undefined };
  return { ...project, updatedAt: new Date().toISOString(), shots: project.shots.map(row => row === shot ? next : row) };
}
