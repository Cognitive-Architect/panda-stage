import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyAutoRigPlan,
  applyUniversalMotionRetarget,
  buildImportedProjectCandidate,
  captureUniversalMotion,
  CharacterBitmapSkinService,
  characterBoneWorldRestTransforms,
  collectProjectResourceClosure,
  evaluateShotAtTime,
  extractForegroundMask,
  generateBitmapSkinMesh,
  mergePlannedBonesWithExistingSkeleton,
  planUniversalMotionRetarget,
  pointInTriangleBarycentric,
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  recomputePlannedBonesHierarchy,
  resolveLayerVisualParts,
  type AdaptivePartsCharacter,
  type CharacterBone,
  type ImageAsset,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { recognizeImageSkeleton, type RgbaImageLike } from '../../src/domain/autorig-image-analysis';
import { LocalOnnxRuntimeService } from '../../src/main/services/autorig/LocalOnnxRuntimeService';

function drawFilledCircle(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cx: number,
  cy: number,
  r: number,
  rgba: [number, number, number, number],
): void {
  const x0 = Math.max(0, Math.floor(cx - r));
  const x1 = Math.min(w - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r));
  const y1 = Math.min(h - 1, Math.ceil(cy + r));
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) {
        const i = (y * w + x) * 4;
        data[i] = rgba[0];
        data[i + 1] = rgba[1];
        data[i + 2] = rgba[2];
        data[i + 3] = rgba[3];
      }
    }
  }
}

function drawCapsule(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  r: number,
  rgba: [number, number, number, number],
): void {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = Math.max(1e-6, dx * dx + dy * dy);
  const minX = Math.max(0, Math.floor(Math.min(x1, x2) - r));
  const maxX = Math.min(w - 1, Math.ceil(Math.max(x1, x2) + r));
  const minY = Math.max(0, Math.floor(Math.min(y1, y2) - r));
  const maxY = Math.min(h - 1, Math.ceil(Math.max(y1, y2) + r));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / lenSq));
      const px = x1 + t * dx;
      const py = y1 + t * dy;
      if ((x - px) ** 2 + (y - py) ** 2 <= r * r) {
        const i = (y * w + x) * 4;
        data[i] = rgba[0];
        data[i + 1] = rgba[1];
        data[i + 2] = rgba[2];
        data[i + 3] = rgba[3];
      }
    }
  }
}

function createSyntheticHumanoidRgba(w = 240, h = 360): RgbaImageLike {
  const data = new Uint8ClampedArray(w * h * 4);
  const cx = w / 2;
  drawFilledCircle(data, w, h, cx, 56, 28, [238, 200, 174, 255]);
  drawCapsule(data, w, h, cx, 82, cx, 194, 24, [66, 128, 210, 255]);
  drawCapsule(data, w, h, cx - 22, 108, cx - 64, 152, 11, [238, 200, 174, 255]);
  drawCapsule(data, w, h, cx - 64, 152, cx - 88, 198, 10, [238, 200, 174, 255]);
  drawCapsule(data, w, h, cx + 22, 108, cx + 64, 152, 11, [238, 200, 174, 255]);
  drawCapsule(data, w, h, cx + 64, 152, cx + 88, 198, 10, [238, 200, 174, 255]);
  drawCapsule(data, w, h, cx - 14, 196, cx - 26, 270, 13, [48, 62, 92, 255]);
  drawCapsule(data, w, h, cx - 26, 270, cx - 32, 338, 11, [48, 62, 92, 255]);
  drawCapsule(data, w, h, cx + 14, 196, cx + 26, 270, 13, [48, 62, 92, 255]);
  drawCapsule(data, w, h, cx + 26, 270, cx + 32, 338, 11, [48, 62, 92, 255]);
  return { width: w, height: h, data };
}

function createDonutRgba(w = 180, h = 180): RgbaImageLike {
  const data = new Uint8ClampedArray(w * h * 4);
  const cx = w / 2;
  const cy = h / 2;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const dist = Math.hypot(x - cx, y - cy);
      if (dist <= 68 && dist >= 28) {
        const i = (y * w + x) * 4;
        data[i] = 90;
        data[i + 1] = 160;
        data[i + 2] = 220;
        data[i + 3] = 255;
      }
    }
  }
  return { width: w, height: h, data };
}

function makeEmptyProject(name: string): Project {
  const now = '2026-12-15T00:00:00.000Z';
  const styleId = '00000000-0000-4000-8000-000000000001';
  const shotId = '00000000-0000-4000-8000-000000000002';
  return ProjectSchema.parse({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: randomUUID(),
    name,
    width: 1920,
    height: 1080,
    fps: 24,
    assets: [],
    animations: [],
    characters: [],
    subtitleStyles: [
      {
        id: styleId,
        name: '默认',
        fontFamily: 'Microsoft YaHei',
        fontSize: 44,
        textColor: '#ffffff',
        backgroundColor: '#00000000',
        position: 'bottom',
        align: 'center',
        maxWidth: 1100,
      },
    ],
    voiceProfiles: [],
    shots: [
      {
        id: shotId,
        name: 'Shot 1',
        durationMs: 3000,
        defaultSubtitleStyleId: styleId,
        backgroundLayerId: null,
        layers: [],
        audioClips: [],
        dialogues: [],
        timelineEvents: [],
      },
    ],
    createdAt: now,
    updatedAt: now,
  });
}

const B = {
  hips: '10000000-0000-4000-8000-00000000b001',
  torso: '10000000-0000-4000-8000-00000000b002',
  head: '10000000-0000-4000-8000-00000000b003',
  uarmL: '10000000-0000-4000-8000-00000000b004',
  larmL: '10000000-0000-4000-8000-00000000b005',
  uarmR: '10000000-0000-4000-8000-00000000b006',
  larmR: '10000000-0000-4000-8000-00000000b007',
  ulegL: '10000000-0000-4000-8000-00000000b008',
  llegL: '10000000-0000-4000-8000-00000000b009',
  footL: '10000000-0000-4000-8000-00000000b010',
  ulegR: '10000000-0000-4000-8000-00000000b011',
  llegR: '10000000-0000-4000-8000-00000000b012',
  footR: '10000000-0000-4000-8000-00000000b013',
  partBody: '10000000-0000-4000-8000-00000000c001',
  partArmL: '10000000-0000-4000-8000-00000000c002',
  voice: '10000000-0000-4000-8000-00000000d001',
} as const;

function buildRiggedProject(): { project: Project; characterId: string; shotId: string; layerId: string } {
  const base = makeEmptyProject('R001-R014 Test Project');
  const asset: ImageAsset = {
    id: '00000000-0000-4000-8000-000000000010',
    kind: 'image',
    name: 'hero.png',
    relativePath: 'assets/hero.png',
    mimeType: 'image/png',
    width: 240,
    height: 360,
    usage: 'character',
    keywords: [],
    sha256: 'a'.repeat(64),
  };

  const bones: CharacterBone[] = [
    { id: B.hips, name: '骨盆', semanticSlot: 'hips', parentBoneId: null, restLocal: { x: 0, y: 10, rotationDeg: -90 }, length: 70, inheritRotation: true },
    { id: B.torso, name: '躯干', semanticSlot: 'torso', parentBoneId: B.hips, restLocal: { x: 70, y: 0, rotationDeg: 0 }, length: 75, inheritRotation: true },
    { id: B.head, name: '头部', semanticSlot: 'head', parentBoneId: B.torso, restLocal: { x: 75, y: 0, rotationDeg: 0 }, length: 45, inheritRotation: true },
    { id: B.uarmL, name: '左上臂', semanticSlot: 'upperArm.L', parentBoneId: B.torso, restLocal: { x: 55, y: 20, rotationDeg: 110 }, length: 48, inheritRotation: true },
    { id: B.larmL, name: '左小臂', semanticSlot: 'lowerArm.L', parentBoneId: B.uarmL, restLocal: { x: 48, y: 0, rotationDeg: 15 }, length: 44, inheritRotation: true },
    { id: B.uarmR, name: '右上臂', semanticSlot: 'upperArm.R', parentBoneId: B.torso, restLocal: { x: 55, y: -20, rotationDeg: -110 }, length: 48, inheritRotation: true },
    { id: B.larmR, name: '右小臂', semanticSlot: 'lowerArm.R', parentBoneId: B.uarmR, restLocal: { x: 48, y: 0, rotationDeg: -15 }, length: 44, inheritRotation: true },
    { id: B.ulegL, name: '左大腿', semanticSlot: 'upperLeg.L', parentBoneId: B.hips, restLocal: { x: 0, y: 16, rotationDeg: 175 }, length: 65, inheritRotation: true },
    { id: B.llegL, name: '左小腿', semanticSlot: 'lowerLeg.L', parentBoneId: B.ulegL, restLocal: { x: 65, y: 0, rotationDeg: 0 }, length: 62, inheritRotation: true },
    { id: B.footL, name: '左脚', semanticSlot: 'foot.L', parentBoneId: B.llegL, restLocal: { x: 62, y: 0, rotationDeg: -80 }, length: 24, inheritRotation: true },
    { id: B.ulegR, name: '右大腿', semanticSlot: 'upperLeg.R', parentBoneId: B.hips, restLocal: { x: 0, y: -16, rotationDeg: -175 }, length: 65, inheritRotation: true },
    { id: B.llegR, name: '右小腿', semanticSlot: 'lowerLeg.R', parentBoneId: B.ulegR, restLocal: { x: 65, y: 0, rotationDeg: 0 }, length: 62, inheritRotation: true },
    { id: B.footR, name: '右脚', semanticSlot: 'foot.R', parentBoneId: B.llegR, restLocal: { x: 62, y: 0, rotationDeg: 80 }, length: 24, inheritRotation: true },
  ];

  const characterId = '00000000-0000-4000-8000-000000000020';
  const layerId = '00000000-0000-4000-8000-000000000030';
  const character: AdaptivePartsCharacter = {
    id: characterId,
    mode: 'adaptive-parts',
    name: 'Hero',
    defaultVoiceProfileId: B.voice,
    defaultScale: 1,
    defaultFlipX: false,
    sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    parts: [
      {
        partId: B.partBody,
        displayName: '身体',
        assetId: asset.id,
        imageMapping: { sourceWidth: 240, sourceHeight: 360, crop: { x: 0, y: 0, width: 240, height: 360 }, exportScale: 1 },
        source: { kind: 'manual', sourceId: 'manual:body' },
        restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
        visible: true,
        drawOrder: 0,
      },
      {
        partId: B.partArmL,
        displayName: '左臂',
        assetId: asset.id,
        imageMapping: { sourceWidth: 240, sourceHeight: 360, crop: { x: 0, y: 0, width: 240, height: 360 }, exportScale: 1 },
        source: { kind: 'manual', sourceId: 'manual:arm-l' },
        restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 25, ty: -40 },
        visible: true,
        drawOrder: 1,
      },
    ],
    bones,
  };

  const shotId = base.shots[0]!.id;
  const project: Project = ProjectSchema.parse({
    ...base,
    assets: [asset],
    voiceProfiles: [
      {
        id: B.voice,
        name: 'Hero Voice',
        characterId,
        locale: 'zh-CN',
        rate: 1,
        pitch: 0,
      },
    ],
    characters: [character],
    shots: [
      {
        ...base.shots[0]!,
        layers: [
          {
            id: layerId,
            name: 'Hero Layer',
            source: { kind: 'character', characterId },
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
          },
        ],
      },
    ],
  });
  return { project, characterId, shotId, layerId };
}

describe('Project AutoRig #1718 R004–R011 Remediation Suite', () => {
  it('R004: editing non-root elbow/knee world coordinates and skipping intermediate bone recomputes formal child restLocal accurately', () => {
    const rgba = createSyntheticHumanoidRgba();
    const rec = recognizeImageSkeleton(rgba);
    const originalBones = recomputePlannedBonesHierarchy(rec.bones);

    const movedElbow = { x: 74, y: -32 };
    const movedWrist = { x: 108, y: -58 };
    const movedKnee = { x: 34, y: 92 };
    const movedAnkle = { x: 46, y: 158 };

    const edited = originalBones.map((b) => {
      if (b.semanticSlot === 'upperArm.L') return { ...b, worldTail: movedElbow };
      if (b.semanticSlot === 'lowerArm.L') return { ...b, worldHead: movedElbow, worldTail: movedWrist };
      if (b.semanticSlot === 'upperLeg.L') return { ...b, worldTail: movedKnee };
      if (b.semanticSlot === 'lowerLeg.L') return { ...b, worldHead: movedKnee, worldTail: movedAnkle };
      return b;
    });

    const recomputed = recomputePlannedBonesHierarchy(edited);
    const formalBones: CharacterBone[] = recomputed.map((b) => ({
      id: b.key,
      name: b.name,
      semanticSlot: b.semanticSlot,
      parentBoneId: b.parentKey ?? null,
      restLocal: b.restLocal,
      length: b.length,
      inheritRotation: true,
    }));

    const worlds = characterBoneWorldRestTransforms({ bones: formalBones });
    expect(worlds).not.toBeNull();

    const lowerArmKey = recomputed.find((b) => b.semanticSlot === 'lowerArm.L')!.key;
    const lowerLegKey = recomputed.find((b) => b.semanticSlot === 'lowerLeg.L')!.key;
    const lowerArmWorld = worlds!.get(lowerArmKey)!;
    const lowerLegWorld = worlds!.get(lowerLegKey)!;
    expect(lowerArmWorld.tx).toBeCloseTo(movedElbow.x, 3);
    expect(lowerArmWorld.ty).toBeCloseTo(movedElbow.y, 3);
    expect(lowerLegWorld.tx).toBeCloseTo(movedKnee.x, 3);
    expect(lowerLegWorld.ty).toBeCloseTo(movedKnee.y, 3);

    // Skip intermediate bone (lowerArm.L) -> hand.L must reparent to upperArm.L and preserve its exact worldHead!
    const handBefore = recomputed.find((b) => b.semanticSlot === 'hand.L')!;
    const upperArmKey = recomputed.find((b) => b.semanticSlot === 'upperArm.L')!.key;
    const withSkipped = recomputePlannedBonesHierarchy(
      recomputed.map((b) => (b.semanticSlot === 'lowerArm.L' ? { ...b, skipped: true } : b)),
    );
    const activeAfterSkip = withSkipped.filter((b) => !b.skipped);
    const handAfter = activeAfterSkip.find((b) => b.semanticSlot === 'hand.L')!;
    expect(handAfter.parentKey).toBe(upperArmKey);

    const skippedFormal: CharacterBone[] = activeAfterSkip.map((b) => ({
      id: b.key,
      name: b.name,
      semanticSlot: b.semanticSlot,
      parentBoneId: b.parentKey ?? null,
      restLocal: b.restLocal,
      length: b.length,
      inheritRotation: true,
    }));
    const skippedWorlds = characterBoneWorldRestTransforms({ bones: skippedFormal })!;
    const handWorld = skippedWorlds.get(handAfter.key)!;
    expect(handWorld.tx).toBeCloseTo(handBefore.worldHead.x, 3);
    expect(handWorld.ty).toBeCloseTo(handBefore.worldHead.y, 3);
  });

  it('R005: V2 supplement re-rig preserves existing Bone IDs, actions, shotMotion, skins; explicit rebind cleans dangling action events', () => {
    const { project: initialProject, characterId, shotId, layerId } = buildRiggedProject();
    let project = initialProject;
    const applied = applyUniversalMotionRetarget(project, 'builtin:wave', {
      shotId,
      layerId,
      startMs: 0,
      endMs: 1000,
    });
    project = applied.project;
    const beforeChar = project.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter;
    const existingBoneIds = new Set((beforeChar.bones ?? []).map((b) => b.id));
    const existingActionIds = new Set((beforeChar.actions ?? []).map((a) => a.id));

    const rec = recognizeImageSkeleton(createSyntheticHumanoidRgba());
    const merged = mergePlannedBonesWithExistingSkeleton(beforeChar, rec.bones, 'supplement');
    const supplemented = applyAutoRigPlan(project, characterId, merged.bones);

    const afterSupplement = supplemented.project.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter;
    for (const id of existingBoneIds) {
      expect(afterSupplement.bones?.some((b) => b.id === id)).toBe(true);
    }
    for (const actionId of existingActionIds) {
      expect(afterSupplement.actions?.some((a) => a.id === actionId)).toBe(true);
    }
    expect(supplemented.project.shots[0]!.timelineEvents?.length ?? 0).toBeGreaterThan(0);

    // Explicit rebind -> replaces skeleton cleanly and prunes dangling character-action events so schema stays 100% valid!
    const rebindPlan = mergePlannedBonesWithExistingSkeleton(afterSupplement, rec.bones, 'rebind');
    const rebound = applyAutoRigPlan(supplemented.project, characterId, rebindPlan.bones);
    expect(() => ProjectSchema.parse(rebound.project)).not.toThrow();
    const afterRebindChar = rebound.project.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter;
    const remainingActionIds = new Set((afterRebindChar.actions ?? []).map((a) => a.id));
    for (const ev of rebound.project.shots[0]!.timelineEvents ?? []) {
      if (ev.type === 'character-action' && ev.layerId === layerId) {
        expect(remainingActionIds.has(ev.actionId)).toBe(true);
      }
    }
  });

  it('R006: shared evaluateShotAtTime + resolveLayerVisualParts mixes overlapping pure-Part NLA actions', () => {
    const { project: baseProj, characterId, shotId, layerId } = buildRiggedProject();
    const actionA: LayeredCharacterAction = {
      id: '00000000-0000-4000-8000-000000000101',
      name: 'PartMoveA',
      kind: 'layered',
      tracks: [
        {
          partId: B.partArmL,
          property: 'transform.offsetX',
          keys: [
            { timeMs: 0, value: 40, interpolationToNext: 'linear' },
            { timeMs: 1000, value: 40, interpolationToNext: 'linear' },
          ],
        },
        {
          partId: B.partBody,
          property: 'transform.offsetY',
          keys: [
            { timeMs: 0, value: 10, interpolationToNext: 'linear' },
            { timeMs: 1000, value: 10, interpolationToNext: 'linear' },
          ],
        },
      ],
    };
    const actionB: LayeredCharacterAction = {
      id: '00000000-0000-4000-8000-000000000102',
      name: 'PartAdditiveB',
      kind: 'layered',
      tracks: [
        {
          partId: B.partArmL,
          property: 'transform.offsetX',
          keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'linear' },
            { timeMs: 500, value: 25, interpolationToNext: 'linear' },
            { timeMs: 1000, value: 0, interpolationToNext: 'linear' },
          ],
        },
      ],
    };

    const purePartProject = ProjectSchema.parse({
      ...baseProj,
      characters: baseProj.characters.map((c) =>
        c.id === characterId
          ? { ...(c as AdaptivePartsCharacter), bones: undefined, actions: [actionA, actionB] }
          : c,
      ),
      shots: baseProj.shots.map((s) =>
        s.id === shotId
          ? {
              ...s,
              timelineEvents: [
                {
                  id: '00000000-0000-4000-8000-000000000201',
                  type: 'character-action',
                  layerId,
                  actionId: actionA.id,
                  name: actionA.name,
                  startMs: 0,
                  endMs: 1000,
                  playbackRate: 1,
                  loop: false,
                  priority: 0,
                  weight: 1,
                  blendMode: 'override',
                },
                {
                  id: '00000000-0000-4000-8000-000000000202',
                  type: 'character-action',
                  layerId,
                  actionId: actionB.id,
                  name: actionB.name,
                  startMs: 0,
                  endMs: 1000,
                  playbackRate: 1,
                  loop: false,
                  priority: 10,
                  weight: 1,
                  blendMode: 'additive',
                },
              ],
            }
          : s,
      ),
    });

    const shot = purePartProject.shots[0]!;
    const evaluated = evaluateShotAtTime(shot, 500, purePartProject);
    const evalLayer = evaluated.layers.find((l) => l.id === layerId)!;
    expect(evalLayer.layeredCharacterAction?.mixedPartValues?.length ?? 0).toBeGreaterThan(0);

    const mixedArmX = evalLayer.layeredCharacterAction!.mixedPartValues!.find(
      (v) => v.target.kind === 'character-part' && v.target.partId === B.partArmL && v.property === 'transform.offsetX',
    );
    const mixedBodyY = evalLayer.layeredCharacterAction!.mixedPartValues!.find(
      (v) => v.target.kind === 'character-part' && v.target.partId === B.partBody && v.property === 'transform.offsetY',
    );
    expect(mixedArmX?.value).toBeCloseTo(65, 3);
    expect(mixedBodyY?.value).toBeCloseTo(10, 3);

    const visual = resolveLayerVisualParts(purePartProject, shot, evalLayer, 500);
    expect(visual.parts.length).toBeGreaterThanOrEqual(2);
  });

  it('R007: mirror-after-saved-mapping targets opposite side without corrupting canonical non-mirrored mapping', () => {
    const { project: initialProject, characterId, shotId, layerId } = buildRiggedProject();
    let project = initialProject;

    const normalRun = applyUniversalMotionRetarget(project, 'builtin:point', {
      shotId,
      layerId,
      startMs: 0,
      endMs: 1000,
      mirror: false,
    });
    project = normalRun.project;
    const charAfterNormal = project.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter;
    expect(charAfterNormal.universalMotionMappings?.[0]?.rules.find((r) => r.sourceSlot === 'upperArm.R')?.targetBoneId).toBe(B.uarmR);

    const mirroredPlan = planUniversalMotionRetarget(project, 'builtin:point', characterId, { mirror: true });
    expect(mirroredPlan.rules.find((r) => r.sourceSlot === 'upperArm.R')?.targetBoneId).toBe(B.uarmL);

    project = applyUniversalMotionRetarget(project, 'builtin:point', {
      shotId,
      layerId,
      startMs: 1000,
      endMs: 2000,
      mirror: true,
    }).project;

    const charAfterMirror = project.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter;
    expect(charAfterMirror.universalMotionMappings?.[0]?.rules.find((r) => r.sourceSlot === 'upperArm.R')?.targetBoneId).toBe(B.uarmR);

    const normalAgainPlan = planUniversalMotionRetarget(project, 'builtin:point', characterId, { mirror: false });
    expect(normalAgainPlan.rules.find((r) => r.sourceSlot === 'upperArm.R')?.targetBoneId).toBe(B.uarmR);
  });

  it('R008: bounded bakeToKeyframes preserves performance outside [startMs, endMs] and stabilizeFeet locks only grounded stance phases', () => {
    const { project: baseProj, shotId, layerId } = buildRiggedProject();

    const seededBase = applyUniversalMotionRetarget(baseProj, 'builtin:idle', {
      shotId,
      layerId,
      startMs: 0,
      endMs: 2400,
      bakeToKeyframes: true,
    }).project;

    const beforeEval2000 = evaluateShotAtTime(seededBase.shots[0]!, 2000, seededBase);
    const beforeLayer2000 = beforeEval2000.layers.find((l) => l.id === layerId)!;
    const beforeHeadRot2000 = beforeLayer2000.animationValues?.find(
      (v) => v.target.kind === 'character-bone' && v.target.boneId === B.head && v.property === 'transform.rotationDeg',
    )?.value ?? 0;

    const baked = applyUniversalMotionRetarget(seededBase, 'builtin:wave', {
      shotId,
      layerId,
      startMs: 500,
      endMs: 1200,
      bakeToKeyframes: true,
    });
    expect(baked.bakedKeyframeCount).toBeGreaterThan(0);

    const afterEval2000 = evaluateShotAtTime(baked.project.shots[0]!, 2000, baked.project);
    const afterLayer2000 = afterEval2000.layers.find((l) => l.id === layerId)!;
    const afterHeadRot2000 = afterLayer2000.animationValues?.find(
      (v) => v.target.kind === 'character-bone' && v.target.boneId === B.head && v.property === 'transform.rotationDeg',
    )?.value ?? 0;
    expect(afterHeadRot2000).toBeCloseTo(beforeHeadRot2000, 2);

    const walkRes = applyUniversalMotionRetarget(baseProj, 'builtin:walk', {
      shotId,
      layerId,
      startMs: 0,
      endMs: 1200,
      stabilizeFeet: true,
    });
    const walkLocks = walkRes.project.shots[0]!.layers.find((l) => l.id === layerId)!.endEffectorLocks ?? [];
    for (const lock of walkLocks) {
      expect(lock.activeRange!.endMs - lock.activeRange!.startMs).toBeLessThan(1200);
    }

    const jumpRes = applyUniversalMotionRetarget(baseProj, 'builtin:jump', {
      shotId,
      layerId,
      startMs: 0,
      endMs: 1000,
      stabilizeFeet: true,
    });
    const jumpLocks = jumpRes.project.shots[0]!.layers.find((l) => l.id === layerId)!.endEffectorLocks ?? [];
    const lockedAtAirbornePeak = jumpLocks.some(
      (lock) => lock.activeRange && lock.activeRange.startMs <= 500 && lock.activeRange.endMs >= 500,
    );
    expect(lockedAtAirbornePeak).toBe(false);
  });

  it('R009: Earcut supports true interior holes, barycentric off-center add-vertex weights, and cavity re-triangulation on remove-vertex', () => {
    const donut = createDonutRgba(180, 180);
    const { mask } = extractForegroundMask(donut);
    const bones: CharacterBone[] = [
      { id: B.hips, name: 'Root', semanticSlot: 'hips', parentBoneId: null, restLocal: { x: -40, y: 0, rotationDeg: 0 }, length: 40, inheritRotation: true },
      { id: B.torso, name: 'Tip', semanticSlot: 'torso', parentBoneId: B.hips, restLocal: { x: 40, y: 0, rotationDeg: 0 }, length: 40, inheritRotation: true },
    ];
    const skin = generateBitmapSkinMesh(mask, donut.width, donut.height, bones, {
      partId: B.partBody,
      imageToCharacter: { a: 1, b: 0, c: 0, d: 1, tx: -donut.width / 2, ty: -donut.height / 2 },
      gridSpacingPx: 20,
    });
    expect(skin.triangles.length).toBeGreaterThan(8);

    // Center of the donut (x=0, y=0 in centered rest space) MUST NOT be covered by any triangle!
    const centerCovered = skin.triangles.some(([a, b, c]) => {
      const va = skin.vertices[a]!;
      const vb = skin.vertices[b]!;
      const vc = skin.vertices[c]!;
      return pointInTriangleBarycentric({ x: 0, y: 0 }, va, vb, vc) !== null;
    });
    expect(centerCovered).toBe(false);

    // Verify off-center add-vertex uses true barycentric weight interpolation (not 1/3 uniform!)
    const skinService = new CharacterBitmapSkinService();
    const { project: baseProj, characterId } = buildRiggedProject();
    let project = skinService.attachSkin(baseProj, characterId, {
      ...skin,
      weights: skin.weights.map((_w, idx) => ({
        vertexIndex: idx,
        influences: idx === 0
          ? [{ boneId: B.hips, weight: 1 }]
          : [{ boneId: B.torso, weight: 1 }],
      })),
    });
    const attachedSkin = (project.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter).bitmapSkins![0]!;
    const triIndexWithV0 = attachedSkin.triangles.findIndex(([a, b, c]) => a === 0 || b === 0 || c === 0);
    const [ia, ib, ic] = attachedSkin.triangles[triIndexWithV0]!;
    const v0 = attachedSkin.vertices[0]!;
    const other1 = attachedSkin.vertices[ia === 0 ? ib : ia]!;
    const other2 = attachedSkin.vertices[ic === 0 ? ib : ic]!;
    const offCenter = {
      x: v0.x * 0.8 + other1.x * 0.1 + other2.x * 0.1,
      y: v0.y * 0.8 + other1.y * 0.1 + other2.y * 0.1,
    };
    project = skinService.editSkin(project, characterId, attachedSkin.partId, {
      kind: 'add-vertex',
      triangleIndex: triIndexWithV0,
      x: offCenter.x,
      y: offCenter.y,
      u: Number.NaN,
      v: Number.NaN,
    });
    const afterAddSkin = (project.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter).bitmapSkins![0]!;
    const newWeights = afterAddSkin.weights.at(-1)!.influences;
    const hipsWeight = newWeights.find((w) => w.boneId === B.hips)?.weight ?? 0;
    expect(hipsWeight).toBeGreaterThan(0.72);
    expect(hipsWeight).toBeLessThan(0.88);

    // Remove the newly added interior vertex -> cavity must be re-triangulated cleanly without leaving an empty hole!
    const addedIdx = afterAddSkin.vertices.length - 1;
    project = skinService.editSkin(project, characterId, attachedSkin.partId, {
      kind: 'remove-vertex',
      vertexIndex: addedIdx,
    });
    const afterRemoveSkin = (project.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter).bitmapSkins![0]!;
    const offCenterStillCovered = afterRemoveSkin.triangles.some(([a, b, c]) => {
      const va = afterRemoveSkin.vertices[a]!;
      const vb = afterRemoveSkin.vertices[b]!;
      const vc = afterRemoveSkin.vertices[c]!;
      return pointInTriangleBarycentric(offCenter, va, vb, vc) !== null;
    });
    expect(offCenterStillCovered).toBe(true);
  });

  it('R010: cross-project import preserves both built-in and custom UniversalMotionAsset + universalMotionMappings for continued retargeting', () => {
    const { project: initialSourceProject, characterId, shotId, layerId } = buildRiggedProject();
    let sourceProject = initialSourceProject;

    sourceProject = applyUniversalMotionRetarget(sourceProject, 'builtin:wave', {
      shotId,
      layerId,
      startMs: 0,
      endMs: 1000,
    }).project;
    const waveActionId = (sourceProject.characters[0] as AdaptivePartsCharacter).actions![0]!.id;
    const captured = captureUniversalMotion(sourceProject, {
      name: 'Custom Hero Wave',
      sourceCharacterId: characterId,
      sourceActionId: waveActionId,
    });
    sourceProject = captured.project;
    sourceProject = applyUniversalMotionRetarget(sourceProject, captured.motion.id, {
      shotId,
      layerId,
      startMs: 1000,
      endMs: 2000,
    }).project;

    const targetBase = makeEmptyProject('Target Import Project');
    const closure = collectProjectResourceClosure(sourceProject, [{ kind: 'character', id: characterId }]);
    const plannedAssets = closure.assets.map((a) => ({
      sourceAsset: a,
      targetId: randomUUID(),
      targetRelativePath: `assets/${a.id}.png`,
      targetName: a.name,
      reused: false,
    }));
    const candidate = buildImportedProjectCandidate({
      targetProject: targetBase,
      sourceProject,
      closure,
      plannedAssets,
      createId: randomUUID,
      updatedAtIso: '2026-12-15T00:00:00.000Z',
    });

    const importedProject = ProjectSchema.parse(candidate.project);
    expect(importedProject.universalMotions?.some((m) => m.name === 'Custom Hero Wave')).toBe(true);
    const importedCustomMotion = importedProject.universalMotions!.find((m) => m.name === 'Custom Hero Wave')!;

    const importedChar = importedProject.characters.find((c) => c.name === 'Hero') as AdaptivePartsCharacter;
    expect(importedChar.universalMotionMappings?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(
      importedChar.universalMotionMappings!.some((m) => m.universalMotionId === '00000000-0000-4000-8000-00000000a004'),
    ).toBe(true);
    expect(
      importedChar.universalMotionMappings!.some((m) => m.universalMotionId === importedCustomMotion.id),
    ).toBe(true);

    // Continued retargeting using the imported custom motion works cleanly in the target project!
    const targetShotId = importedProject.shots[0]!.id;
    const targetLayerId = '00000000-0000-4000-8000-000000000999';
    const withLayer = ProjectSchema.parse({
      ...importedProject,
      shots: [
        {
          ...importedProject.shots[0]!,
          layers: [
            {
              id: targetLayerId,
              name: 'Imported Hero Layer',
              source: { kind: 'character', characterId: importedChar.id },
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
            },
          ],
        },
      ],
    });
    const retargeted = applyUniversalMotionRetarget(withLayer, importedCustomMotion.id, {
      shotId: targetShotId,
      layerId: targetLayerId,
      startMs: 0,
      endMs: 1000,
    });
    expect(retargeted.plan.matchedSlots.length).toBeGreaterThan(0);
  });

  it('R011: LocalOnnxRuntimeService runs real local CPU ONNX inference with bundled pose-lite.onnx and degrades cleanly when absent', async () => {
    const modelsDir = path.resolve(process.cwd(), 'resources', 'models');
    const service = new LocalOnnxRuntimeService(modelsDir);
    const status = await service.inspectStatus();

    expect(status.onnxRuntimeAvailable).toBe(true);
    expect(status.executionProvider).toBe('cpu');
    expect(status.poseModelPath).toBe(path.join(modelsDir, 'pose-lite.onnx'));

    const rgba = createSyntheticHumanoidRgba(240, 360);
    const keypoints = await service.estimatePoseKeypoints(rgba);
    expect(keypoints).not.toBeNull();
    expect(Object.keys(keypoints!).length).toBe(17);
    for (const kp of Object.values(keypoints!)) {
      expect(Number.isFinite(kp.x)).toBe(true);
      expect(Number.isFinite(kp.y)).toBe(true);
      expect(kp.x).toBeGreaterThanOrEqual(0);
      expect(kp.x).toBeLessThanOrEqual(rgba.width);
      expect(kp.y).toBeGreaterThanOrEqual(0);
      expect(kp.y).toBeLessThanOrEqual(rgba.height);
      expect(kp.confidence).toBeGreaterThanOrEqual(0);
      expect(kp.confidence).toBeLessThanOrEqual(1);
    }

    // Missing model directory -> graceful fallback returning null without throwing!
    const emptyService = new LocalOnnxRuntimeService(path.join(os.tmpdir(), 'panda-nonexistent-models-dir-r011'));
    const emptyStatus = await emptyService.inspectStatus();
    expect(emptyStatus.onnxRuntimeAvailable).toBe(true);
    expect(emptyStatus.poseModelPath).toBeNull();
    expect(await emptyService.estimatePoseKeypoints(rgba)).toBeNull();
  }, 30_000);
});
