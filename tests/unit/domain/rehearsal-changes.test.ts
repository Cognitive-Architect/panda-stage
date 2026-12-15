import { expect, it } from 'vitest';
import { applyRehearsalChanges, rehearsalChanges } from '../../../src/domain/services/RehearsalChanges';
import { buildProject, IDS } from './testProject';

it('reverses one scoped change while retaining later unrelated edits, but refuses an overlapping change', () => {
  const initial = buildProject();
  const draft = { ...initial, shots: initial.shots.map(shot => ({ ...shot, name: '修改' })) };
  const changes = rehearsalChanges(initial, draft, [IDS.shot]);
  const inverse = [...changes].reverse().map(change => ({ ...change, before: change.after, after: change.before }));
  const current = { ...draft, name: '保留我后做的修改' };
  const reversed = applyRehearsalChanges(current, inverse);
  expect(reversed.conflicts).toEqual([]);
  expect(reversed.project.name).toBe(current.name);
  expect(reversed.project.shots[0]!.name).toBe(initial.shots[0]!.name);
  const collision = { ...current, shots: current.shots.map(shot => ({ ...shot, name: '后续同字段编辑' })) };
  expect(applyRehearsalChanges(collision, inverse)).toEqual({ project: collision, conflicts: [changes[0]!.path] });
});

it('does not apply rehearsed layer changes over a later lock or outside the declared scope', () => {
  const initial = buildProject();
  const changeLayer = (values: object) => ({ ...initial, shots: initial.shots.map(shot => ({
    ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerChar ? { ...layer, ...values } : layer),
  })) });
  const draft = changeLayer({ x: 601 });
  expect(() => rehearsalChanges(initial, draft, [])).toThrow('outside');
  const changes = rehearsalChanges(initial, draft, [IDS.shot]);
  const locked = changeLayer({ locked: true });
  expect(applyRehearsalChanges(locked, changes)).toEqual({ project: locked, conflicts: [changes[0]!.path] });
});
