import { invertAffineMatrix, type AffineMatrix2D } from '../../shared/affine-matrix';
import { characterEndEffectorLayerStageMatrix } from '../character-end-effector-lock';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { LayerContactMarkSchema, type LayerContactMark } from '../models/layerContactMark';
import { ProjectSchema, type Project } from '../models/project';
import { recordLocalOverrideOnLinkedShot } from './SharedSceneService';

type Point = LayerContactMark['start'];
export const CONTACT_MARK_NAMES = { ground: '地面', seat: '座面', hinge: '轴点', grip: '握点', mouth: '嘴边' } as const;
export const pointThroughContactMatrix = ({ a, b, c, d, tx, ty }: AffineMatrix2D, { x, y }: Point): Point =>
  ({ x: a * x + c * y + tx, y: b * x + d * y + ty });

export function projectPointOnContactLine(point: Point, start: Point, end: Point): Point {
  const x = end.x - start.x, y = end.y - start.y;
  const extent = x * x + y * y;
  if (!(extent >= 1e-8)) throw new Error('支撑线已折叠，无法使用。');
  const t = Math.max(0, Math.min(1, ((point.x - start.x) * x + (point.y - start.y) * y) / extent));
  return { x: start.x + t * x, y: start.y + t * y };
}

export function editLayerContactMark(
  project: Project, shotId: string, layerId: string,
  edit: { kind: 'contact.mark'; timeMs: number; mark: Omit<LayerContactMark, 'id'> & { id?: string } } |
    { kind: 'contact.remove'; markId: string },
  createId = () => crypto.randomUUID(),
): Project {
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === layerId);
  if (!shot || !layer || layer.locked || layer.source.kind === 'control') throw new Error('请选择可编辑的场景图层。');
  const previous = layer.contactMarks ?? [];
  let marks: LayerContactMark[];
  if (edit.kind === 'contact.remove') {
    marks = previous.filter(mark => mark.id !== edit.markId);
    if (marks.length === previous.length) return project;
  } else {
    if (edit.timeMs >= shot.durationMs) throw new Error('请选择镜头内的帧。');
    const sample = evaluateShotAtTime(shot, edit.timeMs, project).layers.find(row => row.id === layerId);
    const inverse = sample && !sample.parentSpaceUnavailable &&
      invertAffineMatrix(characterEndEffectorLayerStageMatrix(sample, { x: 0, y: 0 }));
    if (!inverse || sample?.effectiveCameraSpace === 'screen') throw new Error('无法在这一帧保存场景接触点。');
    if (edit.mark.id && !previous.some(row => row.id === edit.mark.id)) throw new Error('接触标记已变更。');
    const mark = LayerContactMarkSchema.parse({ ...edit.mark, id: edit.mark.id ?? createId(),
      start: pointThroughContactMatrix(inverse, edit.mark.start),
      ...(edit.mark.end ? { end: pointThroughContactMatrix(inverse, edit.mark.end) } : {}) });
    if (edit.mark.id && JSON.stringify(previous.find(row => row.id === mark.id)) === JSON.stringify(mark)) return project;
    marks = edit.mark.id ? previous.map(row => row.id === mark.id ? mark : row) : [...previous, mark];
  }
  const next = ProjectSchema.parse({ ...project, shots: project.shots.map(row => row === shot
    ? { ...shot, layers: shot.layers.map(item => item === layer ? { ...layer, contactMarks: marks.length ? marks : undefined } : item) }
    : row) });
  return recordLocalOverrideOnLinkedShot(next, shot.id, layer.id, ['contacts']);
}
