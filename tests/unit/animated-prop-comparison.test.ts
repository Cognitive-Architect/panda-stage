import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { LayerService, ProjectSchema, upsertCharacterActionEvent } from '../../src/domain';
import { animatedContactPoints } from '../../src/domain/services/AnimatedContactComparisonService';
import { planAnimatedPropComparison, retainAnimatedPropComparison } from '../../src/domain/services/AnimatedPropComparisonService';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { resolveLayerParentBindingAtTime } from '../../src/domain/layer-parent-space';
import { saveAndReopenProject } from '../helpers/saveAndReopenProject';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { IDS } from './domain/testProject';

it.each([false, true])('compares two theatrical props, release and four editable takes (F0=%s)', async fromZero => {
  const fixture = buildBoneFixture(), actionId = randomUUID();
  const source = ProjectSchema.parse({ ...fixture.project, characters: fixture.project.characters.map(row => row.id !== fixture.characterId ? row : {
    ...row, actions: [{ id: actionId, name: '道具演法', kind: 'layered', tracks: [{ partId: fixture.partIds[0]!,
      property: 'transform.offsetX', keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' },
        { timeMs: 1000, value: 100, interpolationToNext: 'linear' }] }] }],
  }) });
  const placed = new LayerService().createFromAdaptiveCharacter(source, IDS.shot, fixture.characterId, { x: 800, y: 450 });
  let project = upsertCharacterActionEvent(placed.project, IDS.shot, fixture.layerId, { actionId, startMs: fromZero ? 0 : 500, endMs: fromZero ? 1000 : 1500 });
  project = upsertCharacterActionEvent(project, IDS.shot, placed.layer.id, { actionId, startMs: 500, endMs: 1500 });
  const shot = project.shots[0]!;
  const attack = shot.timelineEvents.find(row => row.layerId === fixture.layerId)!;
  const reaction = shot.timelineEvents.find(row => row.layerId === placed.layer.id)!;
  const exemplar = shot.layers.find(row => row.id === IDS.layerAsset)!;
  const props = [0, 1].map(i => ({ layer: { ...exemplar, id: randomUUID(), name: '动画道具 ' + i, x: 400 + i * 100,
    zIndex: 100 + i, contactMarks: [{ id: randomUUID(), name: '标记握点', kind: 'grip' as const, start: { x: 0, y: 0 } },
      { id: randomUUID(), name: '图像交会标记', kind: 'hinge' as const, start: { x: 80, y: 0 } }] } }));
  project = ProjectSchema.parse({ ...project, shots: [{ ...shot, layers: [...shot.layers, ...props.map(row => row.layer)] }] });
  const native = project.shots[0]!;
  const point = (layerId: string) => ({ layerId, partId: animatedContactPoints(project, native, layerId, 500)
    .find(row => row.partId.endsWith(fixture.partIds[0]!))!.partId, x: .5, y: .5 });
  const picks = props.map(row => ({ layerId: row.layer.id, gripMarkId: row.layer.contactMarks[0]!.id,
    encounterMarkId: row.layer.contactMarks[1]!.id })) as [{ layerId: string; gripMarkId: string; encounterMarkId: string; releaseFrame?: number },
      { layerId: string; gripMarkId: string; encounterMarkId: string; releaseFrame?: number }];
  picks[1].releaseFrame = 28;
  const compareInput = { attackEventId: attack.id, reactionEventId: reaction.id,
    attackPoint: point(fixture.layerId), reactionPoint: point(placed.layer.id), firstFrame: fromZero ? 0 : 6, lastFrame: 32, delayFrames: 2,
  };
  const model = planAnimatedPropComparison(project, IDS.shot, compareInput, { props: picks, front: 'first' });
  const armed = model.candidate.project.shots[0]!;
  const first = armed.layers.find(row => row.id === picks[0].layerId)!;
  const second = armed.layers.find(row => row.id === picks[1].layerId)!;
  expect(resolveLayerParentBindingAtTime(first, 500).parentLayerId).toBe(fixture.layerId);
  expect(resolveLayerParentBindingAtTime(second, 1000).parentLayerId).toBe(placed.layer.id);
  expect(resolveLayerParentBindingAtTime(second, 1167).parentLayerId).toBeUndefined();
  expect(first.zIndex).toBeGreaterThan(second.zIndex);
  expect(model.candidate.evidence.samples.find(row => row.frame === 18)?.gripGaps.every(gap => gap !== undefined && gap <= 2)).toBe(true);
  expect(model.candidate.evidence.closest).toBeDefined();
  expect(model.unarmedOriginal.shots[0]!.layers.filter(row => picks.some(pick => pick.layerId === row.id)).every(row => !row.visible)).toBe(true);
  expect(native.layers.find(row => row.id === picks[0].layerId)?.parentKeys).toBeUndefined();
  // The creator has existing later hand-parent keys; new release either same-frame or earlier must not overwrite/rebind.
  const propWithNativeHistory = new LayerService().setParentKey(model.original.project, IDS.shot, picks[0].layerId,
    833, fixture.layerId, { target: { kind: 'character-part', partId: fixture.partIds[0]! } });
  for (const releaseFrame of [18, 20]) {
    const incoming = [{ ...picks[0], releaseFrame }, { ...picks[1], releaseFrame: undefined }] as const;
    expect(() => planAnimatedPropComparison(propWithNativeHistory, IDS.shot, compareInput, { props: incoming })).toThrow('既有父级交接关键帧');
  }
  const saved = await saveAndReopenProject(retainAnimatedPropComparison(project, IDS.shot, model, 'candidate'));
  const set = saved.shotTakes![0]!;
  expect(set.takes.map(row => row.name)).toEqual(['原版', '徒手原演法', '徒手反应改时', '道具原演法', '道具反应改时']);
  const bare = editShotTake(saved, IDS.shot, { kind: 'switch', takeId: set.takes.find(row => row.name === '徒手反应改时')!.id });
  expect(bare.shots[0]!.layers.filter(row => picks.some(pick => pick.layerId === row.id)).every(row => !row.visible)).toBe(true);
  expect(bare.shots[0]!.timelineEvents).toEqual(model.unarmedCandidate.shots[0]!.timelineEvents);
});
