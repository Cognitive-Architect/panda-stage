import { expect, it } from 'vitest';
import { LayerService } from '../../../src/domain/services/LayerService';
import { DialogueService } from '../../../src/domain/services/DialogueService';
import { editDialogueAnchor } from '../../../src/domain/services/DialogueAnchorService';
import { prepareDirectorReview, reverseDirectorReview } from '../../../src/renderer/shell/desktopAutomationDirector';
import { DirectorReceiptSchema } from '../../../src/shared/desktop-automation-director-api';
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

it('blocks prior coordinates after real reparenting and rejects a mixed pick that couples incompatible coordinate systems', () => {
  const initial = buildProject();
  const layerService = new LayerService();
  const pose = layerService.updateTransform(initial, IDS.shot, IDS.layerChar, { x: 601, y: 600, scale: 0.5, rotationDeg: 0, opacity: 1, flipX: false });
  const parent = layerService.setParent(initial, IDS.shot, IDS.layerChar, IDS.layerAsset, 0);
  expect(parent.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)).toMatchObject({ parentLayerId: IDS.layerAsset, x: 500 });
  const spatial = rehearsalChanges(initial, pose, [IDS.shot]);
  const reparenting = rehearsalChanges(initial, parent, [IDS.shot]);
  expect(applyRehearsalChanges(parent, spatial)).toEqual({ project: parent, conflicts: [spatial[0]!.path] });
  expect(applyRehearsalChanges(initial, [...spatial, ...reparenting]).conflicts).toContainEqual(spatial[0]!.path);
  const later = layerService.setParent(pose, IDS.shot, IDS.layerChar, IDS.layerAsset, 0);
  const review = prepareDirectorReview(initial, pose, [IDS.shot], '移动角色');
  const persisted = DirectorReceiptSchema.parse(JSON.parse(JSON.stringify(review)));
  const legacy = { ...persisted, changes: persisted.changes.map(({ path, before, after }) => ({ path, before, after })) };
  expect(reverseDirectorReview(pose, legacy).conflicts).toContainEqual(spatial[0]!.path);
  expect(reverseDirectorReview(later, persisted).conflicts).toContainEqual(spatial[0]!.path);
  expect(reverseDirectorReview(pose, persisted)).toMatchObject({ conflicts: [], project: { shots: [{
    layers: [expect.anything(), expect.anything(), expect.objectContaining({ x: 500 })],
  }] } });
  const unrelated = { ...initial, shots: initial.shots.map(shot => ({
    ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, name: '新名字' } : layer),
  })) };
  expect(applyRehearsalChanges(unrelated, spatial)).toMatchObject({ conflicts: [], project: { shots: [{
    layers: [expect.anything(), expect.objectContaining({ name: '新名字' }), expect.objectContaining({ x: 601 })],
  }] } });
});

it('does not replay an old dialogue retime over a subsequently added real event anchor', () => {
  const seeded = buildProject();
  const eventId = '90000000-0000-4000-8000-000000000001';
  seeded.shots[0]!.timelineEvents.push({ id: eventId, layerId: IDS.layerChar, type: 'move', startMs: 1000, endMs: 1500,
    from: { x: 0, y: 0 }, to: { x: 50, y: 0 }, easing: 'linear' });
  const dialogues = new DialogueService();
  const project = dialogues.create(seeded, { shotId: IDS.shot, speakerType: 'narrator', text: '我来了', pointTimeMs: 0 });
  const dialogueId = project.shots[0]!.dialogues[0]!.id;
  const initial = dialogues.setTiming(project, { shotId: IDS.shot, dialogueId, startMs: 500, endMs: 1500 });
  const retimed = dialogues.setTiming(initial, { shotId: IDS.shot, dialogueId, startMs: 750, endMs: 1500 });
  const changes = rehearsalChanges(initial, retimed, [IDS.shot]);
  const later = editDialogueAnchor(initial, { shotId: IDS.shot, dialogueId, eventId, edge: 'start' });
  expect(later.shots[0]!.dialogueAnchors).toHaveLength(1);
  expect(later.shots[0]!.dialogues[0]!.startMs).toBe(500);
  const applied = applyRehearsalChanges(later, changes);
  expect(applied.conflicts).toContainEqual(changes.find(change => change.path.some(part => 'field' in part && part.field === 'startMs'))!.path);
  expect(applied.project).toBe(later);
});
