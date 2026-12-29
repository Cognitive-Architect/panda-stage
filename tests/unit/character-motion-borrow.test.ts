import { expect, it } from 'vitest';
import { ProjectSchema, evaluateShotAtTime, planMappedCharacterMotion, suggestCharacterMotionMapping,
  type Project, type LayeredCharacterAction } from '../../src/domain';
import { adaptiveCharacterOf, buildBoneFixture } from '../helpers/boneTreeFixtures';
import { DesktopAutomationCommandSchema } from '../../src/shared/desktop-automation-api';
import { prepareMotionMapping } from '../../src/renderer/shell/desktopAutomationPartMotion';
import { findBorrowableMotions } from '../../src/domain/services/CharacterMotionSources';

function scene() {
  const f = buildBoneFixture(3);
  const [right, left, body] = f.partIds as [string, string, string];
  const track = (partId: string, property: 'transform.rotationDeg' | 'transform.offsetY', value: number) =>
    ({ partId, property, keys: [0, 1000].map(timeMs => ({ timeMs, value, interpolationToNext: 'linear' as const })) });
  const action = (name: string, tracks: LayeredCharacterAction['tracks']): LayeredCharacterAction =>
    ({ id: crypto.randomUUID(), kind: 'layered', name, tracks });
  const donor = { ...action('伸手', [track(right, 'transform.rotationDeg', 30), track(left, 'transform.rotationDeg', 80)]),
    partPivotOffsets: [{ partId: right, offset: { x: 12, y: -1 } }] };
  const kept = action('抱膝发抖', [track(left, 'transform.rotationDeg', -20),
    track(body, 'transform.offsetY', 7), track(right, 'transform.offsetY', 4)]);
  const fix = action('右腕手修', [track(right, 'transform.rotationDeg', 8)]);
  const event = (actionId: string, startMs: number, endMs: number) => ({
    id: crypto.randomUUID(), type: 'character-action', layerId: f.layerId, startMs, endMs, actionId,
  });
  const handFix = event(fix.id, 250, 750);
  const project = ProjectSchema.parse({ ...f.project,
    characters: f.project.characters.map(c => c.id === f.characterId ? { ...c, actions: [donor, kept, fix] } : c),
    shots: f.project.shots.map(s => s.id === f.shotId ? { ...s, timelineEvents: [...s.timelineEvents,
      event(kept.id, 0, 1500), handFix] } : s) });
  const actor = adaptiveCharacterOf(project, f.characterId);
  const rules = suggestCharacterMotionMapping(actor, donor, actor);
  const input = { sourceCharacterId: f.characterId, sourceActionId: donor.id, rules };
  const read = (p: Project, time: number, part: string, property = 'transform.rotationDeg') =>
    evaluateShotAtTime(p.shots.find(s => s.id === f.shotId)!, time, p).layers.find(l => l.id === f.layerId)!
      .layeredCharacterAction?.mixedPartValues?.find(v =>
        v.target.kind === 'character-part' && v.target.partId === part && v.property === property)?.value;
  return { ...f, project, actor, donor, input, read, handFix, right, left, body };
}

it('uses the same actor’s full action and calibrated pivot without adding a duplicate definition or self mapping', () => {
  const s = scene();
  const plan = planMappedCharacterMotion(s.project, s.shotId, s.layerId, 1500, s.input);
  expect(plan.actionId).toBe(s.donor.id);
  expect(plan.sourcePivotRecalibrations).toEqual([]);
  expect(plan.overlaps).toEqual([]);
  expect(adaptiveCharacterOf(plan.project, s.characterId)).toEqual(s.actor);
});

it('protects just the overlapping right-wrist rotation and permits a deliberate override in the assistant', () => {
  const s = scene();
  const input = { ...s.input, rules: s.input.rules.slice(0, 1) };
  const plan = planMappedCharacterMotion(s.project, s.shotId, s.layerId, 0, input);
  expect(plan.overlaps).toEqual([expect.objectContaining({ eventId: s.handFix.id, startMs: 250, endMs: 750,
    targetId: s.right, property: 'transform.rotationDeg' })]);
  const loaded = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project)));
  for (const t of [125, 250, 500, 750, 875]) {
    expect(s.read(loaded, t, s.right)).toBe(t >= 250 && t < 750 ? 8 : 30);
    expect(s.read(loaded, t, s.left)).toBe(-20);
    expect(s.read(loaded, t, s.body, 'transform.offsetY')).toBe(7);
    expect(s.read(loaded, t, s.right, 'transform.offsetY')).toBe(4);
  }
  const command = DesktopAutomationCommandSchema.parse({
    name: 'motion.mapping.apply', session: { sessionId: crypto.randomUUID(), projectId: s.project.id, instanceId: 1 },
    expectedRevision: 0, shotId: s.shotId, layerId: s.layerId, startMs: 0, ...input,
    overlapPolicy: 'prefer-new', allowPartial: true,
  });
  if (command.name !== 'motion.mapping.apply') throw Error('Unexpected command');
  const adopted = prepareMotionMapping(s.project, command);
  expect(s.read(adopted.project, 500, s.right)).toBe(30);
  expect(s.read(adopted.project, 500, s.left)).toBe(-20);
  expect(adopted.project.shots[0]!.timelineEvents).toContainEqual(s.handFix);
});

it('ranks complete, related, compatible and partial actions by actual mapping rather than matching actor names', () => {
  const s = scene();
  const origin = { sourceProjectId: crypto.randomUUID(), sourceDefinitionId: crypto.randomUUID() };
  const target = { ...s.actor, importProvenance: origin };
  const make = (related: boolean, missing: boolean) => ({
    ...s.actor, id: crypto.randomUUID(), importProvenance: related ? origin : undefined,
    parts: s.actor.parts.map(p => missing && p.partId === s.left ? { ...p, displayName: '别的部件' } : p),
    actions: [{ ...s.donor, id: crypto.randomUUID() }],
  });
  const project = { ...s.project, characters: [make(false, true), make(false, false), make(true, false), target] };
  const { sources, fallback } = findBorrowableMotions(project, target, '伸手');
  expect(sources.map(item => item.group)).toEqual(['本演员', '同源造型', '兼容演员', '局部借用']);
  expect(fallback).toBeUndefined();
  expect(findBorrowableMotions(project, target, '吹口哨').fallback).toMatch(/补帧/);
});
