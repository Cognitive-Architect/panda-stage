import { describe, expect, it } from 'vitest';
import {
  canDirectPaintModel,
  buildLocalEffectsCacheKey,
  type DirectPaintModelCheck,
} from '../../src/renderer/stage/direct-painter/canDirectPaint';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { prepareShotCamera } from '../../src/domain';
import { buildProject } from './domain/testProject';

describe('Phase 2: DirectStagePainter capability gate and decoupled effect cache keys', () => {
  function buildSampleModel(mutate?: (project: ReturnType<typeof buildProject>) => void) {
    const project = buildProject();
    mutate?.(project);
    const shot = project.shots[0]!;
    const assetUrls = Object.fromEntries(
      project.assets
        .filter((a) => a.kind === 'image')
        .map((a) => [a.id, `blob:mock/${a.id}`]),
    );
    const { evaluatedShot } = evaluateFormalExportFrame(project, shot, 0, []);
    const camera = prepareShotCamera(project, shot, 'static')(0);
    const model = buildStageRenderModel(project, evaluatedShot, assetUrls, undefined, { camera });
    return { project, shot, model };
  }

  it('accepts standard bitmaps, composite characters, visualEffects, and pinWarp', () => {
    const { model } = buildSampleModel((project) => {
      project.shots[0]!.layers[1]!.visualEffects = {
        blend: 'normal',
        blur: 2,
        feather: 0,
        glow: { radius: 8, color: '#66ccff' },
        outline: { radius: 4, color: '#111111' },
      };
    });
    const check: DirectPaintModelCheck = canDirectPaintModel(model);
    expect(check.supported).toBe(true);
  });

  it('rejects unsupported advanced features cleanly so legacy Konva handles them', () => {
    const { model } = buildSampleModel();
    expect(canDirectPaintModel(model, { hasTransition: true }).supported).toBe(false);
    expect(canDirectPaintModel(model, { hasCoverageMasks: true }).supported).toBe(false);
    expect(canDirectPaintModel(model, { hasOcclusionSplits: true }).supported).toBe(false);

    // Layer with effectStack falls back to Konva
    const withStack = structuredClone(model);
    withStack.layers[0]!.effectStack = [{
      id: 'eff-1',
      settings: { kind: 'shadow', x: 4, y: 4, radius: 6, color: '#000000', opacity: 0.5 },
    } as never];
    expect(canDirectPaintModel(withStack).supported).toBe(false);
  });

  it('decouples local visual-effect cache keys from outer transform, opacity, and camera motion', () => {
    const { model: modelA } = buildSampleModel((project) => {
      const layer = project.shots[0]!.layers[1]!;
      layer.x = 500;
      layer.y = 600;
      layer.opacity = 0.7;
      layer.rotationDeg = 0;
      layer.visualEffects = {
        blend: 'normal',
        blur: 2,
        feather: 0,
        glow: { radius: 8, color: '#66ccff' },
        outline: { radius: 4, color: '#111111' },
      };
    });
    const { model: modelB } = buildSampleModel((project) => {
      const layer = project.shots[0]!.layers[1]!;
      // Move, rotate, scale, fade — local artwork and effects did NOT change!
      layer.x = 920;
      layer.y = 480;
      layer.opacity = 0.95;
      layer.rotationDeg = 18;
      layer.scaleX = 1.25;
      layer.visualEffects = {
        blend: 'normal',
        blur: 2,
        feather: 0,
        glow: { radius: 8, color: '#66ccff' },
        outline: { radius: 4, color: '#111111' },
      };
    });
    const { model: modelC } = buildSampleModel((project) => {
      const layer = project.shots[0]!.layers[1]!;
      // Change outline radius -> MUST invalidate cache key!
      layer.visualEffects = {
        blend: 'normal',
        blur: 2,
        feather: 0,
        glow: { radius: 8, color: '#66ccff' },
        outline: { radius: 6, color: '#111111' },
      };
    });

    const keyA = buildLocalEffectsCacheKey(modelA.layers[1]!, null);
    const keyB = buildLocalEffectsCacheKey(modelB.layers[1]!, null);
    const keyC = buildLocalEffectsCacheKey(modelC.layers[1]!, null);

    expect(keyA).toBe(keyB);
    expect(keyA).not.toBe(keyC);

    const layer = modelA.layers[1]!;
    const part = layer.parts.find(row => row.render.visible)!;
    const reordered = { ...part, render: { ...part.render, zIndex: part.render.zIndex + 1 } };
    expect(buildLocalEffectsCacheKey({ ...layer, parts: layer.parts.map(row => row === part ? reordered : row) }, null))
      .not.toBe(keyA);
    const bounds = layer.visual!.combinedLocalBounds;
    expect(buildLocalEffectsCacheKey({ ...layer, visual: { ...layer.visual!,
      combinedLocalBounds: { ...bounds, width: bounds.width + 1 } } }, null)).not.toBe(keyA);
  });
});
