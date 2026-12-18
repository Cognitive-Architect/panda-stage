import { expect, it } from 'vitest';
import { evaluateShotAtTime } from '../../../src/domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../../../src/domain/layer-parent-space';
import { LayerService } from '../../../src/domain/services/LayerService';
import { DialogueService } from '../../../src/domain/services/DialogueService';
import { editDialogueAnchor } from '../../../src/domain/services/DialogueAnchorService';
import { prepareDirectorReview, reverseDirectorReview } from '../../../src/renderer/shell/desktopAutomationDirector';
import { DirectorReceiptSchema } from '../../../src/shared/desktop-automation-director-api';
import { applyRehearsalChanges, invertRehearsalChanges, rehearsalChanges } from '../../../src/domain/services/RehearsalChanges';
import { buildProject, IDS } from './testProject';

it('reverses patch order and swaps both value and semantic baselines without mutating the receipt', () => {
  const first = { path: [{ field: 'first' }], before: 'old', after: 'new', semantics: { before: 'baseline', after: null } };
  const second = { path: [{ field: 'second' }], before: undefined, after: 1 };
  const forward = [first, second];
  expect(invertRehearsalChanges(forward)).toEqual([
    { path: [{ field: 'second' }], before: 1, after: undefined },
    { path: [{ field: 'first' }], before: 'new', after: 'old', semantics: { before: null, after: 'baseline' } },
  ]);
  expect(forward).toEqual([first, second]);
  expect(first.semantics).toEqual({ before: 'baseline', after: null });
});

it('reverses one scoped change while retaining later unrelated edits, but refuses an overlapping change', () => {
  const initial = buildProject();
  const draft = { ...initial, shots: initial.shots.map(shot => ({ ...shot, name: '修改' })) };
  const changes = rehearsalChanges(initial, draft, [IDS.shot]);
  const inverse = invertRehearsalChanges(changes);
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

it('rejects apply and reversal when the same parent changes the formal coordinate basis', () => {
  const service = new LayerService();
  const edit = (project: ReturnType<typeof buildProject>, layerId: string, values: { x?: number; scale?: number; rotationDeg?: number }) => {
    const layer = project.shots[0]!.layers.find(item => item.id === layerId)!;
    return service.updateTransform(project, IDS.shot, layerId, {
      x: values.x ?? layer.x, y: layer.y, scale: values.scale ?? layer.scaleX,
      rotationDeg: values.rotationDeg ?? layer.rotationDeg, opacity: layer.opacity, flipX: layer.flipX,
    });
  };
  const world = (project: ReturnType<typeof buildProject>) =>
    evaluatedLayerWorldMatrix(evaluateShotAtTime(project.shots[0]!, 0, project).layers.find(layer => layer.id === IDS.layerChar)!);
  const initial = service.setParent(edit(buildProject(), IDS.layerChar, { x: 580 }), IDS.shot, IDS.layerChar, IDS.layerAsset, 0);
  const draft = edit(initial, IDS.layerChar, { x: 620 });
  const changes = rehearsalChanges(initial, draft, [IDS.shot]);
  const director = DirectorReceiptSchema.parse(JSON.parse(JSON.stringify(prepareDirectorReview(initial, draft, [IDS.shot], '移动已绑定角色'))));
  for (const parentEdit of [{ rotationDeg: 90 }, { scale: 2 }]) {
    const current = edit(initial, IDS.layerAsset, parentEdit);
    expect(world(current)).not.toEqual(world(initial));
    expect(current.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)).toEqual(
      initial.shots[0]!.layers.find(layer => layer.id === IDS.layerChar));
    expect(applyRehearsalChanges(current, changes)).toEqual({ project: current, conflicts: [changes[0]!.path] });
    const later = edit(draft, IDS.layerAsset, parentEdit);
    expect(reverseDirectorReview(later, director)).toEqual({ project: later, conflicts: [changes[0]!.path], keptConflicts: [] });
  }
  // Neither a change to an unconnected layer's transform nor a renamed parent
  // changes this child's affine coordinate system.
  const unrelated = edit(initial, IDS.layerBg, { rotationDeg: 70 });
  const renamed = { ...unrelated, shots: unrelated.shots.map(shot => ({
    ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, name: '新名称' } : layer),
  })) };
  const applied = applyRehearsalChanges(renamed, changes);
  expect(applied.conflicts).toEqual([]);
  expect(applied.project.shots[0]!.layers).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: IDS.layerBg, rotationDeg: 70 }),
    expect.objectContaining({ id: IDS.layerAsset, name: '新名称' }),
    expect.objectContaining({ id: IDS.layerChar, x: 620 }),
  ]));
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
