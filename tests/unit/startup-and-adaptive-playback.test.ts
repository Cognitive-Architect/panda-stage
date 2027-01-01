// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildEditorStageRenderModel,
  evaluateShotAtTime,
  type EvaluatedFlaGraphicVisual,
  type EditorStageRenderModel,
} from '../../src/domain';
import type { CharacterPropOcclusionSplit } from '../../src/domain/selectors/propOcclusionSplit';
import {
  AdaptivePreviewQualityController,
} from '../../src/renderer/features/canvas/adaptivePreviewQuality';
import {
  buildEditorDirectStagePlan,
  editorPlaybackFrame,
  sameEditorPlaybackFrame,
} from '../../src/renderer/features/canvas/editorDirectStageModel';
import { DirectStagePainter } from '../../src/renderer/stage/direct-painter/DirectStagePainter';
import type { StageRenderModel } from '../../src/shared/stage/render-model';
import { buildProject } from './domain/testProject';

function createMinimalFlaGraphic(resourceAssetIds: readonly string[] = []): EvaluatedFlaGraphicVisual {
  return {
    assetId: 'fla-graphic-1',
    symbolName: 'ActorHead',
    frameIndex: 0,
    totalFrames: 1,
    canvas: { width: 200, height: 200 },
    resourceAssetIds,
    structureFrame: {
      frameIndex: 0,
      nodes: [
        {
          nodeId: 'node-1',
          kind: 'shape',
          matrix: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
          opacity: 1,
          bounds: { x: -50, y: -50, width: 100, height: 100 },
          shapeRegions: [
            {
              regionId: 'region-1',
              fillColor: '#ff0000',
              fillOpacity: 1,
              pathD: 'M -40 -40 L 40 -40 L 40 40 L -40 40 Z',
              bounds: { x: -40, y: -40, width: 80, height: 80 },
            },
          ],
        },
      ],
    },
  } as unknown as EvaluatedFlaGraphicVisual;
}

describe('#2730 AdaptivePreviewQualityController', () => {
  it('steps down under sustained heavy frames during motion, applies hysteresis, and restores full clarity immediately on pause/settle', () => {
    const controller = new AdaptivePreviewQualityController();
    expect(controller.currentScale).toBe(1);
    expect(controller.resolvePixelRatio(2, { activeMotion: false })).toBe(2);

    // Single slow frame does not immediately downgrade
    expect(controller.recordFrameDuration(22, { activeMotion: true })).toBe(1);
    // Second consecutive slow frame steps down 1.0 -> 0.75
    expect(controller.recordFrameDuration(24, { activeMotion: true })).toBe(0.75);
    expect(controller.resolvePixelRatio(2, { activeMotion: true })).toBe(1.5);
    expect(controller.resolveRasterScale({ activeMotion: true })).toBe(0.75);

    // Borderline 12ms frames stay in deadband without oscillation
    expect(controller.recordFrameDuration(12, { activeMotion: true })).toBe(0.75);
    expect(controller.recordFrameDuration(12, { activeMotion: true })).toBe(0.75);

    // Two more slow frames step down 0.75 -> 0.5 (floor)
    expect(controller.recordFrameDuration(28, { activeMotion: true })).toBe(0.75);
    expect(controller.recordFrameDuration(30, { activeMotion: true })).toBe(0.5);
    expect(controller.recordFrameDuration(40, { activeMotion: true })).toBe(0.5);
    expect(controller.resolvePixelRatio(2, { activeMotion: true })).toBe(1);

    // Sustained fast frames recover with hysteresis (6 frames < 8ms)
    for (let i = 0; i < 5; i++) {
      expect(controller.recordFrameDuration(4, { activeMotion: true })).toBe(0.5);
    }
    expect(controller.recordFrameDuration(4, { activeMotion: true })).toBe(0.75);

    // Explicit lightPlayback caps active motion at 0.5 without losing pause clarity
    expect(controller.resolvePixelRatio(2, { activeMotion: true, lightPlayback: true })).toBe(1);
    expect(controller.resolveRasterScale({ activeMotion: true, lightPlayback: true })).toBe(0.5);

    // Pause / settle immediately restores full 1.0 clarity
    expect(controller.resolvePixelRatio(2, { activeMotion: false, lightPlayback: true })).toBe(2);
    expect(controller.resolveRasterScale({ activeMotion: false, lightPlayback: true })).toBe(1);
    expect(controller.settle()).toBe(true);
    expect(controller.currentScale).toBe(1);
    expect(controller.settle()).toBe(false);
  });
});

describe('#2730 Direct-canvas parity for occlusion splits and native layered FLA actors', () => {
  it('supports occlusion splits on direct canvas and distinguishes Map/Set occlusion changes in editorPlaybackFrame', () => {
    const project = buildProject();
    const shot = project.shots[0]!;
    const evaluatedShot = evaluateShotAtTime(shot, 0, project);
    const stageModel = buildEditorStageRenderModel(project, shot, evaluatedShot);
    const currentReadyImages = new Map<string, HTMLImageElement>();
    for (const asset of project.assets) {
      if (asset.kind === 'image') {
        currentReadyImages.set(asset.id, { width: asset.width, height: asset.height } as HTMLImageElement);
      }
    }

    const plan = buildEditorDirectStagePlan({
      project,
      stageModel,
      evaluatedShot,
      stageWidth: project.width,
      stageHeight: project.height,
      currentReadyImages,
      imagesByResourceKey: new Map(),
      hasCoverageMasks: false,
      hasOcclusionSplits: true,
    });
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;

    const splitA: CharacterPropOcclusionSplit = {
      hiddenPartIdsByCharacterId: new Map([['char-1', new Set(['front-arm'])]]),
      frontOverlaysAfterPropId: new Map([
        ['prop-1', [{ characterLayerId: 'char-1', characterPartIds: new Set(['front-arm']) }]],
      ]),
    };
    const splitB: CharacterPropOcclusionSplit = {
      hiddenPartIdsByCharacterId: new Map([['char-1', new Set(['front-hand'])]]),
      frontOverlaysAfterPropId: new Map([
        ['prop-1', [{ characterLayerId: 'char-1', characterPartIds: new Set(['front-hand']) }]],
      ]),
    };
    const frameA1 = editorPlaybackFrame(plan, { pixelRatio: 1, occlusionSplit: splitA });
    const frameA2 = editorPlaybackFrame(plan, { pixelRatio: 1, occlusionSplit: splitA });
    const frameB = editorPlaybackFrame(plan, { pixelRatio: 1, occlusionSplit: splitB });
    const frameHalf = editorPlaybackFrame(plan, { pixelRatio: 1, occlusionSplit: splitA, previewRasterScale: 0.5 });

    expect(sameEditorPlaybackFrame(frameA1, frameA2)).toBe(true);
    expect(sameEditorPlaybackFrame(frameA1, frameB)).toBe(false);
    expect(sameEditorPlaybackFrame(frameA1, frameHalf)).toBe(false);
  });

  it('supports native layered FLA graphic parts on direct canvas and borrows resourceAssetIds while falling back when missing', () => {
    const project = buildProject();
    const shot = project.shots[0]!;
    const evaluatedShot = evaluateShotAtTime(shot, 0, project);
    const baseStageModel = buildEditorStageRenderModel(project, shot, evaluatedShot);
    const firstNonBgLayer = baseStageModel.layers.find((entry) => !entry.render.isBackground) ?? baseStageModel.layers[0]!;
    const resourceAssetId = project.assets.find((asset) => asset.kind === 'image')!.id;

    const flaGraphic = createMinimalFlaGraphic([resourceAssetId]);
    const stageModel: EditorStageRenderModel = {
      ...baseStageModel,
      layers: [
        {
          ...firstNonBgLayer,
          visual: {
            ...firstNonBgLayer.visual,
            kind: 'composite-character',
            parts: [
              {
                partId: 'head-vector-part',
                ownerLayerId: firstNonBgLayer.layer.id,
                slot: 'head',
                drawOrder: 0,
                ownerZIndex: firstNonBgLayer.evaluated.zIndex,
                source: { kind: 'adaptive-part-fla-graphic', characterPartId: 'head', animationId: 'anim-1' },
                flaGraphic,
                localRect: { x: -100, y: -100, width: 200, height: 200 },
                rotationDeg: 0,
                flipX: false,
                opacity: 1,
                visible: true,
              },
            ],
            combinedLocalBounds: { x: -100, y: -100, width: 200, height: 200 },
          },
        },
      ],
    };

    // Missing resource asset cleanly falls back to Konva
    const missingPlan = buildEditorDirectStagePlan({
      project,
      stageModel,
      evaluatedShot,
      stageWidth: project.width,
      stageHeight: project.height,
      currentReadyImages: new Map(),
      imagesByResourceKey: new Map(),
      hasCoverageMasks: false,
      hasOcclusionSplits: false,
    });
    expect(missingPlan.supported).toBe(false);

    // Ready resource asset succeeds and is borrowed under raw assetId for renderFlaGraphicSurface
    const readyImg = { width: 200, height: 200 } as HTMLImageElement;
    const readyPlan = buildEditorDirectStagePlan({
      project,
      stageModel,
      evaluatedShot,
      stageWidth: project.width,
      stageHeight: project.height,
      currentReadyImages: new Map([[resourceAssetId, readyImg]]),
      imagesByResourceKey: new Map(),
      hasCoverageMasks: false,
      hasOcclusionSplits: false,
    });
    expect(readyPlan.supported).toBe(true);
    if (!readyPlan.supported) return;
    expect(readyPlan.borrowedImages.get(resourceAssetId)).toBe(readyImg);
    expect(readyPlan.model.layers[0]?.parts[0]?.flaGraphic).toBe(flaGraphic);
  });
});

describe('#2730 DirectStagePainter previewRasterScale isolation', () => {
  it('ignores previewRasterScale during formal directOutput export while supporting it for interactive preview', () => {
    const painter = new DirectStagePainter();
    const ctx = {
      fillStyle: '',
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      imageSmoothingEnabled: true,
      imageSmoothingQuality: 'low',
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      scale: vi.fn(),
      transform: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(),
      clip: vi.fn(),
      drawImage: vi.fn(),
      getTransform: vi.fn(() => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 })),
      canvas: { width: 1280, height: 720 },
    };
    const surface = {
      width: 1280,
      height: 720,
      getContext: vi.fn(() => ctx),
    };
    const model: StageRenderModel = {
      width: 1280,
      height: 720,
      shotId: 'shot-1',
      timeMs: 0,
      layers: [],
    };

    painter.paintFrame(surface as unknown as HTMLCanvasElement, model, {
      pixelRatio: 1,
      previewRasterScale: 0.5,
      directOutput: { width: 1280, height: 720, x: 0, y: 0, scale: 1, fill: '#000000' },
    });
    expect(surface.width).toBe(1280);
    expect(surface.height).toBe(720);
    painter.dispose();
  });
});

describe('#2730 Renderer cold-start lazy split of heavy desktop automation handlers', () => {
  it('keeps heavy async automation modules out of static imports in useDesktopAutomation.ts', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/renderer/shell/useDesktopAutomation.ts'),
      'utf8',
    );
    const heavyModules = [
      'desktopAutomationAutoRig',
      'nativeBitmapTraceSource',
      'desktopAutomationFlaParts',
      'desktopAutomationFlaRaster',
      'desktopAutomationGenesis',
      'desktopAutomationVisual',
      'desktopAutomationDialogueSplice',
    ];
    for (const mod of heavyModules) {
      expect(source).not.toMatch(new RegExp(`from\\s+['"][^'"]*${mod}['"]`, 'u'));
    }
    expect(source).toMatch(/import\(['"]\.\/desktopAutomationAsyncHandlers['"]\)/u);
  });
});
