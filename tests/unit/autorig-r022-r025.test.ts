import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyAutoRigPlan,
  characterActionMaskBoneIds,
  characterActionMaskPartIds,
  createCharacterPartAnimationClip,
  extractForegroundMask,
  isAutoRigImageResultCommitted,
  mergeAutoRigImageResultIntoProject,
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  splitCharacterImageIntoParts,
  type AdaptivePartsCharacter,
  type CharacterBone,
  type ImageAsset,
  type Project,
} from '../../src/domain';
import { recognizeImageSkeleton, type RgbaImageLike } from '../../src/domain/autorig-image-analysis';
import { AutoRigJobService } from '../../src/main/services/autorig/AutoRigJobService';
import { encodeRgbaToPngBuffer } from '../../src/main/services/autorig/RgbaImageCodec';

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

function createSyntheticHumanoidRgba(w = 220, h = 320): RgbaImageLike {
  const data = new Uint8ClampedArray(w * h * 4);
  const fillRect = (x0: number, y0: number, rw: number, rh: number, r: number, g: number, b: number) => {
    for (let y = Math.max(0, Math.floor(y0)); y < Math.min(h, Math.ceil(y0 + rh)); y += 1) {
      for (let x = Math.max(0, Math.floor(x0)); x < Math.min(w, Math.ceil(x0 + rw)); x += 1) {
        const i = (y * w + x) * 4;
        data[i] = r;
        data[i + 1] = g;
        data[i + 2] = b;
        data[i + 3] = 255;
      }
    }
  };
  const cx = w / 2;
  fillRect(cx - 24, 18, 48, 48, 240, 200, 175);
  fillRect(cx - 10, 66, 20, 14, 232, 192, 168);
  fillRect(cx - 30, 80, 60, 90, 60, 120, 210);
  fillRect(cx - 82, 86, 52, 18, 210, 85, 85);
  fillRect(cx + 30, 86, 52, 18, 210, 85, 85);
  fillRect(cx - 24, 170, 18, 120, 48, 60, 90);
  fillRect(cx + 6, 170, 18, 120, 48, 60, 90);
  return { width: w, height: h, data };
}

const IDS = {
  style: '20000000-0000-4000-8000-000000000001',
  shot1: '20000000-0000-4000-8000-000000000002',
  shot2: '20000000-0000-4000-8000-000000000009',
  layer1: '20000000-0000-4000-8000-000000000003',
  layer2: '20000000-0000-4000-8000-000000000004',
  asset: '20000000-0000-4000-8000-000000000010',
  char: '20000000-0000-4000-8000-000000000020',
  voice: '20000000-0000-4000-8000-000000000030',
  partBody: '20000000-0000-4000-8000-000000000040',
  boneHips: '20000000-0000-4000-8000-00000000b001',
  boneTorso: '20000000-0000-4000-8000-00000000b002',
  boneArmL: '20000000-0000-4000-8000-00000000b003',
  boneRemoved: '20000000-0000-4000-8000-00000000b004',
  actionKept: '20000000-0000-4000-8000-00000000a001',
  actionMixed: '20000000-0000-4000-8000-00000000a002',
  actionDeletedOnly: '20000000-0000-4000-8000-00000000a003',
  actionConcurrent: '20000000-0000-4000-8000-00000000a004',
  lockKept: '20000000-0000-4000-8000-00000000c001',
  lockRemoved: '20000000-0000-4000-8000-00000000c002',
  evKept: '20000000-0000-4000-8000-00000000e001',
  evBoneOnlyRemovedMask: '20000000-0000-4000-8000-00000000e002',
  evMixedMask: '20000000-0000-4000-8000-00000000e003',
  evDeletedAction: '20000000-0000-4000-8000-00000000e004',
} as const;

function makeRiggedAnimatedProject(assetOverride?: Partial<ImageAsset>): Project {
  const now = '2026-12-15T00:00:00.000Z';
  const asset: ImageAsset = {
    id: IDS.asset,
    kind: 'image',
    name: 'hero.png',
    relativePath: 'hero.png',
    mimeType: 'image/png',
    width: 220,
    height: 320,
    usage: 'character',
    keywords: [],
    sha256: 'c'.repeat(64),
    ...assetOverride,
  };
  const bones: CharacterBone[] = [
    { id: IDS.boneHips, name: '骨盆', semanticSlot: 'hips', parentBoneId: null, restLocal: { x: 0, y: 10, rotationDeg: -90 }, length: 40, inheritRotation: true },
    { id: IDS.boneTorso, name: '躯干', semanticSlot: 'torso', parentBoneId: IDS.boneHips, restLocal: { x: 40, y: 0, rotationDeg: 0 }, length: 45, inheritRotation: true },
    { id: IDS.boneArmL, name: '左大臂', semanticSlot: 'upperArm.L', parentBoneId: IDS.boneTorso, restLocal: { x: 40, y: -18, rotationDeg: 90 }, length: 35, inheritRotation: true },
    { id: IDS.boneRemoved, name: '待删尾骨', semanticSlot: 'tail', parentBoneId: IDS.boneHips, restLocal: { x: -12, y: 8, rotationDeg: 180 }, length: 28, inheritRotation: true },
  ];
  const base = ProjectSchema.parse({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: randomUUID(),
    name: 'R022 R023 Project',
    width: 1920,
    height: 1080,
    fps: 24,
    assets: [asset],
    animations: [],
    characters: [
      {
        id: IDS.char,
        name: 'Original Hero',
        mode: 'adaptive-parts',
        defaultVoiceProfileId: IDS.voice,
        defaultScale: 1,
        defaultFlipX: false,
        sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
        parts: [
          {
            partId: IDS.partBody,
            displayName: 'Body',
            assetId: IDS.asset,
            imageMapping: { sourceWidth: 220, sourceHeight: 320, crop: { x: 0, y: 0, width: 220, height: 320 }, exportScale: 1 },
            source: { kind: 'manual', sourceId: 'manual:body' },
            restTransform: { a: 1, b: 0, c: 0, d: 1, tx: -110, ty: -160 },
            visible: true,
            drawOrder: 0,
          },
        ],
        bones,
        bindPose: {
          [IDS.boneHips]: { x: 0, y: 10, rotationDeg: -90 },
          [IDS.boneTorso]: { x: 40, y: 0, rotationDeg: 0 },
          [IDS.boneArmL]: { x: 40, y: -18, rotationDeg: 90 },
          [IDS.boneRemoved]: { x: -12, y: 8, rotationDeg: 180 },
        },
        actions: [
          {
            id: IDS.actionKept,
            name: 'Valid Wave',
            kind: 'layered',
            tracks: [],
            boneTracks: [
              {
                boneId: IDS.boneTorso,
                property: 'transform.rotationDeg',
                keys: [
                  { timeMs: 0, value: 0, interpolationToNext: 'linear' },
                  { timeMs: 500, value: 12, interpolationToNext: 'linear' },
                ],
              },
            ],
          },
          {
            id: IDS.actionMixed,
            name: 'Mixed Part + Bone',
            kind: 'layered',
            tracks: [
              {
                partId: IDS.partBody,
                property: 'transform.offsetY',
                keys: [
                  { timeMs: 0, value: 0, interpolationToNext: 'linear' },
                  { timeMs: 500, value: -6, interpolationToNext: 'linear' },
                ],
              },
            ],
            boneTracks: [
              {
                boneId: IDS.boneTorso,
                property: 'transform.rotationDeg',
                keys: [
                  { timeMs: 0, value: 0, interpolationToNext: 'linear' },
                  { timeMs: 500, value: 8, interpolationToNext: 'linear' },
                ],
              },
              {
                boneId: IDS.boneRemoved,
                property: 'transform.rotationDeg',
                keys: [
                  { timeMs: 0, value: 0, interpolationToNext: 'linear' },
                  { timeMs: 500, value: 25, interpolationToNext: 'linear' },
                ],
              },
            ],
          },
          {
            id: IDS.actionDeletedOnly,
            name: 'Removed Tail Only',
            kind: 'layered',
            tracks: [],
            boneTracks: [
              {
                boneId: IDS.boneRemoved,
                property: 'transform.rotationDeg',
                keys: [
                  { timeMs: 0, value: 0, interpolationToNext: 'linear' },
                  { timeMs: 500, value: 30, interpolationToNext: 'linear' },
                ],
              },
            ],
          },
        ],
      },
    ],
    voiceProfiles: [{ id: IDS.voice, name: 'Voice', characterId: IDS.char, locale: 'zh-CN', rate: 1, pitch: 0 }],
    subtitleStyles: [
      {
        id: IDS.style,
        name: 'Default',
        fontFamily: 'Microsoft YaHei',
        fontSize: 44,
        textColor: '#ffffff',
        backgroundColor: '#00000000',
        position: 'bottom',
        align: 'center',
        maxWidth: 1600,
      },
    ],
    shots: [
      {
        id: IDS.shot1,
        name: 'Shot 1',
        durationMs: 3000,
        defaultSubtitleStyleId: IDS.style,
        backgroundLayerId: null,
        layers: [
          {
            id: IDS.layer1,
            name: 'Hero Layer',
            source: { kind: 'character', characterId: IDS.char },
            anchor: 'center',
            x: 960,
            y: 540,
            scaleX: 1,
            scaleY: 1,
            flipX: false,
            rotationDeg: 0,
            opacity: 1,
            visible: true,
            zIndex: 0,
            locked: false,
            endEffectorLocks: [
              { id: IDS.lockKept, boneId: IDS.boneArmL, space: 'character', target: { x: 40, y: -10 } },
              { id: IDS.lockRemoved, boneId: IDS.boneRemoved, space: 'character', target: { x: -30, y: 15 } },
            ],
            characterBoneBasePose: {
              [IDS.boneTorso]: { offsetX: 0, offsetY: 0, rotationDeg: 5, scaleX: 1, scaleY: 1 },
              [IDS.boneRemoved]: { offsetX: 0, offsetY: 0, rotationDeg: -15, scaleX: 1, scaleY: 1 },
            },
          },
        ],
        audioClips: [],
        dialogues: [],
        timelineEvents: [
          {
            id: IDS.evKept,
            type: 'character-action',
            layerId: IDS.layer1,
            actionId: IDS.actionKept,
            startMs: 0,
            endMs: 1000,
            mask: { boneIds: [IDS.boneTorso, IDS.boneRemoved] },
          },
          {
            id: IDS.evBoneOnlyRemovedMask,
            type: 'character-action',
            layerId: IDS.layer1,
            actionId: IDS.actionMixed,
            startMs: 1000,
            endMs: 2000,
            mask: { boneIds: [IDS.boneRemoved] },
          },
          {
            id: IDS.evMixedMask,
            type: 'character-action',
            layerId: IDS.layer1,
            actionId: IDS.actionMixed,
            startMs: 2000,
            endMs: 2800,
            mask: { partIds: [IDS.partBody], boneIds: [IDS.boneRemoved] },
          },
          {
            id: IDS.evDeletedAction,
            type: 'character-action',
            layerId: IDS.layer1,
            actionId: IDS.actionDeletedOnly,
            startMs: 0,
            endMs: 500,
          },
        ],
      },
      {
        id: IDS.shot2,
        name: 'Untouched Shot 2',
        durationMs: 2000,
        defaultSubtitleStyleId: IDS.style,
        backgroundLayerId: null,
        layers: [
          {
            id: IDS.layer2,
            name: 'Static Prop Layer',
            source: { kind: 'asset', assetId: IDS.asset },
            anchor: 'center',
            x: 320,
            y: 320,
            scaleX: 1,
            scaleY: 1,
            flipX: false,
            rotationDeg: 0,
            opacity: 1,
            visible: true,
            zIndex: 0,
            locked: false,
          },
        ],
        audioClips: [],
        dialogues: [],
        timelineEvents: [],
      },
    ],
    createdAt: now,
    updatedAt: now,
  });

  // Attach real shotMotion with valid Part track, valid kept Bone track, AND invalid removed Bone track
  const clip = createCharacterPartAnimationClip(base, IDS.shot1, IDS.layer1);
  return ProjectSchema.parse({
    ...base,
    shots: base.shots.map((s) =>
      s.id !== IDS.shot1
        ? s
        : {
            ...s,
            layers: s.layers.map((l) =>
              l.id !== IDS.layer1
                ? l
                : {
                    ...l,
                    shotMotion: {
                      ...clip,
                      tracks: [
                        {
                          target: { kind: 'character-part' as const, layerId: IDS.layer1, partId: IDS.partBody },
                          property: 'transform.offsetX' as const,
                          keys: [
                            { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                            { timeMs: 500, value: 14, interpolationToNext: 'linear' as const },
                          ],
                        },
                        {
                          target: { kind: 'character-bone' as const, layerId: IDS.layer1, boneId: IDS.boneTorso },
                          property: 'transform.rotationDeg' as const,
                          keys: [
                            { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                            { timeMs: 500, value: 10, interpolationToNext: 'linear' as const },
                          ],
                        },
                        {
                          target: { kind: 'character-bone' as const, layerId: IDS.layer1, boneId: IDS.boneRemoved },
                          property: 'transform.rotationDeg' as const,
                          keys: [
                            { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                            { timeMs: 500, value: 45, interpolationToNext: 'linear' as const },
                          ],
                        },
                      ],
                    },
                  },
            ),
          },
    ),
  });
}

describe('Project AutoRig #1724 R022–R025 Focused Remediation Suite', () => {
  it('R022: inherits full shot cleanup (locks, basePose, bone tracks, safe empty-bone masks) in GUI/CLI merge and enforces real commit-backed idempotency on coordinate-only edits', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'panda-r022-'));
    tempDirs.push(tmp);
    await writeFile(path.join(tmp, 'hero.png'), encodeRgbaToPngBuffer(createSyntheticHumanoidRgba()));

    const startProject = makeRiggedAnimatedProject();
    // Apply rebind removing `boneRemoved` (keeping hips, torso, upperArm.L)
    const rebindApplied = applyAutoRigPlan(
      startProject,
      IDS.char,
      [
        {
          key: 'hips',
          name: '骨盆',
          semanticSlot: 'hips',
          parentKey: null,
          existingBoneId: IDS.boneHips,
          restLocal: { x: 0, y: 10, rotationDeg: -90 },
          worldHead: { x: 0, y: 10 },
          worldTail: { x: 0, y: -30 },
          length: 40,
          status: 'detected',
          confidence: 1,
          preserved: true,
        },
        {
          key: 'torso',
          name: '躯干',
          semanticSlot: 'torso',
          parentKey: 'hips',
          existingBoneId: IDS.boneTorso,
          restLocal: { x: 40, y: 0, rotationDeg: 0 },
          worldHead: { x: 0, y: -30 },
          worldTail: { x: 0, y: -75 },
          length: 45,
          status: 'detected',
          confidence: 1,
          preserved: true,
        },
        {
          key: 'upperArm.L',
          name: '左大臂',
          semanticSlot: 'upperArm.L',
          parentKey: 'torso',
          existingBoneId: IDS.boneArmL,
          restLocal: { x: 40, y: -18, rotationDeg: 90 },
          worldHead: { x: -18, y: -70 },
          worldTail: { x: -53, y: -70 },
          length: 35,
          status: 'detected',
          confidence: 1,
          preserved: true,
        },
      ],
      { preserveExistingBindPose: false },
    );

    // Run through the EXACT shared GUI/CLI commit merger!
    const merged = mergeAutoRigImageResultIntoProject({
      startProject,
      latestProject: startProject,
      sourceAssetId: IDS.asset,
      applied: {
        project: rebindApplied.project,
        characterId: IDS.char,
        primaryPartId: IDS.partBody,
        boneIds: rebindApplied.boneIds,
        mode: 'rebind',
      },
    });
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;

    // 1. ProjectSchema validation already succeeded (zero dangling locks/basePose/tracks/masks!)
    const shot1 = merged.project.shots.find((s) => s.id === IDS.shot1)!;
    const layer1 = shot1.layers.find((l) => l.id === IDS.layer1)!;
    // Locks: kept lock survives, removed bone lock pruned
    expect(layer1.endEffectorLocks?.map((l) => l.boneId)).toEqual([IDS.boneArmL]);
    // Base pose: kept torso survives, removed bone pruned
    expect(Object.keys(layer1.characterBoneBasePose ?? {})).toEqual([IDS.boneTorso]);
    // ShotMotion: valid Part track & valid torso Bone track survive, removed Bone track pruned!
    expect(layer1.shotMotion?.tracks.length).toBe(2);
    expect(layer1.shotMotion?.tracks.some((t) => t.target.kind === 'character-part' && t.target.partId === IDS.partBody)).toBe(true);
    expect(layer1.shotMotion?.tracks.some((t) => t.target.kind === 'character-bone' && t.target.boneId === IDS.boneTorso)).toBe(true);
    expect(layer1.shotMotion?.tracks.some((t) => t.target.kind === 'character-bone' && t.target.boneId === IDS.boneRemoved)).toBe(false);

    // TimelineEvents + Mask scope safety:
    const evKept = shot1.timelineEvents.find((e) => e.id === IDS.evKept);
    expect(evKept?.type === 'character-action' && evKept.mask?.boneIds).toEqual([IDS.boneTorso]);
    // Bone-only masked event whose ONLY target bone was deleted MUST be removed (NOT unmasked to full body!)
    expect(shot1.timelineEvents.find((e) => e.id === IDS.evBoneOnlyRemovedMask)).toBeUndefined();
    // Mixed partIds+boneIds event MUST preserve partIds AND keep boneIds: [] (never expanding bone scope!)
    const evMixed = shot1.timelineEvents.find((e) => e.id === IDS.evMixedMask);
    expect(evMixed?.type === 'character-action').toBe(true);
    if (evMixed?.type === 'character-action') {
      expect(evMixed.mask?.partIds).toEqual([IDS.partBody]);
      expect(evMixed.mask?.boneIds).toEqual([]);
      const mergedChar = merged.project.characters.find((c) => c.id === IDS.char) as AdaptivePartsCharacter;
      // Verify NLA mixer respects empty boneIds: [] as 0 bones (NOT null/all-bones!)
      expect(characterActionMaskBoneIds(evMixed.mask, mergedChar)?.size).toBe(0);
      expect([...(characterActionMaskPartIds(evMixed.mask, mergedChar) ?? [])]).toEqual([IDS.partBody]);
      // Even a bare `{ boneIds: [] }` mask must NEVER expand to all parts!
      expect(characterActionMaskPartIds({ boneIds: [] }, mergedChar)?.size).toBe(0);
    }
    // Action whose only bone track was removed is pruned along with its event
    expect(shot1.timelineEvents.find((e) => e.id === IDS.evDeletedAction)).toBeUndefined();
    // Untouched shot 2 stays identical
    expect(merged.project.shots.find((s) => s.id === IDS.shot2)).toEqual(
      startProject.shots.find((s) => s.id === IDS.shot2),
    );

    // 2. Coordinate-only edit idempotency failure path:
    //    Same character/part/bone IDs, ONLY bone coordinates moved!
    const jobService = new AutoRigJobService({ disableWorkerThreads: true });
    const draft = await jobService.prepareImageRig({
      project: merged.project,
      projectRoot: tmp,
      sourceAssetId: IDS.asset,
      characterId: IDS.char,
      expectedRevision: 0,
    });
    // First apply on merged.project to establish baseline matching draft bones
    const baseApply = await jobService.applyImageRigDraft({
      draftId: draft.draftId,
      project: merged.project,
      attachBitmapSkin: false,
      mode: 'supplement',
      operationId: 'op-r022-init',
    });
    const baselineProj = baseApply.project;
    // Now edit ONLY an existing bone's coordinates in the draft (NO new bone IDs!)
    const targetBone = draft.plannedBones.find((b) => b.semanticSlot === 'upperArm.L') ?? draft.plannedBones[1]!;
    await jobService.editDraft(draft.draftId, {
      jointEdits: [
        {
          key: targetBone.key,
          worldHead: { x: targetBone.worldHead.x + 18, y: targetBone.worldHead.y - 12 },
          worldTail: { x: targetBone.worldTail.x + 18, y: targetBone.worldTail.y - 12 },
        },
      ],
    });

    const coordOpId = 'op-r022-coord-only';
    const attempt1 = await jobService.applyImageRigDraft({
      draftId: draft.draftId,
      project: baselineProj,
      attachBitmapSkin: false,
      mode: 'supplement',
      operationId: coordOpId,
    });
    expect(attempt1.alreadyCommitted).toBe(false);
    // All bone IDs are identical to baselineProj, ONLY coordinates changed!
    expect(isAutoRigImageResultCommitted(baselineProj, attempt1)).toBe(false);

    // Simulate Renderer rejecting attempt1 (still holding baselineProj with old coordinates) ->
    // retrying with SAME operationId MUST NOT falsely return `alreadyCommitted: true`!
    const retryAfterReject = await jobService.applyImageRigDraft({
      draftId: draft.draftId,
      project: baselineProj,
      attachBitmapSkin: false,
      mode: 'supplement',
      operationId: coordOpId,
    });
    expect(retryAfterReject.alreadyCommitted).toBe(false);

    // Once committed (even after user renames the character!), second confirm with SAME operationId
    // MUST return `alreadyCommitted: true`!
    const committedAndRenamed = ProjectSchema.parse({
      ...retryAfterReject.project,
      characters: retryAfterReject.project.characters.map((c) =>
        c.id === IDS.char ? { ...c, name: 'Renamed After Commit' } : c,
      ),
    });
    const duplicateConfirm = await jobService.applyImageRigDraft({
      draftId: draft.draftId,
      project: committedAndRenamed,
      attachBitmapSkin: false,
      mode: 'supplement',
      operationId: coordOpId,
    });
    expect(duplicateConfirm.alreadyCommitted).toBe(true);
    expect(duplicateConfirm.boneIds).toEqual(retryAfterReject.boneIds);
  }, 30_000);

  it('R023: preserves concurrent rename & action-library edits on the SAME character and unrelated shot edits while rejecting actual rig/asset conflicts', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'panda-r023-'));
    tempDirs.push(tmp);
    await writeFile(path.join(tmp, 'hero.png'), encodeRgbaToPngBuffer(createSyntheticHumanoidRgba()));

    const startProject = makeRiggedAnimatedProject();
    const jobService = new AutoRigJobService({ disableWorkerThreads: true });
    const draft = await jobService.prepareImageRig({
      project: startProject,
      projectRoot: tmp,
      sourceAssetId: IDS.asset,
      characterId: IDS.char,
      expectedRevision: 0,
    });
    const applied = await jobService.applyImageRigDraft({
      draftId: draft.draftId,
      project: startProject,
      attachBitmapSkin: true,
      mode: 'supplement',
      operationId: 'op-r023-merge',
    });

    // 1. Concurrent non-conflicting edits during await:
    //    - Rename SAME character ('Original Hero' -> 'Author Renamed Hero')
    //    - Add a brand-new action to SAME character's action library
    //    - Move an unrelated layer in Shot 2
    const liveWithNonConflictingEdits = ProjectSchema.parse({
      ...startProject,
      characters: startProject.characters.map((c) =>
        c.id !== IDS.char || c.mode !== 'adaptive-parts'
          ? c
          : {
              ...c,
              name: 'Author Renamed Hero',
              actions: [
                ...(c.actions ?? []),
                {
                  id: IDS.actionConcurrent,
                  name: 'Concurrent New Action',
                  kind: 'layered' as const,
                  tracks: [],
                  boneTracks: [
                    {
                      boneId: IDS.boneTorso,
                      property: 'transform.rotationDeg' as const,
                      keys: [
                        { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                        { timeMs: 500, value: -14, interpolationToNext: 'linear' as const },
                      ],
                    },
                  ],
                },
              ],
            },
      ),
      shots: startProject.shots.map((s) =>
        s.id !== IDS.shot2
          ? s
          : {
              ...s,
              layers: s.layers.map((l) => (l.id === IDS.layer2 ? { ...l, x: 777 } : l)),
            },
      ),
    });

    const merged = mergeAutoRigImageResultIntoProject({
      startProject,
      latestProject: liveWithNonConflictingEdits,
      applied,
      sourceAssetId: applied.sourceAssetId,
    });
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;

    const mergedChar = merged.project.characters.find((c) => c.id === IDS.char) as AdaptivePartsCharacter;
    // Concurrent character rename, concurrent action library entry, AND Shot 2 edit ALL survive!
    expect(mergedChar.name).toBe('Author Renamed Hero');
    expect(mergedChar.actions?.some((a) => a.id === IDS.actionConcurrent && a.name === 'Concurrent New Action')).toBe(true);
    expect(merged.project.shots.find((s) => s.id === IDS.shot2)?.layers[0]?.x).toBe(777);
    // And Main's single-allocated bones + bitmapSkin WERE applied!
    expect((mergedChar.bones ?? []).map((b) => b.id)).toEqual(applied.boneIds);
    expect(mergedChar.bitmapSkins?.some((s) => s.id === applied.skinId)).toBe(true);

    // 2. Actual rig conflict during await (another edit mutated a bone on the target character): MUST REJECT!
    const liveWithBoneConflict = ProjectSchema.parse({
      ...startProject,
      characters: startProject.characters.map((c) =>
        c.id !== IDS.char || c.mode !== 'adaptive-parts'
          ? c
          : {
              ...c,
              bones: (c.bones ?? []).map((b) =>
                b.id === IDS.boneTorso ? { ...b, restLocal: { ...b.restLocal, x: b.restLocal.x + 12 } } : b,
              ),
            },
      ),
    });
    const rigConflict = mergeAutoRigImageResultIntoProject({
      startProject,
      latestProject: liveWithBoneConflict,
      applied,
      sourceAssetId: applied.sourceAssetId,
    });
    expect(rigConflict.ok).toBe(false);
    if (!rigConflict.ok) expect(rigConflict.code).toBe('RIG_CONFLICT');

    // 3. Actual same-ID source image content replacement during await: MUST REJECT!
    const liveWithAssetReplace = ProjectSchema.parse({
      ...startProject,
      assets: startProject.assets.map((a) =>
        a.id === IDS.asset && a.kind === 'image' ? { ...a, sha256: 'd'.repeat(64) } : a,
      ),
    });
    const assetConflict = mergeAutoRigImageResultIntoProject({
      startProject,
      latestProject: liveWithAssetReplace,
      applied,
      sourceAssetId: applied.sourceAssetId,
    });
    expect(assetConflict.ok).toBe(false);
    if (!assetConflict.ok) expect(assetConflict.code).toBe('ASSET_CONFLICT');
  }, 30_000);

  it('R024: maskExcludes truly excludes pixels from the target part without dumping them onto torso/hips, and preserves source mask for restore', () => {
    const rgba = createSyntheticHumanoidRgba(220, 320);
    const { mask } = extractForegroundMask(rgba);
    const rec = recognizeImageSkeleton(rgba);

    const baseline = splitCharacterImageIntoParts(rgba, mask, rec.bones, { enableInpainting: true });
    const armSlot = 'upperArm.L' as const;
    const armBefore = baseline.parts.find((p) => p.slot === armSlot)!;
    const torsoBefore = baseline.parts.find((p) => p.slot === 'torso')!;
    const hipsBefore = baseline.parts.find((p) => p.slot === 'hips')!;
    expect(armBefore).toBeDefined();

    // Exclude the left half of `upperArm.L`'s crop strictly via `maskExcludes`
    const excludeRect = {
      x: armBefore.crop.x,
      y: armBefore.crop.y,
      width: Math.max(8, Math.floor(armBefore.crop.width * 0.5)),
      height: armBefore.crop.height,
    };
    const afterExclude = splitCharacterImageIntoParts(rgba, mask, rec.bones, {
      enableInpainting: true,
      maskExcludes: { [armSlot]: [excludeRect] },
    });

    const armAfter = afterExclude.parts.find((p) => p.slot === armSlot)!;
    const torsoAfter = afterExclude.parts.find((p) => p.slot === 'torso')!;
    const hipsAfter = afterExclude.parts.find((p) => p.slot === 'hips')!;

    // Target part genuinely shrank (excluded pixels removed from `upperArm.L`!)
    expect(armAfter.visiblePixelCount).toBeLessThan(armBefore.visiblePixelCount);
    // CRITICAL R024 assertion: excluded pixels were NOT dumped onto `torso` or `hips`!
    expect(torsoAfter.visiblePixelCount).toBe(torsoBefore.visiblePixelCount);
    expect(hipsAfter.visiblePixelCount).toBe(hipsBefore.visiblePixelCount);

    // Explicit target transfer (`maskOverrides[torso]`) DOES transfer into the chosen target when explicitly requested!
    const afterTransfer = splitCharacterImageIntoParts(rgba, mask, rec.bones, {
      enableInpainting: true,
      maskOverrides: { torso: [excludeRect] },
    });
    const torsoTransferred = afterTransfer.parts.find((p) => p.slot === 'torso')!;
    expect(torsoTransferred.visiblePixelCount).toBeGreaterThan(torsoBefore.visiblePixelCount);
  });
});
