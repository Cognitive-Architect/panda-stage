import { expect, it } from 'vitest';
import { buildBoneFixture } from '../../helpers/boneTreeFixtures';
import { ProjectSchema, type Project } from '../../../src/domain/models/project';
import type { Shot } from '../../../src/domain/models/shot';
import { shotTakeOverrides, readShotTake } from '../../../src/domain/services/RehearsalChanges';
import { editShotTake } from '../../../src/domain/services/ShotTakeService';
import { adoptShotMix, planShotMix } from '../../../src/domain/services/ShotMixService';
import { buildProject, IDS } from './testProject';

function alternate(project: Project, edit: (b: Shot) => void) {
  const a = project.shots[0]!, b = structuredClone(a);
  edit(b);
  const id = crypto.randomUUID(), activeId = crypto.randomUUID();
  const set = { shotId: a.id, activeId, takes: [{ id: activeId, name: '原版', overrides: [] },
    { id, name: '乙', overrides: shotTakeOverrides(a, b) }] };
  return { base: ProjectSchema.parse({ ...project, shotTakes: [set] }), a, b, source: { kind: 'take', id } };
}
function scene() {
  return alternate(buildProject(), b => {
    const layer = b.layers[2]!;
    layer.x += 78;
    layer.characterAppearance = { expressionImages: { [IDS.expressionNormal]: IDS.assetChar2 } };
    layer.shotMotion = { tracks: [{ property: 'transform.rotationDeg', target: { kind: 'layer', layerId: layer.id },
      keys: [0,1000].map((timeMs,i) => ({ timeMs, interpolationToNext: 'linear', value: 12*i })) }] };
    b.layers[1]!.y += 70;
  });
}

it('keeps the actor and blocking while borrowing clothes and a performance, preserving both takes after reopen', () => {
  const { base, source, a, b } = scene();
  const pick = { layerId: IDS.layerChar, fields: ['look', 'acting', 'place'] };
  const req = { source, picks: [pick], locks: [{ layerId: IDS.layerChar, text: '保留身份和站位' }] };
  const preview = planShotMix(base, IDS.shot, req);
  const role = preview.project.shots[0]!.layers[2]!;
  expect(role.source).toEqual(a.layers[2]!.source);
  expect(role.x).toBe(a.layers[2]!.x);
  expect(role.characterAppearance).toEqual(b.layers[2]!.characterAppearance);
  expect(role.shotMotion).toEqual(b.layers[2]!.shotMotion);
  expect(preview.project.shots[0]!.layers[1]).toEqual(a.layers[1]);
  expect(preview.affected).toEqual([IDS.layerChar]);
  expect(base.shots[0]).toEqual(a);
  const saved = adoptShotMix(base, IDS.shot, req, preview.signature, '甲站位乙表演', true);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(saved)));
  const [original, donor, chosen] = reopened.shotTakes![0]!.takes;
  expect(chosen?.mix?.source.id).toBe(source.id);
  expect(readShotTake(reopened.shots[0]!, donor!.overrides)).toEqual(b);
  const restored = editShotTake(reopened, IDS.shot, { kind: 'switch', takeId: original!.id });
  expect(restored.shots).toEqual(base.shots);
});

it('takes all unlocked layers, refuses an expired preview and keeps whole-shot protection out of live edits', () => {
  const { base, source, a, b } = scene();
  const req = { source, all: true, locks: [{ layerId: IDS.layerChar, scope: 'actor' }] };
  const preview = planShotMix(base, IDS.shot, req);
  expect(preview.project.shots[0]!.layers[2]).toEqual(a.layers[2]);
  expect(preview.project.shots[0]!.layers[1]).toEqual(b.layers[1]);
  const protectedReq = { ...req, locks: [{ text: '锁住整镜' }] };
  const protectedPlan = planShotMix(base, IDS.shot, protectedReq);
  expect(() => adoptShotMix(base, IDS.shot, protectedReq, protectedPlan.signature, '保护', true)).toThrow(/另存/);
  const separate = adoptShotMix(base, IDS.shot, protectedReq, protectedPlan.signature, '保护', false);
  expect(separate.shots).toEqual(base.shots);
  expect(readShotTake(a, separate.shotTakes![0]!.takes.at(-1)!.overrides)).toEqual(b);
  base.shots[0]!.layers[1]!.locked = true;
  expect(() => adoptShotMix(base, IDS.shot, req, preview.signature, '旧版本', true)).toThrow(/变化/);
});

it('keeps a selected part in a bulk change and refuses to guess an ambiguous instruction', () => {
  const f = buildBoneFixture(2);
  const [right, left] = f.partIds as [string, string];
  const { base, source } = alternate(f.project, b => {
    const role = b.layers.find(l => l.id === f.layerId)!;
    role.characterPartOverrides = { [right]: { opacity: 0.7 }, [left]: { opacity: 0.35 } };
  });
  const req = { source, all: true, locks: [{ layerId: f.layerId, scope: 'part', partId: right }] };
  const preview = planShotMix(base, f.shotId, req);
  expect(preview.project.shots[0]!.layers.find(l => l.id === f.layerId)!.characterPartOverrides)
    .toEqual({ [left]: { opacity: 0.35 } });
  expect(() => planShotMix(base, f.shotId, { ...req, locks: [{ text: '还是锁点什么吧' }] })).toThrow(/锁定/);
});

it('detects a withdrawn image permission before adoption and again when activating a saved mix', () => {
  const { base, source } = scene();
  const version = 'c'.repeat(64);
  base.assets.find(x => x.id === IDS.assetChar2)!.sha256 = version;
  const input = { source, picks: [{ layerId: IDS.layerChar, fields: ['look'] }] };
  const plan = planShotMix(base, IDS.shot, input);
  const held = adoptShotMix(base, IDS.shot, input, plan.signature, '留待验', false);
  const note = { projectId: base.id, assetId: IDS.assetChar2, version, recordedAt: new Date().toISOString(),
    declaration: { use: 'project-use', decision: 'restricted', basis: '本次授权已撤回' } } as const;
  base.partSourceEvidence = [note];
  held.partSourceEvidence = [note];
  expect(() => adoptShotMix(base, IDS.shot, input, plan.signature, '旧的', true)).toThrow(/变化/);
  expect(() => editShotTake(held, IDS.shot, { kind: 'switch', takeId: held.shotTakes![0]!.takes[2]!.id }))
    .toThrow(/限制/);
});

it('borrows a position from a distinct shot without copying source IDs or touching the donor', () => {
  const p = buildProject(), a = p.shots[0]!;
  const b = structuredClone(a);
  b.id = crypto.randomUUID(); b.name = '另一机位';
  b.layers[2]!.id = crypto.randomUUID(); b.layers[2]!.x += 50;
  p.shots.push(b);
  const plan = planShotMix(p, a.id, { source: { kind: 'shot', id: b.id },
    picks: [{ layerId: a.layers[2]!.id, sourceLayerId: b.layers[2]!.id, fields: ['place'] }] });
  expect(plan.project.shots[0]!.layers[2]).toEqual({ ...a.layers[2], x: b.layers[2]!.x });
  expect(plan.project.shots[1]).toEqual(b);
});

it('cannot switch a saved proposal that replaces just the timed performance on a locked actor', () => {
  const p = buildProject();
  p.shots[0]!.layers[2]!.locked = true;
  const { base, source } = alternate(p, b => {
    b.timelineEvents.push({ id: crypto.randomUUID(), type: 'mouth-cue', layerId: IDS.layerChar,
      state: 'open', startMs: 833, endMs: 833 });
  });
  const input = { source, all: true };
  const plan = planShotMix(base, IDS.shot, input);
  expect(plan.reviewOnly).toBe(true);
  const held = adoptShotMix(base, IDS.shot, input, plan.signature, '另留口型', false);
  expect(() => editShotTake(held, IDS.shot, { kind: 'switch', takeId: held.shotTakes![0]!.takes.at(-1)!.id }))
    .toThrow(/锁定/);
});

it('keeps the entire look while asking for a particular Part, including when switching a second time', () => {
  const f = buildBoneFixture(2);
  const partId = f.partIds[0]!;
  const { base, source } = alternate(f.project, b => {
    b.layers.find(l => l.id === f.layerId)!.characterPartOverrides = { [partId]: { opacity: 0.5 } };
  });
  const plan = planShotMix(base, f.shotId, { source, locks: [{ layerId: f.layerId, scope: 'look' }],
    picks: [{ layerId: f.layerId, partId, fields: ['part'] }] });
  expect(plan.changed).toBe(false);
});
