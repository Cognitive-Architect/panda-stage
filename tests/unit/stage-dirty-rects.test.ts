import type Konva from 'konva';
import { describe, expect, it, vi } from 'vitest';
import { StageDirtyRectPainter, type StageDirtyDraw } from '../../src/renderer/stage/stage-dirty-rects';
import { attachProductPreviewDirtyCanvas } from '../../src/renderer/stage/product-preview-dirty-canvas';

type Row = { x: number; y: number; width: number; height: number };
const row = (x: number, y: number, width: number, height: number): Row => ({ x, y, width, height });
const contains = (r: Row, x: number, y: number) => r.x <= x && x < r.x + r.width && r.y <= y && y < r.y + r.height;

class SceneNode {
  constructor(public kind: string, public attrs: Record<string, unknown> = {}, public area = row(0, 0, 0, 0),
    public shade = 0, public children: SceneNode[] = []) {}
  getClassName() { return this.kind; }
  getAttrs() { return this.attrs; }
  getClientRect() { return this.area; }
  getChildren() { return this.children; }
  isVisible() { return this.attrs.visible !== false; }
  isCached() { return false; }
  name() { return this.attrs.name; }
  move(x: number) {
    this.area = { ...this.area, x };
    this.attrs.x = x;
  }
}

function plate(label?: SceneNode) {
  const width = 80, height = 24;
  const pixels = new Uint8Array(width * height);
  let working: Row[] = [], clip: Row[] | undefined;
  const paths: Row[][] = [];
  const events = new Map<string, () => void>();
  const fonts = { status: 'loaded', ready: Promise.resolve() };
  const surface = {
    width, height, ownerDocument: { fonts },
    addEventListener(event: string, callback: () => void) { events.set(event, callback); },
    removeEventListener(event: string) { events.delete(event); },
    getContext: () => ({
      getTransform: () => Object.freeze({ scale: 1 }),
      save: () => undefined,
      restore() { clip = undefined; },
      setTransform: () => undefined,
      beginPath() { working = []; },
      rect(...args: Parameters<typeof row>) { working.push(row(...args)); },
      clip() { clip = working.slice(); paths.push(clip); },
    }),
  };
  const world = new SceneNode('Group', { name: 'camera-world' }, undefined, 0, [
    new SceneNode('Rect', { x: 0 }, row(0, 0, width, height), 1),
    new SceneNode('Image', { x: 5 }, row(5, 3, 6, 6), 2),
    new SceneNode('Image', { x: 9 }, row(9, 2, 6, 5), 3),
  ]);
  function paint(out: Uint8Array, regions?: readonly Row[]) {
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      if (regions && !regions.some(area => contains(area, x, y))) continue;
      let shade = 0;
      for (const node of world.children) if (node.isVisible() && contains(node.area, x, y)) shade = node.shade;
      out[y * width + x] = label?.isVisible() && contains(label.area, x, y) ? label.shade : shade;
    }
  }
  const drawFull = vi.fn(() => paint(pixels));
  const drawPartial = vi.fn(() => paint(pixels, clip));
  const canvas = { getPixelRatio: () => 1 };
  const layer = Object.assign(new SceneNode('Layer', {}, undefined, 0, label ? [world, label] : [world]), {
    clearBeforeDraw: () => true,
    getNativeCanvasElement: () => surface,
    getCanvas: () => canvas,
    draw: drawFull, drawScene: drawPartial,
    setSize: vi.fn(() => undefined), clear: vi.fn(() => pixels.fill(0)), batchDraw: vi.fn(),
  }) as unknown as Konva.Layer;
  return { layer, world, pixels, paths, drawFull, drawPartial, fonts, events,
    reference: () => { const output = new Uint8Array(pixels.length); paint(output); return output; } };
}

describe('guarded hidden Stage dirty pixels', () => {
  it('redraws only disjoint old/new areas with original overlap order, and reuses an unchanged capture', () => {
    const scene = plate(), painter = new StageDirtyRectPainter();
    expect(painter.draw([scene.layer], 'job-a')).toMatchObject({ mode: 'full' });
    scene.world.children[1]!.move(64);
    expect(painter.draw([scene.layer], 'job-a')).toMatchObject({ mode: 'partial' });
    expect(scene.paths[0]).toEqual([row(3, 1, 10, 10), row(62, 1, 10, 10)]);
    expect(scene.pixels).toEqual(scene.reference());
    expect(painter.draw([scene.layer], 'job-a')).toEqual({ mode: 'reused', pixelUpperBound: 0 });
    expect(scene.drawFull).toHaveBeenCalledTimes(1);
    expect(scene.drawPartial).toHaveBeenCalledTimes(1);
    scene.world.children[1]!.attrs.visible = false;
    expect(painter.draw([scene.layer], 'job-a')).toMatchObject({ mode: 'partial' });
    expect(scene.paths[1]).toEqual([row(62, 1, 10, 10)]);
    expect(scene.pixels).toEqual(scene.reference());
  });

  it('discards hidden pixels after context loss and starts the restored canvas with a full draw', () => {
    const scene = plate(), painter = new StageDirtyRectPainter();
    const draw = () => painter.draw([scene.layer], 'follow');
    draw();
    expect(draw().mode).toBe('reused');
    scene.pixels.fill(0);
    scene.events.get('contextlost')?.();
    expect(painter.rasterPatch()).toBeUndefined();
    expect(draw).toThrow(/context lost/i);
    scene.events.get('contextrestored')?.();
    expect(draw().mode).toBe('full');
    expect(scene.pixels).toEqual(scene.reference());
    expect(draw().mode).toBe('reused');
    painter.reset();
    expect(scene.events.size).toBe(0);
  });

  it('covers both raster edges when the cache inside a moving group rounds up before magnification', () => {
    const scene = plate(), painter = new StageDirtyRectPainter();
    const actor = scene.world.children[1]!;
    actor.area = row(5, 3, 16, 6);
    actor.getClientRect = () => ({ ...actor.area, width: 1.25 * 8 });
    let available = true;
    const cached = Object.assign(new SceneNode('Group'), {
      isCached: () => true,
      _getCanvasCache: () => available ? { x: 0, y: 0, scene: { width: 2, height: 6, pixelRatio: 1 } } : undefined,
      _transformedRect: (local: Row) => row(actor.area.x, 3, local.width * 8, local.height),
    });
    actor.children.push(cached);
    painter.draw([scene.layer], 'follow');
    actor.move(50);
    painter.draw([scene.layer], 'follow');
    expect(scene.pixels).toEqual(scene.reference());
    available = false;
    actor.move(25);
    expect(painter.draw([scene.layer], 'follow').mode).toBe('full');
    expect(scene.pixels).toEqual(scene.reference());
  });

  it('patches editor moves beside a stable filtered bitmap and invalidates changed filters and backdrop draws', () => {
    const scene = plate();
    scene.layer.getAttrs().name = 'project-artwork';
    const cache = { x: 0, y: 0, scene: { width: 6, height: 5, pixelRatio: 1 } };
    const effect = Object.assign(new SceneNode('Group', { filters: [() => undefined] }), {
      isCached: () => true, _filterUpToDate: true, _getCanvasCache: () => cache,
      _transformedRect: () => row(9, 2, 6, 5),
    });
    const filtered = scene.world.children[2]!;
    filtered.children.push(effect);
    const painter = new StageDirtyRectPainter();
    const draw = () => painter.drawPreviewScene(scene.layer, 'editor', scene.drawPartial).mode;
    // Konva populates the filter cache lazily, inside the first full draw.
    effect._filterUpToDate = false;
    expect(painter.drawPreviewScene(scene.layer, 'editor', () => {
      scene.drawPartial();
      effect._filterUpToDate = true;
    }).mode).toBe('full');
    scene.world.children[1]!.move(22);
    expect(draw()).toBe('partial');
    expect(scene.pixels).toEqual(scene.reference());
    filtered.shade++;
    effect.attrs.filters = [() => undefined];
    expect(draw()).toBe('partial');
    expect(scene.pixels).toEqual(scene.reference());
    effect._filterUpToDate = false;
    expect(draw()).toBe('full');
    effect._filterUpToDate = true;
    Object.assign(effect, { _drawCachedSceneCanvas: () => undefined });
    expect(draw()).toBe('full');
    expect(draw()).toBe('full');
  });

  it('falls back on reordered survivors, custom drawing, masks and a changed scope', () => {
    const scene = plate(), painter = new StageDirtyRectPainter();
    expect(painter.draw([scene.layer], 'job-a').mode).toBe('full');
    const rows = scene.world.children;
    scene.world.children = [rows[0]!, rows[2]!, rows[1]!];
    expect(painter.draw([scene.layer], 'job-a').mode).toBe('full');
    expect(painter.draw([scene.layer], 'job-b').mode).toBe('full');
    scene.world.children[1]!.attrs.sceneFunc = () => undefined;
    expect(painter.draw([scene.layer], 'job-b').mode).toBe('full');
    delete scene.world.children[1]!.attrs.sceneFunc;
    expect(painter.draw([scene.layer], 'job-b').mode).toBe('full');
    scene.world.attrs.clipWidth = 15;
    expect(painter.draw([scene.layer], 'job-b').mode).toBe('full');
    expect(scene.drawPartial).not.toHaveBeenCalled();
  });

  it('preserves full drawing when a change touches most of the Stage', () => {
    const scene = plate(), painter = new StageDirtyRectPainter();
    painter.draw([scene.layer], 'job-a');
    scene.world.children[0]!.attrs.fill = '#bbb';
    scene.world.children[0]!.shade = 4;
    expect(painter.draw([scene.layer], 'job-a').mode).toBe('full');
    expect(scene.pixels).toEqual(scene.reference());
  });
});


describe('read-only Product Preview Stage draw ownership', () => {
  it('draws a coalesced editor change once before the next turn, restoring normal batches on detach', async () => {
    const { layer, drawFull } = plate();
    const standard = layer.batchDraw;
    let coalesced = false;
    const detach = attachProductPreviewDirtyCanvas(layer, () => 'editor', () => undefined, () => coalesced);
    layer.batchDraw();
    expect(standard).toHaveBeenCalledOnce();
    coalesced = true;
    layer.batchDraw();
    layer.batchDraw();
    expect(drawFull).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(drawFull).toHaveBeenCalledOnce();
    expect(standard).toHaveBeenCalledOnce();
    layer.batchDraw();
    detach();
    await Promise.resolve();
    expect(drawFull).toHaveBeenCalledOnce();
    expect(layer.batchDraw).toBe(standard);
  });

  it('uses the unchanged Konva scene order with static chrome while leaving ordinary draw and hit ownership alone', () => {
    const label = new SceneNode('Text', { name: 'stage-preview-label', text: 'stage' }, row(7, 5, 17, 7), 4);
    const scene = plate(label);
    const originalDraw = scene.layer.draw;
    const paints: StageDirtyDraw[] = [];
    const detach = attachProductPreviewDirtyCanvas(scene.layer, () => 'preview-shot', paint => paints.push(paint));
    scene.layer.drawScene();
    scene.world.children[1]!.move(55);
    scene.layer.drawScene();
    expect(paints.map(paint => paint.mode)).toEqual(['full', 'partial']);
    expect(scene.pixels).toEqual(scene.reference());
    expect(scene.layer.draw).toBe(originalDraw);

    label.attrs.text = 'new overlay';
    scene.layer.drawScene();
    expect(paints.at(-1)?.mode).toBe('full');
    detach();
    expect(scene.layer.drawScene).toBe(scene.drawPartial);
    expect(scene.events.size).toBe(0);
  });

  it('does not reuse a baseline after clear, same-size resize, font generation or canvas restoration', () => {
    const scene = plate();
    const paints: StageDirtyDraw[] = [];
    let scope: string | undefined = 'preview-shot';
    const detach = attachProductPreviewDirtyCanvas(scene.layer, () => scope, paint => paints.push(paint));
    const checkReset = (reset: () => void) => {
      scene.layer.drawScene();
      expect(paints.at(-1)?.mode).toBe('reused');
      reset();
      scene.layer.drawScene();
      expect(paints.at(-1)?.mode).toBe('full');
      expect(scene.pixels).toEqual(scene.reference());
    };
    scene.layer.drawScene();
    checkReset(() => scene.layer.clear());
    checkReset(() => scene.layer.setSize({ width: 80, height: 24 }));
    checkReset(() => { scene.fonts.ready = Promise.resolve(); });
    checkReset(() => scene.events.get('contextrestored')?.());
    expect(scene.layer.batchDraw).toHaveBeenCalledOnce();
    checkReset(() => { scope = undefined; });
    scene.layer.drawScene();
    expect(paints.at(-1)?.mode).toBe('full');
    detach();
  });
});
