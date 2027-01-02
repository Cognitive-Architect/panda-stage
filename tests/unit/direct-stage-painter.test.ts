import { describe, expect, it, vi } from 'vitest';
import {
  canDirectPaintModel,
  buildLocalEffectsCacheKey,
  type DirectPaintModelCheck,
} from '../../src/renderer/stage/direct-painter/canDirectPaint';
import { orderedEffectDefaults } from '../../src/domain/models/layerEffectStack';
import { DirectEffectsResourcePool } from '../../src/renderer/stage/direct-painter/effectsDirectCanvas';
import { buildDirectFrameSignature } from '../../src/renderer/stage/direct-painter/frameSignature';
import { DirectStagePainter } from '../../src/renderer/stage/direct-painter/DirectStagePainter';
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
    expect(canDirectPaintModel(model, { hasOcclusionSplits: true }).supported).toBe(true);

    // Layer with effectStack falls back to Konva
    const withStack = structuredClone(model);
    withStack.layers[0]!.effectStack = [{
      id: 'eff-1',
      settings: { kind: 'shadow', x: 4, y: 4, radius: 6, color: '#000000', opacity: 0.5 },
    } as never];
    expect(canDirectPaintModel(withStack).supported).toBe(false);
  });

  it('clips the target before applying its transform and invalidates a moving mask', () => {
    const { model } = buildSampleModel();
    const layer = model.layers[1]!;
    const painter = new DirectStagePainter();
    const clip = vi.fn();
    const noop = () => {};
    const ctx = { save: noop, restore: noop, clearRect: noop, drawImage: noop, setTransform: noop,
      rotate: noop, translate: noop, transform: noop, scale: noop, clip };
    vi.stubGlobal('Path2D', class { constructor(public path: string) {} });
    try {
      const target = { getContext: () => ctx } as unknown as HTMLCanvasElement;
      const frame = (d: string) => ({ ...model, layers: [layer], coverageClips: new Map([[layer.id,
        { maskLayerId: 'mask', fillRule: 'evenodd' as const, paths: [{ d }], empty: !d, issues: [] }]]) });
      const visible = frame('M0 0L10 0L0 10Z');
      const hidden = frame('');
      expect(canDirectPaintModel(visible, { hasCoverageMasks: true }).supported).toBe(true);
      expect(buildDirectFrameSignature(visible, null, [])).not.toBe(buildDirectFrameSignature(hidden, null, []));
      painter.paintFrame(target, visible);
      painter.paintFrame(target, hidden);
      expect(clip.mock.calls).toEqual([[{ path: 'M0 0L10 0L0 10Z' }, 'evenodd'], [{ path: '' }, 'evenodd']]);
    } finally {
      painter.dispose();
      vi.unstubAllGlobals();
    }
  });

  it('keys ordered effects by evaluated order and samples lower artwork on each blended draw', () => {
    const { model } = buildSampleModel();
    const owner = model.layers.find(l => !l.render.isBackground)!;
    const stack = ['outline', 'shadow', 'grade', 'glow'].map(id => ({
      id, settings: orderedEffectDefaults[id as keyof typeof orderedEffectDefaults],
    }));
    owner.effectStack = stack;
    expect(canDirectPaintModel(model).supported).toBe(true);
    const huge = { ...owner, visual: { ...owner.visual!, combinedLocalBounds: { x: 0, y: 0, width: 4096, height: 1 } } };
    expect(canDirectPaintModel({ ...model, layers: [huge] }).supported).toBe(false);
    const prior = buildDirectFrameSignature(model, null, []);
    const local = buildLocalEffectsCacheKey(owner, null);
    owner.effectStack = [...stack].reverse();
    expect(buildDirectFrameSignature(model, null, [])).not.toBe(prior);
    expect(buildLocalEffectsCacheKey(owner, null)).not.toBe(local);
    const pool = new DirectEffectsResourcePool();
    const draw = vi.fn();
    const noop = () => {};
    const context = { save: noop, restore: noop, translate: noop, setTransform: noop,
      clearRect: noop, drawImage: draw, putImageData: noop,
      getImageData: () => ({ data: new Uint8ClampedArray([255, 255, 255, 255]), width: 1, height: 1 }) };
    vi.stubGlobal('OffscreenCanvas', class {
      constructor(public width: number, public height: number) {}
      getContext() { return context; }
    });
    try {
      const destination = { canvas: {}, getTransform: () => ({ translate: () => ({ inverse: () => ({ a: 1 }) }) }) };
      const paint = () => pool.renderAndCacheLocal('same owner', { x: 0, y: 0, width: 1, height: 1 }, undefined,
        noop, 1, [{ id: 'blend', settings: orderedEffectDefaults.blend }], destination as unknown as CanvasRenderingContext2D);
      expect(paint()).not.toBe(paint());
      expect(draw.mock.calls).toEqual([[destination.canvas, 0, 0], [destination.canvas, 0, 0]]);
    } finally { vi.unstubAllGlobals(); }
  });

  it('applies each nested ancestor clip only to its own instance and keys the parent matrix', () => {
    const { model } = buildSampleModel();
    const layer = model.layers.find(l => !l.render.isBackground && !l.visual?.headGroup)!;
    const original = layer.parts[0]!;
    const clip = { maskLayerId: 'parent', fillRule: 'evenodd' as const, paths: [{ d: 'M0 0L5 0L0 5Z' }],
      empty: false, issues: [] };
    const matrix = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 10 };
    layer.parts = [{ ...original, compositionClips: [{ clip, matrix }, { clip, matrix: { ...matrix, a: -1 } }] },
      { ...original, id: 'other', render: { ...original.render, scaleX: -1 } }];
    const frame = { ...model, layers: [layer] };
    const painter = new DirectStagePainter();
    painter.setAssetBitmap(original.asset.id, {} as ImageBitmap);
    const stack: number[] = [];
    const counts: number[] = [];
    let depth = 0;
    const noop = () => {};
    const ctx = { save: () => stack.push(depth), restore: () => { depth = stack.pop()!; }, clearRect: noop,
      drawImage: () => counts.push(depth), setTransform: noop, rotate: noop, translate: noop,
      transform: noop, scale: noop, clip: () => depth++ };
    vi.stubGlobal('Path2D', class { addPath() {} });
    try {
      expect(canDirectPaintModel(frame).supported).toBe(true);
      const key = buildLocalEffectsCacheKey(layer, null);
      const sig = buildDirectFrameSignature(frame, null, []);
      matrix.tx = 13;
      expect(buildLocalEffectsCacheKey(layer, null)).not.toBe(key);
      expect(buildDirectFrameSignature(frame, null, [])).not.toBe(sig);
      painter.paintFrame({ getContext: () => ctx } as unknown as HTMLCanvasElement, frame);
      expect(counts).toEqual([2, 0]);
    } finally { painter.dispose(); vi.unstubAllGlobals(); }
  });

  it('renders geometric particles without a bitmap and invalidates when only a sprite moves', () => {
    const { model } = buildSampleModel();
    const owner = model.layers.find(l => !l.render.isBackground)!;
    const sprite = { id: 1, x: 1, y: 2, lifetimeMs: 400, birthMs: 0, ageMs: 10, scale: 1, opacity: 1 };
    owner.parts = [{ ...owner.parts[0]!, particleBatch: { frameKey: 'same', sprites: [sprite],
      appearance: { kind: 'square', color: '#abcdef' } } }];
    const frame = { ...model, layers: [owner] };
    const painter = new DirectStagePainter();
    expect(canDirectPaintModel(frame).supported).toBe(true);
    expect(painter.hasPartAssets(owner.parts[0]!)).toBe(true);
    const signature = buildDirectFrameSignature(frame, null, []);
    sprite.x++;
    expect(buildDirectFrameSignature(frame, null, [])).not.toBe(signature);
    const fillRect = vi.fn();
    const noop = () => {};
    const ctx = { save: noop, restore: noop, clearRect: noop, fillRect, setTransform: noop, rotate: noop,
      translate: noop, transform: noop, scale: noop };
    painter.paintFrame({ getContext: () => ctx } as unknown as HTMLCanvasElement, frame);
    expect(fillRect).toHaveBeenCalledOnce();
    painter.dispose();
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

  it('supports pixelRatio, backgroundColor, showStageLabel, and borrowed-asset sync without thrashing', () => {
    const { model } = buildSampleModel();
    const calls: Array<{ op: string; args: unknown[] }> = [];
    const ctx = {
      fillStyle: '',
      font: '',
      textBaseline: 'alphabetic',
      textAlign: 'left',
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      imageSmoothingEnabled: true,
      imageSmoothingQuality: 'low',
      setTransform: vi.fn((...args: unknown[]) => calls.push({ op: 'setTransform', args })),
      clearRect: vi.fn((...args: unknown[]) => calls.push({ op: 'clearRect', args })),
      fillRect: vi.fn((...args: unknown[]) => calls.push({ op: 'fillRect', args: [ctx.fillStyle, ...args] })),
      measureText: () => ({ fontBoundingBoxAscent: 18, fontBoundingBoxDescent: 6 }),
      fillText: vi.fn((...args: unknown[]) => calls.push({ op: 'fillText', args })),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      scale: vi.fn(),
      transform: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(),
      clip: vi.fn(),
      drawImage: vi.fn((...args: unknown[]) => calls.push({ op: 'drawImage', args })),
    };
    const target = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ctx),
    } as unknown as HTMLCanvasElement;

    const painter = new DirectStagePainter();
    const imgA = { width: 64, height: 64 } as unknown as CanvasImageSource;
    const imgB = { width: 64, height: 64 } as unknown as CanvasImageSource;
    const firstLayerAssetId = model.layers[0]!.parts[0]!.asset.id;
    const extraAssetId = `${firstLayerAssetId}-extra`;

    painter.syncBorrowedAssets(new Map([[firstLayerAssetId, imgA], [extraAssetId, imgB]]));
    expect(painter.hasAsset(firstLayerAssetId)).toBe(true);
    expect(painter.hasAsset(extraAssetId)).toBe(true);

    // Syncing an identical map must keep entries without dropping anything.
    painter.syncBorrowedAssets(new Map([[firstLayerAssetId, imgA], [extraAssetId, imgB]]));
    expect(painter.hasAsset(firstLayerAssetId)).toBe(true);

    // Omitting an asset releases that borrowed reference.
    painter.syncBorrowedAssets(new Map([[firstLayerAssetId, imgA]]));
    expect(painter.hasAsset(firstLayerAssetId)).toBe(true);
    expect(painter.hasAsset(extraAssetId)).toBe(false);

    painter.paintFrame(target, model, {
      pixelRatio: 1.5,
      backgroundColor: '#111914',
      showStageLabel: true,
    });

    expect(target.width).toBe(Math.round(model.width * 1.5));
    expect(target.height).toBe(Math.round(model.height * 1.5));
    expect(calls.some((c) => c.op === 'setTransform' && c.args[0] === 1.5 && c.args[3] === 1.5)).toBe(true);
    expect(calls.some((c) => c.op === 'fillRect' && c.args[0] === '#111914' && c.args[3] === model.width && c.args[4] === model.height)).toBe(true);
    expect(calls.some((c) => c.op === 'fillText' && c.args[0] === 'PANDA STAGE · 1920 × 1080')).toBe(true);
    expect(calls.some((c) => c.op === 'drawImage' && c.args[0] === imgA)).toBe(true);

    painter.dispose();
  });

  it('rebuilds a projected local composite for push-in and reuses the precise hold', () => {
    const { model } = buildSampleModel();
    const layer = model.layers.find(l => !l.render.isBackground && l.parts.length)!;
    const first = layer.parts[0]!;
    layer.parts = [first, { ...first, id: 'second' }];
    layer.render.opacity = 0.75;
    const painter = new DirectStagePainter();
    painter.setAssetBitmap(first.asset.id, {} as ImageBitmap);
    const allocated: number[] = [];
    const noop = () => {};
    let scale = 1;
    const ctx = { save: noop, restore: noop, clearRect: noop, drawImage: noop, setTransform: noop, scale: noop,
      rotate: noop, translate: noop, transform: noop, getTransform: () => ({ a: 0, b: scale, c: scale, d: 0 }) };
    vi.stubGlobal('OffscreenCanvas', class {
      constructor(public width: number, public height: number) { allocated.push(width); }
      getContext() { return ctx; }
    });
    try {
      const target = { getContext: () => ctx } as unknown as OffscreenCanvas;
      for (scale of [1, 1.02, 1.02, 1]) painter.paintFrame(target, { ...model, layers: [layer] });
      expect(allocated).toHaveLength(2);
      expect(allocated[1]).toBe(Math.ceil(allocated[0]! * 1.25));
    } finally {
      painter.dispose();
      vi.unstubAllGlobals();
    }
  });
});
