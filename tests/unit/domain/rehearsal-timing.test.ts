import { expect, it } from 'vitest';
import { ProjectSchema, type Project } from '../../../src/domain';
import {
  applyRehearsalChanges, matchesRehearsalChangeScope, rehearsalChanges, retimeRehearsalChanges,
} from '../../../src/domain/services/RehearsalChanges';
import { EditorProjectStore } from '../../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './testProject';

const EVENT = '90000000-0000-4000-8000-000000000001';
const NEW_EVENT = '90000000-0000-4000-8000-000000000002';
const OTHER_EVENT = '90000000-0000-4000-8000-000000000003';

function scene() {
  const project = buildProject();
  const shot = project.shots[0]!;
  const layer = shot.layers.find(layer => layer.id === IDS.layerChar)!;
  layer.shotMotion = { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX', keys: [
    { timeMs: 0, value: 0, interpolationToNext: 'linear' },
    { timeMs: 500, value: 10, interpolationToNext: 'ease-in', curveToNext: { bezier: { x1: 0.1, y1: 0.2, x2: 0.8, y2: 0.9 } } },
    { timeMs: 1000, value: 20, interpolationToNext: 'linear' },
  ] }] };
  shot.timelineEvents = [
    { id: EVENT, layerId: IDS.layerChar, type: 'move', startMs: 333, endMs: 900, from: { x: 0, y: 0 }, to: { x: 50, y: 0 }, easing: 'linear' },
    { id: OTHER_EVENT, layerId: IDS.layerAsset, type: 'move', startMs: 375, endMs: 800, from: { x: 0, y: 0 }, to: { x: 90, y: 0 }, easing: 'linear' },
  ];
  return ProjectSchema.parse(project);
}
const track = (project: Project) => project.shots[0]!.layers.find(row => row.id === IDS.layerChar)!.shotMotion!.tracks[0]!;

it('filters per stable Event and authored Key, including crossing intervals but not untimed fields or other layers', () => {
  const base = scene();
  const candidate = structuredClone(base);
  const shot = candidate.shots[0]!;
  shot.name = '不在时间选择里';
  for (const event of shot.timelineEvents) if (event.type === 'move') event.to.x++;
  shot.timelineEvents.push({ id: NEW_EVENT, layerId: IDS.layerChar, type: 'move', startMs: 400, endMs: 600,
    from: { x: 0, y: 0 }, to: { x: 99, y: 0 }, easing: 'linear' });
  track(candidate).keys[1]!.value = 40;
  track(candidate).keys[2]!.value = 80;
  const options = { shotIds: [IDS.shot], timeRange: { startMs: 450, endMs: 650 } };
  const changes = rehearsalChanges(base, candidate, [IDS.shot]);
  const timed = changes.filter(change => matchesRehearsalChangeScope(change, options, { base, candidate }));
  expect(timed).toHaveLength(4);
  const related = timed.filter(change => matchesRehearsalChangeScope(change, { ...options, layerIds: [IDS.layerChar] }, { base, candidate }));
  expect(related).toHaveLength(3);
  expect(related.map(row => row.path[3])).toEqual(expect.arrayContaining([{ id: EVENT }, { id: NEW_EVENT }, { id: IDS.layerChar }]));
  expect(related.find(row => row.path.some(piece => 'timeMs' in piece))?.path).toContainEqual({ timeMs: 500 });
});

it('places selected existing Event edits and Key samples at transformed times, retaining curve, original base and formal Undo/Redo', () => {
  const base = scene();
  const candidate = structuredClone(base);
  const event = candidate.shots[0]!.timelineEvents[0]!;
  if (event.type !== 'move') throw new Error('Expected move');
  event.startMs = 400;
  event.endMs = 800;
  event.to.x = 61;
  track(candidate).keys[1]!.value = 70;
  const changes = rehearsalChanges(base, candidate, [IDS.shot]);
  const transformed = retimeRehearsalChanges(changes, { anchorMs: 500, scale: 0.5, offsetMs: 250 }, { base, candidate });
  expect(transformed.conflicts).toEqual([]);
  const final = applyRehearsalChanges(base, transformed.changes);
  expect(final.conflicts).toEqual([]);
  const editor = new EditorProjectStore();
  editor.open('timing.pandastage', base);
  editor.editProject(() => final.project, '组合排练');
  const committed = editor.getSnapshot()!.project;
  expect(committed.shots[0]!.timelineEvents.find(row => row.id === EVENT)).toMatchObject({ startMs: 700, endMs: 900, to: { x: 61 } });
  expect(track(committed).keys.find(key => key.timeMs === 500)).toMatchObject({ value: 10 });
  expect(track(committed).keys.find(key => key.timeMs === 750)).toMatchObject({
    value: 70, interpolationToNext: 'ease-in', curveToNext: { bezier: { x1: 0.1, y1: 0.2, x2: 0.8, y2: 0.9 } },
  });
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()!.project).toEqual(base);
  expect(editor.redo()).toBe(true);
  expect(editor.getSnapshot()!.project).toEqual(committed);

  const collision = retimeRehearsalChanges(changes, { offsetMs: 500 }, { base, candidate });
  expect(collision.conflicts).toEqual([expect.arrayContaining([{ timeMs: 1000 }])]);
  expect(collision.changes).toHaveLength(1);
  expect(applyRehearsalChanges(base, collision.changes).project.shots[0]!.timelineEvents.find(row => row.id === EVENT))
    .toMatchObject({ startMs: 900, endMs: 1300 });
});
