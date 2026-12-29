import { expect, it } from 'vitest';
import type { Project } from '../../src/domain/models/project';
import type { PropHandoff } from '../../src/domain/models/propHandoff';
import { clearGeneratedContactPass } from '../../src/domain/services/GeneratedContactPass';
import { planAssistedHandoff } from '../../src/domain/services/HandoffReachService';
import { handoffFixture } from '../helpers/propHandoffFixture';

function seated() {
  const { project, shotId, input, supportBone } = handoffFixture({ withSupportPart: true });
  const layer = (p: Project, id: string) => p.shots.find(s => s.id === shotId)!.layers.find(l => l.id === id)!;
  const receiver = layer(project, input.second.actorId);
  const source = receiver.source;
  const actor = source.kind === 'character' && project.characters.find(c => c.id === source.characterId);
  if (!actor || actor.mode !== 'adaptive-parts') throw Error();
  const supportPartId = actor.bones!.find(b => b.id === supportBone)!.partId!;
  const action: PropHandoff = { ...input, releaseMode: 'place', releasePush: undefined, supportPartId };
  const options = { posture: 'seated' as const, torsoPartId: actor.parts[0]!.partId };
  return { project, shotId, layer, receiver, action, options };
}

it('tries the arm first and cleans only the new seated lean, protecting any manual corrections', () => {
  const { project, shotId, layer, receiver, action, options } = seated();
  expect(planAssistedHandoff(project, shotId, action, options)).toMatchObject({ chosen: '腕臂肩', attempts: [{ status: 'reached' }] });
  receiver.x -= 6;
  receiver.y = 430;
  action.second.releaseFrame = 7;
  const before = structuredClone(project);
  const result = planAssistedHandoff(project, shotId, action, options);
  expect(result).toMatchObject({ chosen: '坐姿前倾', attempts: [{ status: 'missed', frame: 2 }, { status: 'reached' }] });
  if (result.status !== 'planned') throw Error();
  expect(project).toEqual(before);
  const draft = result.plan.project;
  const pass = layer(draft, action.propId).contactPasses![0]!;
  expect(pass.lean?.tracks).toHaveLength(3);
  const actor = layer(draft, receiver.id);
  expect(actor).toMatchObject({ x: receiver.x, y: receiver.y });
  expect(clearGeneratedContactPass(draft, pass).shots).toEqual(before.shots);
  actor.shotMotion!.tracks.at(-1)!.keys[1]!.value = 5;
  expect(() => clearGeneratedContactPass(draft, pass)).toThrow(/手修/);
});

it('uses a spare marked grip before moving the bowl, leaving unconfirmed posture alone', () => {
  const { project, shotId, layer, action } = seated();
  const marks = layer(project, action.propId).contactMarks!;
  const spare = { ...structuredClone(marks[1]!), id: crypto.randomUUID() };
  marks.push(spare);
  marks[1]!.start.x += 40;
  const result = planAssistedHandoff(project, shotId, action, { posture: 'unknown' });
  expect(result).toMatchObject({ chosen: '换握点', attempts: [{ status: 'missed' }, { status: 'skipped' }, { status: 'reached' }] });
  if (result.status !== 'planned') throw Error();
  expect(layer(result.plan.project, action.propId).contactPasses![0]!.handoffTiming?.second.markId).toBe(spare.id);
});

it('limits the offer and never changes an actor root or a locked giver', () => {
  const { project, shotId, layer, receiver, action, options } = seated();
  receiver.x -= 10;
  const result = planAssistedHandoff(project, shotId, action, options);
  expect(result).toMatchObject({ chosen: '递近' });
  if (result.status !== 'planned') throw Error();
  expect(clearGeneratedContactPass(result.plan.project,
    layer(result.plan.project, action.propId).contactPasses![0]!).shots).toEqual(project.shots);
  receiver.x -= 120;
  const far = planAssistedHandoff(project, shotId, action, { ...options, maxOfferPx: 2 });
  expect(far).toMatchObject({ status: 'constraint', firstMiss: 2 });
  expect(far.attempts.map(row => row.step)).toContain('晚接');
  expect(far).toMatchObject({ message: expect.not.stringContaining('走近') });
  const standing = planAssistedHandoff(project, shotId, action, { posture: 'standing' });
  expect(standing).toMatchObject({ message: expect.stringContaining('站姿可另试走近') });
  layer(project, action.first.actorId).locked = true;
  const before = structuredClone(project);
  expect(planAssistedHandoff(project, shotId, action, options))
    .toMatchObject({ status: 'constraint', message: expect.stringContaining('递物人已锁定') });
  expect(project).toEqual(before);
});
