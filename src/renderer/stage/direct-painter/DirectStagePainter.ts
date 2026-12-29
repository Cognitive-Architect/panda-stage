import type { CameraView, EvaluatedPinWarpMesh } from '../../../domain';
import { rasterizeSvg } from './rasterizeSvg';
import { resolveLayerCameraTransform } from '../../../domain/shot-camera';
import { visualHeadGroupRenderTransform } from '../../../domain/selectors/visualParts';
import type { ActiveSubtitleCaption } from '../../../shared/preview/dialogue-subtitle';
import type { CaptionArea } from '../../../shared/preview/subtitle-layout';
import type { DirectExportViewport } from '../../../shared/stage/direct-export-viewport';
import type { StageRenderLayer, StageRenderModel, StageRenderPart } from '../../../shared/stage/render-model';
import {
  drawPinWarpImage,
  pinWarpMeshDrawBounds,
  resolvePinWarpDrawPlan,
} from '../pinWarpCanvas';
import { buildLocalEffectsCacheKey } from './canDirectPaint';
import {
  DIRECT_BLEND_MODES,
  DirectEffectsResourcePool,
  type DirectCanvas2D,
  type DirectCanvasSurface,
} from './effectsDirectCanvas';
import { CachedSubtitlePainter, textBaselineOffset } from './subtitleDirectCanvas';

export interface DirectPaintFrameOptions {
  readonly camera?: CameraView | null;
  readonly solidClear?: boolean;
  readonly backgroundColor?: string;
  readonly pixelRatio?: number;
  readonly showStageLabel?: boolean;
  readonly directOutput?: DirectExportViewport | null;
  readonly captions?: readonly ActiveSubtitleCaption[];
  readonly captionArea?: CaptionArea;
  readonly defaultAnchorY?: number;
}

interface KonvaTransformLike {
  readonly x?: number;
  readonly y?: number;
  readonly rotation?: number;
  readonly rotationDeg?: number;
  readonly scaleX?: number;
  readonly scaleY?: number;
  readonly skewX?: number;
  readonly skewY?: number;
  readonly offsetX?: number;
  readonly offsetY?: number;
}

function applyKonvaTransform(ctx: DirectCanvas2D, t: KonvaTransformLike): void {
  if (t.x || t.y) ctx.translate(t.x ?? 0, t.y ?? 0);
  const deg = t.rotationDeg ?? t.rotation ?? 0;
  if (deg) ctx.rotate((deg * Math.PI) / 180);
  if (t.skewX || t.skewY) ctx.transform(1, t.skewY ?? 0, t.skewX ?? 0, 1, 0, 0);
  const sx = t.scaleX ?? 1;
  const sy = t.scaleY ?? 1;
  if (sx !== 1 || sy !== 1) ctx.scale(sx, sy);
  if (t.offsetX || t.offsetY) ctx.translate(-(t.offsetX ?? 0), -(t.offsetY ?? 0));
}

/**
 * Optional hardware WebGL2 single-draw PinWarp triangle rasterizer.
 * Automatically activates on real GPUs (skipping software drivers such as
 * Microsoft Basic Render Driver / SwiftShader) so PinWarp meshes render in
 * 1 GPU drawElements(TRIANGLES) call instead of N clipped Canvas2D draws.
 */
class WebGL2PinWarpAccelerator {
  private readonly canvas: DirectCanvasSurface | null = null;
  private readonly gl: WebGL2RenderingContext | null = null;
  private readonly program: WebGLProgram | null = null;
  private readonly posLoc: number = -1;
  private readonly uvLoc: number = -1;
  private readonly posBuf: WebGLBuffer | null = null;
  private readonly uvBuf: WebGLBuffer | null = null;
  private readonly idxBuf: WebGLBuffer | null = null;
  private readonly textures = new WeakMap<CanvasImageSource, WebGLTexture>();
  readonly available: boolean = false;

  constructor() {
    try {
      const surface = typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(16, 16)
        : typeof document !== 'undefined'
          ? document.createElement('canvas')
          : null;
      if (!surface) return;
      const gl = surface.getContext('webgl2', {
        alpha: true,
        antialias: true,
        premultipliedAlpha: true,
        preserveDrawingBuffer: true,
        failIfMajorPerformanceCaveat: true,
      }) as WebGL2RenderingContext | null;
      if (!gl) return;
      const rendererInfo = gl.getExtension('WEBGL_debug_renderer_info');
      const rendererName = rendererInfo
        ? String(gl.getParameter(rendererInfo.UNMASKED_RENDERER_WEBGL) ?? '')
        : String(gl.getParameter(gl.RENDERER) ?? '');
      if (/swiftshader|basic render driver|llvmpipe|software/iu.test(rendererName)) {
        return;
      }
      const vsSrc = `#version 300 es
        in vec2 a_pos;
        in vec2 a_uv;
        out vec2 v_uv;
        void main() {
          gl_Position = vec4(a_pos, 0.0, 1.0);
          v_uv = a_uv;
        }`;
      const fsSrc = `#version 300 es
        precision highp float;
        uniform sampler2D u_tex;
        in vec2 v_uv;
        out vec4 outColor;
        void main() {
          outColor = texture(u_tex, v_uv);
        }`;
      const compile = (type: number, src: string) => {
        const shader = gl.createShader(type);
        if (!shader) return null;
        gl.shaderSource(shader, src);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
          gl.deleteShader(shader);
          return null;
        }
        return shader;
      };
      const vs = compile(gl.VERTEX_SHADER, vsSrc);
      const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
      if (!vs || !fs) return;
      const prog = gl.createProgram();
      if (!prog) return;
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.deleteProgram(prog);
        return;
      }
      this.canvas = surface;
      this.gl = gl;
      this.program = prog;
      this.posLoc = gl.getAttribLocation(prog, 'a_pos');
      this.uvLoc = gl.getAttribLocation(prog, 'a_uv');
      this.posBuf = gl.createBuffer();
      this.uvBuf = gl.createBuffer();
      this.idxBuf = gl.createBuffer();
      this.available = Boolean(this.posBuf && this.uvBuf && this.idxBuf);
    } catch {
      this.available = false;
    }
  }

  tryDraw(ctx: DirectCanvas2D, image: CanvasImageSource, mesh: EvaluatedPinWarpMesh): boolean {
    try {
      const gl = this.gl;
      if (!this.available || !gl || gl.isContextLost()) return false;
      const result = this.renderMeshToCanvas(image, mesh);
      if (!result) return false;
      // Context loss and WebGL errors can leave a blank surface without throwing.
      if (gl.getError() === gl.NO_ERROR && !gl.isContextLost()) {
        ctx.drawImage(result.canvas, result.x, result.y);
        return true;
      }
    } catch {
      // Texture upload, drawing or copying the surface failed. Redraw this part in Canvas2D.
    }
    this.releaseTexture(image);
    return false;
  }

  releaseTexture(image: CanvasImageSource): void {
    const texture = this.textures.get(image);
    if (!texture) return;
    this.textures.delete(image);
    try { this.gl?.deleteTexture(texture); } catch { /* context already lost */ }
  }

  private renderMeshToCanvas(
    image: CanvasImageSource,
    mesh: EvaluatedPinWarpMesh,
  ): { canvas: DirectCanvasSurface; x: number; y: number; width: number; height: number } | null {
    if (!this.gl || !this.canvas || !this.program || mesh.flippedTriangleCount > 0) {
      return null;
    }
    // PinWarp and bitmap skins store source pixels, independent of their deformed draw bounds.
    if (!('width' in image)) return null;
    const sourceWidth = 'naturalWidth' in image ? image.naturalWidth : 'videoWidth' in image ? image.videoWidth : image.width;
    const sourceHeight = 'naturalHeight' in image ? image.naturalHeight : 'videoHeight' in image ? image.videoHeight : image.height;
    if (typeof sourceWidth !== 'number' || typeof sourceHeight !== 'number' || !(sourceWidth > 0 && sourceHeight > 0)) return null;
    const bounds = pinWarpMeshDrawBounds(mesh);
    const x = Math.floor(bounds.x);
    const y = Math.floor(bounds.y);
    const width = Math.ceil(bounds.x + bounds.width) - x;
    const height = Math.ceil(bounds.y + bounds.height) - y;
    if (width <= 0 || height <= 0 || width > 4096 || height > 4096) return null;

    const gl = this.gl;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    let tex = this.textures.get(image);
    if (!tex) {
      tex = gl.createTexture() ?? undefined;
      if (!tex) return null;
      this.textures.set(image, tex);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image as TexImageSource);
    } else {
      gl.bindTexture(gl.TEXTURE_2D, tex);
    }

    const vCount = mesh.vertices.length;
    const positions = new Float32Array(vCount * 2);
    const uvs = new Float32Array(vCount * 2);
    for (let i = 0; i < vCount; i++) {
      const v = mesh.vertices[i]!;
      const uv = mesh.uvPerVertex[i]!;
      positions[i * 2] = ((v.x - x) / width) * 2 - 1;
      positions[i * 2 + 1] = 1 - ((v.y - y) / height) * 2;
      uvs[i * 2] = uv.x / sourceWidth;
      uvs[i * 2 + 1] = uv.y / sourceHeight;
    }
    const indices = new Uint16Array(mesh.triangles.length * 3);
    for (let i = 0; i < mesh.triangles.length; i++) {
      const tri = mesh.triangles[i]!;
      indices[i * 3] = tri[0];
      indices[i * 3 + 1] = tri[1];
      indices[i * 3 + 2] = tri[2];
    }

    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.program);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STREAM_DRAW);
    gl.enableVertexAttribArray(this.posLoc);
    gl.vertexAttribPointer(this.posLoc, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.STREAM_DRAW);
    gl.enableVertexAttribArray(this.uvLoc);
    gl.vertexAttribPointer(this.uvLoc, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STREAM_DRAW);
    gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);
    return { canvas: this.canvas, x, y, width, height };
  }

  dispose(): void {
    if (this.gl) {
      if (this.program) this.gl.deleteProgram(this.program);
      if (this.posBuf) this.gl.deleteBuffer(this.posBuf);
      if (this.uvBuf) this.gl.deleteBuffer(this.uvBuf);
      if (this.idxBuf) this.gl.deleteBuffer(this.idxBuf);
    }
  }
}

/**
 * Unified headless StageRenderModel painter.
 *
 * Bypasses React 19, react-konva, and DOM completely, working identically on the
 * main renderer thread and inside dedicated Web Workers (OffscreenCanvas).
 * Designed at the StageRenderModel seam so it serves formal export today and
 * can unify with standalone product preview once parity is proven.
 */
export class DirectStagePainter {
  private mediaGeneration = 0;
  private readonly imagesByAssetId = new Map<string,
    | { image: ImageBitmap; owned: true; url?: string }
    | { image: CanvasImageSource; owned: false; url?: undefined }
  >();
  private readonly effectsPool = new DirectEffectsResourcePool(64);
  private readonly subtitles = new CachedSubtitlePainter(32);
  private readonly webglPinWarp = new WebGL2PinWarpAccelerator();

  setAssetBitmap(assetId: string, source: CanvasImageSource): void {
    if (this.imagesByAssetId.get(assetId)?.image === source) return;
    this.releaseAsset(assetId);
    this.imagesByAssetId.set(assetId, { image: source, owned: false });
  }

  /**
   * Synchronize borrowed (caller-owned) decoded image assets without clearing
   * the local visual-effects cache when asset references are unchanged.
   */
  syncBorrowedAssets(assets: ReadonlyMap<string, CanvasImageSource>): void {
    for (const [id, entry] of this.imagesByAssetId) {
      if (!entry.owned && !assets.has(id)) {
        this.releaseAsset(id);
      }
    }
    for (const [id, source] of assets) {
      if (this.imagesByAssetId.get(id)?.image !== source) {
        this.releaseAsset(id);
        this.imagesByAssetId.set(id, { image: source, owned: false });
      }
    }
  }

  private releaseAsset(assetId: string): void {
    const asset = this.imagesByAssetId.get(assetId);
    if (!asset) return;
    this.imagesByAssetId.delete(assetId);
    this.webglPinWarp.releaseTexture(asset.image);
    if (asset.owned) asset.image.close();
    this.effectsPool.clear();
  }

  hasAsset(assetId: string): boolean {
    return this.imagesByAssetId.has(assetId);
  }

  private async decodeAsset(assetId: string, data: Blob | Promise<Blob>, url?: string): Promise<void> {
    const generation = this.mediaGeneration;
    try {
      const blob = await data;
      const source = blob.type === 'image/svg+xml' ? await rasterizeSvg(blob) : blob;
      const image = await createImageBitmap(source);
      if (generation !== this.mediaGeneration || this.hasAsset(assetId)) {
        image.close();
        return;
      }
      this.imagesByAssetId.set(assetId, { image, owned: true, url });
    } catch (error) {
      if (generation === this.mediaGeneration) throw error;
    }
  }

  /** Decode image asset bytes once into resident ImageBitmaps (works in Window & Web Workers). */
  async loadMediaEntries(
    entries: ReadonlyArray<{ readonly assetId: string; readonly mimeType: string; readonly bytes: Uint8Array }>,
    retainIds?: ReadonlySet<string>,
  ): Promise<void> {
    this.mediaGeneration++;
    // Worker messages carry the bytes themselves. Only omitted IDs explicitly retained can be reused.
    const incoming = new Map(entries.map((entry) => [entry.assetId, entry]));
    for (const id of this.imagesByAssetId.keys()) {
      if (incoming.has(id) || !retainIds?.has(id)) this.releaseAsset(id);
    }

    await Promise.all(
      Array.from(incoming.values(), (entry) => {
        const blob = new Blob([entry.bytes.slice()], { type: entry.mimeType });
        return this.decodeAsset(entry.assetId, blob);
      }),
    );
  }

  /** Decode image assets from already-staged Blob/file URLs (zero extra byte copy, compatible with releaseExportBuffer). */
  async loadMediaUrls(assetUrls: Readonly<Record<string, string | undefined>>): Promise<void> {
    this.mediaGeneration++;
    const entries = Object.entries(assetUrls).filter((pair): pair is [string, string] => Boolean(pair[1]));
    for (const [id, asset] of this.imagesByAssetId) {
      if (!asset.url || asset.url !== assetUrls[id]) this.releaseAsset(id);
    }
    await Promise.all(
      entries.map(async ([assetId, url]) => {
        if (this.imagesByAssetId.has(assetId)) return;
        await this.decodeAsset(assetId, fetch(url).then((response) => response.blob()), url);
      }),
    );
  }

  /** Paint one complete StageRenderModel frame directly onto the target surface in a single pass. */
  paintFrame(
    target: DirectCanvasSurface,
    model: StageRenderModel,
    options: DirectPaintFrameOptions = {},
  ): void {
    const directOutput = options.directOutput ?? null;
    const outWidth = directOutput?.width ?? model.width;
    const outHeight = directOutput?.height ?? model.height;
    const pixelRatio =
      options.pixelRatio !== undefined && Number.isFinite(options.pixelRatio) && options.pixelRatio > 0
        ? options.pixelRatio
        : 1;
    const backingWidth = Math.max(1, Math.round(outWidth * pixelRatio));
    const backingHeight = Math.max(1, Math.round(outHeight * pixelRatio));
    if (target.width !== backingWidth || target.height !== backingHeight) {
      target.width = backingWidth;
      target.height = backingHeight;
    }
    const ctx = target.getContext('2d', { willReadFrequently: false }) as DirectCanvas2D | null;
    if (!ctx) throw new Error('DirectStagePainter: target canvas has no 2D context.');

    ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'low';
    ctx.clearRect(0, 0, outWidth, outHeight);

    if (directOutput?.fill) {
      ctx.fillStyle = directOutput.fill;
      ctx.fillRect(0, 0, outWidth, outHeight);
    } else if (!directOutput && options.backgroundColor) {
      ctx.fillStyle = options.backgroundColor;
      ctx.fillRect(0, 0, outWidth, outHeight);
    } else if (!directOutput && options.solidClear) {
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, outWidth, outHeight);
    }

    const applyOutputSpace = () => {
      if (!directOutput) return;
      ctx.translate(directOutput.x, directOutput.y);
      ctx.scale(directOutput.scale, directOutput.scale);
      ctx.beginPath();
      ctx.rect(0, 0, model.width, model.height);
      ctx.clip();
    };

    // 1. World / Layers pass
    ctx.save();
    applyOutputSpace();
    if (directOutput && options.solidClear) {
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, model.width, model.height);
    }
    for (const layer of model.layers) {
      this.paintLayer(ctx, layer, model, options.camera ?? null);
    }
    ctx.restore();

    // 2. Stage-space subtitles pass
    if (options.captions && options.captions.length > 0) {
      ctx.save();
      applyOutputSpace();
      const subtitleScale = (directOutput ? directOutput.scale : 1) * pixelRatio;
      this.subtitles.paint(
        ctx,
        model.width,
        model.height,
        options.captions,
        options.captionArea,
        options.defaultAnchorY,
        subtitleScale,
      );
      ctx.restore();
    }

    // 3. Optional preview stage label chrome (matches StageRenderer Konva Text).
    if (options.showStageLabel) {
      ctx.save();
      ctx.font = '24px "Segoe UI", sans-serif';
      ctx.fillStyle = '#e3e7ed';
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'left';
      ctx.fillText('PANDA STAGE · 1920 × 1080', 42, 36 + textBaselineOffset(ctx, 24));
      ctx.restore();
    }
  }

  private paintLayer(
    ctx: DirectCanvas2D,
    layer: StageRenderLayer,
    model: StageRenderModel,
    camera: CameraView | null,
  ): void {
    const render = layer.render;
    if (!render.visible || render.opacity <= 0) return;
    if (layer.coverageMask?.role === 'mask-layer') return;
    const primaryPart = layer.parts[0];
    if (!primaryPart) return;
    const projection = resolveLayerCameraTransform(layer, camera ?? undefined, model.width, model.height);
    if (!projection) return;

    const pinWarpPlan = resolvePinWarpDrawPlan(layer, layer.visual, {
      isBackground: render.isBackground,
    });
    const pinWarp = pinWarpPlan.kind === 'pin-warp' ? pinWarpPlan.mesh : null;

    ctx.save();
    applyKonvaTransform(ctx, projection);
    if (layer.parentSpace) {
      const { a, b, c, d, tx, ty } = layer.parentSpace;
      ctx.transform(a, b, c, d, tx, ty);
    }

    if (render.isBackground || !layer.visual) {
      const img = this.imagesByAssetId.get(primaryPart.asset.id)?.image;
      if (img) {
        applyKonvaTransform(ctx, render);
        ctx.globalAlpha *= render.opacity;
        ctx.drawImage(img, 0, 0, render.width, render.height);
      }
      ctx.restore();
      return;
    }

    // Layer group transform (x, y, rotation, scale) — parts live in local coordinates.
    applyKonvaTransform(ctx, {
      x: render.x,
      y: render.y,
      rotationDeg: render.rotationDeg,
      scaleX: render.scaleX,
      scaleY: render.scaleY,
    });
    if (layer.visual.explicitCompositionCrop && layer.visual.compositionCrop) {
      const crop = layer.visual.compositionCrop;
      ctx.beginPath();
      ctx.rect(crop.x, crop.y, crop.width, crop.height);
      ctx.clip();
    }

    const visibleParts = layer.parts
      .filter((p) => p.render.visible && p.render.opacity > 0)
      .sort((a, b) => (a.render.zIndex - b.render.zIndex) || (a.drawOrder - b.drawOrder));
    if (visibleParts.length === 0) {
      ctx.restore();
      return;
    }

    const fx = layer.visualEffects;
    const needsLocalCache =
      Boolean(fx) ||
      (visibleParts.length > 1 && render.opacity < 1);

    if (needsLocalCache) {
      // A first decode does not replace an existing bitmap. Never cache a partial composite.
      if (visibleParts.some(part => !this.hasAsset(part.asset.id))) {
        ctx.restore();
        return;
      }
      const bounds = pinWarp ? pinWarpMeshDrawBounds(pinWarp) : layer.visual.combinedLocalBounds;
      const cacheKey = buildLocalEffectsCacheKey(layer, pinWarp);
      const cached = this.effectsPool.renderAndCacheLocal(cacheKey, bounds, fx, (localCtx) => {
        this.paintPartsLocal(localCtx, layer, visibleParts, pinWarp);
      });
      if (cached) {
        ctx.globalAlpha *= render.opacity;
        if (fx?.blend && fx.blend !== 'normal') {
          ctx.globalCompositeOperation = DIRECT_BLEND_MODES[fx.blend];
        }
        ctx.drawImage(cached.canvas, cached.offsetX, cached.offsetY);
      }
    } else {
      ctx.globalAlpha *= render.opacity;
      this.paintPartsLocal(ctx, layer, visibleParts, pinWarp);
    }
    ctx.restore();
  }

  private paintPartsLocal(
    ctx: DirectCanvas2D,
    layer: StageRenderLayer,
    orderedParts: readonly StageRenderPart[],
    pinWarp: EvaluatedPinWarpMesh | null,
  ): void {
    // Non-explicit compositionCrop clips source pixels before spatial effects (matching StageRenderer sourceClip).
    const sourceClip =
      layer.visual?.compositionCrop && !layer.visual.explicitCompositionCrop
        ? layer.visual.compositionCrop
        : null;
    if (sourceClip) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(sourceClip.x, sourceClip.y, sourceClip.width, sourceClip.height);
      ctx.clip();
    }
    try {
      const headGroup = layer.visual?.headGroup ?? null;
      if (headGroup && headGroup.partIds.length > 0 && !pinWarp) {
        const headSet = new Set(headGroup.partIds);
        for (const part of orderedParts) {
          if (!headSet.has(part.id)) this.paintSinglePart(ctx, part, part.bitmapSkin ?? null);
        }
        ctx.save();
        applyKonvaTransform(ctx, visualHeadGroupRenderTransform(headGroup));
        for (const part of orderedParts) {
          if (headSet.has(part.id)) this.paintSinglePart(ctx, part, part.bitmapSkin ?? null);
        }
        ctx.restore();
        return;
      }

      for (const part of orderedParts) {
        this.paintSinglePart(ctx, part, pinWarp ?? part.bitmapSkin ?? null);
      }
    } finally {
      if (sourceClip) ctx.restore();
    }
  }

  private paintSinglePart(
    ctx: DirectCanvas2D,
    part: StageRenderPart,
    mesh: EvaluatedPinWarpMesh | null,
  ): void {
    const img = this.imagesByAssetId.get(part.asset.id)?.image;
    if (!img) return;
    ctx.save();
    ctx.globalAlpha *= part.render.opacity;
    if (mesh) {
      if (!this.webglPinWarp.tryDraw(ctx, img, mesh)) {
        drawPinWarpImage(
          ctx as unknown as Parameters<typeof drawPinWarpImage>[0],
          img,
          mesh,
          { createScratchCanvas: this.effectsPool.createPinWarpScratch },
        );
      }
    } else {
      applyKonvaTransform(ctx, part.render);
      ctx.drawImage(img, 0, 0, part.render.width, part.render.height);
    }
    ctx.restore();
  }

  clearCaches(retainEffects = false): void {
    if (!retainEffects) this.effectsPool.clear();
    this.subtitles.clear();
  }

  dispose(): void {
    this.mediaGeneration++;
    this.clearCaches();
    this.webglPinWarp.dispose();
    for (const id of this.imagesByAssetId.keys()) this.releaseAsset(id);
  }
}
