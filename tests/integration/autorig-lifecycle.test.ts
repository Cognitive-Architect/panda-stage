import { mkdtemp, readdir, readFile, rm, unlink, writeFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyUniversalMotionRetarget,
  captureUniversalMotion,
  evaluateShotAtTime,
  ProjectSchema,
  resolveLayerVisualParts,
  scanAssetReferences,
  type AdaptivePartsCharacter,
  type Project,
} from '../../src/domain';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { AutoRigJobService } from '../../src/main/services/autorig/AutoRigJobService';
import { encodeRgbaToPngBuffer } from '../../src/main/services/autorig/RgbaImageCodec';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeSyntheticCharacterPng(width = 240, height = 320, armCrossTorso = false): Buffer {
  const data = new Uint8ClampedArray(width * height * 4);
  const fillRect = (x0: number, y0: number, w: number, h: number, r: number, g: number, b: number) => {
    for (let y = Math.max(0, Math.floor(y0)); y < Math.min(height, Math.ceil(y0 + h)); y += 1) {
      for (let x = Math.max(0, Math.floor(x0)); x < Math.min(width, Math.ceil(x0 + w)); x += 1) {
        const o = (y * width + x) * 4;
        data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255;
      }
    }
  };
  const cx = width / 2;
  fillRect(cx - 26, 16, 52, 54, 240, 200, 175); // head
  fillRect(cx - 10, 70, 20, 14, 230, 190, 165); // neck
  fillRect(cx - 32, 84, 64, 92, 60, 120, 200); // torso
  fillRect(cx - 86, 88, 54, 18, 205, 80, 80); // right arm
  fillRect(cx - 92, 106, 18, 54, 205, 80, 80);
  if (armCrossTorso) {
    fillRect(cx + 22, 88, 22, 42, 205, 80, 80);
    fillRect(cx - 8, 112, 52, 18, 205, 80, 80);
  } else {
    fillRect(cx + 32, 88, 54, 18, 205, 80, 80);
    fillRect(cx + 74, 106, 18, 54, 205, 80, 80);
  }
  fillRect(cx - 26, 176, 18, 114, 45, 55, 85); // right leg
  fillRect(cx + 8, 176, 18, 114, 45, 55, 85); // left leg
  fillRect(cx - 32, 290, 26, 14, 30, 30, 35);
  fillRect(cx + 8, 290, 26, 14, 30, 30, 35);
  return encodeRgbaToPngBuffer({ width, height, data });
}

describe('Project AutoRig Full Disk Lifecycle Integration (V1–V5 + Save/Reopen)', () => {
  it('safely converts clean SVG to derived PNG and rejects malicious SVG on import', async () => {
    const parent = await makeTempDir('panda-autorig-svg-');
    const projectService = new ProjectService();
    const created = await projectService.createAt(parent, 'SVG Safety Test', { name: 'SVG Safety Test' });
    let currentProj = created.project;
    let currentRev = 0;

    const importer = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot: () => ({ project: currentProj, revision: currentRev }),
    });

    const cleanSvgPath = path.join(parent, 'clean-hero.svg');
    const evilSvgPath = path.join(parent, 'evil.svg');
    await writeFile(cleanSvgPath, '<svg width="160" height="220"><rect x="40" y="20" width="80" height="180" fill="#4488cc"/></svg>', 'utf8');
    await writeFile(evilSvgPath, '<svg width="160" height="220"><script>alert(1)</script><rect x="0" y="0" width="10" height="10"/></svg>', 'utf8');

    const op = await importer.importCandidates({
      projectRoot: created.projectRoot,
      project: currentProj,
      baseRevision: currentRev,
      candidates: [
        { sourcePath: cleanSvgPath, declaredMimeType: 'image/svg+xml' },
        { sourcePath: evilSvgPath, declaredMimeType: 'image/svg+xml' },
      ],
    });
    currentProj = op.project;
    currentRev = op.savedRevision;

    expect(op.results[0]!.status).toBe('imported');
    expect(op.results[0]!.asset?.mimeType).toBe('image/png');
    expect(op.results[0]!.asset?.kind === 'image' && op.results[0]!.asset.derivedSource?.originalFormat).toBe('svg');
    expect(op.results[1]!.status).toBe('rejected');
    expect(op.results[1]!.code).toBe('ASSET_IMPORT_INVALID_CONTENT');
  });

  it('executes V2 image recognition -> V3 bitmap skin -> V4 split+inpaint -> V5 universal motion -> save & reopen roundtrip', async () => {
    const parent = await makeTempDir('panda-autorig-full-');
    const projectService = new ProjectService();
    const created = await projectService.createAt(parent, 'AutoRig E2E', { name: 'AutoRig E2E' });
    let currentProj = created.project;
    let currentRev = 0;

    const importer = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot: () => ({ project: currentProj, revision: currentRev }),
    });

    const heroPngPath = path.join(parent, 'hero-occluded.png');
    await writeFile(heroPngPath, makeSyntheticCharacterPng(240, 320, true));

    const imported = await importer.importCandidates({
      projectRoot: created.projectRoot,
      project: currentProj,
      baseRevision: currentRev,
      candidates: [{ sourcePath: heroPngPath, declaredMimeType: 'image/png' }],
    });
    currentProj = imported.project;
    currentRev = imported.savedRevision;
    const sourceAssetId = imported.results[0]!.asset!.id;

    // 1. V2 Prepare image rig + V4 split preview from disk
    const jobService = new AutoRigJobService();
    const draft = await jobService.prepareImageRig({
      project: currentProj,
      projectRoot: created.projectRoot,
      sourceAssetId,
      expectedRevision: currentRev,
      options: { includeSplitPreview: true, splitOptions: { enableInpainting: true } },
    });
    expect(draft.status).toBe('completed');
    expect(draft.plannedBones.length).toBeGreaterThanOrEqual(12);
    expect((draft.splitResult?.parts.length ?? 0)).toBeGreaterThanOrEqual(8);

    // 2. Apply V2 + V3 (image rig + flexible multi-bone bitmap skin)
    const imageRigRes = await jobService.applyImageRigDraft({
      draftId: draft.draftId,
      project: currentProj,
      characterName: '整图蒙皮角色',
      attachBitmapSkin: true,
    });
    currentProj = imageRigRes.project;
    expect(imageRigRes.skinId).toBeDefined();

    // Save before split materialization so disk matches revision
    await projectService.save(created.projectRoot, currentProj, currentRev + 1);
    currentRev += 1;

    // 3. Apply V4 split + occlusion inpainting materializing real derived PNG files in assets/
    const splitRes = await jobService.materializeSplitDraft({
      draftId: draft.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterName: '自动拆件角色',
      bindSkeleton: true,
    });
    currentProj = splitRes.project;
    currentRev = splitRes.savedRevision;
    expect(splitRes.assetIds.length).toBeGreaterThanOrEqual(8);
    expect(splitRes.characterId).toBeDefined();
    // Original source image must still exist untouched!
    const origAsset = currentProj.assets.find((a: { id: string }) => a.id === sourceAssetId)!;
    expect((await stat(path.join(created.projectRoot, origAsset.relativePath))).size).toBeGreaterThan(0);

    // 4. Place both characters in Shot 1, apply V5 universal motions, capture custom motion
    const shotId = '50000000-0000-4000-8000-000000000099';
    const layerSkinId = '50000000-0000-4000-8000-000000000001';
    const layerSplitId = '50000000-0000-4000-8000-000000000002';
    currentProj = {
      ...currentProj,
      shots: [{
        id: shotId,
        name: 'Shot 1',
        durationMs: 3000,
        defaultSubtitleStyleId: currentProj.subtitleStyles[0]!.id,
        backgroundLayerId: null,
        audioClips: [],
        dialogues: [],
        timelineEvents: [],
        layers: [
          { id: layerSkinId, name: 'Skinned Hero', source: { kind: 'character', characterId: imageRigRes.characterId }, anchor: 'center', x: 600, y: 540, scaleX: 1, scaleY: 1, flipX: false, rotationDeg: 0, opacity: 1, visible: true, zIndex: 0, locked: false },
          { id: layerSplitId, name: 'Split Hero', source: { kind: 'character', characterId: splitRes.characterId! }, anchor: 'center', x: 1320, y: 540, scaleX: 1, scaleY: 1, flipX: false, rotationDeg: 0, opacity: 1, visible: true, zIndex: 1, locked: false },
        ],
      }],
    };
    const shot = currentProj.shots[0]!;

    const appliedWalk = applyUniversalMotionRetarget(currentProj, 'builtin:walk', {
      shotId: shot.id, layerId: layerSkinId, startMs: 0, endMs: 2000, loop: true, bodyMask: 'lowerBody', priority: 0,
    });
    const appliedWave = applyUniversalMotionRetarget(appliedWalk.project, 'builtin:wave', {
      shotId: shot.id, layerId: layerSkinId, startMs: 0, endMs: 2000, loop: true, bodyMask: 'upperBody', priority: 10,
    });
    const captured = captureUniversalMotion(appliedWave.project, {
      name: '共享波浪挥手',
      category: 'wave',
      sourceCharacterId: imageRigRes.characterId,
      sourceActionId: appliedWave.actionId!,
    });
    const appliedSplit = applyUniversalMotionRetarget(captured.project, captured.motion.id, {
      shotId: shot.id, layerId: layerSplitId, startMs: 0, endMs: 2000, loop: true,
    });
    currentProj = appliedSplit.project;

    // 5. Save to disk and REOPEN cold from ProjectService!
    await projectService.save(created.projectRoot, currentProj, currentRev + 1);
    const reopened = await projectService.open(created.projectRoot);
    const p = reopened.project;

    const reopenedSkinChar = p.characters.find((c: { id: string }) => c.id === imageRigRes.characterId) as AdaptivePartsCharacter;
    const reopenedSplitChar = p.characters.find((c: { id: string }) => c.id === splitRes.characterId) as AdaptivePartsCharacter;
    expect(reopenedSkinChar.bitmapSkins?.length).toBe(1);
    expect(reopenedSplitChar.parts.length).toBeGreaterThanOrEqual(8);
    expect(p.universalMotions?.length).toBe(1);

    // Evaluate reopened project at 500ms -> bitmap skin MUST actively deform!
    const evalFrame = evaluateShotAtTime(p.shots[0]!, 500, p);
    const visualSkinned = resolveLayerVisualParts(p, p.shots[0]!, evalFrame.layers[0]!, 500);
    expect(visualSkinned.parts[0]!.bitmapSkin).toBeDefined();
    expect(visualSkinned.parts[0]!.bitmapSkinStatus?.deformed).toBe(true);
  }, 30_000);

  it('R001–R003 + R013 + R014: enforces draft context guard, idempotent commit, atomic rollback, async cancel/retry, and single-part in-place replace', async () => {
    const parent = await makeTempDir('panda-autorig-r001-r014-');
    const projectService = new ProjectService();
    const created = await projectService.createAt(parent, 'AutoRig Safety Test', { name: 'AutoRig Safety Test' });
    const otherCreated = await projectService.createAt(parent, 'Other Project', { name: 'Other Project' });
    let currentProj = created.project;
    let currentRev = 0;

    const importer = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot: () => ({ project: currentProj, revision: currentRev }),
    });

    const heroPngPath = path.join(parent, 'hero-r14.png');
    await writeFile(heroPngPath, makeSyntheticCharacterPng(240, 320, true));
    const imported = await importer.importCandidates({
      projectRoot: created.projectRoot,
      project: currentProj,
      baseRevision: currentRev,
      candidates: [{ sourcePath: heroPngPath, declaredMimeType: 'image/png' }],
    });
    currentProj = imported.project;
    currentRev = imported.savedRevision;
    const sourceAssetId = imported.results[0]!.asset!.id;

    const jobService = new AutoRigJobService();

    // R013: Real async background job starts immediately as `queued`, can be cancelled mid-flight, and retried to `completed`!
    const queuedDraft = jobService.startImageRigJob({
      project: currentProj,
      projectRoot: created.projectRoot,
      sourceAssetId,
      expectedRevision: currentRev,
      options: { includeSplitPreview: true, splitOptions: { enableInpainting: true } },
    });
    expect(queuedDraft.status).toBe('queued');
    const cancelRes = jobService.cancelJob(queuedDraft.draftId);
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelRes.status).toBe('cancelled');
    const settledCancelled = await jobService.waitForDraft(queuedDraft.draftId);
    expect(settledCancelled?.status).toBe('cancelled');

    // Retry the cancelled job -> runs asynchronously to completion!
    const retriedStart = jobService.retryImageRigJob(queuedDraft.draftId, currentProj);
    expect(retriedStart.status).toBe('queued');
    const completedDraft = await jobService.waitForDraft(retriedStart.draftId);
    expect(completedDraft?.status).toBe('completed');
    expect((completedDraft?.splitResult?.parts.length ?? 0)).toBeGreaterThanOrEqual(8);
    const activeDraftId = retriedStart.draftId;

    // R001: Applying draft against a DIFFERENT projectId MUST throw instead of overwriting wrong project!
    await expect(
      jobService.applyImageRigDraft({
        draftId: activeDraftId,
        project: otherCreated.project,
        operationId: 'op-wrong-proj',
      }),
    ).rejects.toThrow();

    // R002: Repeated applyImageRigDraft with same operationId is idempotent (alreadyCommitted: true, zero duplicates!)
    const firstApply = await jobService.applyImageRigDraft({
      draftId: activeDraftId,
      project: currentProj,
      characterName: '幂等角色',
      operationId: 'op-idempotent-img',
    });
    expect(firstApply.alreadyCommitted).toBe(false);
    const secondApply = await jobService.applyImageRigDraft({
      draftId: activeDraftId,
      project: firstApply.project,
      characterName: '幂等角色',
      operationId: 'op-idempotent-img',
    });
    expect(secondApply.alreadyCommitted).toBe(true);
    expect(secondApply.characterId).toBe(firstApply.characterId);
    expect(secondApply.project.characters.length).toBe(firstApply.project.characters.length);

    // R003: Atomic rollback on fault during materializeSplitDraft leaves ZERO orphan PNG files in assets/!
    const assetsDir = path.join(created.projectRoot, 'assets');
    const filesBeforeFault = (await readdir(assetsDir)).sort();
    const faultyImporter = new AssetImportService({
      projectService: {
        transact: async () => {
          throw new Error('INJECTED_ATOMIC_TRANSACTION_FAILURE');
        },
      } as unknown as ProjectService,
      getCurrentProjectSnapshot: () => ({ project: currentProj, revision: currentRev }),
    });
    await expect(
      jobService.materializeSplitDraft({
        draftId: activeDraftId,
        project: currentProj,
        projectRoot: created.projectRoot,
        baseRevision: currentRev,
        assetImportService: faultyImporter,
        characterName: '应回滚拆件角色',
        operationId: 'op-rollback-split',
      }),
    ).rejects.toThrow('INJECTED_ATOMIC_TRANSACTION_FAILURE');
    const filesAfterFault = (await readdir(assetsDir)).sort();
    expect(filesAfterFault).toEqual(filesBeforeFault);

    // R002 + R003: Real atomic materializeSplitDraft succeeds, and repeating with same operationId is idempotent!
    const splitCommit1 = await jobService.materializeSplitDraft({
      draftId: activeDraftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterName: '单原子拆件角色',
      bindSkeleton: true,
      operationId: 'op-atomic-split',
    });
    currentProj = splitCommit1.project;
    currentRev = splitCommit1.savedRevision;
    expect(splitCommit1.characterId).toBeDefined();

    const splitCommit2 = await jobService.materializeSplitDraft({
      draftId: activeDraftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterName: '单原子拆件角色',
      bindSkeleton: true,
      operationId: 'op-atomic-split',
    });
    expect(splitCommit2.alreadyCommitted).toBe(true);
    expect(splitCommit2.characterId).toBe(splitCommit1.characterId);
    expect(splitCommit2.project.characters.length).toBe(currentProj.characters.length);

    // R014: Put split character into an animated shot, then replace ONE single arm part in-place!
    const splitChar = currentProj.characters.find((c) => c.id === splitCommit1.characterId) as AdaptivePartsCharacter;
    const targetArmSlot = 'upperArm.R' as const;
    const targetArmBone = splitChar.bones?.find((b) => b.semanticSlot === targetArmSlot);
    const targetArmPart = splitChar.parts.find((p) => p.partId === targetArmBone?.partId) ?? splitChar.parts[0]!;
    const oldArmAssetId = targetArmPart.visualSource?.kind === 'image' ? targetArmPart.visualSource.assetId : targetArmPart.assetId;
    const otherPartsBefore = splitChar.parts
      .filter((p) => p.partId !== targetArmPart.partId)
      .map((p) => ({ partId: p.partId, assetId: p.assetId, drawOrder: p.drawOrder }));

    const shotId = '50000000-0000-4000-8000-000000000814';
    const layerId = '50000000-0000-4000-8000-000000000815';
    currentProj = {
      ...currentProj,
      shots: [{
        id: shotId,
        name: 'R014 Shot',
        durationMs: 2000,
        defaultSubtitleStyleId: currentProj.subtitleStyles[0]!.id,
        backgroundLayerId: null,
        audioClips: [],
        dialogues: [],
        timelineEvents: [],
        layers: [{
          id: layerId,
          name: 'Split Layer',
          source: { kind: 'character', characterId: splitChar.id },
          anchor: 'center',
          x: 640,
          y: 360,
          scaleX: 1,
          scaleY: 1,
          flipX: false,
          rotationDeg: 0,
          opacity: 1,
          visible: true,
          zIndex: 0,
          locked: false,
        }],
      }],
    };
    const animated = applyUniversalMotionRetarget(currentProj, 'builtin:wave', {
      shotId,
      layerId,
      startMs: 0,
      endMs: 1200,
    });
    currentProj = animated.project;
    await projectService.save(created.projectRoot, currentProj, currentRev + 1);
    currentRev += 1;

    const actionCountBefore = (currentProj.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter).actions?.length ?? 0;

    const replaced = await jobService.regenerateAndReplaceSplitPart({
      draftId: activeDraftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: targetArmPart.partId,
      slot: targetArmSlot,
      splitOptions: { enableInpainting: true, underlapRadiusPx: 6 },
      operationId: 'op-r014-replace-arm',
    });
    currentProj = replaced.project;
    currentRev = replaced.savedRevision;

    expect(replaced.partId).toBe(targetArmPart.partId);
    expect(replaced.newAssetId).toBeDefined();
    expect(replaced.newAssetId).not.toBe(oldArmAssetId);

    // Cold reopen from disk verifies R014 durability + preserved partId, boneId, actions, timelineEvents, and all untouched parts!
    const reopened = await projectService.open(created.projectRoot);
    const reopenedChar = reopened.project.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter;
    const reopenedArmPart = reopenedChar.parts.find((p) => p.partId === targetArmPart.partId)!;
    expect(reopenedArmPart.assetId).toBe(replaced.newAssetId);
    expect(reopenedArmPart.drawOrder).toBe(targetArmPart.drawOrder);
    expect(reopenedChar.actions?.length).toBe(actionCountBefore);
    expect(reopened.project.shots[0]!.timelineEvents?.length).toBeGreaterThan(0);

    const otherPartsAfter = reopenedChar.parts
      .filter((p) => p.partId !== targetArmPart.partId)
      .map((p) => ({ partId: p.partId, assetId: p.assetId, drawOrder: p.drawOrder }));
    expect(otherPartsAfter).toEqual(otherPartsBefore);
  }, 30_000);

  it('R020 + R021: isolates stale runGeneration cancellation/retry races and preserves manual part restTransform & bitmapSkin UVs on single-part replace', async () => {
    const parent = await makeTempDir('panda-autorig-r020-r021-');
    const projectService = new ProjectService();
    const created = await projectService.createAt(parent, 'R020 R021 Test', { name: 'R020 R021 Test' });
    let currentProj = created.project;
    let currentRev = 0;

    const importer = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot: () => ({ project: currentProj, revision: currentRev }),
    });

    const heroPngPath = path.join(parent, 'hero-r20.png');
    await writeFile(heroPngPath, makeSyntheticCharacterPng(240, 320, true));
    const imported = await importer.importCandidates({
      projectRoot: created.projectRoot,
      project: currentProj,
      baseRevision: currentRev,
      candidates: [{ sourcePath: heroPngPath, declaredMimeType: 'image/png' }],
    });
    currentProj = imported.project;
    currentRev = imported.savedRevision;
    const sourceAssetId = imported.results[0]!.asset!.id;

    // --- R020: Deterministic generation isolation test ---
    // Stall Gen 1 inside `decoding`, cancel + retry (starting Gen 2), let Gen 2 finish `completed`,
    // then release Gen 1 (throwing a late error) and verify Gen 2's completed state is NEVER polluted!
    let releaseGen1!: () => void;
    let gen1Entered!: () => void;
    const gen1EnteredPromise = new Promise<void>((r) => { gen1Entered = r; });
    const gen1Gate = new Promise<void>((r) => { releaseGen1 = r; });

    const jobService = new AutoRigJobService({
      disableWorkerThreads: true,
      testHookBeforePhase: async (phase, _draftId, runGen) => {
        if (runGen === 1 && phase === 'decoding') {
          gen1Entered();
          await gen1Gate;
          throw new Error('LATE_STALE_GEN1_FAILURE');
        }
      },
    });

    const gen1Start = jobService.startImageRigJob({
      project: currentProj,
      projectRoot: created.projectRoot,
      sourceAssetId,
      expectedRevision: currentRev,
      options: { includeSplitPreview: true, splitOptions: { enableInpainting: true } },
    });
    expect(gen1Start.runGeneration).toBe(1);
    await gen1EnteredPromise;

    // Cancel Gen 1 while still blocked in decoding, then immediately retry on SAME draftId -> Gen 2!
    const cancel1 = jobService.cancelJob(gen1Start.draftId);
    expect(cancel1.cancelled).toBe(true);
    const gen2Start = jobService.retryImageRigJob(gen1Start.draftId, currentProj);
    expect(gen2Start.draftId).toBe(gen1Start.draftId);
    expect(gen2Start.runGeneration).toBe(2);

    const gen2Completed = await jobService.waitForDraft(gen2Start.draftId);
    expect(gen2Completed.status).toBe('completed');
    expect(gen2Completed.runGeneration).toBe(2);
    expect(gen2Completed.plannedBones.length).toBeGreaterThanOrEqual(12);

    // Now release stale Gen 1 (which throws LATE_STALE_GEN1_FAILURE!) and let microtasks flush
    releaseGen1();
    await new Promise((r) => setTimeout(r, 30));

    const draftAfterLateGen1 = jobService.getDraft(gen1Start.draftId)!;
    expect(draftAfterLateGen1.status).toBe('completed');
    expect(draftAfterLateGen1.runGeneration).toBe(2);
    expect(draftAfterLateGen1.error).toBeUndefined();
    expect(draftAfterLateGen1.plannedBones.length).toBe(gen2Completed.plannedBones.length);

    // --- R021: Single-part replace preserves manual assembly translation/rotation & bitmapSkin ---
    const splitCommit = await jobService.materializeSplitDraft({
      draftId: gen1Start.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterName: 'R021 手调装配角色',
      bindSkeleton: true,
      operationId: 'op-r021-split',
    });
    currentProj = splitCommit.project;
    currentRev = splitCommit.savedRevision;

    const splitChar = currentProj.characters.find((c) => c.id === splitCommit.characterId) as AdaptivePartsCharacter;
    const armSlot = 'upperArm.R' as const;
    const armBone = splitChar.bones?.find((b) => b.semanticSlot === armSlot);
    const armPart = splitChar.parts.find((p) => p.partId === armBone?.partId) ?? splitChar.parts[0]!;

    // Simulate user manually translating (+35, -22) AND rotating (+25 deg) the arm part in assembly!
    const rad = (25 * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const manualRest = {
      a: cos,
      b: sin,
      c: -sin,
      d: cos,
      tx: armPart.restTransform.tx + 35,
      ty: armPart.restTransform.ty - 22,
    };
    currentProj = {
      ...currentProj,
      characters: currentProj.characters.map((c) =>
        c.id !== splitChar.id || c.mode !== 'adaptive-parts'
          ? c
          : {
              ...c,
              parts: c.parts.map((p) => (p.partId === armPart.partId ? { ...p, restTransform: manualRest } : p)),
            },
      ),
    };
    // Also attach a bitmapSkin on this part so we verify UV/weight/topology preservation!
    const skinGen = await jobService.generateAndAttachBitmapSkin({
      project: currentProj,
      projectRoot: created.projectRoot,
      characterId: splitChar.id,
      partId: armPart.partId,
    });
    currentProj = skinGen.project;
    const skinBefore = (currentProj.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter).bitmapSkins!.find(
      (s) => s.partId === armPart.partId,
    )!;

    await projectService.save(created.projectRoot, currentProj, currentRev + 1);
    currentRev += 1;

    // Now regenerate & replace ONLY this arm part with larger underlap (changing crop dimensions!)
    const replaced = await jobService.regenerateAndReplaceSplitPart({
      draftId: gen1Start.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: armPart.partId,
      slot: armSlot,
      splitOptions: { enableInpainting: true, underlapRadiusPx: 10 },
      operationId: 'op-r021-replace-manual-arm',
    });
    currentProj = replaced.project;
    currentRev = replaced.savedRevision;

    // Cold reopen from disk & verify manual rotation/translation AND bitmapSkin weights/topology survived!
    const reopened = await projectService.open(created.projectRoot);
    const reopenedChar = reopened.project.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter;
    const reopenedArm = reopenedChar.parts.find((p) => p.partId === armPart.partId)!;
    // Rotation components (a=cos25, b=sin25) MUST be preserved, NOT reset to identity (1, 0)!
    expect(reopenedArm.restTransform.a).toBeCloseTo(cos, 3);
    expect(reopenedArm.restTransform.b).toBeCloseTo(sin, 3);
    expect(reopenedArm.restTransform.c).toBeCloseTo(-sin, 3);
    expect(reopenedArm.restTransform.d).toBeCloseTo(cos, 3);
    // Skin topology, vertex count & boneWeights MUST survive intact with exact pixel-space UV shift!
    const skinAfter = reopenedChar.bitmapSkins?.find((s) => s.partId === armPart.partId);
    expect(skinAfter).toBeDefined();
    expect(skinAfter!.vertices.length).toBe(skinBefore.vertices.length);
    expect(skinAfter!.triangles.length).toBe(skinBefore.triangles.length);
    expect(skinAfter!.weights).toEqual(skinBefore.weights);
    const origCrop = jobService.getDraft(gen1Start.draftId)!.originalSplitParts!.get(armSlot)!.crop;
    const crop1 = jobService.getDraft(gen1Start.draftId)!.effectivePartBaselinesByAssetId!.get(replaced.newAssetId)!.crop;
    for (let i = 0; i < skinBefore.vertices.length; i += 1) {
      expect(skinAfter!.vertices[i]!.u).toBeCloseTo(skinBefore.vertices[i]!.u + (origCrop.x - crop1.x), 4);
      expect(skinAfter!.vertices[i]!.v).toBeCloseTo(skinBefore.vertices[i]!.v + (origCrop.y - crop1.y), 4);
    }

    // --- R025: Chained 2x crop-origin-shifting single-part replaces + failed-save non-advancement + exact restore + Undo sync ---
    // Record exact world position of source pixel `(origCrop.x + u0, origCrop.y + v0)` under original manual restTransform!
    const mapPt = (m: { a: number; b: number; c: number; d: number; tx: number; ty: number }, x: number, y: number) => ({
      x: m.a * x + m.c * y + m.tx,
      y: m.b * x + m.d * y + m.ty,
    });
    const sampleVert0 = skinBefore.vertices[0]!;
    const expectedWorld0 = mapPt(manualRest, sampleVert0.u, sampleVert0.v);
    const otherPartsBeforeR025 = reopenedChar.parts
      .filter((p) => p.partId !== armPart.partId)
      .map((p) => ({ partId: p.partId, assetId: p.assetId, restTransform: p.restTransform }));

    // Step A: Verify Replace #1 preserved exact world alignment
    const world1 = mapPt(reopenedArm.restTransform, skinAfter!.vertices[0]!.u, skinAfter!.vertices[0]!.v);
    expect(world1.x).toBeCloseTo(expectedWorld0.x, 3);
    expect(world1.y).toBeCloseTo(expectedWorld0.y, 3);

    // Step B: Simulate a FAILED Replace (stale baseRevision) -> MUST throw and MUST NOT advance effective baseline!
    await expect(
      jobService.regenerateAndReplaceSplitPart({
        draftId: gen1Start.draftId,
        project: currentProj,
        projectRoot: created.projectRoot,
        baseRevision: currentRev - 1, // stale revision!
        assetImportService: importer,
        characterId: splitChar.id,
        partId: armPart.partId,
        slot: armSlot,
        splitOptions: { enableInpainting: true, underlapRadiusPx: 2 },
        operationId: 'op-r025-failed-stale',
      }),
    ).rejects.toThrow();
    expect(jobService.getDraft(gen1Start.draftId)!.effectivePartBaselinesByAssetId!.get(replaced.newAssetId)!.crop).toEqual(crop1);

    // Step C: Replace #2 with DIFFERENT operationId and shifted crop origin (smaller underlap + maskExcludes)!
    const excludeLeft = { x: origCrop.x, y: origCrop.y, width: Math.max(6, Math.floor(origCrop.width * 0.25)), height: origCrop.height };
    const replaced2 = await jobService.regenerateAndReplaceSplitPart({
      draftId: gen1Start.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: armPart.partId,
      slot: armSlot,
      splitOptions: { enableInpainting: true, underlapRadiusPx: 2, maskExcludes: { [armSlot]: [excludeLeft] } },
      operationId: 'op-r025-replace-2',
    });
    expect(replaced2.alreadyCommitted).toBe(false);
    expect(replaced2.newAssetId).not.toBe(replaced.newAssetId);
    const projAfterReplace1 = currentProj;
    const revAfterReplace1 = currentRev;
    currentProj = replaced2.project;
    currentRev = replaced2.savedRevision;

    const crop2 = jobService.getDraft(gen1Start.draftId)!.effectivePartBaselinesByAssetId!.get(replaced2.newAssetId)!.crop;
    // Ensure Replace #1 -> Replace #2 actually shifted crop origin!
    expect(crop2.x !== crop1.x || crop2.y !== crop1.y).toBe(true);
    const charAfter2 = currentProj.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter;
    const armAfter2 = charAfter2.parts.find((p) => p.partId === armPart.partId)!;
    const skinAfter2 = charAfter2.bitmapSkins!.find((s) => s.partId === armPart.partId)!;
    // ZERO cumulative drift on BOTH restTransform AND UV across chained Replace #1 -> Replace #2!
    const world2 = mapPt(armAfter2.restTransform, skinAfter2.vertices[0]!.u, skinAfter2.vertices[0]!.v);
    expect(world2.x).toBeCloseTo(expectedWorld0.x, 3);
    expect(world2.y).toBeCloseTo(expectedWorld0.y, 3);
    expect(armAfter2.restTransform.a).toBeCloseTo(cos, 3);
    expect(armAfter2.restTransform.b).toBeCloseTo(sin, 3);
    expect(skinAfter2.vertices[0]!.u).toBeCloseTo(sampleVert0.u + (origCrop.x - crop2.x), 4);
    expect(skinAfter2.vertices[0]!.v).toBeCloseTo(sampleVert0.v + (origCrop.y - crop2.y), 4);
    expect(skinAfter2.weights).toEqual(skinBefore.weights);

    // Step D: Restore Original (#3) -> MUST return bit-for-bit to exact original manualRest & original UVs!
    const restored = await jobService.regenerateAndReplaceSplitPart({
      draftId: gen1Start.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: armPart.partId,
      slot: armSlot,
      restoreOriginal: true,
      operationId: 'op-r025-restore-original',
    });
    expect(restored.alreadyCommitted).toBe(false);
    currentProj = restored.project;
    currentRev = restored.savedRevision;

    // Cold reopen from disk & verify ZERO drift after 2x chained replace + restore!
    const reopenedRestored = await projectService.open(created.projectRoot);
    const restoredChar = reopenedRestored.project.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter;
    const restoredArm = restoredChar.parts.find((p) => p.partId === armPart.partId)!;
    const restoredSkin = restoredChar.bitmapSkins!.find((s) => s.partId === armPart.partId)!;
    expect(restoredArm.restTransform.a).toBeCloseTo(manualRest.a, 4);
    expect(restoredArm.restTransform.b).toBeCloseTo(manualRest.b, 4);
    expect(restoredArm.restTransform.c).toBeCloseTo(manualRest.c, 4);
    expect(restoredArm.restTransform.d).toBeCloseTo(manualRest.d, 4);
    expect(restoredArm.restTransform.tx).toBeCloseTo(manualRest.tx, 3);
    expect(restoredArm.restTransform.ty).toBeCloseTo(manualRest.ty, 3);
    for (let i = 0; i < skinBefore.vertices.length; i += 1) {
      expect(restoredSkin.vertices[i]!.u).toBeCloseTo(skinBefore.vertices[i]!.u, 4);
      expect(restoredSkin.vertices[i]!.v).toBeCloseTo(skinBefore.vertices[i]!.v, 4);
    }
    expect(
      restoredChar.parts
        .filter((p) => p.partId !== armPart.partId)
        .map((p) => ({ partId: p.partId, assetId: p.assetId, restTransform: p.restTransform })),
    ).toEqual(otherPartsBeforeR025);

    // Step E: Undo simulation (re-save Replace #1 state with asset A1, then replace again -> baseline resolves via A1 with ZERO drift!)
    await projectService.save(created.projectRoot, projAfterReplace1, currentRev + 1);
    currentProj = projAfterReplace1;
    currentRev += 1;
    void revAfterReplace1;
    const afterUndoReplace = await jobService.regenerateAndReplaceSplitPart({
      draftId: gen1Start.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: armPart.partId,
      slot: armSlot,
      splitOptions: { enableInpainting: true, underlapRadiusPx: 16 },
      operationId: 'op-r025-after-undo',
    });
    const charAfterUndoReplace = afterUndoReplace.project.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter;
    const armAfterUndoReplace = charAfterUndoReplace.parts.find((p) => p.partId === armPart.partId)!;
    const skinAfterUndoReplace = charAfterUndoReplace.bitmapSkins!.find((s) => s.partId === armPart.partId)!;
    const worldUndo = mapPt(armAfterUndoReplace.restTransform, skinAfterUndoReplace.vertices[0]!.u, skinAfterUndoReplace.vertices[0]!.v);
    expect(worldUndo.x).toBeCloseTo(expectedWorld0.x, 3);
    expect(worldUndo.y).toBeCloseTo(expectedWorld0.y, 3);
  }, 30_000);

  it('R029 + R030: preserves zero-drift replace/restore baselines across brand-new JobService & draftId after cold restart, deduplicated shared assetIds, and explicit image visualSource (while rejecting FLA Graphic)', async () => {
    const parent = await makeTempDir('panda-autorig-r029-r030-');
    const projectService = new ProjectService();
    const created = await projectService.createAt(parent, 'R029 R030 Test', { name: 'R029 R030 Test' });
    let currentProj = created.project;
    let currentRev = 0;

    const importer = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot: () => ({ project: currentProj, revision: currentRev }),
    });

    const heroPngPath = path.join(parent, 'hero-r29.png');
    await writeFile(heroPngPath, makeSyntheticCharacterPng(240, 320, true));
    const imported = await importer.importCandidates({
      projectRoot: created.projectRoot,
      project: currentProj,
      baseRevision: currentRev,
      candidates: [{ sourcePath: heroPngPath, declaredMimeType: 'image/png' }],
    });
    currentProj = imported.project;
    currentRev = imported.savedRevision;
    const sourceAssetId = imported.results[0]!.asset!.id;

    // 1. JobService #1 + Draft #1: split & materialize character (stamps persisted `autoRigBaseline` on every part!)
    const jobService1 = new AutoRigJobService({ disableWorkerThreads: true });
    const draft1 = await jobService1.prepareImageRig({
      project: currentProj,
      projectRoot: created.projectRoot,
      sourceAssetId,
      expectedRevision: currentRev,
      options: { includeSplitPreview: true, splitOptions: { enableInpainting: true } },
    });
    const splitCommit = await jobService1.materializeSplitDraft({
      draftId: draft1.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterName: 'R029 R030 角色',
      bindSkeleton: true,
      operationId: 'op-r029-split',
    });
    currentProj = splitCommit.project;
    currentRev = splitCommit.savedRevision;

    const splitChar = currentProj.characters.find((c) => c.id === splitCommit.characterId) as AdaptivePartsCharacter;
    const armSlot = 'upperArm.R' as const;
    const armBone = splitChar.bones?.find((b) => b.semanticSlot === armSlot);
    const armPart = splitChar.parts.find((p) => p.partId === armBone?.partId)!;
    expect(armPart.autoRigBaseline).toBeDefined();

    // R030: Convert armPart to explicit-only `visualSource: { kind: 'image', assetId, imageMapping }`
    // AND apply manual rotation (30°) + scale (1.15) + translation (+40, -18)!
    const rad = (30 * Math.PI) / 180;
    const cos = Math.cos(rad) * 1.15;
    const sin = Math.sin(rad) * 1.15;
    const manualRest = {
      a: cos,
      b: sin,
      c: -sin,
      d: cos,
      tx: armPart.restTransform.tx + 40,
      ty: armPart.restTransform.ty - 18,
    };
    currentProj = ProjectSchema.parse({
      ...currentProj,
      characters: currentProj.characters.map((c) =>
        c.id !== splitChar.id || c.mode !== 'adaptive-parts'
          ? c
          : {
              ...c,
              parts: c.parts.map((p) => {
                if (p.partId !== armPart.partId) return p;
                const { assetId: legacyAssetId, imageMapping: legacyMapping, ...restPart } = p;
                return {
                  ...restPart,
                  visualSource: {
                    kind: 'image' as const,
                    assetId: legacyAssetId!,
                    imageMapping: legacyMapping!,
                  },
                  restTransform: manualRest,
                };
              }),
            },
      ),
    });

    const skinGen = await jobService1.generateAndAttachBitmapSkin({
      project: currentProj,
      projectRoot: created.projectRoot,
      characterId: splitChar.id,
      partId: armPart.partId,
    });
    currentProj = skinGen.project;
    const skinBefore = (currentProj.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter).bitmapSkins!.find(
      (s) => s.partId === armPart.partId,
    )!;
    await projectService.save(created.projectRoot, currentProj, currentRev + 1);
    currentRev += 1;

    const mapPt = (m: { a: number; b: number; c: number; d: number; tx: number; ty: number }, x: number, y: number) => ({
      x: m.a * x + m.c * y + m.tx,
      y: m.b * x + m.d * y + m.ty,
    });
    const expectedWorld0 = mapPt(manualRest, skinBefore.vertices[0]!.u, skinBefore.vertices[0]!.v);

    // 2. Replace #1 using JobService #1 + Draft #1 (changes crop origin & dimensions on explicit visualSource!)
    const rep1 = await jobService1.regenerateAndReplaceSplitPart({
      draftId: draft1.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: armPart.partId,
      slot: armSlot,
      splitOptions: { enableInpainting: true, underlapRadiusPx: 14 },
      operationId: 'op-r029-replace-1',
    });
    currentProj = rep1.project;
    currentRev = rep1.savedRevision;
    const armAfter1 = (currentProj.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter).parts.find(
      (p) => p.partId === armPart.partId,
    )!;
    // R030: explicit visualSource.assetId & visualSource.imageMapping MUST both update cleanly!
    expect(armAfter1.visualSource?.kind).toBe('image');
    if (armAfter1.visualSource?.kind === 'image') {
      expect(armAfter1.visualSource.assetId).toBe(rep1.newAssetId);
      const asset1 = currentProj.assets.find(
        (a): a is Extract<Project['assets'][number], { kind: 'image' }> => a.id === rep1.newAssetId && a.kind === 'image',
      )!;
      expect(armAfter1.visualSource.imageMapping.sourceWidth).toBe(asset1.width);
      expect(armAfter1.visualSource.imageMapping.sourceHeight).toBe(asset1.height);
    }

    // 3. SIMULATE FULL COLD RESTART: Discard JobService #1 & Draft #1 completely!
    //    Reopen project from disk, construct BRAND-NEW JobService #2 and BRAND-NEW Draft #2!
    const reopened1 = await projectService.open(created.projectRoot);
    currentProj = reopened1.project;
    const jobService2 = new AutoRigJobService({ disableWorkerThreads: true });
    const draft2 = await jobService2.prepareImageRig({
      project: currentProj,
      projectRoot: created.projectRoot,
      sourceAssetId,
      expectedRevision: currentRev,
      options: { includeSplitPreview: true, splitOptions: { enableInpainting: true } },
    });
    expect(draft2.draftId).not.toBe(draft1.draftId);

    // 4. Replace #2 using BRAND-NEW JobService #2 + BRAND-NEW Draft #2 (different crop origin & different operationId!)
    const origCrop = armPart.autoRigBaseline!.originalCrop!;
    const excludeEdge = { x: origCrop.x, y: origCrop.y, width: Math.max(6, Math.floor(origCrop.width * 0.25)), height: origCrop.height };
    const rep2 = await jobService2.regenerateAndReplaceSplitPart({
      draftId: draft2.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: armPart.partId,
      slot: armSlot,
      splitOptions: { enableInpainting: true, underlapRadiusPx: 2, maskExcludes: { [armSlot]: [excludeEdge] } },
      operationId: 'op-r029-replace-2-new-draft',
    });
    expect(rep2.alreadyCommitted).toBe(false);
    currentProj = rep2.project;
    currentRev = rep2.savedRevision;

    const charAfter2 = currentProj.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter;
    const armAfter2 = charAfter2.parts.find((p) => p.partId === armPart.partId)!;
    const skinAfter2 = charAfter2.bitmapSkins!.find((s) => s.partId === armPart.partId)!;
    // CRITICAL R029 assertion: ZERO drift across restart + new JobService + new draftId!
    const world2 = mapPt(armAfter2.restTransform, skinAfter2.vertices[0]!.u, skinAfter2.vertices[0]!.v);
    expect(world2.x).toBeCloseTo(expectedWorld0.x, 3);
    expect(world2.y).toBeCloseTo(expectedWorld0.y, 3);
    expect(armAfter2.restTransform.a).toBeCloseTo(cos, 3);
    expect(armAfter2.restTransform.b).toBeCloseTo(sin, 3);
    expect(skinAfter2.weights).toEqual(skinBefore.weights);

    // 5. Restore Original (#3) from BRAND-NEW JobService #2 + Draft #2 -> exact round-trip!
    const restored = await jobService2.regenerateAndReplaceSplitPart({
      draftId: draft2.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: armPart.partId,
      slot: armSlot,
      restoreOriginal: true,
      operationId: 'op-r029-restore-new-draft',
    });
    currentProj = restored.project;
    currentRev = restored.savedRevision;

    const reopenedFinal = await projectService.open(created.projectRoot);
    const finalChar = reopenedFinal.project.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter;
    const finalArm = finalChar.parts.find((p) => p.partId === armPart.partId)!;
    const finalSkin = finalChar.bitmapSkins!.find((s) => s.partId === armPart.partId)!;
    expect(finalArm.restTransform.a).toBeCloseTo(manualRest.a, 4);
    expect(finalArm.restTransform.b).toBeCloseTo(manualRest.b, 4);
    expect(finalArm.restTransform.tx).toBeCloseTo(manualRest.tx, 3);
    expect(finalArm.restTransform.ty).toBeCloseTo(manualRest.ty, 3);
    for (let i = 0; i < skinBefore.vertices.length; i += 1) {
      expect(finalSkin.vertices[i]!.u).toBeCloseTo(skinBefore.vertices[i]!.u, 4);
      expect(finalSkin.vertices[i]!.v).toBeCloseTo(skinBefore.vertices[i]!.v, 4);
    }

    // 6. R029 Shared Deduplicated Asset ID Isolation:
    //    Two DIFFERENT parts sharing the EXACT SAME deduplicated assetId with DIFFERENT part-scoped baselines!
    const otherPart = finalChar.parts.find((p) => p.partId !== armPart.partId)!;
    const sharedAssetId = finalArm.visualSource!.kind === 'image' ? finalArm.visualSource!.assetId : finalArm.assetId!;
    const sharedImgMap = finalArm.visualSource!.kind === 'image' ? finalArm.visualSource!.imageMapping : finalArm.imageMapping!;
    const dedupBaselineA = {
      crop: { x: 140, y: 80, width: sharedImgMap.sourceWidth, height: sharedImgMap.sourceHeight },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 20, ty: -80 },
    };
    const dedupBaselineB = {
      crop: { x: 30, y: 80, width: sharedImgMap.sourceWidth, height: sharedImgMap.sourceHeight },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: -90, ty: -80 },
    };
    currentProj = ProjectSchema.parse({
      ...reopenedFinal.project,
      characters: reopenedFinal.project.characters.map((c) =>
        c.id !== splitChar.id || c.mode !== 'adaptive-parts'
          ? c
          : {
              ...c,
              parts: c.parts.map((p) => {
                if (p.partId === armPart.partId) {
                  return { ...p, autoRigBaseline: dedupBaselineA };
                }
                if (p.partId === otherPart.partId) {
                  return {
                    ...p,
                    assetId: sharedAssetId,
                    imageMapping: sharedImgMap,
                    visualSource: undefined,
                    autoRigBaseline: dedupBaselineB,
                  };
                }
                return p;
              }),
            },
      ),
    });
    currentRev += 1;
    await projectService.save(created.projectRoot, currentProj, currentRev);

    const dedupReplaced = await jobService2.regenerateAndReplaceSplitPart({
      draftId: draft2.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: armPart.partId,
      slot: armSlot,
      splitOptions: { enableInpainting: true, underlapRadiusPx: 12 },
      operationId: 'op-r029-dedup-partA',
    });
    const dedupChar = dedupReplaced.project.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter;
    const dedupOtherAfter = dedupChar.parts.find((p) => p.partId === otherPart.partId)!;
    // Part B kept its own completely isolated baseline & shared assetId untouched!
    expect(dedupOtherAfter.assetId).toBe(sharedAssetId);
    expect(dedupOtherAfter.autoRigBaseline).toEqual(dedupBaselineB);

    // 7. R030 FLA Graphic guard: attempting single-part image replace on an `fla-graphic` part MUST reject!
    const fakeFlaPart = {
      ...finalArm,
      visualSource: { kind: 'fla-graphic' as const, animationId: '99999999-0000-4000-8000-000000000001' },
    };
    const projWithFlaPart = {
      ...dedupReplaced.project,
      characters: dedupReplaced.project.characters.map((c) =>
        c.id !== splitChar.id || c.mode !== 'adaptive-parts'
          ? c
          : { ...c, parts: c.parts.map((p) => (p.partId === armPart.partId ? fakeFlaPart : p)) },
      ),
    } as Project;
    await expect(
      jobService2.regenerateAndReplaceSplitPart({
        draftId: draft2.draftId,
        project: projWithFlaPart,
        projectRoot: created.projectRoot,
        baseRevision: dedupReplaced.savedRevision,
        assetImportService: importer,
        characterId: splitChar.id,
        partId: armPart.partId,
        slot: armSlot,
        operationId: 'op-r030-reject-fla',
      }),
    ).rejects.toThrow(/FLA Graphic/u);
  }, 30_000);

  it('R031: restores exact originally committed part asset & geometry across cold restart and divergent new-draft params/edits, protects reference, and rejects missing originals honestly', async () => {
    const dir = await makeTempDir('panda-autorig-r031-');
    const projectService = new ProjectService();
    const created = await projectService.create(path.join(dir, 'r031.pandastage'), {
      name: 'AutoRig R031 Exact Original Restore Test',
    });

    const pngPath = path.join(dir, 'hero_r031.png');
    await writeFile(pngPath, makeSyntheticCharacterPng(240, 320));

    let currentProj = created.project;
    let currentRev = 0;
    const importer = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot: () => ({ project: currentProj, revision: currentRev }),
    });

    const imported = await importer.importCandidates({
      projectRoot: created.projectRoot,
      project: currentProj,
      baseRevision: currentRev,
      candidates: [{ sourcePath: pngPath, declaredMimeType: 'image/png' }],
    });
    currentProj = imported.project;
    currentRev = imported.savedRevision;
    const sourceAssetId = imported.results[0]!.asset!.id;

    // 1. Materialize original character with NON-DEFAULT split params (`underlapRadiusPx: 14`)
    const jobService1 = new AutoRigJobService({ disableWorkerThreads: true });
    const draft1 = await jobService1.prepareImageRig({
      project: currentProj,
      projectRoot: created.projectRoot,
      sourceAssetId,
      expectedRevision: currentRev,
      options: { includeSplitPreview: true, splitOptions: { enableInpainting: true, underlapRadiusPx: 14 } },
    });
    const splitCommit = await jobService1.materializeSplitDraft({
      draftId: draft1.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterName: 'R031 精准原件角色',
      bindSkeleton: true,
      operationId: 'op-r031-initial-split',
    });
    currentProj = splitCommit.project;
    currentRev = splitCommit.savedRevision;

    const splitChar = currentProj.characters.find((c) => c.id === splitCommit.characterId) as AdaptivePartsCharacter;
    const armSlot = 'upperArm.R' as const;
    const armBone = splitChar.bones?.find((b) => b.semanticSlot === armSlot);
    expect(armBone).toBeDefined();
    const origArmPart = splitChar.parts.find((p) => p.partId === armBone?.partId)!;
    const origArmAssetId = origArmPart.assetId!;
    const origArmAsset = currentProj.assets.find(
      (a): a is Extract<Project['assets'][number], { kind: 'image' }> => a.id === origArmAssetId && a.kind === 'image',
    )!;
    const origArmBytes = await readFile(path.join(created.projectRoot, origArmAsset.relativePath));
    expect(origArmPart.autoRigBaseline?.originalAssetId).toBe(origArmAssetId);
    expect(origArmPart.autoRigBaseline?.originalImageMapping).toEqual(origArmPart.imageMapping);
    const origCrop = origArmPart.autoRigBaseline!.originalCrop!;
    const origRest = origArmPart.autoRigBaseline!.originalRestTransform!;

    // Apply manual transform (rotation + scale + offset) and attach bitmapSkin
    const rad = (25 * Math.PI) / 180;
    const cos = Math.cos(rad) * 1.1;
    const sin = Math.sin(rad) * 1.1;
    const manualRest = {
      a: cos,
      b: sin,
      c: -sin,
      d: cos,
      tx: origArmPart.restTransform.tx + 32,
      ty: origArmPart.restTransform.ty - 14,
    };
    currentProj = ProjectSchema.parse({
      ...currentProj,
      characters: currentProj.characters.map((c) =>
        c.id !== splitChar.id || c.mode !== 'adaptive-parts'
          ? c
          : {
              ...c,
              parts: c.parts.map((p) => (p.partId === origArmPart.partId ? { ...p, restTransform: manualRest } : p)),
            },
      ),
    });
    const skinGen = await jobService1.generateAndAttachBitmapSkin({
      project: currentProj,
      projectRoot: created.projectRoot,
      characterId: splitChar.id,
      partId: origArmPart.partId,
    });
    currentProj = skinGen.project;
    const skinBefore = (currentProj.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter).bitmapSkins!.find(
      (s) => s.partId === origArmPart.partId,
    )!;
    currentRev += 1;
    await projectService.save(created.projectRoot, currentProj, currentRev);

    // 2. Replace #1 in Draft #1 -> switches part away from origArmAssetId; referenceScanner MUST still protect origArmAssetId!
    const rep1 = await jobService1.regenerateAndReplaceSplitPart({
      draftId: draft1.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: origArmPart.partId,
      slot: armSlot,
      splitOptions: { enableInpainting: true, underlapRadiusPx: 4 },
      operationId: 'op-r031-replace-1',
    });
    currentProj = rep1.project;
    currentRev = rep1.savedRevision;
    expect(rep1.newAssetId).not.toBe(origArmAssetId);
    const refsToOrigAfterReplace = scanAssetReferences(currentProj, origArmAssetId);
    expect(refsToOrigAfterReplace.some((r) => r.path.includes('autoRigBaseline.originalAssetId'))).toBe(true);

    // 3. COLD RESTART: Discard JobService #1 & Draft #1 completely; reopen from disk and build Draft #2
    //    with DIVERGENT split params (`underlapRadiusPx: 2`) AND edited joints + mask!
    const reopened = await projectService.open(created.projectRoot);
    currentProj = reopened.project;
    const jobService2 = new AutoRigJobService({ disableWorkerThreads: true });
    const draft2 = await jobService2.prepareImageRig({
      project: currentProj,
      projectRoot: created.projectRoot,
      sourceAssetId,
      expectedRevision: currentRev,
      options: { includeSplitPreview: true, splitOptions: { enableInpainting: true, underlapRadiusPx: 2 } },
    });
    const draft2ArmBone = draft2.plannedBones.find((b) => b.semanticSlot === armSlot)!;
    const editedDraft2 = await jobService2.editDraft(draft2.draftId, {
      jointEdits: [
        {
          key: draft2ArmBone.key,
          worldTail: { x: draft2ArmBone.worldTail.x + 18, y: draft2ArmBone.worldTail.y + 12 },
        },
      ],
      splitOptions: {
        enableInpainting: true,
        underlapRadiusPx: 2,
        maskExcludes: {
          [armSlot]: [{ x: origCrop.x, y: origCrop.y, width: Math.max(8, Math.floor(origCrop.width * 0.3)), height: origCrop.height }],
        },
      },
      recomputeSplit: true,
    });
    // Confirm Draft #2's split genuinely differs from the original committed split!
    const draft2SplitArm = editedDraft2.splitResult?.parts.find((p) => p.slot === armSlot);
    expect(draft2SplitArm).toBeDefined();
    expect(draft2SplitArm?.crop).not.toEqual(origCrop);

    // Replace #2 on divergent Draft #2 -> originalAssetId & originalCrop MUST remain untouched!
    const rep2 = await jobService2.regenerateAndReplaceSplitPart({
      draftId: draft2.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: origArmPart.partId,
      slot: armSlot,
      operationId: 'op-r031-replace-2',
    });
    currentProj = rep2.project;
    currentRev = rep2.savedRevision;
    const armAfter2 = (currentProj.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter).parts.find(
      (p) => p.partId === origArmPart.partId,
    )!;
    expect(armAfter2.autoRigBaseline?.originalAssetId).toBe(origArmAssetId);
    expect(armAfter2.autoRigBaseline?.originalCrop).toEqual(origCrop);
    expect(armAfter2.autoRigBaseline?.originalRestTransform).toEqual(origRest);

    // R035: An asset ID alone cannot prove the original mapping or geometry.
    for (const field of ['originalRestTransform', 'originalCrop', 'originalImageMapping', 'wrongSize'] as const) {
      const incomplete = structuredClone(currentProj);
      const role = incomplete.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter;
      const baseline = role.parts.find((p) => p.partId === origArmPart.partId)!.autoRigBaseline!;
      if (field === 'wrongSize') {
        baseline.originalImageMapping!.exportScale = 2;
      } else {
        delete baseline[field];
      }
      await expect(jobService2.regenerateAndReplaceSplitPart({
        draftId: draft2.draftId,
        project: ProjectSchema.parse(incomplete),
        projectRoot: created.projectRoot,
        baseRevision: currentRev,
        assetImportService: importer,
        characterId: splitChar.id,
        partId: origArmPart.partId,
        slot: armSlot,
        restoreOriginal: true,
        operationId: `op-r035-incomplete-${field}`,
      })).rejects.toThrow(/无法精确恢复原始分件/u);
    }
    expect((await projectService.open(created.projectRoot)).project.characters).toEqual(currentProj.characters);

    // 4. Stale-revision atomic rollback check on restoreOriginal -> fails cleanly, leaves project untouched!
    await expect(
      jobService2.regenerateAndReplaceSplitPart({
        draftId: draft2.draftId,
        project: currentProj,
        projectRoot: created.projectRoot,
        baseRevision: currentRev - 1,
        assetImportService: importer,
        characterId: splitChar.id,
        partId: origArmPart.partId,
        slot: armSlot,
        restoreOriginal: true,
        operationId: 'op-r031-restore-stale',
      }),
    ).rejects.toThrow();

    // 5. Execute restoreOriginal on DIVERGENT Draft #2 -> MUST restore exact original committed asset & geometry!
    const restored = await jobService2.regenerateAndReplaceSplitPart({
      draftId: draft2.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: origArmPart.partId,
      slot: armSlot,
      restoreOriginal: true,
      operationId: 'op-r031-restore-exact',
    });
    expect(restored.newAssetId).toBe(origArmAssetId);
    currentProj = restored.project;
    currentRev = restored.savedRevision;

    const reopenedRestored = await projectService.open(created.projectRoot);
    const finalChar = reopenedRestored.project.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter;
    const finalArm = finalChar.parts.find((p) => p.partId === origArmPart.partId)!;
    const finalSkin = finalChar.bitmapSkins!.find((s) => s.partId === origArmPart.partId)!;
    const restoredAsset = reopenedRestored.project.assets.find(
      (a): a is Extract<Project['assets'][number], { kind: 'image' }> => a.id === finalArm.assetId && a.kind === 'image',
    )!;
    const restoredBytes = await readFile(path.join(created.projectRoot, restoredAsset.relativePath));
    expect(finalArm.assetId).toBe(origArmAssetId);
    expect(Buffer.compare(restoredBytes, origArmBytes)).toBe(0);
    expect(finalArm.autoRigBaseline?.crop).toEqual(origCrop);
    expect(finalArm.autoRigBaseline?.restTransform).toEqual(origRest);
    expect(finalArm.restTransform.a).toBeCloseTo(manualRest.a, 4);
    expect(finalArm.restTransform.b).toBeCloseTo(manualRest.b, 4);
    expect(finalArm.restTransform.tx).toBeCloseTo(manualRest.tx, 3);
    expect(finalArm.restTransform.ty).toBeCloseTo(manualRest.ty, 3);
    for (let i = 0; i < skinBefore.vertices.length; i += 1) {
      expect(finalSkin.vertices[i]!.u).toBeCloseTo(skinBefore.vertices[i]!.u, 4);
      expect(finalSkin.vertices[i]!.v).toBeCloseTo(skinBefore.vertices[i]!.v, 4);
    }
    expect(finalSkin.weights).toEqual(skinBefore.weights);

    // 6. Negative path A: Legacy part without persisted originalAssetId in a brand-new draft MUST reject honestly
    //    instead of faking an approximate regeneration!
    const projWithoutOrigRef = ProjectSchema.parse({
      ...currentProj,
      characters: currentProj.characters.map((c) =>
        c.id !== splitChar.id || c.mode !== 'adaptive-parts'
          ? c
          : {
              ...c,
              parts: c.parts.map((p) => {
                if (p.partId !== origArmPart.partId || !p.autoRigBaseline) return p;
                const legacyBaseline = { ...p.autoRigBaseline };
                delete legacyBaseline.originalAssetId;
                delete legacyBaseline.originalRestTransform;
                return { ...p, autoRigBaseline: legacyBaseline };
              }),
            },
      ),
    });
    currentProj = projWithoutOrigRef;
    currentRev += 1;
    await projectService.save(created.projectRoot, currentProj, currentRev);
    await expect(
      jobService2.regenerateAndReplaceSplitPart({
        draftId: draft2.draftId,
        project: currentProj,
        projectRoot: created.projectRoot,
        baseRevision: currentRev,
        assetImportService: importer,
        characterId: splitChar.id,
        partId: origArmPart.partId,
        slot: armSlot,
        restoreOriginal: true,
        operationId: 'op-r031-missing-ref',
      }),
    ).rejects.toThrow(/无法精确恢复原始分件/u);

    // R033: Identical crop bounds cannot establish the identity of a legacy image.
    const legacyRequest = {
      draftId: draft2.draftId,
      projectRoot: created.projectRoot,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: origArmPart.partId,
      slot: armSlot,
    };
    // A simultaneous restore without an operation ID cannot reuse the regeneration receipt.
    const request = { ...legacyRequest, project: currentProj, baseRevision: currentRev };
    const [regenerated] = await Promise.all([
      jobService2.regenerateAndReplaceSplitPart(request),
      expect(jobService2.regenerateAndReplaceSplitPart({ ...request, restoreOriginal: true }))
        .rejects.toThrow(/无法精确恢复原始分件/u),
    ]);
    currentProj = regenerated.project;
    currentRev = regenerated.savedRevision;
    const legacyRole = currentProj.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter;
    const afterRegen = legacyRole.parts.find((p) => p.partId === origArmPart.partId)!.autoRigBaseline!;
    expect(afterRegen.originalAssetId).toBeUndefined();
    expect(afterRegen.originalRestTransform).toBeUndefined();
    await expect(jobService2.regenerateAndReplaceSplitPart({
      ...legacyRequest, project: currentProj, baseRevision: currentRev,
      restoreOriginal: true, operationId: 'op-r033-restore',
    })).rejects.toThrow(/无法精确恢复原始分件/u);

    // 7. Negative path B: Missing/deleted original asset file on disk MUST reject restore honestly,
    //    leave current part untouched, AND NOT block normal non-restore regeneration!
    currentProj = reopenedRestored.project;
    currentRev += 1;
    await projectService.save(created.projectRoot, currentProj, currentRev);
    const rep3 = await jobService2.regenerateAndReplaceSplitPart({
      draftId: draft2.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: origArmPart.partId,
      slot: armSlot,
      splitOptions: { enableInpainting: true, underlapRadiusPx: 6 },
      operationId: 'op-r031-replace-before-delete',
    });
    currentProj = rep3.project;
    currentRev = rep3.savedRevision;
    await unlink(path.join(created.projectRoot, origArmAsset.relativePath));
    await expect(
      jobService2.regenerateAndReplaceSplitPart({
        draftId: draft2.draftId,
        project: currentProj,
        projectRoot: created.projectRoot,
        baseRevision: currentRev,
        assetImportService: importer,
        characterId: splitChar.id,
        partId: origArmPart.partId,
        slot: armSlot,
        restoreOriginal: true,
        operationId: 'op-r031-missing-file',
      }),
    ).rejects.toThrow(/缺失或已损坏/u);

    // Normal non-restore regeneration STILL works cleanly!
    const repAfterMissingOrig = await jobService2.regenerateAndReplaceSplitPart({
      draftId: draft2.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: origArmPart.partId,
      slot: armSlot,
      splitOptions: { enableInpainting: true, underlapRadiusPx: 8 },
      operationId: 'op-r031-normal-regen-unblocked',
    });
    expect(repAfterMissingOrig.alreadyCommitted).toBe(false);
  }, 30_000);

  it('R032: builds full-frame imageMapping for newly generated PNGs when old part has partial crop matching new sourceWidth/sourceHeight (explicit visualSource & legacy), while R031 restore preserves authentic original crop mapping', async () => {
    const dir = await makeTempDir('panda-autorig-r032-');
    const projectService = new ProjectService();
    const created = await projectService.create(path.join(dir, 'r032.pandastage'), {
      name: 'AutoRig R032 Partial Crop Mapping Replace Test',
    });

    const pngPath = path.join(dir, 'hero_r032.png');
    await writeFile(pngPath, makeSyntheticCharacterPng(240, 320));

    let currentProj = created.project;
    let currentRev = 0;
    const importer = new AssetImportService({
      projectService,
      getCurrentProjectSnapshot: () => ({ project: currentProj, revision: currentRev }),
    });

    const imported = await importer.importCandidates({
      projectRoot: created.projectRoot,
      project: currentProj,
      baseRevision: currentRev,
      candidates: [{ sourcePath: pngPath, declaredMimeType: 'image/png' }],
    });
    currentProj = imported.project;
    currentRev = imported.savedRevision;
    const sourceAssetId = imported.results[0]!.asset!.id;

    const jobService1 = new AutoRigJobService({ disableWorkerThreads: true });
    const draft1 = await jobService1.prepareImageRig({
      project: currentProj,
      projectRoot: created.projectRoot,
      sourceAssetId,
      expectedRevision: currentRev,
      options: { includeSplitPreview: true, splitOptions: { enableInpainting: true } },
    });
    const splitCommit = await jobService1.materializeSplitDraft({
      draftId: draft1.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterName: 'R032 特殊裁剪换源角色',
      bindSkeleton: true,
      operationId: 'op-r032-split',
    });
    currentProj = splitCommit.project;
    currentRev = splitCommit.savedRevision;

    const splitChar = currentProj.characters.find((c) => c.id === splitCommit.characterId) as AdaptivePartsCharacter;
    const rightSlot = 'upperArm.R' as const;
    const leftSlot = 'upperArm.L' as const;
    const rightBone = splitChar.bones?.find((b) => b.semanticSlot === rightSlot);
    const leftBone = splitChar.bones?.find((b) => b.semanticSlot === leftSlot);
    expect(rightBone).toBeDefined();
    expect(leftBone).toBeDefined();
    const rightPart = splitChar.parts.find((p) => p.partId === rightBone?.partId)!;
    const leftPart = splitChar.parts.find((p) => p.partId === leftBone?.partId)!;

    // Exact dimensions that `regenerateAndReplaceSplitPart` will generate for each slot:
    const rightExpectedW = rightPart.imageMapping!.sourceWidth;
    const rightExpectedH = rightPart.imageMapping!.sourceHeight;
    const leftExpectedW = leftPart.imageMapping!.sourceWidth;
    const leftExpectedH = leftPart.imageMapping!.sourceHeight;

    // Create a genuine smaller partial-crop PNG (`cropW x cropH`, strictly smaller than expected standalone PNG)
    const cropW = Math.max(12, Math.floor(Math.min(rightExpectedW, leftExpectedW) * 0.5));
    const cropH = Math.max(12, Math.floor(Math.min(rightExpectedH, leftExpectedH) * 0.5));
    const croppedPngPath = path.join(dir, 'cropped_part.png');
    await writeFile(croppedPngPath, makeSyntheticCharacterPng(cropW, cropH));
    const importedCrop = await importer.importCandidates({
      projectRoot: created.projectRoot,
      project: currentProj,
      baseRevision: currentRev,
      candidates: [{ sourcePath: croppedPngPath, declaredMimeType: 'image/png' }],
    });
    currentProj = importedCrop.project;
    currentRev = importedCrop.savedRevision;
    const croppedAssetId = importedCrop.results[0]!.asset!.id;

    // Construct the EXACT R032 trigger condition (valid in ProjectSchema!):
    // - sourceWidth/sourceHeight EQUAL the newly generated PNG's dimensions
    // - crop=(0, 0, cropW, cropH) (non-full crop, zero origin), exportScale=1
    // - actual cropped asset size = cropW x cropH
    const rightPartialMapping = {
      sourceWidth: rightExpectedW,
      sourceHeight: rightExpectedH,
      crop: { x: 0, y: 0, width: cropW, height: cropH },
      exportScale: 1,
    };
    const leftPartialMapping = {
      sourceWidth: leftExpectedW,
      sourceHeight: leftExpectedH,
      crop: { x: 0, y: 0, width: cropW, height: cropH },
      exportScale: 1,
    };
    const manualRightRest = {
      a: 1.05,
      b: 0.12,
      c: -0.12,
      d: 1.05,
      tx: rightPart.restTransform.tx + 24,
      ty: rightPart.restTransform.ty - 10,
    };

    // Configure rightPart as explicit-only `visualSource`, leftPart as legacy `assetId + imageMapping`
    currentProj = ProjectSchema.parse({
      ...currentProj,
      characters: currentProj.characters.map((c) =>
        c.id !== splitChar.id || c.mode !== 'adaptive-parts'
          ? c
          : {
              ...c,
              parts: c.parts.map((p) => {
                if (p.partId === rightPart.partId) {
                  const restPart = { ...p };
                  delete restPart.assetId;
                  delete restPart.imageMapping;
                  delete restPart.autoRigBaseline;
                  return {
                    ...restPart,
                    visualSource: {
                      kind: 'image' as const,
                      assetId: croppedAssetId,
                      imageMapping: rightPartialMapping,
                    },
                    restTransform: manualRightRest,
                  };
                }
                if (p.partId === leftPart.partId) {
                  const restPart = { ...p };
                  delete restPart.visualSource;
                  delete restPart.autoRigBaseline;
                  return {
                    ...restPart,
                    assetId: croppedAssetId,
                    imageMapping: leftPartialMapping,
                  };
                }
                return p;
              }),
            },
      ),
    });
    currentRev += 1;
    await projectService.save(created.projectRoot, currentProj, currentRev);

    // 1. Replace explicit `visualSource` part -> new PNG has size rightExpectedW x rightExpectedH!
    //    Previously failed ProjectSchema validation by keeping old partial crop (cropW x cropH)!
    const repRight = await jobService1.regenerateAndReplaceSplitPart({
      draftId: draft1.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: rightPart.partId,
      slot: rightSlot,
      operationId: 'op-r032-replace-explicit',
    });
    currentProj = repRight.project;
    currentRev = repRight.savedRevision;

    const reopenedAfterRight = await projectService.open(created.projectRoot);
    const charAfterRight = reopenedAfterRight.project.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter;
    const rightAfter = charAfterRight.parts.find((p) => p.partId === rightPart.partId)!;
    const rightNewAsset = reopenedAfterRight.project.assets.find(
      (a): a is Extract<Project['assets'][number], { kind: 'image' }> => a.id === repRight.newAssetId && a.kind === 'image',
    )!;
    expect(rightNewAsset.width).toBe(rightExpectedW);
    expect(rightNewAsset.height).toBe(rightExpectedH);
    expect(rightAfter.visualSource).toEqual({
      kind: 'image',
      assetId: rightNewAsset.id,
      imageMapping: {
        sourceWidth: rightNewAsset.width,
        sourceHeight: rightNewAsset.height,
        crop: { x: 0, y: 0, width: rightNewAsset.width, height: rightNewAsset.height },
        exportScale: 1,
      },
    });
    expect(rightAfter.assetId).toBeUndefined();
    expect(rightAfter.imageMapping).toBeUndefined();
    expect(rightAfter.autoRigBaseline?.originalAssetId).toBe(croppedAssetId);
    expect(rightAfter.autoRigBaseline?.originalImageMapping).toEqual(rightPartialMapping);
    expect(rightAfter.restTransform).toEqual(manualRightRest);

    // 2. Replace legacy `assetId + imageMapping` part -> new PNG has size leftExpectedW x leftExpectedH!
    const repLeft = await jobService1.regenerateAndReplaceSplitPart({
      draftId: draft1.draftId,
      project: currentProj,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: leftPart.partId,
      slot: leftSlot,
      operationId: 'op-r032-replace-legacy',
    });
    currentProj = repLeft.project;
    currentRev = repLeft.savedRevision;

    const reopenedAfterLeft = await projectService.open(created.projectRoot);
    const charAfterLeft = reopenedAfterLeft.project.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter;
    const leftAfter = charAfterLeft.parts.find((p) => p.partId === leftPart.partId)!;
    const leftNewAsset = reopenedAfterLeft.project.assets.find(
      (a): a is Extract<Project['assets'][number], { kind: 'image' }> => a.id === repLeft.newAssetId && a.kind === 'image',
    )!;
    expect(leftNewAsset.width).toBe(leftExpectedW);
    expect(leftNewAsset.height).toBe(leftExpectedH);
    expect(leftAfter.assetId).toBe(leftNewAsset.id);
    expect(leftAfter.imageMapping).toEqual({
      sourceWidth: leftNewAsset.width,
      sourceHeight: leftNewAsset.height,
      crop: { x: 0, y: 0, width: leftNewAsset.width, height: leftNewAsset.height },
      exportScale: 1,
    });
    expect(leftAfter.autoRigBaseline?.originalAssetId).toBe(croppedAssetId);
    expect(leftAfter.autoRigBaseline?.originalImageMapping).toEqual(leftPartialMapping);

    // 3. R031 + R032 interplay: Cold restart + brand-new draft restore of rightPart MUST restore
    //    the authentic original cropped asset AND its authentic partial `rightPartialMapping`
    //    (never blindly applying a full-frame generated-PNG mapping)!
    const jobService2 = new AutoRigJobService({ disableWorkerThreads: true });
    const draft2 = await jobService2.prepareImageRig({
      project: reopenedAfterLeft.project,
      projectRoot: created.projectRoot,
      sourceAssetId,
      expectedRevision: currentRev,
      options: { includeSplitPreview: true, splitOptions: { enableInpainting: true, underlapRadiusPx: 2 } },
    });
    const restoredRight = await jobService2.regenerateAndReplaceSplitPart({
      draftId: draft2.draftId,
      project: reopenedAfterLeft.project,
      projectRoot: created.projectRoot,
      baseRevision: currentRev,
      assetImportService: importer,
      characterId: splitChar.id,
      partId: rightPart.partId,
      slot: rightSlot,
      restoreOriginal: true,
      operationId: 'op-r032-restore-original-partial-crop',
    });
    expect(restoredRight.newAssetId).toBe(croppedAssetId);

    const reopenedFinal = await projectService.open(created.projectRoot);
    const finalChar = reopenedFinal.project.characters.find((c) => c.id === splitChar.id) as AdaptivePartsCharacter;
    const finalRight = finalChar.parts.find((p) => p.partId === rightPart.partId)!;
    expect(finalRight.visualSource).toEqual({
      kind: 'image',
      assetId: croppedAssetId,
      imageMapping: rightPartialMapping,
    });
    expect(finalRight.restTransform).toEqual(manualRightRest);
  }, 30_000);
});
