import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyAutoRigPlan,
  applyUniversalMotionRetarget,
  CharacterBitmapSkinService,
  createCharacterPartAnimationClip,
  evaluateShotAtTime,
  extractForegroundMask,
  generateBitmapSkinMesh,
  mergePlannedBonesWithExistingSkeleton,
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  type AdaptivePartsCharacter,
  type CharacterBone,
  type ImageAsset,
  type Project,
} from '../../src/domain';
import { recognizeImageSkeleton, type RgbaImageLike } from '../../src/domain/autorig-image-analysis';
import { AutoRigJobService } from '../../src/main/services/autorig/AutoRigJobService';
import { encodeRgbaToPngBuffer } from '../../src/main/services/autorig/RgbaImageCodec';
import {
  characterRigFingerprint,
  imageAssetFingerprint,
} from '../../src/renderer/features/properties/CharacterAutoRigControl';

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
        data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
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
  style: '10000000-0000-4000-8000-000000000001',
  shot: '10000000-0000-4000-8000-000000000002',
  layer: '10000000-0000-4000-8000-000000000003',
  asset: '10000000-0000-4000-8000-000000000010',
  char: '10000000-0000-4000-8000-000000000020',
  voice: '10000000-0000-4000-8000-000000000030',
  partBody: '10000000-0000-4000-8000-000000000040',
  boneHips: '10000000-0000-4000-8000-00000000b001',
  boneTorso: '10000000-0000-4000-8000-00000000b002',
  boneHead: '10000000-0000-4000-8000-00000000b003',
  boneArmL1: '10000000-0000-4000-8000-00000000b004',
  boneArmL2: '10000000-0000-4000-8000-00000000b005',
  boneArmR: '10000000-0000-4000-8000-00000000b006',
} as const;

function makeBaseProject(opts: {
  asset?: ImageAsset;
  character: Project['characters'][number];
}): Project {
  const now = '2026-12-15T00:00:00.000Z';
  const asset: ImageAsset = opts.asset ?? {
    id: IDS.asset,
    kind: 'image',
    name: 'hero.png',
    relativePath: 'assets/hero.png',
    mimeType: 'image/png',
    width: 220,
    height: 320,
    usage: 'character',
    keywords: [],
    sha256: 'a'.repeat(64),
  };
  return ProjectSchema.parse({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: randomUUID(),
    name: 'R015-R021 Test',
    width: 1920,
    height: 1080,
    fps: 24,
    assets: [asset],
    animations: [],
    characters: [opts.character],
    voiceProfiles: [
      { id: IDS.voice, name: 'Voice', characterId: opts.character.id, locale: 'zh-CN', rate: 1, pitch: 0 },
    ],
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
        id: IDS.shot,
        name: 'Shot 1',
        durationMs: 3000,
        defaultSubtitleStyleId: IDS.style,
        backgroundLayerId: null,
        layers: [
          {
            id: IDS.layer,
            name: 'Hero Layer',
            source: {
              kind: 'character',
              characterId: opts.character.id,
              ...(opts.character.mode === 'single-image'
                ? { expressionId: opts.character.defaultExpressionId }
                : {}),
            },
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
}

describe('Project AutoRig #1718 R015–R018 Focused Remediation Suite', () => {
  it('R015: allocates formal IDs ONCE matching skin/character/receipt, and retries cleanly after an uncommitted rejection', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'panda-r015-'));
    tempDirs.push(tmp);
    const pngDir = path.join(tmp, 'assets');
    await mkdtemp(path.join(os.tmpdir(), 'panda-r015-sub-')).then((d) => tempDirs.push(d));
    const pngPath = path.join(tmp, 'hero.png');
    await writeFile(pngPath, encodeRgbaToPngBuffer(createSyntheticHumanoidRgba()));
    void pngDir;

    const project = makeBaseProject({
      asset: {
        id: IDS.asset,
        kind: 'image',
        name: 'hero.png',
        relativePath: 'hero.png',
        mimeType: 'image/png',
        width: 220,
        height: 320,
        usage: 'character',
        keywords: [],
        sha256: 'b'.repeat(64),
      },
      character: {
        id: IDS.char,
        name: 'Single Hero',
        mode: 'single-image',
        baseAssetId: IDS.asset,
        defaultVoiceProfileId: IDS.voice,
        defaultScale: 1,
        defaultFlipX: false,
        defaultExpressionId: '10000000-0000-4000-8000-00000000e001',
        expressions: [
          {
            id: '10000000-0000-4000-8000-00000000e001',
            name: '默认',
            assetId: IDS.asset,
          },
        ],
      },
    });

    const jobService = new AutoRigJobService({ disableWorkerThreads: true });
    const draft = await jobService.prepareImageRig({
      project,
      projectRoot: tmp,
      sourceAssetId: IDS.asset,
      characterId: IDS.char,
      expectedRevision: 0,
    });

    // 1. First apply on existing single-image character with attachBitmapSkin: true
    const opId = 'r015-op-1';
    const first = await jobService.applyImageRigDraft({
      draftId: draft.draftId,
      project,
      attachBitmapSkin: true,
      mode: 'supplement',
      operationId: opId,
    });
    expect(first.alreadyCommitted).toBe(false);
    const updatedChar = first.project.characters.find((c) => c.id === IDS.char) as AdaptivePartsCharacter;
    expect(updatedChar.mode).toBe('adaptive-parts');
    expect(updatedChar.parts[0]!.partId).toBe(first.primaryPartId);
    expect((updatedChar.bones ?? []).map((b) => b.id)).toEqual(first.boneIds);
    expect(updatedChar.bitmapSkins?.[0]?.id).toBe(first.skinId);
    expect(updatedChar.bitmapSkins?.[0]?.partId).toBe(first.primaryPartId);
    // Every skin bindBone ID MUST match the exact single-allocated Character bone IDs!
    const actualBoneIdSet = new Set((updatedChar.bones ?? []).map((b) => b.id));
    for (const bb of updatedChar.bitmapSkins![0]!.bindBones) {
      expect(actualBoneIdSet.has(bb.boneId)).toBe(true);
    }

    // 2. Simulate Renderer REJECTING the commit (e.g. REVISION_CONFLICT) -> retry with SAME operationId
    //    against the UNCOMMITTED `project` MUST NOT falsely return `alreadyCommitted: true`!
    const retryAfterReject = await jobService.applyImageRigDraft({
      draftId: draft.draftId,
      project, // still original uncommitted single-image project!
      attachBitmapSkin: true,
      mode: 'supplement',
      operationId: opId,
    });
    expect(retryAfterReject.alreadyCommitted).toBe(false);

    // 3. Once the returned project IS committed, repeating with SAME operationId returns `alreadyCommitted: true`!
    const committedProject = retryAfterReject.project;
    const duplicateConfirm = await jobService.applyImageRigDraft({
      draftId: draft.draftId,
      project: committedProject,
      attachBitmapSkin: true,
      mode: 'supplement',
      operationId: opId,
    });
    expect(duplicateConfirm.alreadyCommitted).toBe(true);
    expect(duplicateConfirm.boneIds).toEqual(retryAfterReject.boneIds);
    expect(duplicateConfirm.skinId).toBe(retryAfterReject.skinId);
  }, 30_000);

  it('R016: rejects stale draft when same-ID source image content changes and detects target rig/weight mutations while ignoring unrelated edits', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'panda-r016-'));
    tempDirs.push(tmp);
    await writeFile(path.join(tmp, 'hero.png'), encodeRgbaToPngBuffer(createSyntheticHumanoidRgba()));

    const project = makeBaseProject({
      asset: {
        id: IDS.asset,
        kind: 'image',
        name: 'hero.png',
        relativePath: 'hero.png',
        mimeType: 'image/png',
        width: 220,
        height: 320,
        usage: 'character',
        keywords: [],
        sha256: '1'.repeat(64),
      },
      character: {
        id: IDS.char,
        name: 'Adaptive Hero',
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
        bones: [
          { id: IDS.boneHips, name: '骨盆', semanticSlot: 'hips', parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: -90 }, length: 60, inheritRotation: true },
          { id: IDS.boneTorso, name: '躯干', semanticSlot: 'torso', parentBoneId: IDS.boneHips, restLocal: { x: 60, y: 0, rotationDeg: 0 }, length: 65, inheritRotation: true },
        ],
      },
    });

    const jobService = new AutoRigJobService({ disableWorkerThreads: true });
    const draft = await jobService.prepareImageRig({
      project,
      projectRoot: tmp,
      sourceAssetId: IDS.asset,
      characterId: IDS.char,
      expectedRevision: 0,
    });

    // Replace same-ID source asset's sha256 in-place -> assertDraftContext MUST reject!
    const replacedAssetProject = ProjectSchema.parse({
      ...project,
      assets: project.assets.map((a) => (a.id === IDS.asset ? { ...a, sha256: '9'.repeat(64) } : a)),
    });
    expect(imageAssetFingerprint(replacedAssetProject, IDS.asset)).not.toBe(imageAssetFingerprint(project, IDS.asset));
    await expect(
      jobService.applyImageRigDraft({
        draftId: draft.draftId,
        project: replacedAssetProject,
      }),
    ).rejects.toThrow(/源图片素材内容已更新/);

    // Unrelated edit (renaming a Shot) MUST NOT alter target character or asset fingerprint!
    const unrelatedEditProject = ProjectSchema.parse({
      ...project,
      shots: project.shots.map((s) => ({ ...s, name: 'Renamed Shot' })),
    });
    expect(characterRigFingerprint(unrelatedEditProject, IDS.char)).toBe(characterRigFingerprint(project, IDS.char));
    expect(imageAssetFingerprint(unrelatedEditProject, IDS.asset)).toBe(imageAssetFingerprint(project, IDS.asset));

    // Concurrent edit to target character's bitmapSkin weights MUST alter characterRigFingerprint!
    const rgba = createSyntheticHumanoidRgba();
    const { mask } = extractForegroundMask(rgba);
    const charBefore = project.characters[0] as AdaptivePartsCharacter;
    const skin = generateBitmapSkinMesh(mask, rgba.width, rgba.height, charBefore.bones!, {
      partId: IDS.partBody,
      imageToCharacter: charBefore.parts[0]!.restTransform,
    });
    const skinSvc = new CharacterBitmapSkinService();
    const withSkin = skinSvc.attachSkin(project, IDS.char, skin);
    const withPaintedWeight = skinSvc.editSkin(withSkin, IDS.char, IDS.partBody, {
      kind: 'paint-weights',
      boneId: IDS.boneTorso,
      mode: 'add',
      center: { x: 0, y: -30 },
      radius: 80,
      strength: 0.8,
    });
    expect(characterRigFingerprint(withPaintedWeight, IDS.char)).not.toBe(characterRigFingerprint(withSkin, IDS.char));
  }, 30_000);

  it('R017: preserves duplicate-semantic-slot bones without dropping IDs and protects original independent bindPose during supplement', () => {
    const bones: CharacterBone[] = [
      { id: IDS.boneHips, name: '骨盆', semanticSlot: 'hips', parentBoneId: null, restLocal: { x: 0, y: 10, rotationDeg: -90 }, length: 65, inheritRotation: true },
      { id: IDS.boneTorso, name: '躯干', semanticSlot: 'torso', parentBoneId: IDS.boneHips, restLocal: { x: 65, y: 0, rotationDeg: 0 }, length: 70, inheritRotation: true },
      // Two distinct bones sharing the SAME semantic slot `upperArm.L`!
      { id: IDS.boneArmL1, name: '左上臂主', semanticSlot: 'upperArm.L', parentBoneId: IDS.boneTorso, restLocal: { x: 50, y: 20, rotationDeg: 100 }, length: 48, inheritRotation: true },
      { id: IDS.boneArmL2, name: '左上臂副', semanticSlot: 'upperArm.L', parentBoneId: IDS.boneTorso, restLocal: { x: 52, y: 24, rotationDeg: 118 }, length: 44, inheritRotation: true },
    ];
    // Original independent bindPose intentionally differs from current restLocal!
    const independentBindPose = {
      [IDS.boneHips]: { x: 0, y: 0, rotationDeg: -85 },
      [IDS.boneTorso]: { x: 60, y: 2, rotationDeg: 5 },
      [IDS.boneArmL1]: { x: 48, y: 18, rotationDeg: 90 },
      [IDS.boneArmL2]: { x: 50, y: 22, rotationDeg: 110 },
    };
    const project = makeBaseProject({
      character: {
        id: IDS.char,
        name: 'DupSlot Hero',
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
        bindPose: independentBindPose,
      },
    });

    const charBefore = project.characters[0] as AdaptivePartsCharacter;
    const rec = recognizeImageSkeleton(createSyntheticHumanoidRgba());
    const merged = mergePlannedBonesWithExistingSkeleton(charBefore, rec.bones, 'supplement');
    // Must warn about duplicate semantic slot AND keep BOTH bones!
    expect(merged.warnings?.length ?? 0).toBeGreaterThan(0);
    expect(merged.bones.some((b) => b.existingBoneId === IDS.boneArmL1)).toBe(true);
    expect(merged.bones.some((b) => b.existingBoneId === IDS.boneArmL2)).toBe(true);

    const applied = applyAutoRigPlan(project, IDS.char, merged.bones, {
      preserveExistingBindPose: true,
    });
    const charAfter = applied.project.characters[0] as AdaptivePartsCharacter;
    // Both duplicate-slot Bone IDs MUST survive in the committed skeleton!
    expect(charAfter.bones?.some((b) => b.id === IDS.boneArmL1)).toBe(true);
    expect(charAfter.bones?.some((b) => b.id === IDS.boneArmL2)).toBe(true);
    // Original independent bindPose for ALL 4 preserved bones MUST remain untouched!
    expect(charAfter.bindPose?.[IDS.boneHips]).toEqual(independentBindPose[IDS.boneHips]);
    expect(charAfter.bindPose?.[IDS.boneTorso]).toEqual(independentBindPose[IDS.boneTorso]);
    expect(charAfter.bindPose?.[IDS.boneArmL1]).toEqual(independentBindPose[IDS.boneArmL1]);
    expect(charAfter.bindPose?.[IDS.boneArmL2]).toEqual(independentBindPose[IDS.boneArmL2]);
    // Newly supplemented missing bones (e.g., head / legs) MUST have initialized bindPose entries!
    const newlyAddedBone = charAfter.bones!.find((b) => !Object.hasOwn(independentBindPose, b.id));
    expect(newlyAddedBone).toBeDefined();
    expect(charAfter.bindPose?.[newlyAddedBone!.id]).toBeDefined();
  });

  it('R018: bounded bakeToKeyframes preserves exact non-linear ease-in-out curve evaluation at multiple outside-range sample points', () => {
    const bones: CharacterBone[] = [
      { id: IDS.boneHips, name: '骨盆', semanticSlot: 'hips', parentBoneId: null, restLocal: { x: 0, y: 10, rotationDeg: -90 }, length: 65, inheritRotation: true },
      { id: IDS.boneTorso, name: '躯干', semanticSlot: 'torso', parentBoneId: IDS.boneHips, restLocal: { x: 65, y: 0, rotationDeg: 0 }, length: 70, inheritRotation: true },
      { id: IDS.boneHead, name: '头部', semanticSlot: 'head', parentBoneId: IDS.boneTorso, restLocal: { x: 70, y: 0, rotationDeg: 0 }, length: 42, inheritRotation: true },
      { id: IDS.boneArmR, name: '右上臂', semanticSlot: 'upperArm.R', parentBoneId: IDS.boneTorso, restLocal: { x: 50, y: -20, rotationDeg: -100 }, length: 48, inheritRotation: true },
    ];
    let project = makeBaseProject({
      character: {
        id: IDS.char,
        name: 'Easing Hero',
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
      },
    });

    // Author a non-linear `ease-in-out` curve on `boneHead` spanning [0, 2000ms] that straddles [500, 1200]
    const clip = createCharacterPartAnimationClip(project, IDS.shot, IDS.layer);
    const nonLinearClip = {
      ...clip,
      tracks: [
        ...clip.tracks,
        {
          target: { kind: 'character-bone' as const, layerId: IDS.layer, boneId: IDS.boneHead },
          property: 'transform.rotationDeg' as const,
          keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'ease-in-out' as const },
            { timeMs: 2000, value: 60, interpolationToNext: 'linear' as const },
          ],
        },
      ],
    };
    project = ProjectSchema.parse({
      ...project,
      shots: project.shots.map((s) => ({
        ...s,
        layers: s.layers.map((l) => (l.id === IDS.layer ? { ...l, shotMotion: nonLinearClip } : l)),
      })),
    });

    const evalHeadRot = (p: Project, timeMs: number): number => {
      const ev = evaluateShotAtTime(p.shots[0]!, timeMs, p);
      const layerEv = ev.layers.find((l) => l.id === IDS.layer)!;
      return layerEv.animationValues?.find(
        (v) => v.target.kind === 'character-bone' && v.target.boneId === IDS.boneHead && v.property === 'transform.rotationDeg',
      )?.value ?? 0;
    };

    const outsideTimes = [125, 250, 375, 1375, 1500, 1750];
    const expectedBefore = outsideTimes.map((t) => evalHeadRot(project, t));

    // Bake `builtin:point` (which animates `head` and `upperArm.R`) strictly inside [500, 1200]!
    const baked = applyUniversalMotionRetarget(project, 'builtin:point', {
      shotId: IDS.shot,
      layerId: IDS.layer,
      startMs: 500,
      endMs: 1200,
      bakeToKeyframes: true,
    });
    expect(baked.bakedKeyframeCount).toBeGreaterThan(0);

    // Every single outside-range sample point BEFORE and AFTER [500, 1200] must preserve the exact non-linear curve!
    outsideTimes.forEach((t, idx) => {
      expect(evalHeadRot(baked.project, t)).toBeCloseTo(expectedBefore[idx]!, 1);
    });
  });
});
