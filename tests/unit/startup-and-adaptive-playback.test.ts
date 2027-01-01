// @vitest-environment happy-dom
import type Konva from 'konva';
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
  attachAdaptiveEditorCanvas,
} from '../../src/renderer/features/canvas/adaptivePreviewQuality';
import { canvasImageResourceKey } from '../../src/renderer/features/canvas/canvasImageResources';
import * as graphicRenderer from '../../src/renderer/features/canvas/flaGraphicCanvasRenderer';
import { SelectableLayer } from '../../src/renderer/features/canvas/SelectableLayer';
import {
  buildEditorDirectStagePlan,
  editorPlaybackFrame,
  sameEditorPlaybackFrame,
} from '../../src/renderer/features/canvas/editorDirectStageModel';
import { DirectStagePainter } from '../../src/renderer/stage/direct-painter/DirectStagePainter';
import type { StageRenderModel } from '../../src/shared/stage/render-model';
import { buildProject } from './domain/testProject';
import { buildNativeBitmapOnlyProject, buildSourceGraphicFixture, placeGraphicLayer, UNUSED_MEDIA_ASSET_ID } from '../helpers/nativeGraphicProject';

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
  it('adapts only the artwork during a slow edit and redraws at full resolution on release', () => {
    let ratio = 1.5;
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const draws: number[] = [];
    const canvas = document.createElement('canvas');
    const hit = vi.fn();
    const batchDraw = vi.fn();
    const layer = {
      getNativeCanvasElement: () => canvas,
      getCanvas: () => ({ getPixelRatio: () => ratio, setPixelRatio: (next: number) => { ratio = next; } }),
      getHitCanvas: hit,
      batchDraw,
      clearBeforeDraw: () => false,
      drawScene() { draws.push(ratio); now += 24; return this; },
    } as unknown as Konva.Layer;
    try {
      const artwork = attachAdaptiveEditorCanvas(layer, 1.5, () => false);
      artwork.setEditing(true);
      layer.drawScene();
      layer.drawScene();
      layer.drawScene();
      expect(draws).toEqual([1.5, 1.5, 1.125]);
      artwork.setEditing(false);
      expect(batchDraw).toHaveBeenCalledOnce();
      layer.drawScene();
      expect(draws.at(-1)).toBe(1.5);
      expect(hit).not.toHaveBeenCalled();
      artwork.detach();
    } finally {
      clock.mockRestore();
    }
  });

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
  it.each(['native', 'source'])('paints a standalone %s graphic from evaluated nodes without loading a baked frame', origin => {
    const source = origin === 'native' ? buildNativeBitmapOnlyProject() : buildSourceGraphicFixture();
    const placed = placeGraphicLayer(source.project, source.project.shots[0]!.id,
      'animationId' in source ? source.animationId : source.definitionId);
    const { project } = placed;
    const shot = project.shots[0]!;
    const evaluatedShot = evaluateShotAtTime(shot, 0, project);
    const stage = buildEditorStageRenderModel(project, shot, evaluatedShot);
    const layer = stage.layers.find(row => row.layer.id === placed.layerId)!;
    const graphic = layer.visual.flaGraphic!;
    expect(graphic.structureFrame).toBeTruthy();
    expect(Boolean(layer.visual.parts[0]?.assetId)).toBe(origin === 'source');
    expect(graphic.resourceAssetIds).not.toContain(graphic.frameAssetId);
    const images = new Map(graphic.resourceAssetIds.map(id => [id, new Image()]));
    const plan = () => buildEditorDirectStagePlan({
      project, stageModel: { ...stage, layers: [layer] }, evaluatedShot,
      stageWidth: project.width, stageHeight: project.height,
      currentReadyImages: images, imagesByResourceKey: new Map(), hasCoverageMasks: false,
    });
    const ready = plan();
    expect(ready).toMatchObject({ supported: true });
    if (!ready.supported) return;
    expect(ready.model.layers[0]?.visual?.flaGraphic).toBe(graphic);
    expect(ready.model.layers[0]?.parts[0]?.sourceUrl).toBe('');
    expect(ready.borrowedImages).toEqual(images);
    images.delete(UNUSED_MEDIA_ASSET_ID);
    expect(plan().supported).toBe(false);
  });

  it('keeps both retained and current versions when the same embedded bitmap has two layer sources', () => {
    const source = buildSourceGraphicFixture();
    const first = placeGraphicLayer(source.project, source.shotId, source.definitionId);
    const second = placeGraphicLayer(first.project, source.shotId, source.definitionId);
    const { project } = second;
    const shot = project.shots[0]!;
    const evaluatedShot = evaluateShotAtTime(shot, 0, project);
    const stage = buildEditorStageRenderModel(project, shot, evaluatedShot);
    const layers = [first, second].map(({ layerId }) => stage.layers.find(row => row.layer.id === layerId)!);
    const assetId = UNUSED_MEDIA_ASSET_ID;
    const old = new Image(), current = new Image();
    const imagesByResourceKey = new Map([
      [canvasImageResourceKey(assetId, 'old'), old], [canvasImageResourceKey(assetId, 'new'), current],
    ]);
    const images = new Map(project.assets.map(asset => [asset.id, new Image()]));
    images.set(assetId, current);
    const keys = new Map([[first.layerId, new Map([[assetId, 'old']])], [second.layerId, new Map([[assetId, 'new']])]]);
    const plan = () => buildEditorDirectStagePlan({
      project, stageModel: { ...stage, layers }, evaluatedShot,
      stageWidth: project.width, stageHeight: project.height,
      currentReadyImages: images, imagesByResourceKey, visualSourceKeysByLayer: keys, hasCoverageMasks: false,
    });
    expect(plan().supported).toBe(false);
    const renderGraphic = vi.spyOn(graphicRenderer, 'renderFlaGraphicCanvas').mockReturnValue(null);
    try {
      for (const { layer, render, visual } of layers) {
        SelectableLayer({ layer, render, visual, images, imagesByResourceKey, visualSourceKeys: keys.get(layer.id),
          nodeRef: { current: null }, selected: false, onSelect: vi.fn(), onCommitPosition: vi.fn(),
          onCommitTransform: vi.fn(), onError: vi.fn() });
      }
      expect(renderGraphic.mock.calls[0]?.[1].get(assetId)).toBe(old);
      expect(renderGraphic.mock.calls[1]?.[1].get(assetId)).toBe(current);
    } finally {
      renderGraphic.mockRestore();
    }
    keys.set(second.layerId, keys.get(first.layerId)!);
    expect(plan().supported).toBe(true);
    imagesByResourceKey.delete(canvasImageResourceKey(assetId, 'old'));
    expect(plan().supported).toBe(false);
  });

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

    // Native actors carry the full editable drawing. Keeping a held frame
    // must not copy vector paths into the per-tick comparison.
    const previous = editorPlaybackFrame(readyPlan, { pixelRatio: 1 });
    expect(previous?.drawing).not.toContain('M -40 -40');
    expect(sameEditorPlaybackFrame(previous, editorPlaybackFrame(readyPlan, { pixelRatio: 1 }))).toBe(true);
    const layer = readyPlan.model.layers[0]!;
    const changed = { ...readyPlan, model: { ...readyPlan.model, layers: [{ ...layer,
      parts: [{ ...layer.parts[0]!, flaGraphic: { ...flaGraphic, frameOrdinal: 1 } }],
    }] } };
    expect(sameEditorPlaybackFrame(previous, editorPlaybackFrame(changed, { pixelRatio: 1 }))).toBe(false);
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
  it('defers the actual transitive dependencies of the workbench until async automation loads', { timeout: 30000 }, async () => {
    const heavyModules = [
      'desktopAutomationAutoRig',
      'nativeBitmapTraceSource',
      'desktopAutomationFlaParts',
      'desktopAutomationFlaRaster',
      'desktopAutomationGenesis',
      'desktopAutomationVisual',
      'desktopAutomationDialogueSplice',
    ];
    const loaded = new Set<string>();
    for (const mod of heavyModules) {
      vi.doMock(`../../src/renderer/shell/${mod}`, async importOriginal => {
        loaded.add(mod);
        return importOriginal();
      });
    }
    await import('../../src/renderer/App');
    expect([...loaded]).toEqual([]);
    await import('../../src/renderer/shell/desktopAutomationAsyncHandlers');
    expect(loaded).toEqual(new Set(heavyModules));
  });
});
