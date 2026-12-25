import { describe, expect, it } from 'vitest';
import { ProjectSchema, LayerMotionService, createShotFromSharedScene, extractSharedSceneFromShot } from '../../src/domain';
import { inspectSharedSceneViews, previewSharedDoorContinuation, previewSharedScenePush } from '../../src/domain/services/SharedSceneContinuityService';
import { recordLocalOverrideOnLinkedShot } from '../../src/domain/services/SharedSceneService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { IDS, buildProject } from './domain/testProject';

const hingeId = '10000000-0000-4000-8000-000000000099';
function fixture() {
  const base = buildProject();
  const door = base.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!;
  door.contactMarks = [{ id: hingeId, name: '左门轴', kind: 'hinge', start: { x: -100, y: 0 }, end: { x: -100, y: 100 } }];
  const extracted = extractSharedSceneFromShot(ProjectSchema.parse(base), IDS.shot, {
    name: '布景', layerIds: base.shots[0]!.layers.map(row => row.id), linkSourceShot: true,
  });
  const member = extracted.sharedScene.members.find(row => row.source.kind === 'asset' && row.role === 'prop')!;
  const b = createShotFromSharedScene(extracted.project, extracted.sharedScene.id, { name: '反打' });
  const c = createShotFromSharedScene(b.project, extracted.sharedScene.id, { name: '第三镜' });
  return { project: c.project, member, b: b.shot, c: c.shot, door };
}
const motion = new LayerMotionService();
describe('#2000 shared scene continuity', () => {
  it('normal edit stays local; preview push lists the actual affected and protected shots, and undo restores local exception', () => {
    const { project, member, b, c, door } = fixture();
    const editor = new EditorProjectStore();
    editor.open('/tmp/panda', project);
    editor.updateProject(motion.applyTransform(project, { shotId: c.id, layerId: c.sharedSceneLink!.memberLayerIds[member.memberId]!, timeMs: 0, autoKey: false }, { x: 1200 }), '第三镜例外');
    const initial = editor.getSnapshot()!.project;
    editor.updateProject(motion.applyTransform(initial, { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 0, autoKey: false }, { x: 900 }), '局部移动');
    const local = editor.getSnapshot()!.project;
    expect(local.shots.find(row => row.id === b.id)?.layers.find(row => row.id === b.sharedSceneLink!.memberLayerIds[member.memberId])?.x).toBe(door.x);
    expect(local.sharedScenes).toEqual(project.sharedScenes);
    const preview = previewSharedScenePush(local, IDS.shot, member.memberId, ['transform']);
    expect(preview.affected.map(row => row.shotId)).toEqual([b.id]);
    expect(preview.linked.find(row => row.shotId === c.id)).toMatchObject({ affected: false, protectedGroups: ['transform'] });
    expect(editor.getSnapshot()!.project).toBe(local);
    editor.updateProject(preview.project, '回推');
    expect(editor.getSnapshot()!.project.shots.find(row => row.id === c.id)?.layers.find(row => row.id === c.sharedSceneLink!.memberLayerIds[member.memberId])?.x).toBe(1200);
    editor.history.undo();
    expect(editor.getSnapshot()!.project.shots).toEqual(local.shots);
  });
  it('compares exact frame/member, actual hinge marks, and carries evaluated source state only into the target', () => {
    const { project, member, b } = fixture();
    const edited = motion.applyTransform(project, { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500, autoKey: true }, { x: 900, y: 500, rotationDeg: 45 });
    const pair = { sourceShotId: IDS.shot, sourceFrame: 12, targetShotId: b.id, targetFrame: 0, memberId: member.memberId };
    const [a, reverse] = inspectSharedSceneViews(edited, pair);
    expect(a).toMatchObject({ shotId: IDS.shot, layerId: IDS.layerAsset, frame: 12, timeMs: 500, rotationDeg: 45, marks: [{ id: hingeId }] });
    expect(reverse?.layerId).toBe(b.sharedSceneLink!.memberLayerIds[member.memberId]);
    expect(reverse?.marks[0]?.world).not.toEqual(a?.marks[0]?.world);
    const candidate = previewSharedDoorContinuation(edited, pair, hingeId);
    expect(candidate.after.marks[0]?.world).toEqual(a?.marks[0]?.world);
    expect(candidate.after.rotationDeg).toBe(45);
    expect(candidate.project.sharedScenes).toEqual(edited.sharedScenes);
    expect(candidate.project.shots[0]).toEqual(edited.shots[0]);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(candidate.project)));
    expect(reopened.shots.find(row => row.id === b.id)?.sharedSceneLink?.memberOverrides[member.memberId]).toContain('transform');
    expect(inspectSharedSceneViews(reopened, pair)[1]?.marks[0]?.world).toEqual(a?.marks[0]?.world);
    const occupied = motion.applyTransform(edited, { shotId: b.id, layerId: b.sharedSceneLink!.memberLayerIds[member.memberId]!, timeMs: 500, autoKey: true }, { x: 1234 });
    expect(() => previewSharedDoorContinuation(occupied, pair, hingeId)).toThrow('无既有目标动作');
    const manual=recordLocalOverrideOnLinkedShot(motion.applyTransform(edited, {shotId:b.id,
      layerId:b.sharedSceneLink!.memberLayerIds[member.memberId]!,timeMs:0,autoKey:false},{x:1234}),
      b.id,b.sharedSceneLink!.memberLayerIds[member.memberId]!,['transform']);
    expect(() => previewSharedDoorContinuation(manual,pair,hingeId)).toThrow('无既有目标动作');
    expect(() => inspectSharedSceneViews(edited, { ...pair, sourceFrame: 999 })).toThrow('超出');
  });
});
