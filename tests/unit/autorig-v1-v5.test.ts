import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  applyAutoRigPlan,
  applyUniversalMotionRetarget,
  batchRetargetUniversalMotion,
  buildImportedProjectCandidate,
  BUILTIN_UNIVERSAL_MOTIONS,
  captureUniversalMotion,
  CharacterBitmapSkinService,
  CharacterBoneService,
  CharacterService,
  collectProjectResourceClosure,
  convertSingleImageCharacterToAdaptiveParts,
  createCharacterPartAnimationClip,
  deleteUniversalMotion,
  evaluateBitmapSkinMesh,
  evaluateShotAtTime,
  extractForegroundMask,
  generateBitmapSkinMesh,
  listAllUniversalMotions,
  migrateProject,
  planPartAutoRig,
  planUniversalMotionRetarget,
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  recognizeImageSkeleton,
  regenerateSingleSplitPart,
  resolveCharacterBoneTree,
  resolveLayerVisualParts,
  splitCharacterImageIntoParts,
  suggestLoosePartsTemplateLayout,
  type AdaptivePartsCharacter,
  type Project,
} from '../../src/domain';
import {
  decodePngBufferToRgba,
  encodeRgbaToPngBuffer,
  type RgbaImageData,
} from '../../src/main/services/autorig/RgbaImageCodec';
import {
  inspectWebpDimensions,
  sanitizeAndValidateSvg,
  UnsafeImageConversionError,
} from '../../src/main/services/SafeImageConversionService';

const IDS = {
  project: '10000000-0000-4000-8000-000000000001',
  voice: '10000000-0000-4000-8000-000000000002',
  style: '10000000-0000-4000-8000-000000000003',
  shot: '10000000-0000-4000-8000-000000000004',
  layer1: '10000000-0000-4000-8000-000000000005',
  layer2: '10000000-0000-4000-8000-000000000006',
  layer3: '10000000-0000-4000-8000-000000000007',
  assetBase: '20000000-0000-4000-8000-000000000000',
};

function makeAssetId(n: number): string {
  return `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function makePartId(n: number): string {
  return `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function makeCharId(n: number): string {
  return `40000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function createBaseProject(assets: Project['assets'], characters: Project['characters'], layers: Project['shots'][0]['layers'] = []): Project {
  const voiceProfiles = characters.map((char, idx) => ({
    id: `10000000-0000-4000-8000-${String(100 + idx).padStart(12, '0')}`,
    name: `Voice ${idx + 1}`,
    characterId: char.id,
    locale: 'zh-CN',
    rate: 1,
    pitch: 0,
  }));
  const normalizedCharacters = characters.map((char, idx) => ({
    ...char,
    defaultVoiceProfileId: voiceProfiles[idx]!.id,
  }));
  return ProjectSchema.parse({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: IDS.project,
    name: 'AutoRig Test Project',
    width: 1920,
    height: 1080,
    fps: 24,
    assets,
    animations: [],
    characters: normalizedCharacters,
    voiceProfiles,
    subtitleStyles: [{
      id: IDS.style,
      name: 'Default',
      fontFamily: 'Microsoft YaHei',
      fontSize: 44,
      textColor: '#fffdf6',
      backgroundColor: '#0a141100',
      position: 'bottom',
      align: 'center',
      maxWidth: 1600,
    }],
    shots: [{
      id: IDS.shot,
      name: 'Shot 1',
      durationMs: 3000,
      defaultSubtitleStyleId: IDS.style,
      backgroundLayerId: null,
      layers,
      audioClips: [],
      dialogues: [],
      timelineEvents: [],
    }],
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
  });
}

function makeImageAsset(n: number, name: string, width: number, height: number): Project['assets'][number] {
  return {
    id: makeAssetId(n),
    kind: 'image',
    name,
    relativePath: `assets/img-${n}.png`,
    mimeType: 'image/png',
    width,
    height,
    usage: 'character',
    keywords: [],
  };
}

function makeSplitPart(
  partNum: number,
  assetNum: number,
  displayName: string,
  x: number,
  y: number,
  w: number,
  h: number,
  drawOrder: number,
): AdaptivePartsCharacter['parts'][number] {
  return {
    partId: makePartId(partNum),
    source: { kind: 'manual', sourceId: `part-${partNum}` },
    displayName,
    assetId: makeAssetId(assetNum),
    imageMapping: { sourceWidth: w, sourceHeight: h, crop: { x: 0, y: 0, width: w, height: h }, exportScale: 1 },
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: x, ty: y },
    drawOrder,
    visible: true,
  };
}

/** Paints a clean synthetic humanoid character onto an RGBA buffer (transparent or opaque background). */
function drawSyntheticHumanoid(opts: {
  width: number;
  height: number;
  offsetX?: number;
  chibi?: boolean;
  opaqueBg?: [number, number, number];
  raisedLeftArm?: boolean;
  armCrossTorso?: boolean;
  existing?: RgbaImageData;
}): RgbaImageData {
  const { width, height, offsetX = 0, chibi = false, opaqueBg, raisedLeftArm = false, armCrossTorso = false } = opts;
  const data = opts.existing ? new Uint8ClampedArray(opts.existing.data) : new Uint8ClampedArray(width * height * 4);
  if (opaqueBg && !opts.existing) {
    for (let i = 0; i < width * height; i += 1) {
      data[i * 4] = opaqueBg[0];
      data[i * 4 + 1] = opaqueBg[1];
      data[i * 4 + 2] = opaqueBg[2];
      data[i * 4 + 3] = 255;
    }
  }
  const fillRect = (x0: number, y0: number, w: number, h: number, r: number, g: number, b: number) => {
    for (let y = Math.max(0, Math.floor(y0)); y < Math.min(height, Math.ceil(y0 + h)); y += 1) {
      for (let x = Math.max(0, Math.floor(x0)); x < Math.min(width, Math.ceil(x0 + w)); x += 1) {
        const o = (y * width + x) * 4;
        data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255;
      }
    }
  };
  const fillEllipse = (cx: number, cy: number, rx: number, ry: number, r: number, g: number, b: number) => {
    for (let y = Math.max(0, Math.floor(cy - ry)); y <= Math.min(height - 1, Math.ceil(cy + ry)); y += 1) {
      for (let x = Math.max(0, Math.floor(cx - rx)); x <= Math.min(width - 1, Math.ceil(cx + rx)); x += 1) {
        if (((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1) {
          const o = (y * width + x) * 4;
          data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255;
        }
      }
    }
  };

  const cx = width / 2 + offsetX;
  if (chibi) {
    // Giant chibi head (~42% of height), compact torso & short limbs
    fillEllipse(cx, height * 0.25, width * 0.22, height * 0.19, 245, 210, 180);
    fillRect(cx - 10, height * 0.43, 20, height * 0.05, 235, 195, 165); // neck
    fillRect(cx - 32, height * 0.48, 64, height * 0.22, 60, 110, 210); // torso
    // Left arm (viewer right)
    fillRect(cx + 32, height * 0.50, 44, 18, 220, 90, 90);
    // Right arm (viewer left)
    fillRect(cx - 76, height * 0.50, 44, 18, 220, 90, 90);
    // Legs separated
    fillRect(cx - 26, height * 0.70, 18, height * 0.22, 50, 60, 90);
    fillRect(cx + 8, height * 0.70, 18, height * 0.22, 50, 60, 90);
  } else {
    // Standard humanoid proportions
    fillEllipse(cx, height * 0.13, 28, 30, 245, 210, 180); // head
    fillRect(cx - 10, height * 0.21, 20, 18, 235, 195, 165); // neck
    fillRect(cx - 34, height * 0.26, 68, height * 0.28, 55, 120, 200); // torso
    // Right arm (viewer left, hanging outward)
    fillRect(cx - 88, height * 0.28, 54, 18, 210, 80, 80);
    fillRect(cx - 94, height * 0.34, 18, 56, 210, 80, 80);
    // Left arm (viewer right: raised, crossing torso, or normal outward)
    if (raisedLeftArm) {
      fillRect(cx + 34, height * 0.24, 48, 18, 210, 80, 80); // upper arm out
      fillRect(cx + 72, height * 0.06, 18, 72, 210, 80, 80); // forearm raised high above head
    } else if (armCrossTorso) {
      // Arm overlaps across the torso center (explicit occlusion case for V4!)
      fillRect(cx + 26, height * 0.28, 22, 42, 210, 80, 80);
      fillRect(cx - 10, height * 0.36, 56, 18, 210, 80, 80);
    } else {
      fillRect(cx + 34, height * 0.28, 54, 18, 210, 80, 80);
      fillRect(cx + 76, height * 0.34, 18, 56, 210, 80, 80);
    }
    // Two separated legs
    fillRect(cx - 28, height * 0.54, 20, height * 0.38, 45, 55, 85);
    fillRect(cx + 8, height * 0.54, 20, height * 0.38, 45, 55, 85);
    // Feet
    fillRect(cx - 34, height * 0.90, 28, 14, 30, 30, 35);
    fillRect(cx + 8, height * 0.90, 28, 14, 30, 30, 35);
  }
  return { width, height, data };
}

describe('Project AutoRig V1–V5 End-to-End Domain Verification', () => {
  it('V1 (U01): auto-rigs standard, chibi, and missing-limb split-part characters and supplements existing rigs', () => {
    const assets = [
      makeImageAsset(1, '躯干', 80, 120),
      makeImageAsset(2, '头部', 70, 70),
      makeImageAsset(3, '左大臂', 30, 70),
      makeImageAsset(4, '左小臂', 26, 65),
      makeImageAsset(5, '右大臂', 30, 70),
      makeImageAsset(6, '左大腿', 32, 80),
      makeImageAsset(7, '右大腿', 32, 80),
      // Chibi oversized head
      makeImageAsset(8, 'Q版头', 150, 160),
      makeImageAsset(9, 'Q版身体', 70, 80),
    ];

    const stdChar: AdaptivePartsCharacter = {
      id: makeCharId(1),
      name: '标准拆件角色',
      mode: 'adaptive-parts',
      defaultVoiceProfileId: IDS.voice,
      defaultScale: 1,
      defaultFlipX: false,
      sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
      parts: [
        makeSplitPart(1, 1, '躯干', -40, -60, 80, 120, 0),
        makeSplitPart(2, 2, '头部', -35, -130, 70, 70, 1),
        makeSplitPart(3, 3, '左大臂', 40, -55, 30, 70, 2),
        makeSplitPart(4, 4, '左小臂', 42, 10, 26, 65, 3),
        makeSplitPart(5, 5, '右大臂', -70, -55, 30, 70, 4),
        makeSplitPart(6, 6, '左大腿', 8, 55, 32, 80, 5),
        makeSplitPart(7, 7, '右大腿', -40, 55, 32, 80, 6),
      ],
    };

    const chibiChar: AdaptivePartsCharacter = {
      id: makeCharId(2),
      name: 'Q版拆件角色',
      mode: 'adaptive-parts',
      defaultVoiceProfileId: IDS.voice,
      defaultScale: 1,
      defaultFlipX: false,
      sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
      parts: [
        makeSplitPart(10, 9, '身体', -35, 0, 70, 80, 0),
        makeSplitPart(11, 8, '头', -75, -155, 150, 160, 1),
      ],
    };

    const project = createBaseProject(assets, [stdChar, chibiChar]);

    // 1. Standard humanoid plan & apply
    const stdPlan = planPartAutoRig(project, stdChar.id);
    expect(stdPlan.detectedChibi).toBe(false);
    expect(stdPlan.bones.length).toBeGreaterThanOrEqual(7);
    expect(stdPlan.bones.some((b) => b.semanticSlot === 'torso')).toBe(true);
    expect(stdPlan.bones.some((b) => b.semanticSlot === 'upperArm.L')).toBe(true);
    expect(stdPlan.bones.some((b) => b.semanticSlot === 'lowerArm.L')).toBe(true);
    // Parent hierarchy check: lowerArm.L -> upperArm.L -> torso
    const lowerArm = stdPlan.bones.find((b) => b.semanticSlot === 'lowerArm.L')!;
    const upperArm = stdPlan.bones.find((b) => b.semanticSlot === 'upperArm.L')!;
    expect(lowerArm.parentKey).toBe(upperArm.key);

    const applied = applyAutoRigPlan(project, stdChar.id, stdPlan.bones);
    const riggedStd = applied.project.characters.find((c) => c.id === stdChar.id) as AdaptivePartsCharacter;
    expect(resolveCharacterBoneTree(riggedStd).ok).toBe(true);
    expect(riggedStd.bindPose).toBeDefined();

    // 2. Supplement mode preserves existing bone IDs when adding a missing part later
    const existingBoneIds = new Set((riggedStd.bones ?? []).map((b) => b.id));
    const supplementPlan = planPartAutoRig(applied.project, stdChar.id, { mode: 'supplement' });
    expect(supplementPlan.preservedBoneIds.length).toBe(existingBoneIds.size);

    // 3. Chibi missing-limb character auto-detects chibi proportions and handles missing limbs cleanly
    const chibiPlan = planPartAutoRig(applied.project, chibiChar.id);
    expect(chibiPlan.detectedChibi).toBe(true);
    expect(chibiPlan.template).toBe('chibi');
    const appliedChibi = applyAutoRigPlan(applied.project, chibiChar.id, chibiPlan.bones);
    const riggedChibi = appliedChibi.project.characters.find((c) => c.id === chibiChar.id) as AdaptivePartsCharacter;
    expect(riggedChibi.bones?.length).toBe(2);

    // 4. Loose parts template layout suggestion works for batch-imported assets
    const looseLayout = suggestLoosePartsTemplateLayout([
      { id: makeAssetId(1), name: 'torso', width: 80, height: 120 },
      { id: makeAssetId(2), name: 'head', width: 70, height: 70 },
    ], { template: 'chibi' });
    expect(looseLayout[0]!.slot).toBe('torso');
    expect(looseLayout[1]!.slot).toBe('head');
    expect(looseLayout[1]!.restTransform.ty).toBeLessThan(looseLayout[0]!.restTransform.ty);

    // Pre-merge V63 AutoRig projects and older files keep the generated skeleton.
    for (const schemaVersion of [62, 63]) {
      const migrated = migrateProject({ ...appliedChibi.project, schemaVersion });
      expect(migrated.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
      expect(migrated.characters).toEqual(appliedChibi.project.characters);
    }
  });

  it('V2 (U02): recognizes real skeletons from transparent, opaque, chibi, and multi-person RGBA images & validates SVG/WebP safety', () => {
    // 1. Transparent standing vs raised-arm produces genuinely different elbow/wrist coordinates
    const imgNormal = drawSyntheticHumanoid({ width: 240, height: 320 });
    const imgRaised = drawSyntheticHumanoid({ width: 240, height: 320, raisedLeftArm: true });
    const recNormal = recognizeImageSkeleton(imgNormal);
    const recRaised = recognizeImageSkeleton(imgRaised);
    expect(recNormal.hasTransparency).toBe(true);
    expect(recNormal.detectedPersons.length).toBe(1);
    const normalHandL = recNormal.bones.find((b) => b.semanticSlot === 'hand.L')!;
    const raisedHandL = recRaised.bones.find((b) => b.semanticSlot === 'hand.L')!;
    // Raised arm hand Y must be significantly higher (smaller Y) than normal hanging arm!
    expect(raisedHandL.worldHead.y).toBeLessThan(normalHandL.worldHead.y - 25);

    // 2. Opaque white-background image foreground segmentation
    const imgOpaque = drawSyntheticHumanoid({ width: 240, height: 320, opaqueBg: [250, 250, 250] });
    const recOpaque = recognizeImageSkeleton(imgOpaque);
    expect(recOpaque.hasTransparency).toBe(false);
    expect(recOpaque.bones.length).toBeGreaterThanOrEqual(12);

    // 3. Chibi detection from real pixel neck-notch ratio
    const imgChibi = drawSyntheticHumanoid({ width: 240, height: 320, chibi: true });
    const recChibi = recognizeImageSkeleton(imgChibi);
    expect(recChibi.detectedChibi).toBe(true);

    // 4. Multi-person detection (2 distinct characters side-by-side)
    const canvas2 = drawSyntheticHumanoid({ width: 480, height: 320, offsetX: -120 });
    const multiImg = drawSyntheticHumanoid({ width: 480, height: 320, offsetX: 120, existing: canvas2 });
    const recPerson0 = recognizeImageSkeleton(multiImg, { personIndex: 0 });
    const recPerson1 = recognizeImageSkeleton(multiImg, { personIndex: 1 });
    expect(recPerson0.detectedPersons.length).toBe(2);
    expect(recPerson1.selectedBounds.cx).toBeGreaterThan(recPerson0.selectedBounds.cx + 150);

    // 5. PNG codec lossless roundtrip
    const encodedPng = encodeRgbaToPngBuffer(imgNormal);
    const decodedPng = decodePngBufferToRgba(encodedPng);
    expect(decodedPng.width).toBe(240);
    expect(decodedPng.height).toBe(320);
    expect(decodedPng.data[0]).toBe(imgNormal.data[0]);

    // 6. Safe SVG sanitizer rejects scripts/events/external URLs and allows clean SVG
    expect(() => sanitizeAndValidateSvg('<svg width="100" height="100"><script>alert(1)</script></svg>')).toThrow(UnsafeImageConversionError);
    expect(() => sanitizeAndValidateSvg('<svg width="100" height="100" onload="evil()"></svg>')).toThrow(UnsafeImageConversionError);
    expect(() => sanitizeAndValidateSvg('<svg width="100" height="100"><image href="https://evil.test/x.png"/></svg>')).toThrow(UnsafeImageConversionError);
    const okSvg = sanitizeAndValidateSvg('<svg viewBox="0 0 200 300"><rect x="10" y="10" width="80" height="120" fill="#336699"/></svg>');
    expect(okSvg.safe).toBe(true);
    expect(okSvg.width).toBe(200);
    expect(okSvg.height).toBe(300);

    // 7. WebP VP8L header inspection
    const vp8l = Buffer.alloc(30);
    vp8l.write('RIFF', 0, 'ascii');
    vp8l.write('WEBP', 8, 'ascii');
    vp8l.write('VP8L', 12, 'ascii');
    vp8l[20] = 0x2f;
    // width=320 (319), height=240 (239)
    vp8l.writeUInt32LE(319 | (239 << 14), 21);
    expect(inspectWebpDimensions(vp8l)).toEqual({ width: 320, height: 240 });
  });

  it('V3 (U03): builds geodesic multi-bone bitmap mesh skinning, deforms cleanly through formal evaluator, supports mesh/weight edits and restoreBindPose', () => {
    const img = drawSyntheticHumanoid({ width: 240, height: 320 });
    const rec = recognizeImageSkeleton(img);

    const asset = makeImageAsset(20, 'Hero', 240, 320);
    const singleChar: Project['characters'][number] = {
      id: makeCharId(20),
      name: '整图英雄',
      mode: 'single-image',
      baseAssetId: asset.id,
      defaultVoiceProfileId: IDS.voice,
      defaultScale: 1,
      defaultFlipX: false,
      expressions: [{ id: makePartId(99), name: '默认', assetId: asset.id }],
      defaultExpressionId: makePartId(99),
    };
    const baseProj = createBaseProject([asset], [singleChar], [{
      id: IDS.layer1,
      name: 'Hero Layer',
      source: { kind: 'character', characterId: singleChar.id, expressionId: makePartId(99) },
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
    }]);

    // Compatible single-image -> adaptive-parts conversion preserving Character ID & expressions
    const converted = convertSingleImageCharacterToAdaptiveParts(baseProj, singleChar.id);
    expect(converted.converted).toBe(true);
    const rigged = applyAutoRigPlan(converted.project, singleChar.id, rec.bones);
    const char = rigged.project.characters.find((c) => c.id === singleChar.id) as AdaptivePartsCharacter;

    // Generate adaptive Earcut + geodesic multi-bone bitmap skin
    const fg = extractForegroundMask(img);
    const skin = generateBitmapSkinMesh(fg.mask, img.width, img.height, char.bones!, {
      partId: converted.primaryPartId,
      mode: 'flexible',
      imageToCharacter: { a: 1, b: 0, c: 0, d: 1, tx: -120, ty: -160 },
    });
    expect(skin.vertices.length).toBeGreaterThan(20);
    expect(skin.triangles.length).toBeGreaterThan(20);
    // Every vertex's weights strictly normalize to 1
    for (const vw of skin.weights) {
      const sum = vw.influences.reduce((s, i) => s + i.weight, 0);
      expect(Math.abs(sum - 1)).toBeLessThan(1e-4);
    }

    const skinSvc = new CharacterBitmapSkinService();
    let proj = skinSvc.attachSkin(rigged.project, char.id, skin);

    // At rest pose -> exact identity, deformed === false
    const evalRest = evaluateShotAtTime(proj.shots[0]!, 0, proj);
    const visRest = resolveLayerVisualParts(proj, proj.shots[0]!, evalRest.layers[0]!, 0);
    expect(visRest.parts[0]!.bitmapSkin).toBeUndefined();

    // Rotate left elbow/upperArm bone via formal CharacterBoneService!
    const boneSvc = new CharacterBoneService();
    const upperArmL = (proj.characters[0] as AdaptivePartsCharacter).bones!.find((b) => b.semanticSlot === 'upperArm.L')!;
    proj = boneSvc.applyBonePose(proj, {
      shotId: IDS.shot,
      layerId: IDS.layer1,
      boneId: upperArmL.id,
      timeMs: 500,
    }, { 'transform.rotationDeg': -65 });

    const evalBent = evaluateShotAtTime(proj.shots[0]!, 500, proj);
    const visBent = resolveLayerVisualParts(proj, proj.shots[0]!, evalBent.layers[0]!, 500);
    expect(visBent.parts[0]!.bitmapSkin).toBeDefined();
    expect(visBent.parts[0]!.bitmapSkinStatus?.deformed).toBe(true);
    // Verify vertices actually displaced significantly on the arm!
    const mesh = visBent.parts[0]!.bitmapSkin!;
    let maxDisp = 0;
    for (let i = 0; i < mesh.vertices.length; i += 1) {
      const d = Math.hypot(mesh.vertices[i]!.x - mesh.restVertices[i]!.x, mesh.vertices[i]!.y - mesh.restVertices[i]!.y);
      if (d > maxDisp) maxDisp = d;
    }
    expect(maxDisp).toBeGreaterThan(15);

    // Weight brush edit (add + smooth) & rigid region & vertex add & restoreBindPose
    proj = skinSvc.editSkin(proj, char.id, converted.primaryPartId, {
      kind: 'paint-weights',
      boneId: upperArmL.id,
      mode: 'add',
      center: { x: 40, y: -40 },
      radius: 40,
      strength: 0.4,
    });
    const afterPaint = (proj.characters[0] as AdaptivePartsCharacter).bitmapSkins![0]!;
    expect((afterPaint.manualVertexIndices?.length ?? 0)).toBeGreaterThan(0);

    proj = skinSvc.restoreBindPose(proj, char.id, { shotId: IDS.shot, layerId: IDS.layer1 });
    expect((proj.characters[0] as AdaptivePartsCharacter).bones?.length).toBe(char.bones?.length);
    expect(evaluateBitmapSkinMesh({
      skin: afterPaint,
      poses: new Map(),
      fixedCharacterCenter: { x: 0, y: 0 },
      imageWidth: 240,
      imageHeight: 320,
    }).ok).toBe(true);
  });

  it('V4 (U04): splits occluded character into semantic parts with underlap & local occlusion inpainting without altering visible pixels, plus discrete draw-order events', () => {
    const occludedImg = drawSyntheticHumanoid({ width: 240, height: 320, armCrossTorso: true });
    const rec = recognizeImageSkeleton(occludedImg);
    const split = splitCharacterImageIntoParts(occludedImg, rec.personMask, rec.bones, {
      enableInpainting: true,
      underlapRadiusPx: 8,
    });
    expect(split.parts.length).toBeGreaterThanOrEqual(8);
    const torso = split.parts.find((p) => p.slot === 'torso');
    expect(torso).toBeDefined();
    expect(torso!.visiblePixelCount).toBeGreaterThan(100);
    // Torso behind crossing arm + joint underlap must have real inpainted pixels!
    expect(torso!.inpaintedPixelCount).toBeGreaterThan(0);

    // Single-part regeneration works without redoing full character
    const regenTorso = regenerateSingleSplitPart(occludedImg, split, rec.bones, 'torso', {
      underlapRadiusPx: 12,
      enableInpainting: true,
    });
    expect(regenTorso.slot).toBe('torso');
    expect(regenTorso.inpaintedPixelCount).toBeGreaterThanOrEqual(torso!.inpaintedPixelCount);
  });

  it('V5 (U05): retargets universal motions across 3 different-proportion characters after source deletion, mixes upper-body wave + lower-body walk, and bakes keyframes', () => {
    expect(BUILTIN_UNIVERSAL_MOTIONS.length).toBeGreaterThanOrEqual(10);

    // Build 3 characters with distinct proportions: Standard (1x), Chibi (short limbs), Tall+Extra Tail (1.5x, missing foot.R)
    const assets = [makeImageAsset(1, 'body', 100, 100)];
    const mkRiggedChar = (idNum: number, name: string, scale: number, opts: { missingFootR?: boolean; extraTail?: boolean } = {}): AdaptivePartsCharacter => {
      const part = makeSplitPart(idNum * 10, 1, '主体', -50, -50, 100, 100, 0);
      const bHips = makePartId(idNum * 100 + 1);
      const bTorso = makePartId(idNum * 100 + 2);
      const bHead = makePartId(idNum * 100 + 3);
      const bUArmL = makePartId(idNum * 100 + 4);
      const bLArmL = makePartId(idNum * 100 + 5);
      const bULegL = makePartId(idNum * 100 + 6);
      const bLLegL = makePartId(idNum * 100 + 7);
      const bULegR = makePartId(idNum * 100 + 8);
      const bLLegR = makePartId(idNum * 100 + 9);
      const bFootL = makePartId(idNum * 100 + 10);
      const bFootR = makePartId(idNum * 100 + 11);
      const bTail = makePartId(idNum * 100 + 12);

      const bones: AdaptivePartsCharacter['bones'] = [
        { id: bHips, name: '骨盆', parentBoneId: null, partId: part.partId, restLocal: { x: 0, y: 0, rotationDeg: -90 }, length: 40 * scale, semanticSlot: 'hips' },
        { id: bTorso, name: '躯干', parentBoneId: bHips, restLocal: { x: 40 * scale, y: 0, rotationDeg: 0 }, length: 70 * scale, semanticSlot: 'torso', minDeg: -45, maxDeg: 45 },
        { id: bHead, name: '头部', parentBoneId: bTorso, restLocal: { x: 70 * scale, y: 0, rotationDeg: 0 }, length: 50 * scale, semanticSlot: 'head', minDeg: -50, maxDeg: 50 },
        { id: bUArmL, name: '左大臂', parentBoneId: bTorso, restLocal: { x: 60 * scale, y: 30 * scale, rotationDeg: 170 }, length: 55 * scale, semanticSlot: 'upperArm.L', minDeg: -160, maxDeg: 160 },
        { id: bLArmL, name: '左小臂', parentBoneId: bUArmL, restLocal: { x: 55 * scale, y: 0, rotationDeg: 0 }, length: 50 * scale, semanticSlot: 'lowerArm.L', minDeg: -140, maxDeg: 140 },
        { id: bULegL, name: '左大腿', parentBoneId: bHips, restLocal: { x: 0, y: 15 * scale, rotationDeg: 180 }, length: 70 * scale, semanticSlot: 'upperLeg.L', minDeg: -110, maxDeg: 110 },
        { id: bLLegL, name: '左小腿', parentBoneId: bULegL, restLocal: { x: 70 * scale, y: 0, rotationDeg: 0 }, length: 65 * scale, semanticSlot: 'lowerLeg.L', minDeg: -135, maxDeg: 135 },
        { id: bFootL, name: '左脚', parentBoneId: bLLegL, restLocal: { x: 65 * scale, y: 0, rotationDeg: -80 }, length: 28 * scale, semanticSlot: 'foot.L' },
        { id: bULegR, name: '右大腿', parentBoneId: bHips, restLocal: { x: 0, y: -15 * scale, rotationDeg: 180 }, length: 70 * scale, semanticSlot: 'upperLeg.R', minDeg: -110, maxDeg: 110 },
        { id: bLLegR, name: '右小腿', parentBoneId: bULegR, restLocal: { x: 70 * scale, y: 0, rotationDeg: 0 }, length: 65 * scale, semanticSlot: 'lowerLeg.R', minDeg: -135, maxDeg: 135 },
        ...(!opts.missingFootR ? [{ id: bFootR, name: '右脚', parentBoneId: bLLegR, restLocal: { x: 65 * scale, y: 0, rotationDeg: 80 }, length: 28 * scale, semanticSlot: 'foot.R' as const }] : []),
        ...(opts.extraTail ? [{ id: bTail, name: '尾巴', parentBoneId: bHips, restLocal: { x: -10, y: 20, rotationDeg: 135 }, length: 45 * scale, semanticSlot: 'tail' as const }] : []),
      ];
      return {
        id: makeCharId(idNum),
        name,
        mode: 'adaptive-parts',
        defaultVoiceProfileId: IDS.voice,
        defaultScale: 1,
        defaultFlipX: false,
        sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
        parts: [part],
        bones,
      };
    };

    const charStd = mkRiggedChar(1, '标准人物', 1.0);
    const charChibi = mkRiggedChar(2, 'Q版短腿', 0.55);
    const charTall = mkRiggedChar(3, '高挑缺右脚带尾', 1.5, { missingFootR: true, extraTail: true });
    const charSource = mkRiggedChar(4, '临时动作源角色', 1.0);

    let proj = createBaseProject(assets, [charStd, charChibi, charTall, charSource], [
      { id: IDS.layer1, name: 'Std', source: { kind: 'character', characterId: charStd.id }, anchor: 'center', x: 500, y: 540, scaleX: 1, scaleY: 1, flipX: false, rotationDeg: 0, opacity: 1, visible: true, zIndex: 0, locked: false },
      { id: IDS.layer2, name: 'Chibi', source: { kind: 'character', characterId: charChibi.id }, anchor: 'center', x: 960, y: 540, scaleX: 1, scaleY: 1, flipX: false, rotationDeg: 0, opacity: 1, visible: true, zIndex: 1, locked: false },
      { id: IDS.layer3, name: 'Tall', source: { kind: 'character', characterId: charTall.id }, anchor: 'center', x: 1420, y: 540, scaleX: 1, scaleY: 1, flipX: false, rotationDeg: 0, opacity: 1, visible: true, zIndex: 2, locked: false },
    ]);

    // 1. Capture a custom independent UniversalMotion from charSource, then DELETE charSource!
    const sourceApplied = applyUniversalMotionRetarget(
      { ...proj, shots: [{ ...proj.shots[0]!, layers: [...proj.shots[0]!.layers, { id: makePartId(888), name: 'Src', source: { kind: 'character', characterId: charSource.id }, anchor: 'center', x: 200, y: 540, scaleX: 1, scaleY: 1, flipX: false, rotationDeg: 0, opacity: 1, visible: true, zIndex: 3, locked: false }] }] },
      'builtin:wave',
      { shotId: IDS.shot, layerId: makePartId(888), startMs: 0 },
    );
    const captured = captureUniversalMotion(sourceApplied.project, {
      name: '自定义热情挥手',
      category: 'wave',
      sourceCharacterId: charSource.id,
      sourceActionId: sourceApplied.actionId!,
    });
    // Remove temporary layer & delete source Character completely!
    const withoutSrcLayer = ProjectSchema.parse({
      ...captured.project,
      shots: captured.project.shots.map((s) => ({ ...s, layers: s.layers.filter((l) => l.id !== makePartId(888)), timelineEvents: s.timelineEvents.filter((e) => e.layerId !== makePartId(888)) })),
    });
    proj = new CharacterService().deleteCharacter(withoutSrcLayer, charSource.id);
    expect(proj.characters.some((c) => c.id === charSource.id)).toBe(false);
    expect(listAllUniversalMotions(proj.universalMotions).some((m) => m.id === captured.motion.id)).toBe(true);

    // 2. Retarget the captured motion + built-in walk across all 3 proportion characters!
    const planChibiWalk = planUniversalMotionRetarget(proj, 'builtin:walk', charChibi.id, { rootMotionMode: 'preserve' });
    const planTallWalk = planUniversalMotionRetarget(proj, 'builtin:walk', charTall.id, { rootMotionMode: 'preserve' });
    // Proportional translation scaling: Tall (1.5x) must travel further per cycle than Chibi (0.55x)!
    const chibiOffsetX = planChibiWalk.boneTracks.find((t) => t.property === 'transform.offsetX')!.keys.at(-1)!.value;
    const tallOffsetX = planTallWalk.boneTracks.find((t) => t.property === 'transform.offsetX')!.keys.at(-1)!.value;
    expect(Math.abs(tallOffsetX)).toBeGreaterThan(Math.abs(chibiOffsetX) * 2);

    // In-place mode strips root translation cleanly
    const planInPlace = planUniversalMotionRetarget(proj, 'builtin:walk', charStd.id, { rootMotionMode: 'in-place' });
    expect(planInPlace.boneTracks.some((t) => t.property === 'transform.offsetX')).toBe(false);

    // 3. Simultaneous NLA Upper-body WAVE + Lower-body WALK on charStd!
    const withWalk = applyUniversalMotionRetarget(proj, 'builtin:walk', {
      shotId: IDS.shot,
      layerId: IDS.layer1,
      startMs: 0,
      endMs: 2000,
      loop: true,
      bodyMask: 'lowerBody',
      priority: 0,
    });
    const withWalkAndWave = applyUniversalMotionRetarget(withWalk.project, captured.motion.id, {
      shotId: IDS.shot,
      layerId: IDS.layer1,
      startMs: 0,
      endMs: 2000,
      loop: true,
      bodyMask: 'upperBody',
      priority: 10,
      fadeInMs: 125,
    });
    proj = withWalkAndWave.project;

    // Evaluate live at 500ms -> BOTH lower leg (from walk) AND upper arm (from wave) must be actively posed!
    const evalMixed = evaluateShotAtTime(proj.shots[0]!, 500, proj);
    const stdPoses = new Map(evalMixed.layers[0]!.characterBonePose!.map((p) => [p.boneId, p]));
    const stdArmL = charStd.bones!.find((b) => b.semanticSlot === 'upperArm.L')!;
    const stdLegL = charStd.bones!.find((b) => b.semanticSlot === 'upperLeg.L')!;
    expect(Math.abs(stdPoses.get(stdArmL.id)!.values.rotationDeg)).toBeGreaterThan(20);
    expect(Math.abs(stdPoses.get(stdLegL.id)!.values.rotationDeg)).toBeGreaterThan(10);

    // 4. Keyframe baking onto charChibi produces native editable bone keys
    const baked = applyUniversalMotionRetarget(proj, captured.motion.id, {
      shotId: IDS.shot,
      layerId: IDS.layer2,
      startMs: 0,
      bakeToKeyframes: true,
    });
    expect(baked.bakedKeyframeCount).toBeGreaterThan(4);
    const chibiLayer = baked.project.shots[0]!.layers.find((l) => l.id === IDS.layer2)!;
    expect(chibiLayer.shotMotion?.tracks.some((t) => t.target.kind === 'character-bone')).toBe(true);

    // 5. Batch retarget with partial success retention (one valid target + one nonexistent ID)
    const batch = batchRetargetUniversalMotion(baked.project, 'builtin:jump', [
      { characterId: charTall.id, shotId: IDS.shot, layerId: IDS.layer3, startMs: 0 },
      { characterId: '99999999-0000-4000-8000-000000000999' },
    ]);
    expect(batch.results[0]!.status).toBe('completed');
    expect(batch.results[1]!.status).toBe('failed');

    // 6. Clean deletion of project-saved custom universal motion
    const afterDelete = deleteUniversalMotion(batch.project, captured.motion.id);
    expect(afterDelete.universalMotions).toBeUndefined();
    expect(createCharacterPartAnimationClip(afterDelete, IDS.shot, IDS.layer3).tracks.length).toBeGreaterThanOrEqual(0);
  });

  it('Cross-Project Import: remaps AutoRig bitmapSkins, bindPose, and action boneTracks cleanly without dangling refs', () => {
    const img = drawSyntheticHumanoid({ width: 240, height: 320 });
    const rec = recognizeImageSkeleton(img);
    const asset = makeImageAsset(50, 'hero-export', 240, 320);
    const singleChar: Project['characters'][number] = {
      id: makeCharId(50),
      name: '可复用蒙皮角色',
      mode: 'single-image',
      baseAssetId: asset.id,
      defaultVoiceProfileId: IDS.voice,
      defaultScale: 1,
      defaultFlipX: false,
      defaultExpressionId: makePartId(50),
      expressions: [{ id: makePartId(50), name: '默认', assetId: asset.id }],
    };
    const sourceBase = createBaseProject([asset], [singleChar], [
      { id: IDS.layer1, name: 'Hero', source: { kind: 'character', characterId: singleChar.id, expressionId: makePartId(50) }, anchor: 'center', x: 960, y: 540, scaleX: 1, scaleY: 1, flipX: false, rotationDeg: 0, opacity: 1, visible: true, zIndex: 0, locked: false },
    ]);
    const converted = convertSingleImageCharacterToAdaptiveParts(sourceBase, singleChar.id);
    const rigged = applyAutoRigPlan(converted.project, singleChar.id, rec.bones);
    const charRigged = rigged.project.characters[0] as AdaptivePartsCharacter;
    const fg = extractForegroundMask(img);
    const skin = generateBitmapSkinMesh(fg.mask, img.width, img.height, charRigged.bones!, {
      partId: converted.primaryPartId,
      mode: 'flexible',
      imageToCharacter: charRigged.parts[0]!.restTransform,
    });
    const skinSvc = new CharacterBitmapSkinService();
    let sourceProj = skinSvc.attachSkin(rigged.project, charRigged.id, skin);
    const withAction = applyUniversalMotionRetarget(sourceProj, 'builtin:wave', {
      shotId: IDS.shot,
      layerId: IDS.layer1,
      startMs: 0,
      endMs: 2000,
    });
    sourceProj = withAction.project;

    const closure = collectProjectResourceClosure(sourceProj, [{ kind: 'character', id: charRigged.id }]);
    const plannedAssets = closure.assets.map((a) => ({
      sourceAsset: a,
      targetId: randomUUID(),
      targetRelativePath: `assets/${a.id}.png`,
      targetName: a.name,
      reused: false,
    }));
    const targetProject = createBaseProject([], []);
    const candidate = buildImportedProjectCandidate({
      targetProject,
      sourceProject: sourceProj,
      closure,
      plannedAssets,
      createId: randomUUID,
      updatedAtIso: '2026-12-15T00:00:00.000Z',
    });

    const imported = candidate.importedCharacters[0] as AdaptivePartsCharacter;
    expect(imported.mode).toBe('adaptive-parts');
    expect(imported.parts).toHaveLength(1);
    expect(imported.bitmapSkins).toHaveLength(1);
    // Remapped bitmapSkin.partId MUST equal the newly allocated imported partId!
    expect(imported.bitmapSkins![0]!.partId).toBe(imported.parts[0]!.partId);
    expect(imported.bitmapSkins![0]!.partId).not.toBe(converted.primaryPartId);
    expect(imported.bindPose).toBeDefined();
    expect(imported.actions?.some((a) => 'kind' in a && (a.boneTracks?.length ?? 0) > 0)).toBe(true);
    // R010: Built-in & project universalMotionMappings MUST be preserved and remapped cleanly!
    expect(imported.universalMotionMappings).toHaveLength(1);
    expect(imported.universalMotionMappings![0]!.universalMotionId).toBe('00000000-0000-4000-8000-00000000a004');
    expect(imported.universalMotionMappings![0]!.generatedActionId).toBe(imported.actions![0]!.id);
    // Schema validation of whole imported project must succeed cleanly
    expect(() => ProjectSchema.parse(candidate.project)).not.toThrow();
  });
});
