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

it('checks hidden art before a workaround, then offers cover, close-up, cutaway and a local sound without rewriting dialogue', () => {
  const p = buildProject(), id = crypto.randomUUID();
  p.assets.push({ id, kind: 'audio', name: '碰碗', relativePath: 'assets/audio.wav',
    mimeType: 'audio/wav', durationMs: 2000, metadata: { status: 'ready', warnings: [] } });
  const prop = p.shots[0]!.layers[1]!;
  prop.visible = false;
  prop.name = '青花饭碗';
  const { base, source, a } = alternate(p, b => { b.layers[2]!.x += 36; });
  const missing = { name: '饭碗', layerId: IDS.layerChar, fromFrame: 12, untilFrame: 24 };
  const find = planShotMix(base, a.id, { source, missing });
  expect(find.alternatives?.hits[0]).toMatchObject({ kind: 'hidden', layerId: prop.id });
  expect(find.changed).toBe(false);
  for (const method of ['cover','close','cut','sound']) {
    const req = { source, missing: { ...missing, method, helperId: IDS.layerAsset, audioAssetId: id } };
    const plan = planShotMix(base, a.id, req);
    const trial = plan.project.shots[0]!;
    expect(trial.durationMs).toBe(a.durationMs);
    expect(trial.dialogues).toEqual(a.dialogues);
    expect(plan.changed).toBe(true);
    if (method === 'sound') expect(trial.audioClips.at(-1)).toMatchObject({ assetId: id, startMs: 500, endMs: 1000 });
    if (method === 'cover') expect(trial.timelineEvents.filter(e => e.type === 'visibility').map(e => e.startMs)).toEqual([500,1000]);
    if (method === 'cut' || method === 'close') expect(trial.camera?.keys.some(k => k.timeMs === 500)).toBe(true);
    const saved = adoptShotMix(base, a.id, req, plan.signature, method, false);
    expect(saved.shotTakes![0]!.takes.at(-1)!.mix?.missing?.name).toBe('饭碗');
    expect(saved.shots).toEqual(base.shots);
  }
});

it('checks the selected sound again if it is restricted after saving a workaround', () => {
  const p = buildProject(), id = crypto.randomUUID(), version = 'c'.repeat(64);
  p.assets.push({ id, kind: 'audio', name: '落桌声', relativePath: 'assets/click.wav', sha256: version,
    mimeType: 'audio/wav', durationMs: 980, metadata: { status: 'ready', warnings: [] } });
  const { base, source, a } = alternate(p, b => { b.layers[2]!.x += 30; });
  const input = { source, missing: { name: '小碗', method: 'sound', audioAssetId: id } };
  const plan = planShotMix(base, a.id, input);
  const held = adoptShotMix(base, a.id, input, plan.signature, '先听', false);
  held.partSourceEvidence = [{ projectId: base.id, assetId: id, version, recordedAt: new Date().toISOString(),
    declaration: { use: 'project-use', decision: 'restricted', basis: '录音需换' } }];
  expect(() => editShotTake(held, a.id, { kind: 'switch', takeId: held.shotTakes![0]!.takes.at(-1)!.id }))
    .toThrow(/限制/);
});

it('treats a protected phase as half-open and only proposes a change overlapping the phase', () => {
  const { base, source, a } = alternate(buildProject(), b => {
    b.timelineEvents.push({ id: crypto.randomUUID(), type: 'mouth-cue', layerId: IDS.layerChar,
      state: 'open', startMs: 1000, endMs: 1000 });
  });
  const request = (untilFrame: number) => ({ source, all: true, locks: [
    { scope: 'acting', layerId: IDS.layerChar, fromFrame: 18, untilFrame },
  ] });
  expect(planShotMix(base, a.id, request(24)).reviewOnly).toBe(false);
  expect(planShotMix(base, a.id, request(25)).reviewOnly).toBe(true);
});

it('tries a found image for only the requested interval and keeps the hidden donor and earlier takes intact', () => {
  const p = buildProject(), prop = p.shots[0]!.layers[1]!;
  if (prop.source.kind !== 'asset') throw Error('fixture');
  prop.name = '隐藏的朱红木碗';
  prop.visible = false;
  const { base, source, a } = alternate(p, b => { b.layers[2]!.x += 20; });
  const req = { source, missing: { name: '木碗', layerId: IDS.layerChar, method: 'borrow',
    imageAssetId: prop.source.assetId, fromFrame: 12, untilFrame: 24 } };
  const plan = planShotMix(base, a.id, req);
  const preview = plan.project.shots[0]!;
  expect(preview.layers[1]).toEqual(prop);
  const borrowed = preview.layers.at(-1)!;
  expect(borrowed).toMatchObject({ source: prop.source, visible: false, x: a.layers[2]!.x });
  expect(preview.timelineEvents.filter(e => e.type === 'visibility' && e.layerId === borrowed.id)
    .map(e => e.startMs)).toEqual([500, 1000]);
  expect(plan.evidence.some(e => e.id === req.missing.imageAssetId)).toBe(true);
  expect(() => planShotMix(base, a.id, { ...req, missing: { ...req.missing, imageAssetId: crypto.randomUUID() } })).toThrow();
  const saved = adoptShotMix(base, a.id, req, plan.signature, '借木碗', true);
  const copy = ProjectSchema.parse(JSON.parse(JSON.stringify(saved)));
  expect(copy.shotTakes![0]!.takes.at(-1)!.mix?.missing).toEqual(req.missing);
  expect(copy.assets).toEqual(base.assets);
  expect(base.shots[0]).toEqual(a);
});
