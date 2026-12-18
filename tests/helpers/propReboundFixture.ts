import { ProjectSchema } from '../../src/domain/models/project';
import type { PropReboundInput } from '../../src/domain/models/propRebound';
import { buildProject, IDS } from '../unit/domain/testProject';

const tableId = 'cf990000-0000-4000-8000-000000000001';
const plateId = 'cf990000-0000-4000-8000-000000000002';
const tableMark = 'cf990000-0000-4000-8000-000000000003';
const plateMark = 'cf990000-0000-4000-8000-000000000004';
export const propReboundFixture = (depth = 0) => {
  const project = buildProject(), shot = project.shots[0]!;
  const prop = shot.layers.find(layer => layer.id === IDS.layerAsset)!;
  return ProjectSchema.parse({ ...project, shots: [{ ...shot, layers: [
    ...shot.layers.map(layer => layer.id === prop.id ? { ...prop, x: 150, y: 320 } : layer),
    { ...prop, id: tableId, name: '桌', x: 350, y: 600, depth, zIndex: 10, contactMarks: [
      { id: tableMark, name: '桌沿', kind: 'ground', start: { x: -50, y: 0 }, end: { x: 50, y: 0 } },
    ] },
    { ...prop, id: plateId, name: '盘', x: 650, y: 520, zIndex: 11, contactMarks: [
      { id: plateMark, name: '落点', kind: 'grip', start: { x: 0, y: 0 } },
    ] },
  ] }] });
};
export const propReboundDraft: PropReboundInput = {
  shotId: IDS.shot, layerId: IDS.layerAsset, startFrame: 0, releaseDelayFrames: 5, landingFrame: 24,
  table: { layerId: tableId, markId: tableMark }, plate: { layerId: plateId, markId: plateMark },
  reaction: 'rebound', weight: 0.5, elasticity: 0.6, friction: 0.2, holdFrames: 1,
};
