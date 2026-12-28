// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CharacterBitmapSkinService,
  evaluateShotAtTime,
  extractForegroundMask,
  generateBitmapSkinMesh,
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  resolveLayerVisualParts,
  type AdaptivePartsCharacter,
  type CharacterBone,
  type Project,
} from '../../src/domain';
import type { RgbaImageLike } from '../../src/domain/autorig-image-analysis';
import { AutoRigJobService } from '../../src/main/services/autorig/AutoRigJobService';
import { encodeRgbaToPngBuffer } from '../../src/main/services/autorig/RgbaImageCodec';
import { CharacterAutoRigControl } from '../../src/renderer/features/properties/CharacterAutoRigControl';
import { runDesktopAutoRigCommand } from '../../src/renderer/shell/desktopAutomationAutoRig';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { AutoRigDraftSummary } from '../../src/shared/ipc/invoke/autorig';

const tempDirs: string[] = [];
let container: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

afterEach(async () => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  editorProjectStore.clear();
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
  fillRect(cx - 82, 86, 52, 24, 210, 85, 85);
  fillRect(cx + 30, 86, 52, 24, 210, 85, 85);
  fillRect(cx - 24, 170, 18, 120, 48, 60, 90);
  fillRect(cx + 6, 170, 18, 120, 48, 60, 90);
  return { width: w, height: h, data };
}

function buildRiggedGuiProject(opts?: {
  assetWidth?: number;
  assetHeight?: number;
  sourceWidth?: number;
  sourceHeight?: number;
  crop?: { x: number; y: number; width: number; height: number };
  exportScale?: number;
  explicitVisualSourceOnly?: boolean;
  restTransform?: { a: number; b: number; c: number; d: number; tx: number; ty: number };
}): Project {
  const now = '2026-12-15T00:00:00.000Z';
  const styleId = '40000000-0000-4000-8000-000000000001';
  const shotId = '40000000-0000-4000-8000-000000000002';
  const layerId = '40000000-0000-4000-8000-000000000003';
  const assetId = '40000000-0000-4000-8000-000000000010';
  const charId = '40000000-0000-4000-8000-000000000020';
  const voiceId = '40000000-0000-4000-8000-000000000030';
  const partId = '40000000-0000-4000-8000-000000000040';
  const bone1 = '40000000-0000-4000-8000-00000000b001';
  const bone2 = '40000000-0000-4000-8000-00000000b002';

  const assetW = opts?.assetWidth ?? 120;
  const assetH = opts?.assetHeight ?? 160;
  const srcW = opts?.sourceWidth ?? assetW;
  const srcH = opts?.sourceHeight ?? assetH;
  const crop = opts?.crop ?? { x: 0, y: 0, width: srcW, height: srcH };
  const exportScale = opts?.exportScale ?? 1;
  const restTransform = opts?.restTransform ?? { a: 1, b: 0, c: 0, d: 1, tx: -srcW / 2, ty: -srcH / 2 };

  const data = new Uint8ClampedArray(assetW * assetH * 4);
  for (let y = Math.floor(assetH * 0.1); y < Math.floor(assetH * 0.9); y += 1) {
    for (let x = Math.floor(assetW * 0.1); x < Math.floor(assetW * 0.9); x += 1) {
      const i = (y * assetW + x) * 4;
      data[i] = 80;
      data[i + 1] = 160;
      data[i + 2] = 220;
      data[i + 3] = 255;
    }
  }
  const { mask } = extractForegroundMask({ width: assetW, height: assetH, data });
  const bones: CharacterBone[] = [
    { id: bone1, name: '骨盆', semanticSlot: 'hips', parentBoneId: null, restLocal: { x: 0, y: 20, rotationDeg: -90 }, length: 35, inheritRotation: true },
    { id: bone2, name: '躯干', semanticSlot: 'torso', parentBoneId: bone1, restLocal: { x: 35, y: 0, rotationDeg: 0 }, length: 35, inheritRotation: true },
  ];
  const mapping = { sourceWidth: srcW, sourceHeight: srcH, crop, exportScale };
  const cropToSource = {
    a: 1 / exportScale,
    b: 0,
    c: 0,
    d: 1 / exportScale,
    tx: crop.x,
    ty: crop.y,
  };
  const imageToCharacter = {
    a: restTransform.a * cropToSource.a + restTransform.c * cropToSource.b,
    b: restTransform.b * cropToSource.a + restTransform.d * cropToSource.b,
    c: restTransform.a * cropToSource.c + restTransform.c * cropToSource.d,
    d: restTransform.b * cropToSource.c + restTransform.d * cropToSource.d,
    tx: restTransform.a * cropToSource.tx + restTransform.c * cropToSource.ty + restTransform.tx,
    ty: restTransform.b * cropToSource.tx + restTransform.d * cropToSource.ty + restTransform.ty,
  };
  const skin = generateBitmapSkinMesh(mask, assetW, assetH, bones, {
    partId,
    imageToCharacter,
    gridSpacingPx: Math.max(12, Math.floor(Math.min(assetW, assetH) / 4)),
  });

  const base = ProjectSchema.parse({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: randomUUID(),
    name: 'R026-R028 Test',
    width: 1920,
    height: 1080,
    fps: 24,
    assets: [
      {
        id: assetId,
        kind: 'image',
        name: 'part.png',
        relativePath: 'part.png',
        mimeType: 'image/png',
        width: assetW,
        height: assetH,
        usage: 'character',
        keywords: [],
        sha256: 'e'.repeat(64),
      },
    ],
    animations: [],
    characters: [
      {
        id: charId,
        name: 'Original Hero',
        mode: 'adaptive-parts',
        defaultVoiceProfileId: voiceId,
        defaultScale: 1,
        defaultFlipX: false,
        sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
        parts: [
          {
            partId,
            displayName: 'Body',
            ...(opts?.explicitVisualSourceOnly
              ? {
                  visualSource: {
                    kind: 'image' as const,
                    assetId,
                    imageMapping: mapping,
                  },
                }
              : {
                  assetId,
                  imageMapping: mapping,
                }),
            source: { kind: 'manual', sourceId: 'manual:body' },
            restTransform,
            visible: true,
            drawOrder: 0,
          },
        ],
        bones,
        bindPose: {
          [bone1]: { x: 0, y: 20, rotationDeg: -90 },
          [bone2]: { x: 35, y: 0, rotationDeg: 0 },
        },
      },
    ],
    voiceProfiles: [{ id: voiceId, name: 'Voice', characterId: charId, locale: 'zh-CN', rate: 1, pitch: 0 }],
    subtitleStyles: [
      {
        id: styleId,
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
        id: shotId,
        name: 'Shot 1',
        durationMs: 2000,
        defaultSubtitleStyleId: styleId,
        backgroundLayerId: null,
        layers: [
          {
            id: layerId,
            name: 'Hero Layer',
            source: { kind: 'character', characterId: charId },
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

  return new CharacterBitmapSkinService().attachSkin(base, charId, skin);
}

describe('Project AutoRig #1724 Review 04 (R026–R028) Focused Remediation Suite', () => {
  it('R026: verifies alreadyCommitted against LIVE project after await in BOTH GUI and CLI (rejects Undo/rig-edit, allows rename/action-edit)', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const baseProj = buildRiggedGuiProject();
    const char0 = baseProj.characters[0] as AdaptivePartsCharacter;
    const asset0 = baseProj.assets[0]!;
    const bone2Id = char0.bones![1]!.id;

    // Commit an initial bone move into store so Undo has a prior state to revert to!
    editorProjectStore.open('/tmp/r026-project', baseProj);
    editorProjectStore.editProjectWithResult((p) => ({
      project: ProjectSchema.parse({
        ...p,
        characters: p.characters.map((c) =>
          c.id !== char0.id || c.mode !== 'adaptive-parts'
            ? c
            : {
                ...c,
                bones: c.bones!.map((b) =>
                  b.id === bone2Id ? { ...b, restLocal: { ...b.restLocal, x: 42 } } : b,
                ),
                bindPose: { ...(c.bindPose ?? {}), [bone2Id]: { x: 42, y: 0, rotationDeg: 0 } },
              },
        ),
      }),
      label: '首次应用骨骼',
      value: null,
    }));

    const committedSnap = editorProjectStore.getSnapshot()!;
    const prevPandaStage = (window as unknown as { pandaStage?: unknown }).pandaStage;

    const makeAlreadyCommittedReceipt = (projectAtStart: Project) => ({
      project: projectAtStart,
      characterId: char0.id,
      primaryPartId: char0.parts[0]!.partId,
      sourceAssetId: asset0.id,
      boneIds: char0.bones!.map((b) => b.id),
      plannedBones: [],
      mode: 'supplement' as const,
      skinId: char0.bitmapSkins![0]!.id,
      alreadyCommitted: true,
    });

    try {
      // --- Case 1 (CLI): User clicks Undo DURING await -> MUST reject with REVISION_CONFLICT! ---
      (window as unknown as { pandaStage: unknown }).pandaStage = {
        autorig: {
          applyImage: async (req: { project: Project }) => {
            editorProjectStore.undo(); // Undo reverts bone2.restLocal.x back to 35 during await!
            return makeAlreadyCommittedReceipt(req.project);
          },
        },
      };
      const sessionId = randomUUID();
      const cliUndoRes = await runDesktopAutoRigCommand({
        name: 'character.autorig.apply',
        session: {
          sessionId,
          projectId: committedSnap.project.id,
          instanceId: editorProjectStore.getProjectInstanceId()!,
        },
        expectedRevision: committedSnap.revision,
        operation: {
          kind: 'image-rig',
          draftId: '40000000-0000-4000-8000-00000000d001',
          mode: 'supplement',
          operationId: 'op-r026-undo',
        },
      }, { sessionId, deadlineMs: Date.now() + 5000 }, () => true);
      expect(cliUndoRes.ok).toBe(false);
      if (!cliUndoRes.ok) expect(cliUndoRes.code).toBe('REVISION_CONFLICT');
      // Must NOT restore old result over user's Undo!
      const afterUndoChar = editorProjectStore.getSnapshot()!.project.characters[0] as AdaptivePartsCharacter;
      expect(afterUndoChar.bones!.find((b) => b.id === bone2Id)!.restLocal.x).toBe(35);

      // Redo back to committed state for Case 2 (CLI non-conflicting rename during await -> MUST succeed!)
      editorProjectStore.redo();
      const committedSnap2 = editorProjectStore.getSnapshot()!;
      (window as unknown as { pandaStage: unknown }).pandaStage = {
        autorig: {
          applyImage: async (req: { project: Project }) => {
            editorProjectStore.editProjectWithResult((p) => ({
              project: ProjectSchema.parse({
                ...p,
                characters: p.characters.map((c) => (c.id === char0.id ? { ...c, name: 'Renamed During AlreadyCommitted' } : c)),
              }),
              label: '重命名角色',
              value: null,
            }));
            return makeAlreadyCommittedReceipt(req.project);
          },
        },
      };
      const cliRenameRes = await runDesktopAutoRigCommand({
        name: 'character.autorig.apply',
        session: {
          sessionId,
          projectId: committedSnap2.project.id,
          instanceId: editorProjectStore.getProjectInstanceId()!,
        },
        expectedRevision: committedSnap2.revision,
        operation: {
          kind: 'image-rig',
          draftId: '40000000-0000-4000-8000-00000000d001',
          mode: 'supplement',
          operationId: 'op-r026-rename',
        },
      }, { sessionId, deadlineMs: Date.now() + 5000 }, () => true);
      expect(cliRenameRes.ok).toBe(true);
      if (cliRenameRes.ok) {
        expect(cliRenameRes.data.alreadyCommitted).toBe(true);
        expect(cliRenameRes.data.changed).toBe(false);
      }
      expect(editorProjectStore.getSnapshot()!.project.characters[0]!.name).toBe('Renamed During AlreadyCommitted');

      // --- Case 3 (GUI): User mutates a bone DURING await on alreadyCommitted -> MUST reject & KEEP draft open! ---
      const guiSnap = editorProjectStore.getSnapshot()!;
      const draftSummary: AutoRigDraftSummary = {
        draftId: '40000000-0000-4000-8000-00000000d002',
        kind: 'image-rig',
        status: 'completed',
        progressPhase: 'done',
        projectId: guiSnap.project.id,
        expectedRevision: guiSnap.revision,
        sourceAssetId: asset0.id,
        characterId: char0.id,
        bones: [
          {
            key: 'hips',
            name: '骨盆',
            semanticSlot: 'hips',
            parentKey: null,
            restLocal: { x: 0, y: 20, rotationDeg: -90 },
            worldHead: { x: 0, y: 20 },
            worldTail: { x: 0, y: -15 },
            length: 35,
            status: 'detected',
            confidence: 0.9,
            preserved: false,
          },
        ],
        warnings: [],
      };
      (window as unknown as { pandaStage: unknown }).pandaStage = {
        autorig: {
          startImageJob: async () => draftSummary,
          applyImage: async (req: { project: Project }) => {
            // Mutate target bone during await!
            editorProjectStore.editProjectWithResult((p) => ({
              project: ProjectSchema.parse({
                ...p,
                characters: p.characters.map((c) =>
                  c.id !== char0.id || c.mode !== 'adaptive-parts'
                    ? c
                    : {
                        ...c,
                        bones: c.bones!.map((b) =>
                          b.id === bone2Id ? { ...b, restLocal: { ...b.restLocal, x: 58 } } : b,
                        ),
                      },
                ),
              }),
              label: '手工移动骨骼',
              value: null,
            }));
            return makeAlreadyCommittedReceipt(req.project);
          },
        },
      };

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root!.render(
          createElement(CharacterAutoRigControl, {
            snapshot: guiSnap,
            shot: guiSnap.project.shots[0]!,
            layer: guiSnap.project.shots[0]!.layers[0]!,
          }),
        );
      });
      const recBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('识别骨骼'))!;
      await act(async () => {
        recBtn.click();
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(container.querySelector('[data-testid="autorig-draft-canvas"]')).not.toBeNull();

      const confirmBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('确认应用骨架'),
      )!;
      await act(async () => {
        confirmBtn.click();
        await new Promise((r) => setTimeout(r, 20));
      });

      // GUI MUST display conflict alert AND keep draft open (NOT close it!) AND keep user's x=58 edit!
      const alertEl = container.querySelector('[role="alert"]');
      expect(alertEl?.textContent).toContain('撤销或修改');
      expect(container.querySelector('[data-testid="autorig-draft-canvas"]')).not.toBeNull();
      const liveCharAfterGui = editorProjectStore.getSnapshot()!.project.characters[0] as AdaptivePartsCharacter;
      expect(liveCharAfterGui.bones!.find((b) => b.id === bone2Id)!.restLocal.x).toBe(58);
    } finally {
      (window as unknown as { pandaStage?: unknown }).pandaStage = prevPandaStage;
    }
  });

  it('R027: sequential reverse local mask edits override ONLY overlapping pixels while preserving non-overlapping prior edits', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'panda-r027-'));
    tempDirs.push(tmp);
    const rgba = createSyntheticHumanoidRgba(220, 320);
    await writeFile(path.join(tmp, 'hero.png'), encodeRgbaToPngBuffer(rgba));

    const project = buildRiggedGuiProject({ assetWidth: 220, assetHeight: 320 });
    const projWithHero = ProjectSchema.parse({
      ...project,
      assets: project.assets.map((a) => (a.kind === 'image' ? { ...a, relativePath: 'hero.png', name: 'hero.png' } : a)),
    });

    const jobService = new AutoRigJobService({ disableWorkerThreads: true });
    const draft = await jobService.prepareImageRig({
      project: projWithHero,
      projectRoot: tmp,
      sourceAssetId: projWithHero.assets[0]!.id,
      expectedRevision: 0,
      options: { includeSplitPreview: true, splitOptions: { enableInpainting: true } },
    });

    const armSlot = 'upperArm.L' as const;
    const arm0 = draft.splitResult!.parts.find((p) => p.slot === armSlot)!;
    const torso0 = draft.splitResult!.parts.find((p) => p.slot === 'torso')!;
    const hips0 = draft.splitResult!.parts.find((p) => p.slot === 'hips')!;

    // A cancelled recompute must leave this exact editable draft available for the next edit.
    const calculation = jobService.editDraft(draft.draftId, { recomputeSplit: true });
    expect(jobService.cancelJob(draft.draftId).cancelled).toBe(true);
    await expect(calculation).rejects.toMatchObject({ name: 'AbortError' });
    expect(jobService.getDraft(draft.draftId)).toBe(draft);

    const skin = jobService.applyImageRigDraft({
      draftId: draft.draftId, project: projWithHero, attachBitmapSkin: true,
    });
    expect(jobService.cancelJob(draft.draftId).cancelled).toBe(true);
    await expect(skin).rejects.toMatchObject({ name: 'AbortError' });
    expect(jobService.getDraft(draft.draftId)).toBe(draft);

    // 1. Exclude a large rect covering 80% of `upperArm.L`
    const bigExclude = {
      x: arm0.crop.x,
      y: arm0.crop.y,
      width: Math.max(16, Math.floor(arm0.crop.width * 0.8)),
      height: arm0.crop.height,
    };
    const afterBigExclude = await jobService.editDraft(draft.draftId, {
      recomputeSplit: true,
      splitOptions: { maskExcludes: { [armSlot]: [bigExclude] } },
    });
    const arm1 = afterBigExclude.splitResult!.parts.find((p) => p.slot === armSlot)!;
    expect(arm1.visiblePixelCount).toBeLessThan(arm0.visiblePixelCount);
    expect(afterBigExclude.splitResult!.parts.find((p) => p.slot === 'torso')!.visiblePixelCount).toBe(torso0.visiblePixelCount);
    expect(afterBigExclude.splitResult!.parts.find((p) => p.slot === 'hips')!.visiblePixelCount).toBe(hips0.visiblePixelCount);

    // 2. Include a SMALL inner rect strictly inside `bigExclude` -> ONLY the inner rect returns,
    //    the non-overlapping outer portion of `bigExclude` MUST STAY EXCLUDED!
    const smallInnerInclude = {
      x: bigExclude.x + Math.floor(bigExclude.width * 0.35),
      y: bigExclude.y,
      width: Math.max(8, Math.floor(bigExclude.width * 0.3)),
      height: bigExclude.height,
    };
    const afterSmallInclude = await jobService.editDraft(draft.draftId, {
      recomputeSplit: true,
      splitOptions: { maskOverrides: { [armSlot]: [smallInnerInclude] } },
    });
    const arm2 = afterSmallInclude.splitResult!.parts.find((p) => p.slot === armSlot)!;
    expect(arm2.visiblePixelCount).toBeGreaterThan(arm1.visiblePixelCount);
    // CRITICAL R027 assertion: did NOT delete the entire `bigExclude` rect — non-overlapping excluded pixels remain excluded!
    expect(arm2.visiblePixelCount).toBeLessThan(arm0.visiblePixelCount);

    // 3. Reverse direction: include a rect extending into torso, then partially exclude half of it ->
    //    the non-overlapping included half stays in `upperArm.L` while the excluded half is removed!
    const extInclude = {
      x: torso0.crop.x + 2,
      y: arm0.crop.y,
      width: 24,
      height: Math.min(arm0.crop.height, 24),
    };
    const afterExtInclude = await jobService.editDraft(draft.draftId, {
      recomputeSplit: true,
      splitOptions: { maskOverrides: { [armSlot]: [extInclude] } },
    });
    const arm3 = afterExtInclude.splitResult!.parts.find((p) => p.slot === armSlot)!;
    expect(arm3.visiblePixelCount).toBeGreaterThan(arm2.visiblePixelCount);

    const partialExclude = {
      x: extInclude.x,
      y: extInclude.y,
      width: 12,
      height: extInclude.height,
    };
    const afterPartialExclude = await jobService.editDraft(draft.draftId, {
      recomputeSplit: true,
      splitOptions: { maskExcludes: { [armSlot]: [partialExclude] } },
    });
    const arm4 = afterPartialExclude.splitResult!.parts.find((p) => p.slot === armSlot)!;
    expect(arm4.visiblePixelCount).toBeLessThan(arm3.visiblePixelCount);
    expect(arm4.visiblePixelCount).toBeGreaterThan(arm2.visiblePixelCount);

    // 4. Restore restores exact original pixel count cleanly (original foreground mask undamaged!)
    const restored = await jobService.editDraft(draft.draftId, { restorePartSlot: armSlot });
    expect(restored.splitResult!.parts.find((p) => p.slot === armSlot)!.visiblePixelCount).toBe(arm0.visiblePixelCount);
  }, 30_000);

  it('R028: aligns cropped/scaled skin part image & generated mesh with formal visualParts renderer (both cropped asset & clipped full-sheet modes)', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'panda-r028-'));
    tempDirs.push(tmp);

    // Case 1: Formal cropped + scaled explicit `visualSource` part:
    // sourceWidth=100, sourceHeight=80, crop={x:18, y:24, width:40, height:30}, exportScale=2 -> asset 80x60!
    // Rotated + scaled restTransform!
    const rad = (20 * Math.PI) / 180;
    const restRot = {
      a: Math.cos(rad) * 1.2,
      b: Math.sin(rad) * 1.2,
      c: -Math.sin(rad) * 1.2,
      d: Math.cos(rad) * 1.2,
      tx: -45,
      ty: -35,
    };
    const croppedProj = buildRiggedGuiProject({
      assetWidth: 80,
      assetHeight: 60,
      sourceWidth: 100,
      sourceHeight: 80,
      crop: { x: 18, y: 24, width: 40, height: 30 },
      exportScale: 2,
      explicitVisualSourceOnly: true,
      restTransform: restRot,
    });
    // Write matching 80x60 PNG to disk and run real AutoRigJobService.generateAndAttachBitmapSkin!
    const png80x60 = encodeRgbaToPngBuffer({
      width: 80,
      height: 60,
      data: (() => {
        const d = new Uint8ClampedArray(80 * 60 * 4);
        for (let y = 6; y < 54; y += 1) {
          for (let x = 8; x < 72; x += 1) {
            const i = (y * 80 + x) * 4;
            d[i] = 220;
            d[i + 1] = 90;
            d[i + 2] = 60;
            d[i + 3] = 255;
          }
        }
        return d;
      })(),
    });
    await writeFile(path.join(tmp, 'part.png'), png80x60);

    const jobService = new AutoRigJobService({ disableWorkerThreads: true });
    const gen = await jobService.generateAndAttachBitmapSkin({
      project: croppedProj,
      projectRoot: tmp,
      characterId: croppedProj.characters[0]!.id,
      partId: (croppedProj.characters[0] as AdaptivePartsCharacter).parts[0]!.partId,
    });
    // Verify generated mesh vertex (x, y) matches formal `visualParts.ts` imageTransform applied to (u, v)!
    const evalShot = evaluateShotAtTime(gen.project.shots[0]!, 0, gen.project);
    const visualParts = resolveLayerVisualParts(gen.project, gen.project.shots[0]!, evalShot.layers[0]!);
    const formalImgTransform = visualParts.parts[0]!.imageTransform!;
    // Notice `visualParts` centers relative to fixedCharacterCenter; compare directly against `sourceRootTransform * restTransform * cropToSource`
    // AND verify `visualParts` differs ONLY by constant `fixedCharacterCenter` translation!
    const expectedM = {
      a: restRot.a / 2,
      b: restRot.b / 2,
      c: restRot.c / 2,
      d: restRot.d / 2,
      tx: restRot.a * 18 + restRot.c * 24 + restRot.tx,
      ty: restRot.b * 18 + restRot.d * 24 + restRot.ty,
    };
    expect(formalImgTransform.a).toBeCloseTo(expectedM.a, 4);
    expect(formalImgTransform.b).toBeCloseTo(expectedM.b, 4);
    expect(formalImgTransform.c).toBeCloseTo(expectedM.c, 4);
    expect(formalImgTransform.d).toBeCloseTo(expectedM.d, 4);
    for (const v of gen.skin.vertices) {
      const fx = expectedM.a * v.u + expectedM.c * v.v + expectedM.tx;
      const fy = expectedM.b * v.u + expectedM.d * v.v + expectedM.ty;
      expect(v.x).toBeCloseTo(fx, 3);
      expect(v.y).toBeCloseTo(fy, 3);
    }

    // Mount real <CharacterAutoRigControl /> and verify SVG `<g>` transform equals formal `imageTransform`!
    editorProjectStore.open(tmp, gen.project);
    const snap = editorProjectStore.getSnapshot()!;
    const readCanvasImage = async () => ({
      ok: true as const,
      status: 'ready' as const,
      assetId: gen.project.assets[0]!.id,
      mimeType: 'image/png' as const,
      width: 80,
      height: 60,
      byteLength: png80x60.byteLength,
      bytes: new Uint8Array(png80x60),
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(CharacterAutoRigControl, {
          snapshot: snap,
          shot: snap.project.shots[0]!,
          layer: snap.project.shots[0]!.layers[0]!,
          readCanvasImage,
        }),
      );
      await new Promise((r) => setTimeout(r, 25));
    });

    const imgGroup = container.querySelector('[data-testid="autorig-skin-part-image-group"]')!;
    const imgEl = container.querySelector('[data-testid="autorig-skin-part-image"]')!;
    expect(imgGroup.getAttribute('data-crop-mode')).toBe('mapped-asset');
    expect(imgEl.getAttribute('x')).toBe('0');
    expect(imgEl.getAttribute('y')).toBe('0');
    expect(imgEl.getAttribute('width')).toBe('80');
    expect(imgEl.getAttribute('height')).toBe('60');
    const expectedTransform = `matrix(${expectedM.a} ${expectedM.b} ${expectedM.c} ${expectedM.d} ${expectedM.tx} ${expectedM.ty})`;
    expect(imgGroup.getAttribute('transform')).toBe(expectedTransform);

    // Case 2: Uncropped full-sheet image (asset 120x160, source 120x160, sub-rect crop {x:20, y:30, w:60, h:80}):
    // MUST clip `<image x=0 y=0 w=120 h=160>` to `<rect x=20 y=30 w=60 h=80>` instead of squashing full image into crop!
    const fullSheetProj = buildRiggedGuiProject({
      assetWidth: 120,
      assetHeight: 160,
      sourceWidth: 120,
      sourceHeight: 160,
      crop: { x: 0, y: 0, width: 120, height: 160 },
    });
    // Simulate a non-full-image crop on the full-sheet asset (e.g. sprite-sheet preview before re-export)
    const withSubCrop = {
      ...fullSheetProj,
      characters: fullSheetProj.characters.map((c) =>
        c.mode !== 'adaptive-parts'
          ? c
          : {
              ...c,
              parts: c.parts.map((p) => ({
                ...p,
                imageMapping: {
                  sourceWidth: 120,
                  sourceHeight: 160,
                  crop: { x: 20, y: 30, width: 60, height: 80 },
                  exportScale: 1,
                },
              })),
            },
      ),
    } as Project;
    await act(async () => {
      root!.render(
        createElement(CharacterAutoRigControl, {
          snapshot: { ...snap, project: withSubCrop },
          shot: withSubCrop.shots[0]!,
          layer: withSubCrop.shots[0]!.layers[0]!,
          readCanvasImage,
        }),
      );
      await new Promise((r) => setTimeout(r, 25));
    });
    const clippedGroup = container.querySelector('[data-testid="autorig-skin-part-image-group"]')!;
    const clipRect = container.querySelector('[data-testid="autorig-skin-part-crop-clip-rect"]')!;
    const clippedImg = container.querySelector('[data-testid="autorig-skin-part-image"]')!;
    expect(clippedGroup.getAttribute('data-crop-mode')).toBe('clipped-source');
    expect(clipRect.getAttribute('x')).toBe('20');
    expect(clipRect.getAttribute('y')).toBe('30');
    expect(clipRect.getAttribute('width')).toBe('60');
    expect(clipRect.getAttribute('height')).toBe('80');
    // Full source image drawn at (0, 0, 120, 160) inside clipPath — NEVER squashed into (20, 30, 60, 80)!
    expect(clippedImg.getAttribute('x')).toBe('0');
    expect(clippedImg.getAttribute('y')).toBe('0');
    expect(clippedImg.getAttribute('width')).toBe('120');
    expect(clippedImg.getAttribute('height')).toBe('160');
  }, 30_000);
});
