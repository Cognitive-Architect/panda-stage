import { describe, expect, it } from 'vitest';
import { handoffFixture } from '../helpers/propHandoffFixture';
import { CharacterBoneService, evaluateShotAtTime, evaluatedLayerWorldMatrix, LayerMotionService, LayerService, ShotService, migrateProject, ProjectSchema, type Project } from '../../src/domain';
import { PropGroupService, propGroupMembers } from '../../src/domain/services/PropGroupService';
import { evaluateExportShotAtTime, selectExportDrawingLayers } from '../../src/export-renderer/evaluateExportShotAtTime';

describe('native small prop group', () => {
  it('lays out 99 stable native bitmaps, protects three authored trajectories and returns one without erasing its history', () => {
    const fixture = handoffFixture();
    const base = fixture.project;
    const shot = base.shots.find(row => row.id === fixture.shotId)!;
    const prop = shot.layers.find(row => row.id === fixture.input.propId)!;
    if (prop.source.kind !== 'asset') throw Error('test fixture');
    const assetId = prop.source.assetId;
    const asset = base.assets.find(row => row.id === assetId)!;
    const project = ProjectSchema.parse({ ...base, shots: [{ ...shot, durationMs: 3000, timelineEvents: [], dialogues: [], audioClips: [] }] });
    const service = new PropGroupService(), native = new LayerService(), motion = new LayerMotionService();
    const created = service.create(project, shot.id, { assetId: asset.id, count: 99, columns: 11, spacing: 55, scale: .1, x: 960, y: 540 });
    const { groupId, memberIds } = created;
    let candidate = created.project;
    expect(memberIds).toHaveLength(99);
    expect(new Set(memberIds).size).toBe(99);
    const [a,b,c] = memberIds as [string,string,string,...string[]];
    const view = (p: Project) => p.shots[0]!;
    const raw = (p: Project, id: string) => view(p).layers.find(row => row.id === id)!;
    const pose = (p: Project, id: string, t: number) =>
      evaluatedLayerWorldMatrix(evaluateShotAtTime(view(p), t, p).layers.find(row => row.id === id)!);
    for (const id of [a,b,c]) {
      const old = pose(candidate, id, 0);
      candidate = service.switchMember(candidate, shot.id, groupId, id, 0, 'independent');
      expect(pose(candidate, id, 0)).toEqual(old);
    }
    // Native root motion produces a roll; native timed parenting produces a pickup.
    candidate = motion.applyTransform(candidate, { shotId: shot.id, layerId: a, timeMs: 500, autoKey: true }, { x: 900, y: 780, rotationDeg: 120 });
    const hand = fixture.input.first.actorId;
    candidate = native.setParentKey(candidate, shot.id, b, 500, hand, { target: { kind: 'character-part', partId: fixture.handPart } });
    candidate = new CharacterBoneService().applyBonePose(candidate, { shotId: shot.id, layerId: hand, boneId: fixture.input.first.handId, timeMs: 1000, autoKey: true }, { 'transform.rotationDeg': 15 });
    expect(raw(candidate,b).parentKeys?.at(-1)?.parentAttachment?.target).toEqual({ kind: 'character-part', partId: fixture.handPart });
    candidate = motion.applyTransform(candidate, { shotId: shot.id, layerId: c, timeMs: 1000, autoKey: true }, { x: 960, y: 990 });
    const independent = [a,b,c].map(id => raw(candidate,id));
    const before = [a,b,c].map(id => [0,500,1000,1500].map(time => pose(candidate,id,time)));
    const ordinaryBefore = pose(candidate,memberIds[3]!,1000);
    candidate = motion.applyTransform(candidate, { shotId: shot.id, layerId: groupId, timeMs: 1000, autoKey: true }, { x: 1200, y: 600 });
    expect(pose(candidate,memberIds[3]!,1000)).not.toEqual(ordinaryBefore);
    const moved = service.layout(candidate, shot.id, groupId, { columns: 9, spacing: 45, reverse: true });
    candidate = moved.project;
    expect(moved.movedIds).toHaveLength(96);
    expect(moved.protectedIds).toEqual([a,b,c]);
    expect([a,b,c].map(id => raw(candidate,id))).toEqual(independent);
    expect([a,b,c].map(id => [0,500,1000,1500].map(time => pose(candidate,id,time)))).toEqual(before);
    const prior = pose(candidate,a,500);
    const atReturn = pose(candidate,a,1500);
    candidate = service.switchMember(candidate, shot.id, groupId, a, 1500, 'return');
    expect(pose(candidate,a,500)).toEqual(prior);
    expect(pose(candidate,a,1500)).toEqual(atReturn);
    const next = service.layout(candidate, shot.id, groupId, { columns: 12, spacing: 50 }, 1750);
    expect(next.protectedIds).toEqual([b,c]);
    expect(next.movedIds).toContain(a);
    expect(pose(next.project,a,500)).toEqual(prior);
    expect(pose(next.project,a,1500)).toEqual(atReturn);
    expect(pose(next.project,a,2000)).not.toEqual(pose(candidate,a,2000));
    expect(raw(next.project,a).parentKeys?.map(key => key.timeMs)).toEqual([0,1500,1750]);
    const reopened = migrateProject(JSON.parse(JSON.stringify(next.project)));
    expect(propGroupMembers(view(reopened),groupId).map(row => row.id)).toEqual(memberIds);
    for (const time of [0, 500, 1000, 1500, 2000]) {
      expect(memberIds.map(id => pose(reopened,id,time))).toEqual(memberIds.map(id => pose(next.project,id,time)));
    }
    // Native export sees the same 99 IDs (and excludes the invisible control).
    const drawn = selectExportDrawingLayers(evaluateExportShotAtTime(reopened,view(reopened),1000));
    expect(drawn.layers.filter(row => memberIds.includes(row.id))).toHaveLength(99);
    expect(drawn.layers.some(row => row.id === groupId)).toBe(false);
    expect(drawn.layers.filter(row => memberIds.includes(row.id)).map(row => [row.id,evaluatedLayerWorldMatrix(row)]))
      .toEqual(memberIds.map(id => [id,pose(reopened,id,1000)]));
  });

  it('preserves parked native motion/parent dependencies through resize and never writes the exclusive last frame', () => {
    const { project, shotId, input } = handoffFixture();
    const shotService = new ShotService(), groupService = new PropGroupService(), native = new LayerService(), motion = new LayerMotionService();
    const extended = shotService.setDuration(project, shotId, 3000);
    const asset = extended.shots.find(s => s.id === shotId)!.layers.find(row => row.id === input.propId)!.source;
    if (asset.kind !== 'asset') throw Error('fixture');
    const { project: created, groupId, memberIds } = groupService.create(extended, shotId, {
      assetId: asset.assetId, count: 6, columns: 3, spacing: 50, scale: .1, x: 960, y: 540,
    });
    const [a,b,c,d] = memberIds as [string,string,string,string,...string[]];
    const shot = (p: Project) => p.shots.find(s => s.id === shotId)!;
    const raw = (p: Project, id: string) => shot(p).layers.find(row => row.id === id)!;
    let authored = motion.applyTransform(created, { shotId, layerId: a, timeMs: 2000, autoKey: true }, { x: 1000, y: 700 });
    authored = native.setParentKey(authored, shotId, b, 2000, null);
    authored = native.setParentKey(authored, shotId, c, 2500, d);
    const shortened = shotService.setDuration(authored, shotId, 1000, { nonDestructive: true });
    expect(shot(shortened).retainedBeyondDuration?.parentKeys).toHaveLength(2);
    const layout = groupService.layout(shortened, shotId, groupId, { columns: 2, spacing: 25, reverse: true });
    expect(layout.protectedIds).toEqual([a,b,c,d]);
    const restored = shotService.setDuration(layout.project, shotId, 3000, { nonDestructive: true });
    for (const id of [a,b,c,d]) expect(raw(restored,id)).toEqual(raw(authored,id));
    const isolated = groupService.switchMember(restored, shotId, groupId, memberIds[5]!, 2999, 'independent');
    expect(raw(isolated,memberIds[5]!).parentKeys?.[0]?.timeMs).toBe(2958);
  });
});

it('guards native Agent mutations and commits each as one undoable change', async () => {
  const { project, shotId, input } = handoffFixture();
  const source = project.shots.find(row => row.id === shotId)!.layers.find(row => row.id === input.propId)!.source;
  if (source.kind !== 'asset') throw Error('fixture');
  const { editorProjectStore: editor } = await import('../../src/renderer/stores/EditorProjectStore');
  const { executeDesktopAutomation } = await import('../../src/renderer/shell/desktopAutomationCommands');
  const { DesktopAutomationRendererRequestSchema } = await import('../../src/shared/desktop-automation-api');
  editor.open('prop-group.pandastage', project);
  try {
    const session = { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: editor.getProjectInstanceId()! };
    const call = (command: Record<string,unknown>) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: crypto.randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { session, shotId, expectedRevision: editor.getEditingSnapshot()!.revision, ...command },
    }), () => false);
    const create = { name: 'prop.group.create', input: { assetId: source.assetId, count: 9, columns: 3, spacing: 50, scale: .1, x: 960, y: 540 } };
    expect(call(create)).toMatchObject({ ok: true });
    const current = editor.getEditingSnapshot()!;
    const added = current.project.shots.find(row => row.id === shotId)!.layers.filter(row => !project.shots.find(s => s.id === shotId)!.layers.some(old => old.id === row.id));
    const groupId = added.find(row => row.source.kind === 'control')!.id;
    const memberId = added.find(row => row.parentLayerId === groupId)!.id;
    const isolate = { name: 'prop.group.member', groupId, memberId, timeMs: 0, action: 'independent' };
    expect(call({ ...isolate, expectedRevision: current.revision - 1 })).toMatchObject({ ok: false });
    expect(editor.getEditingSnapshot()).toBe(current);
    expect(call(isolate)).toMatchObject({ ok: true });
    expect(call({ name: 'prop.group.layout', groupId, input: { columns: 2, spacing: 50, reverse: true } }))
      .toMatchObject({ ok: true, data: { protectedIds: [memberId] } });
    expect(editor.history.getSnapshot().undoCount).toBe(3);
    expect(editor.undo()).toBe(true);
    expect(editor.undo()).toBe(true);
    expect(editor.getEditingSnapshot()!.project.shots).toEqual(current.project.shots);
    expect(editor.undo()).toBe(true);
    expect(editor.getEditingSnapshot()!.project.shots).toEqual(project.shots);
  } finally { editor.clear(); }
}, 20_000);
