import { mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyUniversalMotionRetarget,
  captureUniversalMotion,
  evaluateShotAtTime,
  resolveLayerVisualParts,
  type AdaptivePartsCharacter,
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
  });
});
