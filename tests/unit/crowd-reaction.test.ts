import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import { measureShotLayerWorldBounds } from '../../src/domain/layout/layerAlignDistribute';
import { expect, it } from 'vitest';
import { ProjectSchema, LayerService, evaluateShotAtTime, resolveLayerVisualParts, frameTimeMs } from '../../src/domain';
import { planCrowdReaction, crowdMembers } from '../../src/domain/actions/crowd-reaction';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../../src/domain/layer-parent-space';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { crowdReactionFixture as setup } from '../helpers/crowdReactionFixture';
import { IDS } from './domain/testProject';

const pose = (project: ReturnType<typeof setup>['project'], id: string, frame: number) => evaluateShotAtTime(project.shots[0]!, frameTimeMs(frame), project).layers.find(layer => layer.id === id)!;
it('anchors reverse reactions to the story beat and keeps a protected actor out of the controller', () => {
  const { project: initial, ids, shotId, actionId } = setup(7);
  const hero = ids[2]!;
  const project = upsertCharacterActionEvent(initial, shotId, hero,
    { actionId, startMs: frameTimeMs(9), endMs: frameTimeMs(15), name: '手调主角' });
  const shot = project.shots[0]!;
  const before = shot.layers.find(layer => layer.id === hero)!;
  const plan = planCrowdReaction(project, shotId, {
    kind: 'arrange', firstFrame: 8, gapFrames: 2, durationFrames: 6, direction: 'right-left',
    members: ids.map(layerId => layerId === hero ? { layerId, actionId: null, excluded: true } :
      { layerId, actionId, ...(layerId === ids.at(-1) ? { delayFrames: 3, amplitudeScale: 0.5, directionSign: -1 } : {}) }),
  });
  if (plan.receipt.kind !== 'arrange') throw Error('wrong receipt');
  expect(plan.receipt.reactions.map(row => row.layerId)).toEqual([...ids].reverse().filter(id => id !== hero));
  const after = ProjectSchema.parse(plan.project).shots[0]!;
  expect(after.layers.find(layer => layer.id === hero)).toEqual(before);
  expect(after.timelineEvents.filter(event => event.layerId === hero)).toEqual(shot.timelineEvents.filter(event => event.layerId === hero));
  expect(after.audioClips).toEqual(shot.audioClips);
  expect(after.timelineEvents.find(e => e.layerId === ids.at(-1) && e.type === 'character-action'))
    .toMatchObject({ startMs: frameTimeMs(11), endMs: frameTimeMs(17), amplitudeScale: 0.5, directionSign: -1 });
  expect(after.timelineEvents.find(e => e.layerId === ids.at(-2) && e.type === 'character-action'))
    .toMatchObject({ startMs: frameTimeMs(10) });
  expect(crowdMembers(after, plan.receipt.controllerId, frameTimeMs(8))).toHaveLength(6);
});

it('schedules six actual actor-local motions by stage order, preserves an explicit exception, reverses formation and extracts at the exact frame after reopen', () => {
  const { project, ids, shotId, actionId, clipId } = setup();
  const except = ids[2]!;
  const initial = planCrowdReaction(project, shotId, { kind: 'arrange', members: [...ids].reverse().map(id => ({ layerId: id, actionId: id === except ? null : actionId })), firstFrame: 8, gapFrames: 2, durationFrames: 6,
    direction: 'left-right' });
  if (initial.receipt.kind !== 'arrange') throw Error('wrong receipt');
  const { controllerId, reactions } = initial.receipt;
  expect(reactions.map(row => row.layerId)).toEqual(ids);
  expect(reactions.map(row => row.startMs)).toEqual(ids.map((_, i) => frameTimeMs(8 + i * 2)));
  const events = initial.project.shots[0]!.timelineEvents.filter(row => row.type === 'character-action');
  expect(events).toHaveLength(5); expect(events.some(row => row.layerId === except)).toBe(false);
  for (const [key, value] of Object.entries(evaluatedLayerWorldMatrix(pose(project, except, 12)))) expect(evaluatedLayerWorldMatrix(pose(initial.project, except, 12))[key as 'a']).toBeCloseTo(value, 8);
  const picture = (p: typeof project, id: string, frame: number) => resolveLayerVisualParts(p, p.shots[0]!, pose(p, id, frame), frameTimeMs(frame)).parts[0];
  expect(picture(initial.project, ids[0]!, 11)).not.toEqual(picture(project, ids[0]!, 11));
  expect(picture(initial.project, except, 13)).toEqual(picture(project, except, 13));
  const reformed = planCrowdReaction(initial.project, shotId, { kind: 'reform', controllerId, frame: 4, reverse: true, lane: { left: 0.08, right: 0.22, ground: 0.20, protectedLayerIds: [IDS.layerChar] } }).project;
  expect(reformed.shots[0]!.timelineEvents).toEqual(initial.project.shots[0]!.timelineEvents);
  expect(pose(reformed, ids[0]!, 4).x > pose(reformed, ids.at(-1)!, 4).x).toBe(true);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(reformed)));
  const extractId = ids[1]!;
  const extracted = planCrowdReaction(reopened, shotId, { kind: 'extract', controllerId, layerId: extractId, frame: 12 }).project;
  expect(extracted.shots[0]!.timelineEvents).toEqual(reopened.shots[0]!.timelineEvents);
  expect(crowdMembers(extracted.shots[0]!, controllerId, frameTimeMs(11))).toHaveLength(6);
  expect(crowdMembers(extracted.shots[0]!, controllerId, frameTimeMs(12))).toHaveLength(5);
  expect(resolveLayerParentBindingAtTime(extracted.shots[0]!.layers.find(row => row.id === extractId)!, frameTimeMs(12)).parentLayerId).toBeUndefined();
  for (const [key, value] of Object.entries(evaluatedLayerWorldMatrix(pose(reopened, extractId, 12)))) {
    expect(evaluatedLayerWorldMatrix(pose(extracted, extractId, 12))[key as 'a']).toBeCloseTo(value, 8);
  }
  const silent = planCrowdReaction(extracted, shotId, { kind: 'sound', clipId, muted: true }).project;
  expect(silent.shots[0]!.audioClips[0]!.muted).toBe(true);
  expect(silent.shots[0]!.timelineEvents).toEqual(extracted.shots[0]!.timelineEvents);
  const urls = Object.fromEntries(project.assets.filter(asset => asset.kind === 'image').map(asset => [asset.id, `memory:${asset.id}`]));
  const formal = (p: typeof project) => buildStageRenderModel(p, evaluateShotAtTime(p.shots[0]!, frameTimeMs(13), p), urls);
  expect(formal(silent)).toEqual(formal(ProjectSchema.parse(JSON.parse(JSON.stringify(silent)))));
});

it('refuses a conflicting protected lane and overlapping actions, while expanding a remote group of 18 independent native layers', () => {
  const { project, shotId, ids, actionId } = setup(18);
  const arrange = { kind: 'arrange' as const, members: ids.map(layerId => ({ layerId, actionId })), firstFrame: 2, gapFrames: 1, durationFrames: 4, direction: 'right-left' as const };
  const bounds = measureShotLayerWorldBounds(project, project.shots[0]!, frameTimeMs(2), [IDS.layerChar]).measurements.get(IDS.layerChar)!.worldBounds;
  const center = bounds.centerX / project.width, ground = Math.min(0.95, (bounds.minY + bounds.maxY) / 2 / project.height);
  expect(() => planCrowdReaction(project, shotId, { ...arrange, lane: { left: center, right: center, ground, protectedLayerIds: [IDS.layerChar] } })).toThrow(/主角|站位/);
  const result = planCrowdReaction(project, shotId, arrange);
  expect(result.project.shots[0]!.timelineEvents.filter(row => row.type === 'character-action')).toHaveLength(18);
  expect(() => planCrowdReaction(result.project, shotId, arrange)).toThrow();
});

it('right-to-left timing remains right-to-left even when initial formation is moved into a lane', () => {
  const { project, shotId, ids, actionId } = setup();
  const arranged = planCrowdReaction(project, shotId, { kind: 'arrange', members: ids.map(layerId => ({ layerId, actionId })),
    firstFrame: 8, gapFrames: 2, durationFrames: 6, direction: 'right-left', lane: { left: 0.08, right: 0.22, ground: 0.20 } });
  if (arranged.receipt.kind !== 'arrange') throw Error('wrong receipt');
  expect(arranged.receipt.reactions.map(row => row.layerId)).toEqual([...ids].reverse());
  expect(pose(arranged.project, ids[0]!, 8).x).toBeLessThan(pose(arranged.project, ids.at(-1)!, 8).x);
});

it('rejects protecting a principal carried by the selected group or fixed in screen space', () => {
  const { project, shotId, ids, actionId } = setup();
  const lane = { left: 0.08, right: 0.22, ground: 0.20, protectedLayerIds: [IDS.layerChar] };
  const arrange = { kind: 'arrange' as const, members: ids.map(layerId => ({ layerId, actionId })), firstFrame: 8, gapFrames: 2, durationFrames: 6, direction: 'left-right' as const, lane };
  const service = new LayerService();
  const carried = service.setParent(project, shotId, IDS.layerChar, ids[0]!, 0);
  expect(() => planCrowdReaction(carried, shotId, arrange)).toThrow(/后代/);
  const screen = service.setCameraAttachment(project, shotId, IDS.layerChar, true);
  expect(() => planCrowdReaction(screen, shotId, arrange)).toThrow(/屏幕固定/);
});
