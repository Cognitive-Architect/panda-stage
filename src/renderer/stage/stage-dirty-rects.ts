import type Konva from 'konva';

type Rect = { x: number; y: number; width: number; height: number };
type Value = string | number | boolean | null | undefined | HTMLImageElement | HTMLCanvasElement | readonly unknown[];
type Props = ReadonlyMap<string, Value>;
type SceneNode = Konva.Node & { getChildren?(): readonly SceneNode[] };
type CachedRaster = { x: number; y: number; scene: { width: number; height: number; pixelRatio: number } };
type NodeSignature = { node: SceneNode; props: Props; cache?: CachedRaster; children: readonly NodeSignature[] };
type Item = { signature: NodeSignature; bounds: Rect | null };
type StaticLabel = { node: SceneNode; props: Props; index: number };
type Scene = {
  scope: string; layer: Konva.Layer; world: SceneNode; layerProps: Props; worldProps: Props;
  canvas: HTMLCanvasElement; width: number; height: number; ratio: number;
  order: ReadonlyMap<SceneNode, Item>;
  staticLabel?: StaticLabel;
};
export type StageDirtyDraw = { mode: 'full' | 'partial' | 'reused'; pixelUpperBound: number | null };

function readProps(node: SceneNode, editor = false): Props | null {
  const props = new Map<string, Value>();
  for (const [name, value] of Object.entries(node.getAttrs())) {
    // Only a settled, local Konva filter is independent of the pixels behind
    // it. Keep both the bitmap and the filter functions in the signature.
    if (editor && name === 'filters' && node.isCached() && node._filterUpToDate &&
        Array.isArray(value) && value.every(item => typeof item === 'function')) {
      props.set(name, [...value]);
      continue;
    }
    if (name === 'globalCompositeOperation' && value !== undefined && value !== 'source-over') return null;
    if (name === 'clipFunc' && value !== null && value !== undefined) return null;
    if (value == null || typeof value === 'string' || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))) props.set(name, value);
    else if (name === 'image' &&
      ((typeof HTMLImageElement !== 'undefined' && value instanceof HTMLImageElement) ||
       (!editor && typeof HTMLCanvasElement !== 'undefined' && value instanceof HTMLCanvasElement))) {
      // Formal image resources and FLA raster results never mutate in place;
      // a fresh decoded image or FLA render takes a different identity.
      props.set(name, value);
    } else if (Array.isArray(value) && value.every(item => typeof item === 'number' && Number.isFinite(item))) {
      props.set(name, [...value]);
    } else return null; // unknown custom drawing, filters or live resources
  }
  return props;
}

function sameProps(a: Props, b: Props): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (!b.has(key)) return false;
    const other = b.get(key);
    if (Array.isArray(value) && Array.isArray(other)) {
      if (value.length !== other.length || value.some((item, n) => !Object.is(item, other[n]))) return false;
    } else if (!Object.is(value, other)) return false;
  }
  return true;
}

function readSignature(node: SceneNode, editor: boolean): NodeSignature | null {
  // The current Stage only brings its built-in shape/transform primitives
  // into this path. Unknown custom scene functions always use the full draw.
  if (!['Group', 'Image', 'Rect'].includes(node.getClassName())) return null;
  // Backdrop effects replace the cached draw to sample neighbouring pixels.
  if (editor && Object.hasOwn(node, '_drawCachedSceneCanvas')) return null;
  const props = readProps(node, editor);
  if (!props) return null;
  const children: NodeSignature[] = [];
  for (const child of node.getChildren?.() ?? []) {
    if (!child.isVisible()) continue;
    const signature = readSignature(child, editor);
    if (!signature) return null;
    children.push(signature);
  }
  if (!node.isCached()) return { node, props, children };
  // Konva draws this bitmap, whose rounded local extent can exceed the
  // geometry by many screen pixels under zoom. Unknown cache formats opt out.
  const cache: CachedRaster | undefined = node._getCanvasCache?.();
  if (!cache?.scene || typeof node._transformedRect !== 'function' ||
    ![cache.scene.width, cache.scene.height, cache.scene.pixelRatio].every(value => Number.isFinite(value) && value > 0)) return null;
  return { node, props, children, cache };
}

function sameSignature(a: NodeSignature, b: NodeSignature): boolean {
  return a.node === b.node && a.cache === b.cache && sameProps(a.props, b.props) &&
    a.children.length === b.children.length &&
    a.children.every((child, i) => sameSignature(child, b.children[i]!));
}

function includeCachedPixels(bounds: Rect, { node, cache, children }: NodeSignature): void {
  if (!cache) {
    for (const child of children) includeCachedPixels(bounds, child);
    return;
  }
  const { x, y, scene } = cache;
  const raster = node._transformedRect({ x, y, width: scene.width / scene.pixelRatio, height: scene.height / scene.pixelRatio });
  const right = Math.max(bounds.x + bounds.width, raster.x + raster.width);
  const bottom = Math.max(bounds.y + bounds.height, raster.y + raster.height);
  bounds.x = Math.min(bounds.x, raster.x);
  bounds.y = Math.min(bounds.y, raster.y);
  bounds.width = right - bounds.x;
  bounds.height = bottom - bounds.y;
}

function physicalBounds(signature: NodeSignature, ratio: number, width: number, height: number): Rect | null | undefined {
  const bounds = { ...signature.node.getClientRect() };
  includeCachedPixels(bounds, signature);
  if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) || bounds.width < 0 || bounds.height < 0) return undefined;
  // Include rasterization fringe and whole device pixels. Bounds remain
  // conservative for fractional positioning and rotated cached groups.
  const x = Math.max(0, Math.floor(bounds.x * ratio) - 2);
  const y = Math.max(0, Math.floor(bounds.y * ratio) - 2);
  const right = Math.min(width, Math.ceil((bounds.x + bounds.width) * ratio) + 2);
  const bottom = Math.min(height, Math.ceil((bounds.y + bounds.height) * ratio) + 2);
  return x < right && y < bottom ? { x, y, width: right - x, height: bottom - y } : null;
}

function sameSurface(a: Omit<Scene, 'order'>, b: Scene | null): b is Scene {
  return b !== null && a.scope === b.scope && a.layer === b.layer && a.canvas === b.canvas &&
    a.width === b.width && a.height === b.height && a.ratio === b.ratio && a.world === b.world &&
    sameProps(a.layerProps, b.layerProps) && sameProps(a.worldProps, b.worldProps) &&
    (a.staticLabel === b.staticLabel || (a.staticLabel !== undefined && b.staticLabel !== undefined &&
      a.staticLabel.node === b.staticLabel.node && a.staticLabel.index === b.staticLabel.index && sameProps(a.staticLabel.props, b.staticLabel.props)));
}

function readScene(layer: Konva.Layer, scope: string, previous: Scene | null, allowStaticLabel: boolean): Scene | null {
  if (!layer.clearBeforeDraw() || !layer.isVisible() || layer.isCached()) return null;
  const canvas = layer.getNativeCanvasElement();
  const ratio = layer.getCanvas().getPixelRatio();
  if (!Number.isFinite(ratio) || ratio <= 0 || !canvas.width || !canvas.height) return null;
  const children: SceneNode[] = layer.getChildren().filter(child => child.isVisible());
  const worlds = children.filter(child => child.getClassName() === 'Group' && child.name() === 'camera-world');
  if (worlds.length !== 1) return null;
  const world = worlds[0]!;
  if (world.isCached()) return null;
  const layerProps = readProps(layer), worldProps = readProps(world);
  if (!layerProps || !worldProps || worldProps.has('clipWidth') || worldProps.has('clipHeight')) return null;
  // Preview's one fixed chrome label can accompany the world only if its
  // exact native identity, z position and inputs are unchanged. Never derive
  // a patch from Text geometry; other text stays on the full path.
  const labelIndex = allowStaticLabel ? children.findIndex(node => node.getClassName() === 'Text' && node.name() === 'stage-preview-label') : -1;
  const label = labelIndex >= 0 ? children[labelIndex] : undefined;
  const labelProps = label && readProps(label);
  if (label && !labelProps) return null;
  const staticLabel = label && labelProps ? { node: label, props: labelProps, index: labelIndex } : undefined;
  const scene = { scope, layer, canvas, ratio, world, layerProps, worldProps, width: canvas.width, height: canvas.height, staticLabel };
  const prior = sameSurface(scene, previous) ? previous.order : null;
  const order = new Map<SceneNode, Item>();
  const editor = allowStaticLabel && layer.name() === 'project-artwork';
  // Global order matches Layer → camera scope → the actual ordered visual
  // children. Coverage masks and special blend groups use the old draw.
  for (const node of children.flatMap(node => node === world ? node.getChildren?.() ?? [] : [node])) {
    if (!node.isVisible() || node === label) continue;
    const signature = readSignature(node, editor);
    if (!signature) return null;
    const old = prior?.get(node);
    if (old && sameSignature(old.signature, signature)) {
      order.set(node, old);
      continue;
    }
    const bounds = physicalBounds(signature, ratio, canvas.width, canvas.height);
    if (bounds === undefined) return null;
    order.set(node, { signature, bounds });
  }
  return { ...scene, order };
}

function planDirtyRegions(previous: Scene, next: Scene): Rect[] | null {
  const before = [...previous.order.keys()].filter(node => next.order.has(node));
  const after = [...next.order.keys()].filter(node => previous.order.has(node));
  if (before.some((node, i) => node !== after[i])) return null;
  const distinct = new Map<string, Rect>();
  const remember = ({ x, y, width, height }: Rect) => distinct.set([x, y, width, height].join('/'), { x, y, width, height });
  for (const [node, item] of previous.order) {
    if (next.order.get(node) !== item && item.bounds) remember(item.bounds);
  }
  for (const [node, item] of next.order) {
    if (previous.order.get(node) !== item && item.bounds) remember(item.bounds);
  }
  const rects = [...distinct.values()];
  // A simple upper bound (overlap is charged twice) avoids turning this
  // into a slower full-frame draw through a fragmented clip.
  return rects.length <= 32 && rects.reduce((sum, r) => sum + r.width * r.height, 0) < next.width * next.height * 0.5
    ? rects : null;
}

function drawClipped(drawScene: () => void, context: CanvasRenderingContext2D, rects: readonly Rect[]) {
  const transform = context.getTransform();
  context.save();
  try {
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.beginPath();
    for (const rect of rects) context.rect(rect.x, rect.y, rect.width, rect.height);
    context.clip();
    context.setTransform(transform);
    // Normal Konva scene draw and z ordering repaint all overlapping items,
    // while the native clip constrains both clear and paint to dirty pixels.
    drawScene();
  } finally {
    context.restore();
    context.beginPath();
  }
}

/** Owns no pixel copy, only the previous successfully drawn Stage signature.
 * Each instance belongs to exactly one noninteractive render surface. */
export class StageDirtyRectPainter {
  private previous: Scene | null = null;
  private patchBounds: Rect | null | undefined;

  /** Null is an exact no-change draw; undefined needs full readback. */
  rasterPatch(): Rect | null | undefined { return this.patchBounds; }

  private surface?: HTMLCanvasElement;
  private lost = false;
  private invalidate(): void { this.previous = null; this.patchBounds = undefined; }
  private readonly onLost = () => { this.lost = true; this.invalidate(); };
  private readonly onRestored = () => { this.lost = false; this.invalidate(); };

  reset(): void {
    this.surface?.removeEventListener('contextlost', this.onLost);
    this.surface?.removeEventListener('contextrestored', this.onRestored);
    this.surface = undefined;
    this.onRestored();
  }

  private checkSurface(canvas: HTMLCanvasElement): void {
    if (this.lost || canvas.getContext('2d')?.isContextLost?.()) {
      this.invalidate();
      throw new Error('Hidden export Stage canvas context lost.');
    }
  }

  draw(layers: readonly Konva.Layer[], scope?: string): StageDirtyDraw {
    const layer = layers.length === 1 ? layers[0] : undefined;
    if (!layer || !scope) {
      this.reset();
      for (const current of layers) current.draw();
      return { mode: 'full', pixelUpperBound: null };
    }
    const canvas = layer.getNativeCanvasElement();
    if (this.surface !== canvas) {
      this.reset();
      this.surface = canvas;
      canvas.addEventListener('contextlost', this.onLost);
      canvas.addEventListener('contextrestored', this.onRestored);
    }
    this.checkSurface(canvas);
    const result = this.drawLayer(layer, scope, false, () => layer.draw(), () => layer.drawScene());
    this.checkSurface(canvas);
    return result;
  }

  /** Product Preview uses Konva's existing normal RAF writer (including its
   * hit housekeeping). Only the owned native scene draw is clipped. */
  drawPreviewScene(layer: Konva.Layer, scope: string, drawScene: () => void): StageDirtyDraw {
    return this.drawLayer(layer, scope, true, drawScene, drawScene);
  }

  private drawLayer(layer: Konva.Layer, scope: string, allowStaticLabel: boolean, drawFull: () => void, drawScene: () => void): StageDirtyDraw {
    const previous = this.previous;
    this.invalidate();
    const next = readScene(layer, scope, previous, allowStaticLabel);
    if (next && sameSurface(next, previous)) {
      const dirty = planDirtyRegions(previous, next);
      if (dirty?.length === 0) {
        this.patchBounds = null;
        this.previous = next;
        return { mode: 'reused', pixelUpperBound: 0 };
      }
      const context = dirty && next.canvas.getContext('2d');
      if (context && dirty) {
        drawClipped(drawScene, context, dirty);
        const x = Math.min(...dirty.map(rect => rect.x));
        const y = Math.min(...dirty.map(rect => rect.y));
        const width = Math.max(...dirty.map(rect => rect.x + rect.width)) - x;
        const height = Math.max(...dirty.map(rect => rect.y + rect.height)) - y;
        if (width * height <= next.width * next.height / 3) this.patchBounds = { x, y, width, height };
        this.previous = next;
        return { mode: 'partial', pixelUpperBound: dirty.reduce((sum, rect) => sum + rect.width * rect.height, 0) };
      }
    }
    drawFull();
    // A newly cached editor filter settles inside drawFull. Record the
    // actual finished scene so the first move can reuse it. Backdrop and
    // other unsupported nodes still fail the same eligibility checks.
    this.previous = next ?? (allowStaticLabel && layer.name() === 'project-artwork'
      ? readScene(layer, scope, null, true) : null);
    return { mode: 'full', pixelUpperBound: next ? next.width * next.height : null };
  }
}
