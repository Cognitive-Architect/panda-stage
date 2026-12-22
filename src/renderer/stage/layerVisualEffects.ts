import type Konva from 'konva';
import type { EvaluatedLayerEffect, LayerEffectSettings } from '../../domain/models/layerEffectStack';
import { createSeededRng } from '../../domain/geometry/radialBurst';
import { defaultLayerVisualEffects, type LayerVisualEffects } from '../../domain/models/layerVisualEffects';

type Rect = { x: number; y: number; width: number; height: number };
export type TemporalEffectUnderlay = { canvas: HTMLCanvasElement; rect: Rect;
  renderWithBackdrop?: (backdrop: HTMLCanvasElement, ownerOrigin: { x: number; y: number }) => HTMLCanvasElement };

const inheritedBackdrops = new WeakMap<CanvasRenderingContext2D, HTMLCanvasElement>();
/** A transparent history scratch surface samples the lower Stage without painting it into history. */
export function drawWithLayerEffectBackdrop<T>(target: CanvasRenderingContext2D, backdrop: HTMLCanvasElement, draw: () => T): T {
  const previous = inheritedBackdrops.get(target);
  inheritedBackdrops.set(target, backdrop);
  try { return draw(); }
  finally {
    if (previous) inheritedBackdrops.set(target, previous);
    else inheritedBackdrops.delete(target);
  }
}

const blendModes: Record<LayerVisualEffects['blend'], GlobalCompositeOperation> = {
  normal: 'source-over', multiply: 'multiply', screen: 'screen', add: 'lighter',
};

function localCanvas(width: number, height: number): CanvasRenderingContext2D {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('无法预览图层效果。');
  return context;
}

function alphaDilation(data: ImageData, radius: number): Uint8ClampedArray {
  const { width, height } = data;
  const horizontal = new Uint8ClampedArray(width * height);
  const vertical = new Uint8ClampedArray(width * height);
  const deque = new Int32Array(Math.max(width, height));
  function spread(length: number, read: (index: number) => number, write: (index: number, value: number) => void): void {
    let front = 0;
    let back = 0;
    let next = 0;
    for (let index = 0; index < length; index += 1) {
      while (front < back && deque[front]! < index - radius) front += 1;
      while (next <= Math.min(length - 1, index + radius)) {
        while (front < back && read(deque[back - 1]!) <= read(next)) back -= 1;
        deque[back++] = next++;
      }
      write(index, read(deque[front]!));
    }
  }
  for (let y = 0; y < height; y += 1) {
    spread(width, (x) => data.data[(y * width + x) * 4 + 3]!, (x, alpha) => { horizontal[y * width + x] = alpha; });
  }
  for (let x = 0; x < width; x += 1) {
    spread(height, (y) => horizontal[y * width + x]!, (y, alpha) => { vertical[y * width + x] = alpha; });
  }
  return vertical;
}

function tint(context: CanvasRenderingContext2D, color: string): void {
  context.globalCompositeOperation = 'source-in';
  context.fillStyle = color;
  context.fillRect(0, 0, context.canvas.width, context.canvas.height);
  context.globalCompositeOperation = 'source-over';
}

function applySpatialEffects(image: ImageData, effects: LayerVisualEffects, bounds: Rect): void {
  const { width, height } = image;
  const subject = localCanvas(width, height);
  subject.putImageData(image, 0, 0);
  if (effects.silhouette) tint(subject, effects.silhouette);
  if (effects.feather > 0) {
    const mask = localCanvas(width, height);
    mask.filter = `blur(${effects.feather / 2}px)`;
    mask.fillStyle = '#ffffff';
    mask.fillRect(bounds.x, bounds.y, bounds.width, bounds.height);
    subject.globalCompositeOperation = 'destination-in';
    subject.drawImage(mask.canvas, 0, 0);
    subject.globalCompositeOperation = 'source-over';
  }
  const composition = localCanvas(width, height);
  if (effects.glow.radius > 0) {
    const glow = localCanvas(width, height);
    glow.filter = `blur(${effects.glow.radius}px)`;
    glow.drawImage(subject.canvas, 0, 0);
    glow.filter = 'none';
    tint(glow, effects.glow.color);
    composition.drawImage(glow.canvas, 0, 0);
  }
  if (effects.outline.radius > 0) {
    const outline = localCanvas(width, height);
    const alpha = subject.getImageData(0, 0, width, height);
    const dilated = alphaDilation(alpha, effects.outline.radius);
    for (let index = 0; index < dilated.length; index += 1) {
      const offset = index * 4 + 3;
      const original = alpha.data[offset]!;
      // Covered by the subject again below. Normalize by the uncovered fraction.
      alpha.data[offset] = original < 255 ? 255 * Math.max(0, dilated[index]! - original) / (255 - original) : 0;
    }
    outline.putImageData(alpha, 0, 0);
    tint(outline, effects.outline.color);
    composition.drawImage(outline.canvas, 0, 0);
  }
  composition.filter = effects.blur > 0 ? `blur(${effects.blur}px)` : 'none';
  composition.drawImage(subject.canvas, 0, 0);
  image.data.set(composition.getImageData(0, 0, width, height).data);
}

type StackBlend = Extract<LayerEffectSettings, { kind: 'blend' }>;

export function needsLayerEffectBackdrop(ordered: readonly EvaluatedLayerEffect[]) {
  return ordered.some(entry => entry.settings.kind === 'blend' && entry.settings.strength > 0 && entry.settings.mode !== 'normal');
}

function blendWithBackdrop(image: ImageData, backdrop: ImageData | undefined, mode: StackBlend['mode'], strength: number) {
  if (!backdrop || mode === 'normal' || strength === 0) return;
  const source = image.data, below = backdrop.data;
  for (let i = 0; i < source.length; i += 4) {
    if (!source[i + 3] || !below[i + 3]) continue;
    const amount = strength * below[i + 3]! / 255;
    for (let c = 0; c < 3; c++) {
      const s = source[i + c]! / 255, b = below[i + c]! / 255;
      const mixed = mode === 'multiply' ? s * b : mode === 'screen' ? s + b - s * b :
        mode === 'overlay' ? b <= 0.5 ? 2 * s * b : 1 - 2 * (1 - s) * (1 - b) : Math.min(1, s + b);
      source[i + c] = (s + amount * (mixed - s)) * 255;
    }
  }
}

/** Rasterize the revealed prefix by arc length, in the same local surface as the owner.
 * The existing layer cache and transform carry both the core and halo through preview/export. */
function pathGlow(image: ImageData, settings: Extract<LayerEffectSettings, { kind: 'path-glow' }>, bounds: Rect) {
  if (settings.progress <= 0 || settings.strength <= 0) return;
  const points = settings.points.map(point => ({ x: bounds.x + point.x * bounds.width, y: bounds.y + point.y * bounds.height }));
  const lengths = points.slice(1).map((point, index) => Math.hypot(point.x - points[index]!.x, point.y - points[index]!.y));
  let remaining = lengths.reduce((sum, length) => sum + length, 0) * settings.progress;
  if (remaining <= 0) return;
  const surface = localCanvas(image.width, image.height);
  surface.putImageData(image, 0, 0);
  const core = localCanvas(image.width, image.height);
  core.strokeStyle = settings.color;
  core.lineWidth = settings.width;
  core.lineJoin = 'round'; core.lineCap = 'round';
  core.beginPath(); core.moveTo(points[0]!.x, points[0]!.y);
  for (const [i, distance] of lengths.entries()) {
    if (distance <= 0) continue;
    const a = points[i]!, b = points[i + 1]!;
    const fraction = Math.min(1, remaining / distance);
    core.lineTo(a.x + (b.x - a.x) * fraction, a.y + (b.y - a.y) * fraction);
    remaining -= distance;
    if (remaining <= 0) break;
  }
  core.stroke();
  const glow = localCanvas(image.width, image.height);
  if (settings.radius > 0) {
    glow.filter = `blur(${settings.radius}px)`;
    glow.drawImage(core.canvas, 0, 0);
    glow.filter = 'none';
  }
  glow.drawImage(core.canvas, 0, 0);
  // Source-atop keeps the door's alpha (including soft edges and holes) unchanged.
  surface.globalCompositeOperation = 'source-atop';
  surface.globalAlpha = settings.strength;
  surface.drawImage(glow.canvas, 0, 0);
  image.data.set(surface.getImageData(0, 0, image.width, image.height).data);
}

function nextSpatialPass(image: ImageData, settings: LayerEffectSettings, bounds: Rect, backdrop?: ImageData): void {
  if (settings.kind === 'path-glow') return pathGlow(image, settings, bounds);
  if (settings.kind === 'blend') return blendWithBackdrop(image, backdrop, settings.mode, settings.strength);
  if (settings.kind === 'glow' || settings.kind === 'outline') {
    applySpatialEffects(image, { ...defaultLayerVisualEffects, [settings.kind]: { radius: Math.round(settings.radius), color: settings.color } }, bounds);
    return;
  }
  if (settings.kind === 'blur' || settings.kind === 'feather') {
    applySpatialEffects(image, { ...defaultLayerVisualEffects, [settings.kind]: settings.radius }, bounds);
    return;
  }
  if (settings.kind === 'silhouette') {
    applySpatialEffects(image, { ...defaultLayerVisualEffects, silhouette: settings.color }, bounds);
    return;
  }
  const { width, height } = image;
  const source = localCanvas(width, height);
  source.putImageData(image, 0, 0);
  const out = localCanvas(width, height);
  switch (settings.kind) {
    case 'grade':
      out.filter = `hue-rotate(${settings.hue}deg) saturate(${settings.saturation}) brightness(${settings.brightness}) contrast(${settings.contrast})`;
      out.drawImage(source.canvas, 0, 0);
      break;
    case 'shadow': {
      const shadow = localCanvas(width, height);
      shadow.filter = `blur(${settings.radius}px)`;
      shadow.drawImage(source.canvas, settings.x, settings.y);
      shadow.filter = 'none';
      tint(shadow, settings.color);
      out.globalAlpha = settings.strength;
      out.drawImage(shadow.canvas, 0, 0);
      out.globalAlpha = 1;
      out.drawImage(source.canvas, 0, 0);
      break;
    }
    case 'directional-blur': {
      const heading = settings.angle * Math.PI / 180;
      const samples = Math.min(24, Math.max(1, Math.ceil(settings.radius)));
      out.globalCompositeOperation = 'lighter';
      out.globalAlpha = 1 / samples;
      for (let i = 0; i < samples; i++) {
        const offset = samples === 1 ? 0 : settings.radius * ((i / (samples - 1)) - 0.5);
        out.drawImage(source.canvas, Math.cos(heading) * offset, Math.sin(heading) * offset);
      }
      break;
    }
    case 'ripple': case 'jitter': case 'distort': {
      const radians = settings.phase * Math.PI / 180;
      const random = createSeededRng(settings.kind === 'jitter' ? settings.seed ^ Math.round(settings.phase * 255) : 0);
      for (let y = 0; y < height; y++) {
        const dx = settings.kind === 'ripple' ? Math.sin(2 * Math.PI * y / settings.period + radians) * settings.amplitude
          : settings.kind === 'jitter' ? (random() * 2 - 1) * settings.amplitude
          : Math.sin(Math.PI * y / Math.max(1, height - 1) + radians) * settings.x;
        const dy = settings.kind === 'distort' ? Math.sin(2 * Math.PI * y / Math.max(1, height - 1) + radians) * settings.y : 0;
        out.drawImage(source.canvas, 0, y, width, 1, dx, y + dy, width, 1);
      }
      break;
    }
    case 'afterimage': case 'trail': case 'motion-blur': return;
  }
  image.data.set(out.getImageData(0, 0, width, height).data);
}

export function processOrderedLayerEffects(image: ImageData, stack: readonly EvaluatedLayerEffect[], bounds: Rect,
  origin = { x: 0, y: 0 }, backdrop?: ImageData, temporal?: ReadonlyMap<string, TemporalEffectUnderlay>,
  backdropCanvas?: HTMLCanvasElement) {
  for (const entry of stack) {
    const underlay = temporal?.get(entry.id);
    if (underlay) {
      const foreground = localCanvas(image.width, image.height);
      foreground.putImageData(image, 0, 0);
      const combined = localCanvas(image.width, image.height);
      const raster = backdropCanvas && underlay.renderWithBackdrop
        ? underlay.renderWithBackdrop(backdropCanvas, origin) : underlay.canvas;
      combined.drawImage(raster, underlay.rect.x - origin.x, underlay.rect.y - origin.y);
      combined.drawImage(foreground.canvas, 0, 0);
      image.data.set(combined.getImageData(0, 0, image.width, image.height).data);
      continue;
    }
    if (!entry.coverage) { nextSpatialPass(image, entry.settings, bounds, backdrop); continue; }
    const { local, clip } = entry.coverage;
    if (clip.empty || !clip.paths.length || typeof Path2D === 'undefined') continue;
    const mask = localCanvas(image.width, image.height);
    mask.setTransform(local.a, local.b, local.c, local.d, local.tx - origin.x, local.ty - origin.y);
    mask.fill(new Path2D(clip.paths.map(row => row.d).join(' ')), clip.fillRule);
    const coverage = mask.getImageData(0, 0, image.width, image.height).data;
    const original = new Uint8ClampedArray(image.data);
    nextSpatialPass(image, entry.settings, bounds, backdrop);
    for (let i = 0; i < original.length; i += 4) {
      const m = coverage[i + 3]! / 255;
      const beforeAlpha = original[i + 3]! * (1 - m), afterAlpha = image.data[i + 3]! * m;
      const alpha = beforeAlpha + afterAlpha;
      for (let c = 0; c < 3; c++) image.data[i + c] = alpha > 0
        ? (original[i + c]! * beforeAlpha + image.data[i + c]! * afterAlpha) / alpha : 0;
      image.data[i + 3] = alpha;
    }
  }
}

const ordinaryCachedDraw = new WeakMap<Konva.Group, Konva.Group['_drawCachedSceneCanvas']>();
export function resetLayerVisualEffects(node: Konva.Group) {
  const original = ordinaryCachedDraw.get(node);
  if (original) {
    node._drawCachedSceneCanvas = original;
    ordinaryCachedDraw.delete(node);
  }
  node.filters([]);
  node.globalCompositeOperation('source-over');
}

function effectPadding(stack: readonly EvaluatedLayerEffect[]): number {
  return stack.reduce((total, { settings }) => total + (
    settings.kind === 'shadow' ? settings.radius * 3 + Math.max(Math.abs(settings.x), Math.abs(settings.y))
    : 'radius' in settings ? settings.radius * 3
    : 'amplitude' in settings ? settings.amplitude
    : settings.kind === 'distort' ? Math.max(Math.abs(settings.x), Math.abs(settings.y)) : 0), 0);
}

export function layerEffectPadding(effects: LayerVisualEffects = defaultLayerVisualEffects, ordered: readonly EvaluatedLayerEffect[] = []) {
  return Math.ceil(Math.max(effects.blur * 3, effects.glow.radius * 3, effects.outline.radius) + effectPadding(ordered));
}

/** Cache the flattened owner visual, then blend this single draw into the real Stage. */
export function cacheLayerVisualEffects(node: Konva.Group, bounds: Rect, effects: LayerVisualEffects = defaultLayerVisualEffects,
  ordered: readonly EvaluatedLayerEffect[] = [], temporal?: ReadonlyMap<string, TemporalEffectUnderlay>): void {
  const padding = layerEffectPadding(effects, ordered);
  const underlays = [...(temporal?.values() ?? [])].map(row => row.rect);
  const x = Math.floor(Math.min(bounds.x, ...underlays.map(rect => rect.x)) - padding);
  const y = Math.floor(Math.min(bounds.y, ...underlays.map(rect => rect.y)) - padding);
  const width = Math.ceil(Math.max(bounds.x + bounds.width, ...underlays.map(rect => rect.x + rect.width)) + padding) - x;
  const height = Math.ceil(Math.max(bounds.y + bounds.height, ...underlays.map(rect => rect.y + rect.height)) + padding) - y;
  if (width <= 0 || height <= 0) return;
  const spatial = effects.blur > 0 || effects.glow.radius > 0 || effects.outline.radius > 0 ||
    Boolean(effects.silhouette) || effects.feather > 0;
  // Configure compositing after the local cache so it can see the lower Stage layers.
  resetLayerVisualEffects(node);
  node.cache({ x, y, width, height, pixelRatio: 1 });
  const localBounds = { ...bounds, x: bounds.x - x, y: bounds.y - y };
  const usesBackdrop = needsLayerEffectBackdrop(ordered) || [...temporal?.values() ?? []].some(row => row.renderWithBackdrop);
  if (usesBackdrop) {
    const original = node._drawCachedSceneCanvas;
    ordinaryCachedDraw.set(node, original);
    let working: CanvasRenderingContext2D | undefined, below: CanvasRenderingContext2D | undefined;
    // Konva calls the cached draw with the real destination and its local
    // transform already applied. The same seam runs during editor paint,
    // inside nested caches and when exporting via stage.toCanvas().
    node._drawCachedSceneCanvas = function (context) {
      const target = context._context;
      context.save();
      try {
        context.translate(x, y);
        const inverse = target.getTransform().inverse();
        if (!Number.isFinite(inverse.a)) return;
        const source = node._getCachedSceneCanvas()._canvas;
        working ??= localCanvas(width, height);
        below ??= localCanvas(width, height);
        working.clearRect(0, 0, width, height);
        working.drawImage(source, 0, 0);
        below.resetTransform();
        below.clearRect(0, 0, width, height);
        below.setTransform(inverse);
        below.drawImage(inheritedBackdrops.get(target) ?? target.canvas, 0, 0);
        const image = working.getImageData(0, 0, width, height);
        const backdrop = below.getImageData(0, 0, width, height);
        if (spatial) applySpatialEffects(image, effects, localBounds);
        if (effects.blend !== 'add') blendWithBackdrop(image, backdrop, effects.blend, 1);
        processOrderedLayerEffects(image, ordered, localBounds, { x, y }, backdrop, temporal, below.canvas);
        working.putImageData(image, 0, 0);
        context._applyOpacity(node);
        // Additive compositing adds premultiplied coverage too; changing the
        // source RGB and drawing source-over would drop half-alpha overlaps.
        if (effects.blend === 'add') target.globalCompositeOperation = blendModes.add;
        context.drawImage(working.canvas, 0, 0);
      } finally { context.restore(); }
    };
    return;
  }
  node.filters(spatial || ordered.length ? [function filter(image: ImageData) {
    if (spatial) applySpatialEffects(image, effects, localBounds);
    processOrderedLayerEffects(image, ordered, localBounds, { x, y }, undefined, temporal);
  }] : []);
  node.globalCompositeOperation(blendModes[effects.blend]);
}
