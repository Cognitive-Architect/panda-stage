import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema, upsertCharacterActionEvent, ShotService, LayerService } from '../../src/domain';
import { animatedContactEffectLayers, animatedContactPoints, planAnimatedContactComparison, retainAnimatedContactComparison } from '../../src/domain/services/AnimatedContactComparisonService';
import { bindEffectCue } from '../../src/domain/services/EffectCueService';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { saveAndReopenProject } from '../helpers/saveAndReopenProject';
import { buildProjectWithAnimation, IDS } from './domain/testProject';

function fixture(fromZero = false) {
  const base = buildProjectWithAnimation(), other = randomUUID(), attackAction = randomUUID(), dodgeAction = randomUUID();
  const fx = randomUUID(), audioId = randomUUID();
  const actor = base.shots[0]!.layers.find(row => row.id === IDS.layerChar)!;
  let project = ProjectSchema.parse({ ...base, characters: base.characters.map(row => ({
    ...row, actions: [ { id: attackAction, name: '起手', animationId: IDS.animation, placement: { offsetX: 100, offsetY: 0, scale: 1 } },
      { id: dodgeAction, name: '闪开', animationId: IDS.animation, placement: { offsetX: 200, offsetY: 0, scale: 1 } } ],
  })), assets: [...base.assets, { id: audioId, kind: 'audio', name: '碰响', relativePath: 'assets/fx.wav', mimeType: 'audio/wav', durationMs: 2000 }],
  shots: [{ ...base.shots[0]!, layers: [...base.shots[0]!.layers, { ...actor, id: other, name: '听者', x: 600, zIndex: 3 }],
    audioClips: [{ id: fx, name: '碰响', assetId: audioId, role: 'sfx', startMs: 500, endMs: 750, offsetMs: 0, volume: 1 }] }] });
  project = upsertCharacterActionEvent(project, IDS.shot, IDS.layerChar, { actionId: attackAction, startMs: fromZero ? 0 : 500, endMs: fromZero ? 500 : 1000 });
  project = upsertCharacterActionEvent(project, IDS.shot, other, { actionId: dodgeAction, startMs: 500, endMs: 1000 });
  project = new ShotService().duplicate(project, IDS.shot);
  const shot = project.shots[0]!, attack = shot.timelineEvents.find(row => row.layerId === IDS.layerChar)!,
    reaction = shot.timelineEvents.find(row => row.layerId === other)!;
  const attackPart = animatedContactPoints(project, shot, IDS.layerChar, 500)[0]!.partId;
  const reactionPart = animatedContactPoints(project, shot, other, 500)[0]!.partId;
  return { project, fx, other, input: { attackEventId: attack.id, reactionEventId: reaction.id,
    attackPoint: { layerId: IDS.layerChar, partId: attackPart, x: .5, y: .5 },
    reactionPoint: { layerId: other, partId: reactionPart, x: .5, y: .5 },
    firstFrame: fromZero ? 0 : 6, lastFrame: 30, delayFrames: 2, effectAudioIds: [fx] } };
}

it.each([false, true])('compares the same fictional start and two exact response timings (F0=%s)', async fromZero => {
  const { project, fx, input } = fixture(fromZero);
  expect(() => planAnimatedContactComparison(project, IDS.shot, { ...input, firstFrame: fromZero ? 1 : 12 })).toThrow('共同起手前');
  expect(() => planAnimatedContactComparison(project, IDS.shot, { ...input, delayFrames: -24 })).toThrow('反应必须位于镜头内');
  const model = planAnimatedContactComparison(project, IDS.shot, input);
  const original = model.original, edited = model.candidate;
  expect(original.project).toBe(project);
  expect(original.evidence.samples[0]).toEqual(edited.evidence.samples[0]);
  expect(original.evidence.closest).toBeDefined();
  expect(edited.evidence.closest).toBeDefined();
  expect(edited.evidence.samples.find(row => row.frame === 12)?.gapPx)
    .not.toBe(original.evidence.samples.find(row => row.frame === 12)?.gapPx);
  const next = edited.project.shots[0]!;
  expect(next.timelineEvents.find(row => row.id === input.reactionEventId)?.startMs).toBe(583);
  expect(next.timelineEvents.find(row => row.id === input.attackEventId)).toEqual(project.shots[0]!.timelineEvents.find(row => row.id === input.attackEventId));
  expect(next.audioClips).toEqual(project.shots[0]!.audioClips);
  expect(edited.quiet.shots[0]!.audioClips.find(row => row.id === fx)?.muted).toBe(true);
  expect(edited.project.shots[1]).toEqual(project.shots[1]);
  const adopted = retainAnimatedContactComparison(project, IDS.shot, edited.project, true);
  const reopened = await saveAndReopenProject(adopted);
  const set = reopened.shotTakes!.find(row => row.shotId === IDS.shot)!;
  expect(set.takes).toHaveLength(2);
  expect(reopened.shots[0]).toEqual(next);
  const reverted = editShotTake(reopened, IDS.shot, { kind: 'switch', takeId: set.takes.find(row => row.id !== set.activeId)!.id });
  expect(reverted.shots[0]).toEqual(project.shots[0]);
  editorProjectStore.open('panda-motion-comparison', project);
  try {
    editorProjectStore.updateProject(adopted, '采用候选');
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(project.shots);
  } finally { editorProjectStore.clear(); }
});

it('moves only the explicitly linked reaction sound through the formal cue planner; quiet preview never writes the chosen rendition', () => {
  const { project, fx, input } = fixture();
  const bound = bindEffectCue(project, IDS.shot, { name: '反应声', driver: { kind: 'event', id: input.reactionEventId, edge: 'start' },
    layerIds: [IDS.layerAsset], eventIds: [], audioClipIds: [fx] }).project;
  expect(animatedContactEffectLayers(bound.shots[0]!, [IDS.layerChar, input.reactionPoint.layerId]).map(row => row.id)).toContain(IDS.layerAsset);
  const trial = planAnimatedContactComparison(bound, IDS.shot, { ...input, effectLayerIds: [IDS.layerAsset] });
  expect(trial.original.quiet.shots[0]!.layers.find(row => row.id === IDS.layerAsset)?.visible).toBe(false);
  expect(trial.candidate.quiet.shots[0]!.layers.find(row => row.id === IDS.layerAsset)?.visible).toBe(false);
  expect(trial.candidate.project.shots[0]!.layers.find(row => row.id === IDS.layerAsset)?.visible).toBe(true);
  expect(trial.candidate.project.shots[0]!.audioClips.find(row => row.id === fx)).toMatchObject({ startMs: 583, endMs: 833 });
  expect(trial.candidate.quiet.shots[0]!.audioClips.find(row => row.id === fx)).toMatchObject({ startMs: 583, endMs: 833, muted: true });
  const kept = retainAnimatedContactComparison(bound, IDS.shot, trial.candidate.project, false);
  expect(kept.shots[0]).toEqual(bound.shots[0]);
  const set = kept.shotTakes![0]!;
  const switched = editShotTake(kept, IDS.shot, { kind: 'switch', takeId: set.takes.find(row => row.id !== set.activeId)!.id });
  expect(switched.shots[0]!.audioClips.find(row => row.id === fx)).toMatchObject({ startMs: 583 });
  expect(switched.shots[0]!.audioClips.find(row => row.id === fx)?.muted).toBeUndefined();
});

it('holds the selected layered actor at a user-picked fictional beat through the native source-window clock', () => {
  const fixture = buildBoneFixture();
  const actionId = randomUUID();
  const source = ProjectSchema.parse({ ...fixture.project, characters: fixture.project.characters.map(row => row.id !== fixture.characterId ? row : {
    ...row, actions: [{ id: actionId, name: '反应', kind: 'layered', tracks: [
      { partId: fixture.partIds[0]!, property: 'transform.offsetX', keys: [
        { timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 1000, value: 100, interpolationToNext: 'linear' },
      ] },
    ] }],
  }) });
  const placed = new LayerService().createFromAdaptiveCharacter(source, IDS.shot, fixture.characterId, { x: 800, y: 450 });
  let project = upsertCharacterActionEvent(placed.project, IDS.shot, fixture.layerId, { actionId, startMs: 500, endMs: 1500 });
  project = upsertCharacterActionEvent(project, IDS.shot, placed.layer.id, { actionId, startMs: 500, endMs: 1500 });
  const shot = project.shots[0]!;
  const left = shot.timelineEvents.find(row => row.layerId === fixture.layerId)!;
  const right = shot.timelineEvents.find(row => row.layerId === placed.layer.id)!;
  const pick = (id: string) => animatedContactPoints(project, shot, id, 500).find(row => row.partId.endsWith(fixture.partIds[0]!))!;
  const a = pick(fixture.layerId), b = pick(placed.layer.id);
  expect(a).toBeDefined(); expect(b).toBeDefined();
  const trial = planAnimatedContactComparison(project, IDS.shot, {
    attackEventId: left.id, reactionEventId: right.id, attackPoint: { layerId: fixture.layerId, partId: a.partId, x: .5, y: .5 },
    reactionPoint: { layerId: placed.layer.id, partId: b.partId, x: .5, y: .5 },
    firstFrame: 6, lastFrame: 32, delayFrames: 2, pause: { actor: 'attack', frame: 18 },
  });
  const held = trial.candidate.project.shots[0]!.timelineEvents.find(row => row.id === left.id);
  expect(held).toMatchObject({ startMs: 500, endMs: 1500, sourceEndMs: 250 });
  const hand = (frame: number) => trial.candidate.evidence.samples.find(row => row.frame === frame)!.hand;
  expect(hand(18).x).toBeCloseTo(hand(24).x, 6);
  expect(trial.original.evidence.samples.find(row => row.frame === 24)!.hand.x).not.toBeCloseTo(hand(24).x, 6);
});
