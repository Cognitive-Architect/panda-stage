import { describe, expect, it } from 'vitest';
import { evaluateShotAtTime } from '../../../src/domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../../../src/domain/layer-parent-space';
import { ProjectSchema } from '../../../src/domain/models/project';
import { planPropHandoff } from '../../../src/domain/services/PropHandoffService';
import { upsertCharacterActionEvent } from '../../../src/domain/services/CharacterActionEventService';
import { ShotService } from '../../../src/domain/services/ShotService';
import { frameTimeMs } from '../../../src/domain/timeline/frame-grid';
import { handoffFixture } from '../../helpers/propHandoffFixture';

describe('local prop handoff', () => {
  it('plays two named hand contacts, preserves hand authoring and flies on the native editable track', () => {
    const { project, shotId, input } = handoffFixture();
    const plan = planPropHandoff(project, shotId, input);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project)));
    const shot = reopened.shots.find(row => row.id === shotId)!;
    expect(reopened.characters).toEqual(project.characters);
    for (const actorId of [input.first.actorId, input.second.actorId]) {
      expect(shot.layers.find(row => row.id === actorId)?.shotMotion)
        .toEqual(project.shots.find(row => row.id === shotId)?.layers.find(row => row.id === actorId)?.shotMotion);
    }
    expect(plan.maxResidual).toBeLessThanOrEqual(2);
    expect(plan.changes.map(row => row.ownerId)).toEqual([input.first.actorId, input.second.actorId, null]);
    const pose = (frame: number) => evaluateShotAtTime(shot, frameTimeMs(frame), reopened).layers;
    const prop = (frame: number) => evaluatedLayerWorldMatrix(pose(frame).find(row => row.id === input.propId)!);
    expect(prop(11).tx - prop(10).tx).toBeCloseTo(8);
    expect(prop(11).ty - prop(10).ty).toBeCloseTo(-3);
    const released = pose(7).find(layer => layer.id === input.first.actorId);
    expect(released?.endEffectorResiduals).toBeUndefined();
    const swapped = planPropHandoff(project, shotId, { ...input, first: { ...input.first, releaseFrame: 10 },
      second: { ...input.second, releaseFrame: 7 } });
    expect(swapped.changes.map(row => row.ownerId)).toEqual([input.first.actorId, input.second.actorId, input.first.actorId, null]);
  });

  it('rejects different-start overlaps without retracting an accepted ordinary handoff', () => {
    const { project, shotId, input } = handoffFixture();
    const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(planPropHandoff(project, shotId, input).project)));
    const before = JSON.stringify(saved);
    const shifted = (start: number) => ({
      ...input, first: { ...input.first, graspFrame: start, releaseFrame: start + 6 },
      second: { ...input.second, graspFrame: start + 1, releaseFrame: start + 9 },
      leadSwitchFrame: start + 3, flightEndFrame: start + 13,
    });
    expect(() => planPropHandoff(saved, shotId, shifted(13))).toThrow('交接重叠');
    expect(JSON.stringify(saved)).toBe(before);
    const reedit = planPropHandoff(saved, shotId, { ...input, first: { ...input.first, releaseFrame: 10 },
      second: { ...input.second, releaseFrame: 7 } });
    expect(reedit.changes.find(row => row.frame === 7)?.ownerId).toBe(input.first.actorId);
    const sequenceId = crypto.randomUUID(), occurrenceId = crypto.randomUUID();
    const duration = saved.shots.find(row => row.id === shotId)!.durationMs;
    const staged = { ...saved, activeEditorialSequenceId: sequenceId, editorialSequences: [
      { id: sequenceId, name: '原交接', occurrences: [{ id: occurrenceId, shotId, sourceInMs: 0, sourceOutMs: duration }] },
    ] };
    expect(planPropHandoff(staged, shotId, { ...input, editorialCut: { sequenceId, occurrenceId, frame: 8 } }).split)
      .toMatchObject({ sequenceId, leftOccurrenceId: occurrenceId });
  });

  it('refuses unreachable grip instead of recording a successful invented handoff', () => {
    const { project, shotId, input } = handoffFixture();
    const moved = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id !== shotId ? shot : {
      ...shot, layers: shot.layers.map(row => row.id !== input.second.actorId ? row : { ...row, x: row.x + 1000 }),
    }) });
    expect(() => planPropHandoff(moved, shotId, input)).toThrow('第二握点');
  });
  it('continues a detached flying prop exactly once into the next cut and refuses an unverified first pose', () => {
    const { project, shotId, input } = handoffFixture();
    const bounded = ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id === shotId
      ? { ...row, durationMs: frameTimeMs(15) } : row) });
    const copied = new ShotService().duplicate(bounded, shotId);
    const source = copied.shots.find(row => row.id === shotId)!;
    const next = copied.shots[copied.shots.indexOf(source) + 1]!;
    const propId = next.layers[source.layers.findIndex(row => row.id === input.propId)]!.id;
    const cut = { shotId: next.id, propId, afterFrame: 14, ownerId: null };
    expect(() => planPropHandoff(copied, shotId, { ...input, cut })).toThrow('不接续');
    const plan = planPropHandoff(copied, shotId, { ...input, cut: { ...cut, carry: true } });
    expect(plan.transfer).toMatchObject({ propId, carried: true });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project)));
    const target = reopened.shots.find(row => row.id === next.id)!;
    const observe = (frame: number) => evaluatedLayerWorldMatrix(evaluateShotAtTime(target, frameTimeMs(frame), reopened)
      .layers.find(row => row.id === propId)!);
    expect(observe(1).tx - observe(0).tx).toBeCloseTo(8);
    expect(observe(1).ty - observe(0).ty).toBeCloseTo(-3);
    expect(target.layers.filter(layer => layer.id !== propId)).toEqual(next.layers.filter(layer => layer.id !== propId));
  });

  it('uses a custom bone name only when the rig explicitly and uniquely maps that leaf to a hand', () => {
    const { project, shotId, input } = handoffFixture();
    const relabel = (label: string, semanticSlot: 'hand.R' | 'foot.R' | undefined) => ProjectSchema.parse({
      ...project, characters: project.characters.map(character => character.mode !== 'adaptive-parts' ? character : {
        ...character, bones: character.bones?.map(bone => bone.id !== input.first.handId ? bone : {
          ...bone, name: label, semanticSlot,
        }),
      }),
    });
    expect(() => planPropHandoff(relabel('左手道具', 'foot.R'), shotId, input)).toThrow('唯一显式');
    expect(() => planPropHandoff(relabel('右手', undefined), shotId, input)).toThrow('唯一显式');
    expect(planPropHandoff(relabel('自定义接点', 'hand.R'), shotId, input).changes).toHaveLength(3);
  });

  it('does not claim contact for a visually absent actor or a different depth plane', () => {
    const { project, shotId, input } = handoffFixture();
    for (const patch of [{ opacity: 0 }, { depth: 5 }]) {
      const changed = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id !== shotId ? shot : {
        ...shot, layers: shot.layers.map(row => row.id === input.second.actorId ? { ...row, ...patch } : row),
      }) });
      expect(() => planPropHandoff(changed, shotId, input)).toThrow('opacity' in patch ? '没有可用的世界姿态' : '不同层深');
    }
  });

  it('preserves actual instance-private hand work locally but refuses a duplicate that would silently rebind it', () => {
    const { project, shotId, input } = handoffFixture();
    const character = project.characters.find(row => row.mode === 'adaptive-parts')!;
    if (character.mode !== 'adaptive-parts') throw new Error('Fixture must be adaptive');
    const sharedId = crypto.randomUUID(), privateId = crypto.randomUUID();
    const sequenceId = crypto.randomUUID(), occurrenceId = crypto.randomUUID();
    const shot = project.shots.find(row => row.id === shotId)!;
    const hand = character.bones!.find(bone => bone.id === input.second.handId)!;
    const partId = hand.partId!;
    const record = (id: string, name: string, value: number) => ({
      id, name, kind: 'layered', tracks: [{ partId, property: 'transform.rotationDeg',
        keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 1000, value, interpolationToNext: 'linear' }],
      }],
    });
    const setup = ProjectSchema.parse({ ...project, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '原剪辑', occurrences: [{ id: occurrenceId, shotId, sourceInMs: 0, sourceOutMs: shot.durationMs }] }],
      characters: project.characters.map(row => row.id !== character.id ? row : { ...row, actions: [
        record(sharedId, '共享示意', 0), { ...record(privateId, '人物手修', 6), originActionId: sharedId,
          instanceScope: { layerId: input.second.actorId } },
      ] }),
    });
    const edited = upsertCharacterActionEvent(setup, shotId, input.second.actorId, { actionId: privateId, startMs: 0, endMs: 1000 });
    expect(planPropHandoff(edited, shotId, input).project.shots.find(row => row.id === shotId)?.timelineEvents)
      .toEqual(edited.shots.find(row => row.id === shotId)?.timelineEvents);
    expect(() => planPropHandoff(edited, shotId, { ...input, editorialCut: { frame: 6, sequenceId, occurrenceId } }))
      .toThrow('含私有实例动作');
  });

});
