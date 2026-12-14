import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LayerService,
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  applyScopedBatchPropertyEdit,
  bakeControllerRangeToKeyframes,
  collectScopedLayerTargets,
  createControllerFromBodyPoses,
  createShotFromSharedScene,
  editDialogueAnchor,
  evaluateShotAtTime,
  extractSharedSceneFromShot,
  resizeShotDurationNonDestructive,
  resolveLayerVisualParts,
  rippleAdjustDialogueDuration,
  scanAssetReferences,
  setLayerControllerKey,
  updateProjectDefaults,
  updateSharedSceneMember,
  upsertCharacterSkin,
  upsertCharacterSkinEvent,
  upsertProjectRule,
} from '../../src/domain';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { ProjectService } from '../../src/main/services/ProjectService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildDialogueSubtitleCues } from '../../src/shared/preview/dialogue-subtitle';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';

const tempRoots: string[] = [];
afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

const BONE_ARM = '00000000-0000-4000-8000-000000009001';
const POSE_DOWN = '00000000-0000-4000-8000-000000009011';
const POSE_UP = '00000000-0000-4000-8000-000000009012';
const SKIN_WINTER = '00000000-0000-4000-8000-000000009021';
const ASSET_WINTER = '00000000-0000-4000-8000-000000009022';
const ASSET_BGM = '00000000-0000-4000-8000-000000009023';
const CLIP_BGM = '00000000-0000-4000-8000-000000009024';
const DIALOGUE_1 = '00000000-0000-4000-8000-000000009031';
const EV_ANCHORED = '00000000-0000-4000-8000-000000009032';
const RULE_ALIAS = '00000000-0000-4000-8000-000000009041';

describe('C02 Joint Integration (U19 Disk Save/Reopen & U20 Formal Eval/Export Parity)', () => {
  it('U19/U20: combines A–G in one multi-shot project, survives real ProjectService disk save/reopen, auto-tracks SharedScene overrides on ordinary edits, and evaluates identically in Stage & Formal Export', async () => {
    const fixture = buildBoneFixture();
    const baseWithBones = withBones(fixture.project, fixture.characterId, [
      { id: BONE_ARM, name: 'right-arm', parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
    ]);
    const char = baseWithBones.characters.find((c) => c.id === fixture.characterId)!;
    if (char.mode !== 'adaptive-parts') throw new Error('Expected adaptive-parts');
    const part0 = char.parts[0]!;
    const origPartAsset = baseWithBones.assets.find((a) => a.id === part0.assetId)!;
    if (origPartAsset.kind !== 'image') throw new Error('Expected image asset');

    const shot1 = baseWithBones.shots[0]!;
    const bgLayerId = shot1.backgroundLayerId!;
    const propLayer = shot1.layers.find((l) => l.source.kind === 'asset' && l.id !== bgLayerId)!;

    let project = ProjectSchema.parse({
      ...baseWithBones,
      assets: [
        ...baseWithBones.assets,
        {
          ...origPartAsset,
          id: ASSET_WINTER,
          name: 'Winter Part',
          relativePath: 'assets/winter-part.png',
        },
        {
          id: ASSET_BGM,
          kind: 'audio' as const,
          name: 'School BGM',
          usage: 'bgm' as const,
          keywords: [],
          relativePath: 'assets/school-bgm.wav',
          mimeType: 'audio/wav' as const,
          durationMs: 10000,
          sha256: 'e'.repeat(64),
        },
      ],
      characters: baseWithBones.characters.map((c) =>
        c.id !== fixture.characterId || c.mode !== 'adaptive-parts'
          ? c
          : {
              ...c,
              bodyPoses: [
                {
                  id: POSE_DOWN,
                  name: 'Down',
                  parts: [{ partId: part0.partId, properties: { 'transform.rotationDeg': 0 } }],
                  bones: [{ boneId: BONE_ARM, pose: { offsetX: 0, offsetY: 0, rotationDeg: 0, scaleX: 1, scaleY: 1 } }],
                },
                {
                  id: POSE_UP,
                  name: 'Up',
                  parts: [{ partId: part0.partId, properties: { 'transform.rotationDeg': -40 } }],
                  bones: [{ boneId: BONE_ARM, pose: { offsetX: 0, offsetY: 0, rotationDeg: -80, scaleX: 1, scaleY: 1 } }],
                },
              ],
            },
      ),
      shots: [
        {
          ...shot1,
          durationMs: 5000,
          dialogues: [
            {
              id: DIALOGUE_1,
              characterId: fixture.characterId,
              voiceProfileId: char.defaultVoiceProfileId,
              speakerLayerId: fixture.layerId,
              text: '大家早安！',
              startMs: 0,
              endMs: 1200,
              subtitleStyleId: baseWithBones.subtitleStyles[0]!.id,
            },
          ],
          audioClips: [
            {
              id: CLIP_BGM,
              name: 'BGM',
              assetId: ASSET_BGM,
              startMs: 0,
              endMs: 5000,
              offsetMs: 0,
              volume: 0.4,
              role: 'bgm' as const,
            },
          ],
          timelineEvents: [
            {
              id: EV_ANCHORED,
              type: 'opacity' as const,
              layerId: propLayer.id,
              startMs: 1300,
              endMs: 1700,
              from: 1,
              to: 0.5,
              easing: 'linear' as const,
            },
          ],
        },
      ],
    });

    // Cut C: project defaults & alias rule
    project = updateProjectDefaults(project, {
      shotDurationMs: 5000,
      importReuseIdenticalAssets: true,
    });
    project = upsertProjectRule(project, {
      id: RULE_ALIAS,
      kind: 'character-alias',
      matchText: '班长',
      targetKind: 'character',
      targetId: fixture.characterId,
    });

    // Cut D: extract SharedScene & create linked Shot 2
    const extracted = extractSharedSceneFromShot(project, shot1.id, {
      name: '共享教室',
      layerIds: [bgLayerId, propLayer.id, fixture.layerId],
      linkSourceShot: true,
    });
    const sceneId = extracted.sharedScene.id;
    const propMember = extracted.sharedScene.members.find((m) => m.role === 'prop')!;
    const created2 = createShotFromSharedScene(extracted.project, sceneId, { name: '镜头 2' });
    project = created2.project;
    const shot2Id = created2.shot.id;
    const shot2PropId = created2.shot.sharedSceneLink!.memberLayerIds[propMember.memberId]!;
    const shot2CharId = created2.shot.sharedSceneLink!.memberLayerIds[
      extracted.sharedScene.members.find((m) => m.role === 'character')!.memberId
    ]!;

    // Cut A + B: select same-character across both shots & apply proportional scale factor 1.1
    const scoped = collectScopedLayerTargets(project, {
      scope: { kind: 'project' },
      seedTargets: [{ shotId: shot1.id, layerId: fixture.layerId }],
      semantic: 'same-character',
    });
    expect(scoped.eligibleTargets).toHaveLength(2);
    project = applyScopedBatchPropertyEdit(project, scoped.eligibleTargets, {
      scale: { mode: 'factor', value: 1.1 },
    }).project;

    // Cut E: anchor event to dialogue & ripple-extend dialogue +500ms (BGM protected!)
    project = editDialogueAnchor(project, {
      shotId: shot1.id,
      dialogueId: DIALOGUE_1,
      edge: 'end',
      eventId: EV_ANCHORED,
    });
    project = rippleAdjustDialogueDuration(project, {
      shotId: shot1.id,
      dialogueId: DIALOGUE_1,
      newEndMs: 1700,
      rippleSubsequent: true,
      protectBgm: true,
    }).project;

    // Cut F: create 1D arm-raise controller & keyframe on Shot 1 + Shot 2
    const ctrlCreated = createControllerFromBodyPoses(project, fixture.characterId, {
      name: '举手',
      dimension: '1d',
      poseBindings: [
        { bodyPoseId: POSE_DOWN, x: 0 },
        { bodyPoseId: POSE_UP, x: 1 },
      ],
    });
    project = setLayerControllerKey(ctrlCreated.project, shot1.id, fixture.layerId, ctrlCreated.controller.id, 'x', 0, 0);
    project = setLayerControllerKey(project, shot1.id, fixture.layerId, ctrlCreated.controller.id, 'x', 1000, 1);
    project = setLayerControllerKey(project, shot2Id, shot2CharId, ctrlCreated.controller.id, 'x', 0, 0.5);

    // Cut G: add Winter skin & schedule timeline skin switch at 1000ms on Shot 1
    project = upsertCharacterSkin(project, fixture.characterId, {
      id: SKIN_WINTER,
      name: '冬季校服',
      partImages: {
        [part0.partId]: {
          kind: 'image',
          assetId: ASSET_WINTER,
          imageMapping: part0.imageMapping!,
        },
      },
    });
    project = upsertCharacterSkinEvent(project, shot1.id, fixture.layerId, 1000, SKIN_WINTER).project;

    // --- U19: Real disk ProjectService.create -> save -> open -> Reopen in fresh EditorProjectStore ---
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'panda-c02-u19-'));
    tempRoots.push(tempDir);
    const projectService = new ProjectService();
    const projectRoot = path.join(tempDir, 'u19-u20-joint.pandastage');
    const createdDoc = await projectService.create(projectRoot, { name: project.name });
    const persistedProject = ProjectSchema.parse({ ...project, id: createdDoc.project.id });
    await projectService.save(projectRoot, persistedProject);
    const reopenedDoc = await projectService.open(projectRoot);
    const reopened = reopenedDoc.project;
    expect(reopened.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);

    const editor = new EditorProjectStore();
    editor.open(projectRoot, reopened);

    // Verify all C02 relationships stay LIVE after disk save & reopen!
    // 1. Cut C defaults & rules intact
    expect(reopened.projectDefaults?.shotDurationMs).toBe(5000);
    expect(reopened.projectRules).toHaveLength(1);

    // 2. Cut D SharedScene automatically records local override from an ORDINARY LayerService edit
    //    via EditorProjectStore.commitProject (no manual recordLocalOverrideOnLinkedShot call!)
    const layerService = new LayerService();
    editor.updateProject(
      layerService.updatePosition(editor.getSnapshot()!.project, shot2Id, shot2PropId, { x: 444, y: 333 }),
      '拖动局部道具',
    );
    let live = editor.getSnapshot()!.project;
    expect(live.shots[1]!.sharedSceneLink?.memberOverrides[propMember.memberId]).toContain('transform');
    live = updateSharedSceneMember(live, sceneId, propMember.memberId, { x: 888, opacity: 0.7 }).project;
    expect(live.shots[0]!.layers.find((l) => l.id === propLayer.id)!.x).toBe(888);
    expect(live.shots[1]!.layers.find((l) => l.id === shot2PropId)!.x).toBe(444);
    expect(live.shots[1]!.layers.find((l) => l.id === shot2PropId)!.opacity).toBeCloseTo(0.7, 5);

    // 3. Cut E anchored event stayed at 1800ms (1300 + 500) and BGM stayed at 0..5000;
    // Q55 core dialogue protection rejects shortening to 1500ms (< 1700ms dialogue end),
    // while shortening to 1750ms non-destructively retains EV_ANCHORED (1800..2200ms) & restores on re-extend!
    expect(live.shots[0]!.timelineEvents.find((e) => e.id === EV_ANCHORED)!.startMs).toBe(1800);
    expect(live.shots[0]!.audioClips.find((c) => c.id === CLIP_BGM)!.startMs).toBe(0);
    expect(() => resizeShotDurationNonDestructive(live, shot1.id, 1500)).toThrow();
    const trimmed = resizeShotDurationNonDestructive(live, shot1.id, 1750).project;
    expect(trimmed.shots[0]!.retainedBeyondDuration?.timelineEvents.some((e) => e.id === EV_ANCHORED)).toBe(true);
    const restored = resizeShotDurationNonDestructive(trimmed, shot1.id, 5500).project;
    expect(restored.shots[0]!.timelineEvents.some((e) => e.id === EV_ANCHORED)).toBe(true);

    // 4. Cut F & G formal evaluation + Formal Export frame parity (U20 single source of truth!)
    const evalShot1T500 = evaluateShotAtTime(restored.shots[0]!, 500, restored);
    const evalShot1T1500 = evaluateShotAtTime(restored.shots[0]!, 1500, restored);
    const subtitleCues = buildDialogueSubtitleCues(restored.shots[0]!.dialogues);
    const exportFrame500 = evaluateFormalExportFrame(restored, restored.shots[0]!, 500, subtitleCues);
    const exportFrame1500 = evaluateFormalExportFrame(restored, restored.shots[0]!, 1500, subtitleCues);

    const charAt500 = evalShot1T500.layers.find((l) => l.id === fixture.layerId)!;
    const charAt1500 = evalShot1T1500.layers.find((l) => l.id === fixture.layerId)!;
    const exportCharAt500 = exportFrame500.evaluatedShot.layers.find((l) => l.id === fixture.layerId)!;
    const exportCharAt1500 = exportFrame1500.evaluatedShot.layers.find((l) => l.id === fixture.layerId)!;

    // Controller at t=500ms -> -40 deg bone rotation; at t=1500ms -> -80 deg bone rotation (Stage === Export)!
    expect(
      charAt500.animationValues?.find(
        (v) => v.target.kind === 'character-bone' && v.target.boneId === BONE_ARM,
      )?.value,
    ).toBeCloseTo(-40, 2);
    expect(
      exportCharAt500.animationValues?.find(
        (v) => v.target.kind === 'character-bone' && v.target.boneId === BONE_ARM,
      )?.value,
    ).toBeCloseTo(-40, 2);
    expect(
      charAt1500.animationValues?.find(
        (v) => v.target.kind === 'character-bone' && v.target.boneId === BONE_ARM,
      )?.value,
    ).toBeCloseTo(-80, 2);
    expect(
      exportCharAt1500.animationValues?.find(
        (v) => v.target.kind === 'character-bone' && v.target.boneId === BONE_ARM,
      )?.value,
    ).toBeCloseTo(-80, 2);
    expect(exportFrame500.subtitle?.text).toBe('大家早安！');

    // Skin at t=500ms -> base part asset; at t=1500ms -> ASSET_WINTER via resolveLayerVisualParts (Stage === Export)!
    expect(charAt500.activeSkinId).toBeNull();
    expect(exportCharAt500.activeSkinId).toBeNull();
    expect(charAt1500.activeSkinId).toBe(SKIN_WINTER);
    expect(exportCharAt1500.activeSkinId).toBe(SKIN_WINTER);
    const visualAt500 = resolveLayerVisualParts(restored, restored.shots[0]!, exportCharAt500, 500);
    const visualAt1500 = resolveLayerVisualParts(restored, restored.shots[0]!, exportCharAt1500, 1500);
    expect(visualAt500.parts.find((p) => p.partId.includes(part0.partId))?.assetId).toBe(part0.assetId);
    expect(visualAt1500.parts.find((p) => p.partId.includes(part0.partId))?.assetId).toBe(ASSET_WINTER);

    // Baking after reopen works cleanly and produces valid History commit!
    const baked = bakeControllerRangeToKeyframes(
      restored,
      shot1.id,
      fixture.layerId,
      ctrlCreated.controller.id,
      0,
      1000,
    );
    editor.updateProject(baked.project, '展开控制器动画');
    expect(editor.history.getSnapshot().undoCount).toBe(2);

    // Reference scanner protects shared scene & skin assets after reload
    expect(scanAssetReferences(baked.project, ASSET_WINTER).length).toBeGreaterThan(0);
    expect(editor.undo()).toBe(true);
    expect(editor.undo()).toBe(true);
  });
});
