import { describe, expect, it } from 'vitest';
import {
  LayerService,
  ProjectSchema,
  ShotService,
  createShotFromSharedScene,
  detachShotFromSharedScene,
  extractSharedSceneFromShot,
  linkExistingShotToSharedScene,
  pushLocalOverrideToSharedScene,
  restoreSharedSceneCameraInheritance,
  restoreSharedSceneInheritance,
  updateSharedSceneDefaultCamera,
  updateSharedSceneMember,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

const layerService = new LayerService();
const shotService = new ShotService();

describe('R003: SharedScene automatic local-override reconciliation, camera inheritance & formal Undo/Redo', () => {
  it('U07/U08: ordinary LayerService drag through EditorProjectStore automatically registers local override without manual call, and Undo/Redo does not falsely mark overrides', () => {
    const base = buildProject();
    const store = new EditorProjectStore();
    store.open('D:/tmp/r003.pandastage', base);

    // 1. Extract SharedScene from Shot 1 (including background + prop desk)
    const extracted = extractSharedSceneFromShot(store.getSnapshot()!.project, IDS.shot, {
      name: '教室布景',
      layerIds: [IDS.layerBg, IDS.layerAsset],
      linkSourceShot: true,
    });
    store.updateProject(extracted.project, '提取共享布景');
    const sceneId = extracted.sharedScene.id;
    const deskMember = extracted.sharedScene.members.find((m) => m.name === '道具')!;

    // 2. Create Shot 2 & Shot 3 from SharedScene
    const created2 = createShotFromSharedScene(store.getSnapshot()!.project, sceneId, { name: '镜头 2' });
    store.updateProject(created2.project, '建镜头 2');
    const created3 = createShotFromSharedScene(store.getSnapshot()!.project, sceneId, { name: '镜头 3' });
    store.updateProject(created3.project, '建镜头 3');

    const shot2Id = created2.shot.id;
    const shot3Id = created3.shot.id;
    const shot2DeskId = created2.shot.sharedSceneLink!.memberLayerIds[deskMember.memberId]!;
    const shot3DeskId = created3.shot.sharedSceneLink!.memberLayerIds[deskMember.memberId]!;

    // 3. Ordinary local drag on Shot 2's desk via LayerService + EditorProjectStore (NO manual recordLocalOverride call!)
    const dragged = layerService.updatePosition(store.getSnapshot()!.project, shot2Id, shot2DeskId, {
      x: 777,
      y: 610,
    });
    store.updateProject(dragged, '局部拖动课桌');

    const shot2AfterDrag = store.getSnapshot()!.project.shots.find((s) => s.id === shot2Id)!;
    expect(shot2AfterDrag.sharedSceneLink!.memberOverrides[deskMember.memberId]).toContain('transform');

    // 4. Explicit SharedScene edit moves desk to x=300 -> Shot 1 & Shot 3 update, Shot 2 keeps x=777!
    const propagated = updateSharedSceneMember(store.getSnapshot()!.project, sceneId, deskMember.memberId, {
      x: 300,
    });
    store.updateProject(propagated.project, '修改共享布景课桌位置');

    const afterProp = store.getSnapshot()!.project;
    expect(afterProp.shots.find((s) => s.id === IDS.shot)!.layers.find((l) => l.id === IDS.layerAsset)!.x).toBe(300);
    expect(afterProp.shots.find((s) => s.id === shot3Id)!.layers.find((l) => l.id === shot3DeskId)!.x).toBe(300);
    expect(afterProp.shots.find((s) => s.id === shot2Id)!.layers.find((l) => l.id === shot2DeskId)!.x).toBe(777);
    // Propagation itself must NOT register local overrides on Shot 3!
    expect(afterProp.shots.find((s) => s.id === shot3Id)!.sharedSceneLink!.memberOverrides[deskMember.memberId]).toBeUndefined();

    // 5. Undo propagation + Undo drag -> Shot 2 returns to clean un-overridden inheritance!
    expect(store.undo()).toBe(true);
    expect(store.undo()).toBe(true);
    const shot2Undone = store.getSnapshot()!.project.shots.find((s) => s.id === shot2Id)!;
    expect(shot2Undone.sharedSceneLink!.memberOverrides[deskMember.memberId]).toBeUndefined();

    // 6. Redo drag -> Pull restores inheritance; Push propagates local edit to un-overridden shots!
    expect(store.redo()).toBe(true);
    const pushed = pushLocalOverrideToSharedScene(
      store.getSnapshot()!.project,
      shot2Id,
      deskMember.memberId,
      ['transform'],
    );
    store.updateProject(pushed.project, 'Push 课桌位置');
    expect(store.getSnapshot()!.project.shots.find((s) => s.id === shot3Id)!.layers.find((l) => l.id === shot3DeskId)!.x).toBe(777);

    // Drag Shot 3 locally, then Pull back to shared value
    const drag3 = layerService.updatePosition(store.getSnapshot()!.project, shot3Id, shot3DeskId, { x: 900, y: 600 });
    store.updateProject(drag3, '局部拖动镜头3');
    const pulled = restoreSharedSceneInheritance(store.getSnapshot()!.project, shot3Id, deskMember.memberId, ['transform']);
    store.updateProject(pulled, 'Pull 恢复继承');
    expect(store.getSnapshot()!.project.shots.find((s) => s.id === shot3Id)!.layers.find((l) => l.id === shot3DeskId)!.x).toBe(777);
  });

  it('U08/U09: continuously inherits SharedScene default camera across updates even after 0ms key materialization, respects local camera overrides, and supports duplicate/detach roundtrip', () => {
    const base = buildProject();
    const withCam = ProjectSchema.parse({
      ...base,
      shots: base.shots.map((s) => ({
        ...s,
        camera: {
          mode: 'manual' as const,
          keys: [{ timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' as const }],
        },
      })),
    });

    const store = new EditorProjectStore();
    store.open('D:/tmp/r003-cam.pandastage', withCam);

    const extracted = extractSharedSceneFromShot(store.getSnapshot()!.project, IDS.shot, {
      name: '带相机共享布景',
      layerIds: [IDS.layerBg, IDS.layerAsset],
      includeDefaultCamera: true,
      linkSourceShot: true,
    });
    store.updateProject(extracted.project, '提取带相机共享布景');
    const sceneId = extracted.sharedScene.id;

    const created2 = createShotFromSharedScene(store.getSnapshot()!.project, sceneId, { name: '镜头 2' });
    store.updateProject(created2.project, '建镜头 2');
    const created3 = createShotFromSharedScene(store.getSnapshot()!.project, sceneId, { name: '镜头 3' });
    store.updateProject(created3.project, '建镜头 3');
    const shot2Id = created2.shot.id;
    const shot3Id = created3.shot.id;

    // Shot 2 already has a materialized 0ms camera key on creation!
    expect(created2.shot.camera?.keys).toHaveLength(1);
    expect(created2.shot.camera?.keys[0]!.zoom).toBe(1);

    // Local camera refinement on Shot 3 via ordinary EditorProjectStore edit -> automatically sets cameraOverridden!
    const projBeforeLocalCam = store.getSnapshot()!.project;
    store.updateProject(
      {
        ...projBeforeLocalCam,
        shots: projBeforeLocalCam.shots.map((s) =>
          s.id !== shot3Id
            ? s
            : {
                ...s,
                camera: {
                  mode: 'manual',
                  keys: [
                    { timeMs: 0, centerX: 960, centerY: 540, zoom: 1.5, rotationDeg: 0, interpolationToNext: 'linear' },
                  ],
                },
              },
        ),
      },
      '局部调整镜头 3 相机',
    );
    expect(store.getSnapshot()!.project.shots.find((s) => s.id === shot3Id)!.sharedSceneLink!.cameraOverridden).toBe(true);

    // Update SharedScene default camera zoom to 1.25 -> Shot 2 MUST still inherit zoom=1.25; Shot 3 keeps 1.5!
    const camUpdated = updateSharedSceneDefaultCamera(store.getSnapshot()!.project, sceneId, {
      mode: 'manual',
      centerX: 980,
      centerY: 520,
      zoom: 1.25,
      rotationDeg: 3,
    });
    store.updateProject(camUpdated.project, '更新共享布景默认相机');

    const shot2Cam = store.getSnapshot()!.project.shots.find((s) => s.id === shot2Id)!.camera!;
    const shot3Cam = store.getSnapshot()!.project.shots.find((s) => s.id === shot3Id)!.camera!;
    expect(shot2Cam.keys[0]!.zoom).toBe(1.25);
    expect(shot2Cam.keys[0]!.centerX).toBe(980);
    expect(shot3Cam.keys[0]!.zoom).toBe(1.5);

    // Pull Shot 3 camera back to inherited default camera
    const pulledCam = restoreSharedSceneCameraInheritance(store.getSnapshot()!.project, shot3Id);
    store.updateProject(pulledCam, '恢复镜头 3 相机继承');
    expect(store.getSnapshot()!.project.shots.find((s) => s.id === shot3Id)!.camera!.keys[0]!.zoom).toBe(1.25);

    // Duplicate linked vs independent + lossless detach + JSON roundtrip
    const prevIds = new Set(store.getSnapshot()!.project.shots.map((s) => s.id));
    const dupLinkedProject = shotService.duplicate(store.getSnapshot()!.project, shot2Id, {
      preserveSharedSceneLink: true,
    });
    const dupShot = dupLinkedProject.shots.find((s) => !prevIds.has(s.id))!;
    expect(dupShot.sharedSceneLink?.sharedSceneId).toBe(sceneId);
    const detached = detachShotFromSharedScene(dupLinkedProject, dupShot.id);
    const detachedShot = detached.shots.find((s) => s.id === dupShot.id)!;
    expect(detachedShot.sharedSceneLink).toBeUndefined();
    expect(detachedShot.camera?.keys[0]!.zoom).toBe(1.25);
    const reloaded = ProjectSchema.parse(JSON.parse(JSON.stringify(detached)));
    expect(reloaded.sharedScenes).toHaveLength(1);
  });
});

it('R011 links an existing member without duplicating it or changing its local transform and camera', () => {
  const source = buildProject();
  const withCamera = ProjectSchema.parse({ ...source, shots: [{ ...source.shots[0]!, camera: {
    mode: 'manual', keys: [{ timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' }],
  } }] });
  const extracted = extractSharedSceneFromShot(withCamera, IDS.shot, { name: '教室',
    layerIds: [IDS.layerAsset], includeDefaultCamera: true });
  const duplicated = shotService.duplicate(extracted.project, IDS.shot);
  const shot = duplicated.shots[1]!;
  const desk = shot.layers.find(layer => layer.name === '道具')!;
  const member = extracted.sharedScene.members[0]!;
  const edited = ProjectSchema.parse({ ...duplicated, shots: [duplicated.shots[0]!, { ...shot,
    camera: { ...shot.camera!, keys: [{ ...shot.camera!.keys[0]!, zoom: 1.4 }] },
    layers: shot.layers.map(layer => layer.id === desk.id ? { ...layer, x: 359 } : layer),
  }] });
  const linked = linkExistingShotToSharedScene(edited, shot.id, extracted.sharedScene.id, { [member.memberId]: desk.id });
  const updated = updateSharedSceneMember(linked, extracted.sharedScene.id, member.memberId, { x: 712, opacity: 0.6 }).project.shots[1]!;
  expect(updated.layers).toHaveLength(shot.layers.length);
  expect(updated.layers.find(layer => layer.id === desk.id)).toMatchObject({ x: 359, opacity: 0.6 });
  expect(updated.camera?.keys[0]?.zoom).toBe(1.4);
  expect(updated.sharedSceneLink?.memberOverrides[member.memberId]).toContain('transform');
});
