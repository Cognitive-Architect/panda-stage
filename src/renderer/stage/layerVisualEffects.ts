import type Konva from 'konva';
import type { EvaluatedLayerEffect, LayerEffectSettings } from '../../domain/models/layerEffectStack';
import { createSeededRng } from '../../domain/geometry/radialBurst';
import { defaultLayerVisualEffects, type LayerVisualEffects } from '../../domain/models/layerVisualEffects';

type Rect = { x: number; y: number; width: number; height: number };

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

const stackBlend = { ...blendModes, overlay: 'overlay' as const };
function nextSpatialPass(image: ImageData, settings: LayerEffectSettings, bounds: Rect): void {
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
    case 'blend': {
      // Blend this pass into the incoming Layer image. The last blend also
      // chooses compositing against the real Stage below the completed Layer.
      out.drawImage(source.canvas, 0, 0);
      out.globalCompositeOperation = stackBlend[settings.mode];
      out.globalAlpha = settings.strength;
      out.drawImage(source.canvas, 0, 0);
      // Self-blending only changes color, never the source coverage/alpha.
      const result = out.getImageData(0, 0, width, height);
      for (let i = 3; i < result.data.length; i += 4) result.data[i] = image.data[i]!;
      image.data.set(result.data);
      return;
    }
  }
  image.data.set(out.getImageData(0, 0, width, height).data);
}

export function processOrderedLayerEffects(image: ImageData, stack: readonly EvaluatedLayerEffect[], bounds: Rect, origin = { x: 0, y: 0 }) {
  for (const entry of stack) {
    if (!entry.coverage) { nextSpatialPass(image, entry.settings, bounds); continue; }
    const { local, clip } = entry.coverage;
    if (clip.empty || !clip.paths.length || typeof Path2D === 'undefined') continue;
    const mask = localCanvas(image.width, image.height);
    mask.setTransform(local.a, local.b, local.c, local.d, local.tx - origin.x, local.ty - origin.y);
    mask.fill(new Path2D(clip.paths.map(row => row.d).join(' ')), clip.fillRule);
    const coverage = mask.getImageData(0, 0, image.width, image.height).data;
    const original = new Uint8ClampedArray(image.data);
    nextSpatialPass(image, entry.settings, bounds);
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

function effectPadding(stack: readonly EvaluatedLayerEffect[]): number {
  return stack.reduce((total, { settings }) => total + (
    settings.kind === 'shadow' ? settings.radius * 3 + Math.max(Math.abs(settings.x), Math.abs(settings.y))
    : 'radius' in settings ? settings.radius * 3
    : 'amplitude' in settings ? settings.amplitude
    : settings.kind === 'distort' ? Math.max(Math.abs(settings.x), Math.abs(settings.y)) : 0), 0);
}

/** Cache the flattened owner visual, then blend this single draw into the real Stage. */
export function cacheLayerVisualEffects(node: Konva.Group, bounds: Rect, effects: LayerVisualEffects = defaultLayerVisualEffects,
  ordered: readonly EvaluatedLayerEffect[] = []): void {
  const padding = Math.ceil(Math.max(effects.blur * 3, effects.glow.radius * 3, effects.outline.radius) + effectPadding(ordered));
  const x = Math.floor(bounds.x - padding);
  const y = Math.floor(bounds.y - padding);
  const width = Math.ceil(bounds.x + bounds.width + padding) - x;
  const height = Math.ceil(bounds.y + bounds.height + padding) - y;
  if (width <= 0 || height <= 0) return;
  const spatial = effects.blur > 0 || effects.glow.radius > 0 || effects.outline.radius > 0 ||
    Boolean(effects.silhouette) || effects.feather > 0;
  // Configure compositing after the local cache so it can see the lower Stage layers.
  node.clearCache();
  node.globalCompositeOperation('source-over');
  node.cache({ x, y, width, height, pixelRatio: 1 });
  node.filters(spatial || ordered.length ? [function filter(image: ImageData) {
    const localBounds = { ...bounds, x: bounds.x - x, y: bounds.y - y };
    if (spatial) applySpatialEffects(image, effects, localBounds);
    processOrderedLayerEffects(image, ordered, localBounds, { x, y });
  }] : []);
  const lastBlend = [...ordered].reverse().filter(entry => !entry.coverage).map(entry => entry.settings).find(settings => settings.kind === 'blend' && settings.strength > 0);
  node.globalCompositeOperation(lastBlend?.kind === 'blend' ? stackBlend[lastBlend.mode] : blendModes[effects.blend]);
}
