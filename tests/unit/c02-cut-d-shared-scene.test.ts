import { describe, expect, it } from 'vitest';
import {
  ProjectSchema,
  ShotService,
  addSharedSceneMember,
  applyScopedBatchPropertyEdit,
  createShotFromSharedScene,
  deleteSharedScene,
  detachShotFromSharedScene,
  evaluateShotAtTime,
  extractSharedSceneFromShot,
  linkExistingShotToSharedScene,
  pushLocalOverrideToSharedScene,
  recordLocalOverrideOnLinkedShot,
  removeSharedSceneMember,
  resolveSemanticLayerIdsInShot,
  restoreSharedSceneInheritance,
  scanAssetReferences,
  scanCharacterReferences,
  updateSharedSceneMember,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

const EXTRA_MEMBER_ID = '00000000-0000-4000-8000-000000000d01';

describe('C02 Cut D: Shared Scene Inheritance, Overrides, Push/Pull & Detach (U07–U09, Q34–Q45)', () => {
  it('U07/U08/U09: creates classroom SharedScene, links shots, propagates edits across locked layers, honors overrides/Pull/Push & detaches cleanly', () => {
    const base = buildProject();
    const editor = new EditorProjectStore();
    editor.open('D:/classroom.pandastage', base);

    // 1. Extract SharedScene from Shot 1 (background + prop desk + hero character)
    const extracted = extractSharedSceneFromShot(base, IDS.shot, {
      name: '教室布景',
      layerIds: [IDS.layerBg, IDS.layerAsset, IDS.layerChar],
      linkSourceShot: true,
    });
    const sceneId = extracted.sharedScene.id;
    const deskMember = extracted.sharedScene.members.find(
      (m) => m.source.kind === 'asset' && m.role === 'prop',
    )!;
    const bgMember = extracted.sharedScene.members.find((m) => m.role === 'background')!;

    // 2. Create Shot 2 and Shot 3 from SharedScene (fresh independent layerIds!)
    const created2 = createShotFromSharedScene(extracted.project, sceneId, {
      name: '镜头 2',
      durationMs: 5000,
    });
    const created3 = createShotFromSharedScene(created2.project, sceneId, {
      name: '镜头 3',
      durationMs: 6000,
    });

    let project = created3.project;
    const shot2Id = created2.shot.id;
    const shot3Id = created3.shot.id;
    const shot2DeskId = created2.shot.sharedSceneLink!.memberLayerIds[deskMember.memberId]!;
    const shot3DeskId = created3.shot.sharedSceneLink!.memberLayerIds[deskMember.memberId]!;
    expect(shot2DeskId).not.toBe(IDS.layerAsset);
    expect(shot3DeskId).not.toBe(shot2DeskId);

    // Semantic selection 'linked-shared-scene' works seamlessly with Cut A!
    const linkedInShot2 = resolveSemanticLayerIdsInShot(
      project.shots.find((s) => s.id === shot2Id)!,
      [shot2DeskId],
      'linked-shared-scene',
    );
    expect(linkedInShot2).toContain(shot2DeskId);

    // 3. Q42: Lock desk layer in Shot 2 -> lock does NOT stop SharedScene inheritance!
    project = ProjectSchema.parse({
      ...project,
      shots: project.shots.map((shot) =>
        shot.id !== shot2Id
          ? shot
          : {
              ...shot,
              layers: shot.layers.map((layer) =>
                layer.id === shot2DeskId ? { ...layer, locked: true } : layer,
              ),
            },
      ),
    });

    // 4. Local override on Shot 3 desk transform (Shot 3 moves desk locally to x=1200)
    project = applyScopedBatchPropertyEdit(
      project,
      [{ shotId: shot3Id, layerId: shot3DeskId }],
      { x: { mode: 'absolute', value: 1200 } },
    ).project;
    project = recordLocalOverrideOnLinkedShot(project, shot3Id, shot3DeskId, ['transform']);

    // 5. Explicit SharedScene edit: move shared desk to x=777, opacity=0.8 -> ONE History commit!
    const propagated = updateSharedSceneMember(project, sceneId, deskMember.memberId, {
      x: 777,
      opacity: 0.8,
    });
    editor.updateProject(propagated.project, '编辑共享布景课桌');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    project = propagated.project;

    const s1Desk = project.shots.find((s) => s.id === IDS.shot)!.layers.find((l) => l.id === IDS.layerAsset)!;
    const s2Desk = project.shots.find((s) => s.id === shot2Id)!.layers.find((l) => l.id === shot2DeskId)!;
    const s3Desk = project.shots.find((s) => s.id === shot3Id)!.layers.find((l) => l.id === shot3DeskId)!;

    expect(s1Desk.x).toBe(777);
    expect(s2Desk.x).toBe(777); // Q42: locked layer STILL inherited shared update!
    expect(s2Desk.locked).toBe(true); // lock preserved!
    expect(s3Desk.x).toBe(1200); // Q38: local transform override preserved!
    expect(s3Desk.opacity).toBeCloseTo(0.8, 5); // Q38: non-overridden appearance group STILL inherited!

    // 6. Q39 Push: push Shot 3's x=1200 transform to SharedScene -> Shot 1 & 2 get x=1200!
    const pushed = pushLocalOverrideToSharedScene(project, shot3Id, deskMember.memberId, ['transform']);
    project = pushed.project;
    expect(project.shots.find((s) => s.id === IDS.shot)!.layers.find((l) => l.id === IDS.layerAsset)!.x).toBe(1200);
    expect(project.shots.find((s) => s.id === shot2Id)!.layers.find((l) => l.id === shot2DeskId)!.x).toBe(1200);

    // 7. Q39 Pull / Restore Inheritance: override Shot 1 opacity locally to 0.3, then restore -> back to 0.8!
    project = applyScopedBatchPropertyEdit(
      project,
      [{ shotId: IDS.shot, layerId: IDS.layerAsset }],
      { opacity: { mode: 'absolute', value: 0.3 } },
    ).project;
    project = recordLocalOverrideOnLinkedShot(project, IDS.shot, IDS.layerAsset, ['appearance']);
    expect(project.shots.find((s) => s.id === IDS.shot)!.layers.find((l) => l.id === IDS.layerAsset)!.opacity).toBeCloseTo(0.3, 5);
    project = restoreSharedSceneInheritance(project, IDS.shot, deskMember.memberId, ['appearance']);
    expect(project.shots.find((s) => s.id === IDS.shot)!.layers.find((l) => l.id === IDS.layerAsset)!.opacity).toBeCloseTo(0.8, 5);

    // 8. U09/Q43: Detach Shot 3, then modify SharedScene to x=333 -> Shot 3 keeps x=1200 independently!
    project = detachShotFromSharedScene(project, shot3Id);
    expect(project.shots.find((s) => s.id === shot3Id)!.sharedSceneLink).toBeUndefined();
    project = updateSharedSceneMember(project, sceneId, deskMember.memberId, { x: 333 }).project;
    expect(project.shots.find((s) => s.id === IDS.shot)!.layers.find((l) => l.id === IDS.layerAsset)!.x).toBe(333);
    expect(project.shots.find((s) => s.id === shot3Id)!.layers.find((l) => l.id === shot3DeskId)!.x).toBe(1200);

    // Formal evaluation consistency check on detached & linked shots
    const eval1 = evaluateShotAtTime(project.shots.find((s) => s.id === IDS.shot)!, 0, project);
    const eval3 = evaluateShotAtTime(project.shots.find((s) => s.id === shot3Id)!, 0, project);
    expect(eval1.layers.find((l) => l.id === IDS.layerAsset)!.x).toBe(333);
    expect(eval3.layers.find((l) => l.id === shot3DeskId)!.x).toBe(1200);

    // Reference scanner protects shared scene assets & characters!
    const bgAssetId = bgMember.source.kind === 'asset' ? bgMember.source.assetId : '';
    expect(scanAssetReferences(project, bgAssetId).some((ref) => ref.kind === 'shared-scene-member')).toBe(true);
    expect(scanCharacterReferences(project, IDS.character).some((ref) => ref.kind === 'shared-scene-character')).toBe(true);
  });

  it('Q36/Q41/Q43: links existing shot, propagates member add/remove while protecting independent work, and safely deletes SharedScene', () => {
    const base = buildProject();
    const shotService = new ShotService();
    // Create an independent existing Shot 2 first
    const withExistingShot2 = shotService.duplicate(base, IDS.shot);
    const existingShot2Id = withExistingShot2.shots[1]!.id;

    const extracted = extractSharedSceneFromShot(withExistingShot2, IDS.shot, {
      name: '共享客厅',
      layerIds: [IDS.layerBg, IDS.layerAsset],
      linkSourceShot: true,
    });
    const sceneId = extracted.sharedScene.id;
    const assetLayer = base.shots[0]!.layers.find((l) => l.id === IDS.layerAsset)!;

    // Link existing Shot 2 without clobbering its existing background (single-background guard!)
    let project = linkExistingShotToSharedScene(extracted.project, existingShot2Id, sceneId, {});
    expect(project.shots.find((s) => s.id === existingShot2Id)!.sharedSceneLink?.sharedSceneId).toBe(sceneId);

    // Add a new shared member -> fresh independent layerIds created in both linked shots
    const added = addSharedSceneMember(project, sceneId, {
      memberId: EXTRA_MEMBER_ID,
      name: '共享挂画',
      role: 'prop',
      source: assetLayer.source,
      x: 960,
      y: 260,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      flipX: false,
      opacity: 1,
      visible: true,
      zIndex: 20,
    });
    project = added.project;
    const s1AddedId = added.addedLayerIdsByShot[IDS.shot]!;
    const s2AddedId = added.addedLayerIdsByShot[existingShot2Id]!;
    expect(s1AddedId).toBeTruthy();
    expect(s2AddedId).toBeTruthy();
    expect(s1AddedId).not.toBe(s2AddedId);

    // Give Shot 2's added layer a local override (independent creative work)
    project = recordLocalOverrideOnLinkedShot(project, existingShot2Id, s2AddedId, ['transform']);

    // Remove the shared member -> Shot 1 clean instance is removed; Shot 2 overridden instance is preserved independently!
    const removed = removeSharedSceneMember(project, sceneId, EXTRA_MEMBER_ID);
    project = removed.project;
    expect(removed.removedLayerIdsByShot[IDS.shot]).toBe(s1AddedId);
    expect(removed.preservedIndependentLayersByShot[existingShot2Id]).toBe(s2AddedId);
    expect(project.shots.find((s) => s.id === IDS.shot)!.layers.some((l) => l.id === s1AddedId)).toBe(false);
    expect(project.shots.find((s) => s.id === existingShot2Id)!.layers.some((l) => l.id === s2AddedId)).toBe(true);

    // Q43: Deleting a referenced SharedScene with reject-if-linked throws; detach-linked safely detaches all shots
    expect(() => deleteSharedScene(project, sceneId, { kind: 'reject-if-linked' })).toThrow();
    const deleted = deleteSharedScene(project, sceneId, { kind: 'detach-linked' });
    expect(deleted.affectedShotIds).toHaveLength(2);
    expect(deleted.project.sharedScenes).toBeUndefined();
    expect(deleted.project.shots).toHaveLength(2); // Shots NOT deleted!
    expect(deleted.project.shots.every((s) => !s.sharedSceneLink)).toBe(true);
  });
});
