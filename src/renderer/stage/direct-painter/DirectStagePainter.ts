import { isGeometricParticleAppearance } from '../../../domain/models/particleEmitter';
import type { CameraView, EvaluatedPinWarpMesh, VisualLocalRect } from '../../../domain';
import type { CharacterPropOcclusionSplit } from '../../../domain/selectors/propOcclusionSplit';
import { drawParticleSprites } from '../drawParticleSprites';
import { rasterizeSvg } from './rasterizeSvg';
import { resolveLayerCameraTransform } from '../../../domain/shot-camera';
import { visualHeadGroupRenderTransform } from '../../../domain/selectors/visualParts';
import { renderFlaGraphicSurface } from '../../features/canvas/flaGraphicCanvasRenderer';
import type { ActiveSubtitleCaption } from '../../../shared/preview/dialogue-subtitle';
import type { CaptionArea } from '../../../shared/preview/subtitle-layout';
import type { DirectExportViewport } from '../../../shared/stage/direct-export-viewport';
import type { StageRenderLayer, StageRenderModel, StageRenderPart } from '../../../shared/stage/render-model';
import {
  drawPinWarpImage,
  pinWarpMeshDrawBounds,
  resolvePinWarpDrawPlan,
} from '../pinWarpCanvas';
import { directHistoryPlan, buildFlaGraphicSignature, buildLocalEffectsCacheKey } from './canDirectPaint';
import {
  createDirectSurface, DIRECT_BLEND_MODES,
  DirectEffectsResourcePool,
  type DirectCanvas2D,
  type DirectCanvasSurface,
} from './effectsDirectCanvas';
import { CachedSubtitlePainter, textBaselineOffset } from './subtitleDirectCanvas';

export interface DirectPaintFrameOptions {
  readonly camera?: CameraView | null;
  readonly solidClear?: boolean;
  readonly cacheBackground?: boolean;
  readonly motionScene?: MotionScene;
  readonly backgroundColor?: string;
  readonly pixelRatio?: number;
  /** Session-only preview vector/effect raster scale (<1 during heavy playback; ignored for directOutput). */
  readonly previewRasterScale?: number;
  readonly showStageLabel?: boolean;
  readonly directOutput?: DirectExportViewport | null;
  readonly captions?: readonly ActiveSubtitleCaption[];
  readonly captionArea?: CaptionArea;
  readonly defaultAnchorY?: number;
  readonly occlusionSplit?: CharacterPropOcclusionSplit | null;
}

interface DialogueFrame {
  base: string;
  parts: { key: string; left: number; top: number; right: number; bottom: number }[];
}

function dialogueDamage(before: DialogueFrame | undefined, after: DialogueFrame, width: number, height: number) {
  if (before?.base !== after.base) return;
  let left = width, top = height, right = 0, bottom = 0;
  for (let i = 0; i < Math.max(before.parts.length, after.parts.length); i++) {
    const old = before.parts[i], next = after.parts[i];
    if (old?.key === next?.key) continue;
    for (const part of [old, next]) if (part) {
      left = Math.min(left, Math.floor(part.left) - 2);
      top = Math.min(top, Math.floor(part.top) - 2);
      right = Math.max(right, Math.ceil(part.right) + 2);
      bottom = Math.max(bottom, Math.ceil(part.bottom) + 2);
    }
  }
  left = Math.max(0, left);
  top = Math.max(0, top);
  right = Math.min(width, right);
  bottom = Math.min(height, bottom);
  if (left >= right || top >= bottom) return null;
  if ((right - left) * (bottom - top) < width * height * .6) return { left, top, right, bottom };
}

interface MotionPlane extends VisualLocalRect {
  readonly context: OffscreenCanvasRenderingContext2D;
  readonly count: number;
}

interface MotionScene {
  get(layer: StageRenderLayer): MotionPlane | undefined;
  readonly byteLength: number;
  dispose(): void;
}

function plainBitmapPart(layer: StageRenderLayer) {
  const { render, parts, visual } = layer;
  const part = parts[0];
  if (!render.visible || render.opacity !== 1 || visual?.kind !== 'ordinary-image' ||
      layer.coverageMask || layer.visualEffects || layer.effectStack?.length || visual.adjustedEffects?.length || visual.compositionCrop || visual.headGroup ||
      layer.historyGroups?.length || !part || parts.length !== 1 || !part.render.visible || part.render.opacity !== 1 ||
      part.bitmapSkin || part.flaGraphic || part.nestedGroup || part.compositionClips?.length || part.particleBatch ||
      resolvePinWarpDrawPlan(layer, visual, { isBackground: render.isBackground }).kind !== 'plain') return;
  return part;
}

// Compare the evaluated world geometry, never rounded screen coordinates. A
// moving mouth, a depth change or an intervening prop splits the static run.
function worldBitmap(layer: StageRenderLayer) {
  if (layer.effectiveCameraSpace === 'screen' || layer.parentSpace) return;
  const part = plainBitmapPart(layer);
  if (!part) return;
  const root = layer.render, local = part.render;
  if (root.rotationDeg || root.skewX || root.skewY || local.rotationDeg || local.skewX || local.skewY ||
      root.scaleX <= 0 || root.scaleY <= 0 || local.scaleX <= 0 || local.scaleY <= 0) return;
  const bg = root.isBackground;
  const x = root.x + root.scaleX * (bg ? -root.offsetX : local.x - local.offsetX * local.scaleX);
  const y = root.y + root.scaleY * (bg ? -root.offsetY : local.y - local.offsetY * local.scaleY);
  const width = root.scaleX * (bg ? root.width : local.scaleX * local.width);
  const height = root.scaleY * (bg ? root.height : local.scaleY * local.height);
  if (!(width > 0 && height > 0 && Number.isFinite(x + y + width + height))) return;
  return { assetId: part.asset.id, depth: layer.effectiveDepth ?? 0, bg, x, y, width, height };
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

function transformPointByKonva(
  x: number,
  y: number,
  t: KonvaTransformLike,
): { readonly x: number; readonly y: number } {
  let px = x - (t.offsetX ?? 0);
  let py = y - (t.offsetY ?? 0);
  px *= t.scaleX ?? 1;
  py *= t.scaleY ?? 1;
  if (t.skewX || t.skewY) {
    const sx = t.skewX ?? 0;
    const sy = t.skewY ?? 0;
    const nx = px + sx * py;
    const ny = sy * px + py;
    px = nx;
    py = ny;
  }
  const deg = t.rotationDeg ?? t.rotation ?? 0;
  if (deg) {
    const rad = (deg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const nx = px * cos - py * sin;
    const ny = px * sin + py * cos;
    px = nx;
    py = ny;
  }
  return { x: px + (t.x ?? 0), y: py + (t.y ?? 0) };
}

function applyLayerTransform(ctx: DirectCanvas2D, projection: KonvaTransformLike, layer: StageRenderLayer) {
  const { render } = layer;
  applyKonvaTransform(ctx, projection);
  if (layer.parentSpace) {
    const { a, b, c, d, tx, ty } = layer.parentSpace;
    ctx.transform(a, b, c, d, tx, ty);
  }
  // A background uses the layer bounds. Other bitmaps are parts in group space.
  if ((render.isBackground && layer.visual?.kind !== 'fla-graphic') || !layer.visual) {
    applyKonvaTransform(ctx, render);
  } else {
    const { x, y, rotationDeg, scaleX, scaleY } = render;
    applyKonvaTransform(ctx, { x, y, rotationDeg, scaleX, scaleY });
  }
}

function buildSinglePartRunKey(part: StageRenderPart): string {
  return JSON.stringify([
    part.id,
    part.asset.id,
    part.asset.sha256 ?? part.sourceUrl,
    part.drawOrder,
    part.render.zIndex,
    part.render.x,
    part.render.y,
    part.render.width,
    part.render.height,
    part.render.offsetX,
    part.render.offsetY,
    part.render.scaleX,
    part.render.scaleY,
    part.render.rotationDeg,
    part.render.skewX ?? 0,
    part.render.skewY ?? 0,
    part.render.opacity,
    part.bitmapSkin ?? null, part.compositionClips,
    buildFlaGraphicSignature(part.flaGraphic),
  ]);
}

function quantizeTargetCacheScale(effectiveScale: number, allowSubUnity = false): number {
  if (!Number.isFinite(effectiveScale)) return 1;
  if (allowSubUnity && effectiveScale < 1) {
    return Math.max(0.5, Math.ceil(effectiveScale * 4) / 4);
  }
  if (effectiveScale <= 1) return 1;
  return Math.min(4, Math.ceil(effectiveScale * 4) / 4);
}

// Largest singular value of the actual projection. Includes parent space,
// output fit and device pixels even for skewed or mirrored poses.
function projectionScale(ctx: DirectCanvas2D, fallback: number) {
  if (!ctx.getTransform) return fallback;
  const { a, b, c, d } = ctx.getTransform();
  const scale = (Math.hypot(a + d, b - c) + Math.hypot(a - d, b + c)) / 2;
  return Number.isFinite(scale) && scale > 0 ? scale : fallback;
}

function graphicScale(part: StageRenderPart, scale: number) {
  const { scaleX, scaleY, skewX, skewY } = part.render;
  const local = Math.max(Math.abs(scaleX), Math.abs(scaleY)) *
    (1 + Math.max(Math.abs(skewX ?? 0), Math.abs(skewY ?? 0)));
  return quantizeTargetCacheScale(scale * Math.max(1, local), scale < 1);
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
  // Only opt in for canvases owned exclusively by this painter. Never reuse
  // pixels from a borrowed scratch canvas, a lost context or a failed draw.
  constructor(private readonly retainPixels = false) {}
  private retained?: DialogueFrame;
  private destination?: DirectCanvasSurface;
  private invalidate = () => { this.retained = undefined; };
  private exactParts = false;

  private dialogueFrame(ctx: DirectCanvas2D, model: StageRenderModel, options: DirectPaintFrameOptions,
    pixelRatio: number): DialogueFrame | undefined {
    if (!this.retainPixels || model.coverageClips?.size || !ctx.getTransform || options.motionScene ||
        options.occlusionSplit?.frontOverlaysAfterPropId.size || options.occlusionSplit?.hiddenPartIdsByCharacterId.size ||
        ctx.isContextLost?.() || !model.layers.some(l => l.parts.some(p => p.characterPartId) ||
          l.visual?.kind === 'composite-character')) return;
    const settings = { ...options, occlusionSplit: undefined };
    const roots: unknown[] = [model.shotId, model.width, model.height, settings];
    const parts: DialogueFrame['parts'] = [];
    for (const layer of model.layers) {
      const { render, visual } = layer;
      if (!render.visible || render.opacity <= 0) continue;
      if (!visual || layer.visualEffects || layer.pinWarp || layer.historyGroups?.length || layer.coverageMask ||
          layer.effectStack?.length || visual.adjustedEffects?.length || render.opacity !== 1) return;
      const projection = resolveLayerCameraTransform(layer, options.camera ?? undefined, model.width, model.height);
      if (!projection) return;
      const graphic = buildFlaGraphicSignature(visual.flaGraphic);
      if (graphic === undefined || visual.flaGraphic?.resourceAssetIds.some(id => !this.hasAsset(id))) return;
      roots.push([layer.id, render, projection, layer.parentSpace, visual.kind, graphic,
        visual.headGroup, visual.explicitCompositionCrop, visual.compositionCrop]);
      if (render.isBackground || graphic) {
        roots.push(layer.parts.map(p => [p.id, p.asset.id, p.asset.sha256, p.sourceUrl, p.render]));
        if (layer.parts.some(p => !this.hasPartAssets(p))) return;
        continue;
      }
      ctx.save();
      try {
        ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
        const view = options.directOutput;
        if (view) {
          ctx.translate(view.x, view.y);
          ctx.scale(view.scale, view.scale);
        }
        applyLayerTransform(ctx, projection, layer);
        const { a, b, c, d, e, f } = ctx.getTransform();
        const head = visual.headGroup;
        const preview = !view && options.previewRasterScale && options.previewRasterScale > 0 &&
          options.previewRasterScale < 1 ? options.previewRasterScale : 1;
        const scale = quantizeTargetCacheScale(preview * projectionScale(ctx, 1), preview < 1);
        for (const part of layer.parts) {
          if (!part.render.visible || part.render.opacity <= 0) continue;
          if (part.bitmapSkin || part.nestedGroup || part.particleBatch || part.compositionClips?.length ||
              !this.hasPartAssets(part) || buildFlaGraphicSignature(part.flaGraphic) === undefined) return;
          const bounds = this.computePartLocalBounds(part, scale,
            head?.partIds.includes(part.id) ? visualHeadGroupRenderTransform(head) : null);
          if (bounds === 'empty') continue;
          if (!bounds) return;
          const x = a * bounds.x + c * bounds.y + e, y = b * bounds.x + d * bounds.y + f;
          const left = x + Math.min(0, a * bounds.width) + Math.min(0, c * bounds.height);
          const top = y + Math.min(0, b * bounds.width) + Math.min(0, d * bounds.height);
          const right = x + Math.max(0, a * bounds.width) + Math.max(0, c * bounds.height);
          const bottom = y + Math.max(0, b * bounds.width) + Math.max(0, d * bounds.height);
          if (!Number.isFinite(left + top + right + bottom)) return;
          parts.push({ key: JSON.stringify([layer.id, part.characterPartId, buildSinglePartRunKey(part)]),
            left, top, right, bottom });
        }
      } finally { ctx.restore(); }
    }
    return { base: JSON.stringify(roots), parts };
  }

  private mediaGeneration = 0;
  private background?: { image: CanvasImageSource; key: string; surface?: OffscreenCanvas };
  private readonly imagesByAssetId = new Map<string,
    | { image: ImageBitmap; owned: true; url?: string }
    | { image: CanvasImageSource; owned: false; url?: undefined }
  >();
  private readonly imageSourceMap = new Map<string, CanvasImageSource>();
  private readonly prevPartKeysByLayerId = new Map<string, Map<string, string>>();
  private readonly effectsPool = new DirectEffectsResourcePool(128);
  private readonly subtitles = new CachedSubtitlePainter(32);
  private readonly webglPinWarp = new WebGL2PinWarpAccelerator();

  setAssetBitmap(assetId: string, source: CanvasImageSource): void {
    if (this.imagesByAssetId.get(assetId)?.image === source) return;
    this.releaseAsset(assetId);
    this.imagesByAssetId.set(assetId, { image: source, owned: false });
    this.imageSourceMap.set(assetId, source);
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
        this.imageSourceMap.set(id, source);
      }
    }
  }

  private releaseAsset(assetId: string): void {
    const asset = this.imagesByAssetId.get(assetId);
    if (!asset) return;
    this.invalidate();
    if (this.background?.image === asset.image) this.background = undefined;
    this.imagesByAssetId.delete(assetId);
    this.imageSourceMap.delete(assetId);
    this.webglPinWarp.releaseTexture(asset.image);
    if (asset.owned) asset.image.close();
    this.effectsPool.clear();
    this.prevPartKeysByLayerId.clear();
  }

  hasAsset(assetId: string): boolean {
    return this.imagesByAssetId.has(assetId);
  }

  hasPartAssets(part: StageRenderPart): boolean {
    if (part.particleBatch) return (isGeometricParticleAppearance(part.particleBatch.appearance) ||
      this.hasAsset(part.asset.id)) && (part.particleBatch.textureIds ?? []).every(id => this.hasAsset(id));
    if (part.flaGraphic) {
      return part.flaGraphic.resourceAssetIds.every((id) => this.imagesByAssetId.has(id));
    }
    return this.imagesByAssetId.has(part.asset.id);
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
      this.imageSourceMap.set(assetId, image);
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

  /** Bake adjacent, stationary bitmaps once in world space. Sources stay
   * at native resolution and dynamic layers keep their exact
   * place in the stack. A plan belongs only to these frozen worker models. */
  prepareMotionScene(
    runs: readonly { model: StageRenderModel; occlusionSplit?: CharacterPropOcclusionSplit | null }[],
    budget: number,
  ): MotionScene | undefined {
    const first = runs[0]?.model;
    if (!first || runs.some(run => run.model.coverageClips?.size) || runs.length < 2 || !(budget > 0) || runs.some(({ occlusionSplit: split }) =>
      split?.frontOverlaysAfterPropId.size || split?.hiddenPartIdsByCharacterId.size)) return;
    const stable = first.layers.map((layer, index) => {
      const tile = worldBitmap(layer);
      if (!tile) return;
      const image = this.imagesByAssetId.get(tile.assetId)?.image;
      if (!image || !('width' in image) || typeof image.width !== 'number' || typeof image.height !== 'number' ||
          !(image.width > 0 && image.height > 0)) return;
      for (const { model } of runs) {
        const item = model.layers[index];
        if (!item || item.id !== layer.id) return;
        const other = worldBitmap(item);
        if (!other || other.bg !== tile.bg || other.depth !== tile.depth || other.assetId !== tile.assetId ||
            other.x !== tile.x || other.y !== tile.y || other.width !== tile.width || other.height !== tile.height) return;
      }
      return { ...tile, image, sx: image.width / tile.width, sy: image.height / tile.height };
    });
    const planes = new Map<StageRenderLayer, MotionPlane>();
    const surfaces: OffscreenCanvas[] = [];
    let byteLength = 0;
    for (let index = 0; index < stable.length;) {
      const start = index++;
      const head = stable[start];
      if (!head) continue;
      const tiles = [head];
      let sx = head.sx, sy = head.sy;
      let x = head.x, y = head.y, right = x + head.width, bottom = y + head.height;
      while (index < stable.length) {
        const tile = stable[index];
        if (!tile || tile.bg || tile.depth !== head.depth || tile.sx !== head.sx || tile.sy !== head.sy) break;
        // Odd/even sprite widths can separate pixel centres by half a
        // texel. Double only that axis, retaining every original sample.
        const dx = (tile.x - head.x) * head.sx, dy = (tile.y - head.y) * head.sy;
        if (!Number.isInteger(dx * 2) || !Number.isInteger(dy * 2)) break;
        // The raster verifies full, opaque coverage of its first bitmap.
        // Do not extend or resample the original backdrop to fit a sprite.
        if (head.bg && (!Number.isInteger(dx) || !Number.isInteger(dy) || tile.x < x || tile.y < y ||
            tile.x + tile.width > right || tile.y + tile.height > bottom)) break;
        if (!Number.isInteger(dx)) sx = 2 * head.sx;
        if (!Number.isInteger(dy)) sy = 2 * head.sy;
        x = Math.min(x, tile.x);
        y = Math.min(y, tile.y);
        right = Math.max(right, tile.x + tile.width);
        bottom = Math.max(bottom, tile.y + tile.height);
        tiles.push(tile);
        index++;
      }
      if (tiles.length < 2) continue;
      if (sx !== head.sx) x -= 0.5 / sx;
      if (sy !== head.sy) y -= 0.5 / sy;
      const w = Math.ceil((right - x) * sx), h = Math.ceil((bottom - y) * sy);
      if (!(w >= 2 && h >= 2 && w * h * 4 <= budget - byteLength)) continue;
      try {
        const canvas = new OffscreenCanvas(w, h);
        const local = canvas.getContext('2d', { willReadFrequently: true });
        if (!local) continue;
        for (const tile of tiles) local.drawImage(tile.image,
          (tile.x - x) * sx, (tile.y - y) * sy, tile.width * sx, tile.height * sy);
        if (local.isContextLost?.()) continue;
        const plane = { context: local, count: tiles.length, x, y, width: w / sx, height: h / sy };
        for (const { model } of runs) planes.set(model.layers[start]!, plane);
        surfaces.push(canvas);
        byteLength += w * h * 4;
      } catch { /* Allocation unavailable: keep painting the original layers. */ }
    }
    if (surfaces.length) return {
      byteLength,
      get(layer) {
        const plane = planes.get(layer);
        return plane?.context.isContextLost?.() ? undefined : plane;
      },
      dispose() {
        planes.clear();
        for (const canvas of surfaces) canvas.width = canvas.height = 1;
      },
    };
  }

  /** Feed plain bitmap layers to the software encoder in existing stage order.
   * Return false for the entire frame if any layer needs normal canvas drawing. */
  tryPaintBitmaps(
    ctx: OffscreenCanvasRenderingContext2D, model: StageRenderModel, options: DirectPaintFrameOptions,
    target: { draw(image: CanvasImageSource, x: number, y: number, width: number, height: number, background: boolean): boolean },
  ): boolean {
    const view = options.directOutput;
    const split = options.occlusionSplit;
    if (model.coverageClips?.size || !view || view.x || view.y || view.fill || options.showStageLabel || options.pixelRatio ||
        split?.frontOverlaysAfterPropId.size || split?.hiddenPartIdsByCharacterId.size ||
        Math.abs(view.scale * model.width - view.width) > 1e-6 ||
        Math.abs(view.scale * model.height - view.height) > 1e-6) return false;

    // Resolve the whole stack before spending time rasterizing the background.
    const images: Parameters<typeof target.draw>[] = [];
    for (let i = 0; i < model.layers.length; i++) {
      const layer = model.layers[i]!;
      const { render } = layer;
      if (!render.visible || render.opacity <= 0) continue;
      const part = plainBitmapPart(layer);
      const first = images.length === 0;
      if (!part || render.isBackground !== first) return false;
      const plane = options.motionScene?.get(layer);
      const image = plane?.context.canvas ?? this.imagesByAssetId.get(part.asset.id)?.image;
      const projection = resolveLayerCameraTransform(layer, options.camera ?? undefined, model.width, model.height);
      if (!image || !projection) return false;
      ctx.setTransform(view.scale, 0, 0, view.scale, 0, 0);
      if (plane) {
        applyKonvaTransform(ctx, projection);
        ctx.translate(plane.x, plane.y);
        i += plane.count - 1;
      } else {
        applyLayerTransform(ctx, projection, layer);
        if (!first) applyKonvaTransform(ctx, part.render);
      }
      const { a, b, c, d, e, f } = ctx.getTransform();
      const bounds = plane ?? (first ? render : part.render);
      if (b || c || a <= 0 || d <= 0) return false;
      images.push([image, e, f, a * bounds.width, d * bounds.height, first]);
    }
    if (!images.length) return false;
    for (const image of images) if (!target.draw(...image)) return false;
    const subtitle = options.captions?.length && this.subtitles.overlay(
      model.width, model.height, options.captions, options.captionArea, options.defaultAnchorY, view.scale);
    return !subtitle || target.draw(subtitle.canvas, subtitle.offsetX * view.scale, subtitle.offsetY * view.scale,
      subtitle.width * view.scale, subtitle.height * view.scale, false);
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
    if (this.retainPixels && target !== this.destination) {
      this.destination?.removeEventListener?.('contextrestored', this.invalidate);
      this.destination = target;
      target.addEventListener?.('contextrestored', this.invalidate);
      this.invalidate();
    }
    if (target.width !== backingWidth || target.height !== backingHeight) {
      this.invalidate();
      target.width = backingWidth;
      target.height = backingHeight;
    }
    const ctx = target.getContext('2d', { willReadFrequently: false }) as DirectCanvas2D | null;
    if (!ctx) throw new Error('DirectStagePainter: target canvas has no 2D context.');

    const before = this.retained;
    this.invalidate();
    const next = this.dialogueFrame(ctx, model, options, pixelRatio);
    const damage = next && dialogueDamage(before, next, backingWidth, backingHeight);
    if (damage === null) {
      this.retained = next;
      return;
    }
    this.exactParts = Boolean(next);
    try {
      this.paintContents(ctx, model, options, pixelRatio, damage);
      this.retained = next;
    } catch (error) {
      // A failed image, mask or effect can leave a stack of nested clips.
      // Reset the entire drawing state before a later request can reuse it.
      target.width = backingWidth;
      throw error;
    }
  }

  private paintContents(ctx: DirectCanvas2D, model: StageRenderModel, options: DirectPaintFrameOptions,
    pixelRatio: number, damage: ReturnType<typeof dialogueDamage>): void {
    const directOutput = options.directOutput ?? null;
    const outWidth = directOutput?.width ?? model.width;
    const outHeight = directOutput?.height ?? model.height;
    if (damage) {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.beginPath();
      ctx.rect(damage.left, damage.top, damage.right - damage.left, damage.bottom - damage.top);
      ctx.clip();
    }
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
    const occlusionSplit = options.occlusionSplit ?? null;
    const previewRasterScale =
      !directOutput &&
      options.previewRasterScale !== undefined &&
      Number.isFinite(options.previewRasterScale) &&
      options.previewRasterScale > 0 &&
      options.previewRasterScale < 1
        ? options.previewRasterScale
        : 1;
    const layerById = occlusionSplit && occlusionSplit.frontOverlaysAfterPropId.size > 0
      ? new Map(model.layers.map((item) => [item.id, item]))
      : null;
    for (let i = 0; i < model.layers.length; i++) {
      const layer = model.layers[i]!;
      const plane = options.motionScene?.get(layer);
      if (plane) {
        const projection = resolveLayerCameraTransform(layer, options.camera ?? undefined, model.width, model.height);
        if (projection) {
          ctx.save();
          applyKonvaTransform(ctx, projection);
          ctx.drawImage(plane.context.canvas, plane.x, plane.y, plane.width, plane.height);
          ctx.restore();
        }
        i += plane.count - 1;
        continue;
      }
      const hiddenPartIds = occlusionSplit?.hiddenPartIdsByCharacterId.get(layer.id);
      this.paintLayer(
        ctx,
        layer,
        model,
        options.camera ?? null,
        hiddenPartIds,
        undefined,
        options.cacheBackground,
        previewRasterScale,
      );
      const frontOverlays = occlusionSplit?.frontOverlaysAfterPropId.get(layer.id);
      if (frontOverlays && layerById) {
        for (const overlay of frontOverlays) {
          const charLayer = layerById.get(overlay.characterLayerId);
          if (!charLayer?.visual || !charLayer.render.visible) continue;
          const overlayParts = charLayer.parts.filter(
            (part) => Boolean(part.characterPartId && overlay.characterPartIds.has(part.characterPartId)),
          );
          if (overlayParts.length === 0) continue;
          this.paintLayer(
            ctx,
            { ...charLayer, parts: overlayParts },
            model,
            options.camera ?? null,
            undefined,
            `${charLayer.id}:thumb-front:${layer.id}`,
            false,
            previewRasterScale,
          );
        }
      }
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
    if (damage) ctx.restore();
  }

  // The output clip stays on the destination. Cache only the projected
  // image, never a composite containing actors, captions or other layers.
  private paintBackground(ctx: DirectCanvas2D, image: CanvasImageSource, width: number, height: number): boolean {
    const { a, b, c, d, e, f } = ctx.getTransform();
    const { width: w, height: h } = ctx.canvas;
    const key = [w, h, width, height, a, b, c, d, e, f].join(',');
    const prior = this.background;
    if (!prior || prior.image !== image || prior.key !== key) {
      this.background = { image, key };
      return false;
    }
    // A moving camera pays no extra rasterization. Only the second
    // identical projection creates a single output-sized backing store.
    if (!prior.surface) {
      try {
        const surface = new OffscreenCanvas(w, h);
        const local = surface.getContext('2d');
        if (!local) return false;
        local.setTransform(a, b, c, d, e, f);
        local.drawImage(image, 0, 0, width, height);
        prior.surface = surface;
      } catch { return false; }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(prior.surface, 0, 0);
    return true;
  }

  private paintLayer(
    ctx: DirectCanvas2D,
    layer: StageRenderLayer,
    model: StageRenderModel,
    camera: CameraView | null,
    hiddenPartIds?: ReadonlySet<string>,
    cacheLayerIdOverride?: string,
    cacheBackground = false,
    previewRasterScale = 1,
  ): void {
    const render = layer.render;
    if (!render.visible || render.opacity <= 0) return;
    if (layer.coverageMask?.role === 'mask-layer') return;
    const primaryPart = layer.parts[0];
    if (!primaryPart && !layer.visual?.flaGraphic) return;
    const projection = resolveLayerCameraTransform(layer, camera ?? undefined, model.width, model.height);
    if (!projection) return;

    const pinWarpPlan = resolvePinWarpDrawPlan(layer, layer.visual, {
      isBackground: render.isBackground,
    });
    const pinWarp = pinWarpPlan.kind === 'pin-warp' ? pinWarpPlan.mesh : null;

    ctx.save();
    const coverage = model.coverageClips?.get(layer.id);
    if (coverage) ctx.clip(new Path2D(coverage.paths.map(path => path.d).join(' ')), coverage.fillRule);
    applyLayerTransform(ctx, projection, layer);

    if ((render.isBackground && layer.visual?.kind !== 'fla-graphic') || !layer.visual) {
      const img = primaryPart ? this.imagesByAssetId.get(primaryPart.asset.id)?.image : undefined;
      if (img) {
        ctx.globalAlpha *= render.opacity;
        if (!(cacheBackground && render.isBackground && ctx.globalAlpha === 1 &&
            this.paintBackground(ctx, img, render.width, render.height))) {
          ctx.drawImage(img, 0, 0, render.width, render.height);
        }
      }
      ctx.restore();
      return;
    }


    if (layer.visual.explicitCompositionCrop && layer.visual.compositionCrop) {
      const crop = layer.visual.compositionCrop;
      ctx.beginPath();
      ctx.rect(crop.x, crop.y, crop.width, crop.height);
      ctx.clip();
    }

    const effectiveScale = Math.max(
      Math.abs(projection.scaleX ?? 1) * Math.abs(render.scaleX),
      Math.abs(projection.scaleY ?? 1) * Math.abs(render.scaleY),
    );
    const targetCacheScale = quantizeTargetCacheScale(
      projectionScale(ctx, effectiveScale) * previewRasterScale,
      previewRasterScale < 1,
    );

    const structuredVisual = layer.visual.flaGraphic;
    if (structuredVisual) {
      const fx = layer.visualEffects;
      const rendered = renderFlaGraphicSurface(
        structuredVisual,
        this.imageSourceMap,
        targetCacheScale,
        { cropToVisible: !(fx && fx.feather > 0) },
      );
      if (rendered) {
        if (!rendered.visibleRect) {
          ctx.restore();
          return;
        }
        const sourceClip =
          layer.visual.compositionCrop && !layer.visual.explicitCompositionCrop
            ? layer.visual.compositionCrop
            : null;
        if (sourceClip) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(sourceClip.x, sourceClip.y, sourceClip.width, sourceClip.height);
          ctx.clip();
        }
        try {
          if (fx) {
            if (!structuredVisual.resourceAssetIds.every((id) => this.hasAsset(id))) {
              ctx.restore();
              return;
            }
            const cacheKey = `s${targetCacheScale}:${buildLocalEffectsCacheKey(layer, null)}`;
            const cached = this.effectsPool.renderAndCacheLocal(cacheKey, rendered.rect, fx, (localCtx) => {
              localCtx.drawImage(
                rendered.canvas,
                rendered.rect.x,
                rendered.rect.y,
                rendered.rect.width,
                rendered.rect.height,
              );
            }, targetCacheScale);
            if (cached) {
              ctx.globalAlpha *= render.opacity;
              if (fx.blend && fx.blend !== 'normal') {
                ctx.globalCompositeOperation = DIRECT_BLEND_MODES[fx.blend];
              }
              ctx.drawImage(cached.canvas, cached.offsetX, cached.offsetY, cached.width, cached.height);
            }
          } else {
            ctx.globalAlpha *= render.opacity;
            ctx.drawImage(
              rendered.canvas,
              rendered.rect.x,
              rendered.rect.y,
              rendered.rect.width,
              rendered.rect.height,
            );
          }
        } finally {
          if (sourceClip) ctx.restore();
        }
        ctx.restore();
        return;
      }
      // Baked FLA Graphic frames without structureFrame/instanceColor return null
      // from renderFlaGraphicSurface and fall through to orderedParts (matching StageRenderer).
    }

    const sourceParts = hiddenPartIds
      ? layer.parts.filter((part) => !(part.characterPartId && hiddenPartIds.has(part.characterPartId)))
      : layer.parts;
    const visibleParts = sourceParts
      .filter((p) => p.render.visible && p.render.opacity > 0)
      .sort((a, b) => (a.render.zIndex - b.render.zIndex) || (a.drawOrder - b.drawOrder));
    if (visibleParts.length === 0) {
      ctx.restore();
      return;
    }

    const fx = layer.visualEffects;
    const stack = layer.visual.adjustedEffects ?? layer.effectStack;
    const needsLocalCache =
      Boolean(fx || stack?.length) ||
      (visibleParts.length > 1 && render.opacity < 1);
    const cacheLayerId = cacheLayerIdOverride ?? layer.id;

    if (needsLocalCache) {
      // A first decode does not replace an existing bitmap. Never cache a partial composite.
      if (visibleParts.some((part) => !this.hasPartAssets(part))) {
        ctx.restore();
        return;
      }
      const preserveFeatherBounds = Boolean(fx?.feather && fx.feather > 0);
      const tightBounds = pinWarp
        ? pinWarpMeshDrawBounds(pinWarp)
        : preserveFeatherBounds || stack?.length
          ? layer.visual.combinedLocalBounds
          : this.computeTightPartsBounds(visibleParts, targetCacheScale, layer.visual.headGroup) ?? layer.visual.combinedLocalBounds;
      const cacheKey = cacheLayerIdOverride
        ? `${cacheLayerIdOverride}:s${targetCacheScale}:${buildLocalEffectsCacheKey({ ...layer, parts: visibleParts }, pinWarp)}`
        : `s${targetCacheScale}:${buildLocalEffectsCacheKey({ ...layer, parts: visibleParts }, pinWarp)}`;
      const history = directHistoryPlan(layer);
      const cached = this.effectsPool.renderAndCacheLocal(cacheKey, history?.rect ?? tightBounds, fx, (localCtx) => {
        this.paintPartsLocal(localCtx, layer, visibleParts, pinWarp, cacheLayerId, false, targetCacheScale);
      }, targetCacheScale, stack, ctx, history && { bounds: tightBounds, rasterize: () => this.historyUnderlay(layer, history) });
      if (cached) {
        ctx.globalAlpha *= render.opacity;
        if (fx?.blend && fx.blend !== 'normal') {
          ctx.globalCompositeOperation = DIRECT_BLEND_MODES[fx.blend];
        }
        ctx.drawImage(cached.canvas, cached.offsetX, cached.offsetY, cached.width, cached.height);
      }
    } else {
      ctx.globalAlpha *= render.opacity;
      // A local precomposite can round differently from the original
      // parts. Never switch representations inside a retained surface.
      const allowStaticRun = render.opacity === 1 && !this.exactParts && !visibleParts.some(p => p.particleBatch);
      this.paintPartsLocal(ctx, layer, visibleParts, pinWarp, cacheLayerId, allowStaticRun, targetCacheScale);
    }
    ctx.restore();
  }

  private computeTightPartsBounds(
    parts: readonly StageRenderPart[],
    partScale: number,
    headGroup?: StageRenderLayer['visual'] extends infer V
      ? V extends { readonly headGroup?: infer H } ? H : never
      : never,
  ): VisualLocalRect | null {
    const headSet = headGroup && headGroup.partIds.length > 0 ? new Set(headGroup.partIds) : null;
    const headTransform = headSet && headGroup ? visualHeadGroupRenderTransform(headGroup) : null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const part of parts) {
      const b = this.computePartLocalBounds(
        part,
        partScale,
        headSet?.has(part.id) ? headTransform : null,
      );
      if (b === 'empty') continue;
      if (!b) return null;
      if (b.x < minX) minX = b.x;
      if (b.y < minY) minY = b.y;
      if (b.x + b.width > maxX) maxX = b.x + b.width;
      if (b.y + b.height > maxY) maxY = b.y + b.height;
    }
    const width = maxX - minX;
    const height = maxY - minY;
    if (!(width > 0 && height > 0 && width <= 4096 && height <= 4096)) return null;
    return { x: minX, y: minY, width, height };
  }

  private computePartLocalBounds(
    part: StageRenderPart,
    partScale = 1,
    outerTransform: ReturnType<typeof visualHeadGroupRenderTransform> | null = null,
  ): VisualLocalRect | 'empty' | null {
    let rect: VisualLocalRect;
    if (part.flaGraphic) {
      const rendered = renderFlaGraphicSurface(
        part.flaGraphic,
        this.imageSourceMap,
        graphicScale(part, partScale),
        { cropToVisible: true },
      );
      if (!rendered) return null;
      if (rendered.visibleRect === null) return 'empty';
      rect = {
        x: rendered.rect.x + part.flaGraphic.canvas.width / 2,
        y: rendered.rect.y + part.flaGraphic.canvas.height / 2,
        width: rendered.rect.width,
        height: rendered.rect.height,
      };
    } else if (part.bitmapSkin) {
      const skinBounds = pinWarpMeshDrawBounds(part.bitmapSkin);
      if (!outerTransform) return skinBounds;
      const skinCorners = [
        transformPointByKonva(skinBounds.x, skinBounds.y, outerTransform),
        transformPointByKonva(skinBounds.x + skinBounds.width, skinBounds.y, outerTransform),
        transformPointByKonva(skinBounds.x, skinBounds.y + skinBounds.height, outerTransform),
        transformPointByKonva(skinBounds.x + skinBounds.width, skinBounds.y + skinBounds.height, outerTransform),
      ];
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const pt of skinCorners) {
        if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
        if (pt.x < minX) minX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y > maxY) maxY = pt.y;
      }
      const w = maxX - minX, h = maxY - minY;
      return w > 0 && h > 0 && w <= 4096 && h <= 4096 ? { x: minX, y: minY, width: w, height: h } : null;
    } else {
      rect = { x: 0, y: 0, width: part.render.width, height: part.render.height };
    }
    const rawCorners = [
      transformPointByKonva(rect.x, rect.y, part.render),
      transformPointByKonva(rect.x + rect.width, rect.y, part.render),
      transformPointByKonva(rect.x, rect.y + rect.height, part.render),
      transformPointByKonva(rect.x + rect.width, rect.y + rect.height, part.render),
    ];
    const corners = outerTransform
      ? rawCorners.map((pt) => transformPointByKonva(pt.x, pt.y, outerTransform))
      : rawCorners;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const pt of corners) {
      if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }
    const width = maxX - minX;
    const height = maxY - minY;
    if (!(width > 0 && height > 0 && width <= 4096 && height <= 4096)) return null;
    return { x: minX, y: minY, width, height };
  }

  private paintPartsWithStaticRunCache(
    ctx: DirectCanvas2D,
    cacheLayerId: string,
    orderedParts: readonly StageRenderPart[],
    targetScale: number,
  ): void {
    const prevKeys = this.prevPartKeysByLayerId.get(cacheLayerId);
    const nextKeys = new Map<string, string>();
    const partKeys: string[] = [];
    for (const part of orderedParts) {
      const key = buildSinglePartRunKey(part);
      partKeys.push(key);
      nextKeys.set(part.id, key);
    }
    this.prevPartKeysByLayerId.set(cacheLayerId, nextKeys);

    if (!prevKeys || orderedParts.length < 3) {
      for (const part of orderedParts) {
        this.paintSinglePart(ctx, part, part.bitmapSkin ?? null, targetScale);
      }
      return;
    }

    let i = 0;
    while (i < orderedParts.length) {
      const part = orderedParts[i]!;
      const isStable = prevKeys.get(part.id) === partKeys[i] && this.hasPartAssets(part);
      if (!isStable) {
        this.paintSinglePart(ctx, part, part.bitmapSkin ?? null, targetScale);
        i++;
        continue;
      }
      let j = i + 1;
      while (
        j < orderedParts.length &&
        prevKeys.get(orderedParts[j]!.id) === partKeys[j] &&
        this.hasPartAssets(orderedParts[j]!)
      ) {
        j++;
      }
      const runLen = j - i;
      if (runLen >= 2) {
        const runParts = orderedParts.slice(i, j);
        const runBounds = this.computeTightPartsBounds(runParts, targetScale);
        if (runBounds) {
          const runKey = `static-run:${cacheLayerId}:s${targetScale}:${partKeys.slice(i, j).join('|')}`;
          const cached = this.effectsPool.renderAndCacheLocal(
            runKey,
            runBounds,
            undefined,
            (localCtx) => {
              for (const p of runParts) {
                this.paintSinglePart(localCtx, p, p.bitmapSkin ?? null, targetScale);
              }
            },
            targetScale,
          );
          if (cached) {
            ctx.drawImage(cached.canvas, cached.offsetX, cached.offsetY, cached.width, cached.height);
            i = j;
            continue;
          }
        }
      }
      for (let k = i; k < j; k++) {
        this.paintSinglePart(ctx, orderedParts[k]!, orderedParts[k]!.bitmapSkin ?? null, targetScale);
      }
      i = j;
    }
  }

  private historyUnderlay(layer: StageRenderLayer, plan: NonNullable<ReturnType<typeof directHistoryPlan>>) {
    const { rect, groups, id } = plan;
    const { canvas, ctx } = createDirectSurface(rect.width, rect.height);
    ctx.translate(-rect.x, -rect.y);
    for (const { sample, parts } of groups) {
      const visible = parts.filter(p => p.render.visible && p.render.opacity > 0)
        .sort((a, b) => (a.render.zIndex - b.render.zIndex) || (a.drawOrder - b.drawOrder));
      const source = { ...layer, visual: { ...sample.visual, adjustedEffects: sample.prefix },
        parts: visible, historyGroups: undefined, visualEffects: sample.legacy, effectStack: undefined };
      const key = 'history:' + buildLocalEffectsCacheKey(source, null);
      const bitmap = this.effectsPool.renderAndCacheLocal(key, sample.visual.combinedLocalBounds, sample.legacy,
        local => this.paintPartsLocal(local, source, visible, null, key, false), 1, sample.prefix);
      if (!bitmap) throw new Error('Unable to rasterize temporal sample');
      const { a, b, c, d, tx, ty } = sample.matrix;
      ctx.save();
      ctx.transform(a, b, c, d, tx, ty);
      ctx.globalAlpha = sample.opacity;
      ctx.drawImage(bitmap.canvas, bitmap.offsetX, bitmap.offsetY);
      ctx.restore();
    }
    return new Map([[id, { canvas, rect }]]);
  }

  private paintPartsLocal(
    ctx: DirectCanvas2D,
    layer: StageRenderLayer,
    orderedParts: readonly StageRenderPart[],
    pinWarp: EvaluatedPinWarpMesh | null,
    cacheLayerId: string,
    allowStaticRunCache: boolean,
    targetScale = 1,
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
        const bodyParts = orderedParts.filter((part) => !headSet.has(part.id));
        const headParts = orderedParts.filter((part) => headSet.has(part.id));
        if (allowStaticRunCache) {
          this.paintPartsWithStaticRunCache(ctx, `${cacheLayerId}:body`, bodyParts, targetScale);
        } else {
          for (const part of bodyParts) this.paintSinglePart(ctx, part, part.bitmapSkin ?? null, targetScale);
        }
        ctx.save();
        applyKonvaTransform(ctx, visualHeadGroupRenderTransform(headGroup));
        if (allowStaticRunCache) {
          this.paintPartsWithStaticRunCache(ctx, `${cacheLayerId}:head`, headParts, targetScale);
        } else {
          for (const part of headParts) this.paintSinglePart(ctx, part, part.bitmapSkin ?? null, targetScale);
        }
        ctx.restore();
        return;
      }

      if (allowStaticRunCache && !pinWarp) {
        this.paintPartsWithStaticRunCache(ctx, cacheLayerId, orderedParts, targetScale);
        return;
      }

      for (const part of orderedParts) {
        this.paintSinglePart(ctx, part, pinWarp ?? part.bitmapSkin ?? null, targetScale);
      }
    } finally {
      if (sourceClip) ctx.restore();
    }
  }

  private paintSinglePart(
    ctx: DirectCanvas2D,
    part: StageRenderPart,
    mesh: EvaluatedPinWarpMesh | null,
    partScale = 1,
  ): void {
    if (part.compositionClips?.length) {
      ctx.save();
      try {
        for (const { clip, matrix } of part.compositionClips) {
          const { a, b, c, d, tx: e, ty: f } = matrix;
          const projected = new Path2D();
          projected.addPath(new Path2D(clip.paths.map(path => path.d).join(' ')), { a, b, c, d, e, f });
          ctx.clip(projected, clip.fillRule);
        }
        this.paintSinglePart(ctx, { ...part, compositionClips: undefined }, mesh, partScale);
      } finally { ctx.restore(); }
      return;
    }
    if (part.particleBatch) {
      ctx.save();
      ctx.globalAlpha *= part.render.opacity;
      applyKonvaTransform(ctx, part.render);
      drawParticleSprites(ctx, this.imageSourceMap.get(part.asset.id), part.particleBatch,
        part.render.width, part.render.height, this.imageSourceMap);
      ctx.restore();
      return;
    }
    if (part.flaGraphic) {
      const partCanvas = renderFlaGraphicSurface(
        part.flaGraphic,
        this.imageSourceMap,
        graphicScale(part, partScale),
        { cropToVisible: true },
      );
      if (!partCanvas || !partCanvas.visibleRect) return;
      ctx.save();
      ctx.globalAlpha *= part.render.opacity;
      applyKonvaTransform(ctx, part.render);
      ctx.drawImage(
        partCanvas.canvas,
        partCanvas.rect.x + part.flaGraphic.canvas.width / 2,
        partCanvas.rect.y + part.flaGraphic.canvas.height / 2,
        partCanvas.rect.width,
        partCanvas.rect.height,
      );
      ctx.restore();
      return;
    }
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

  clearBackground(): void {
    this.background = undefined;
  }

  clearCaches(retainEffects = false): void {
    this.invalidate();
    this.clearBackground();
    if (!retainEffects) {
      this.effectsPool.clear();
      this.prevPartKeysByLayerId.clear();
    }
    this.subtitles.clear();
  }

  dispose(): void {
    this.destination?.removeEventListener?.('contextrestored', this.invalidate);
    this.destination = undefined;
    this.mediaGeneration++;
    this.clearCaches();
    this.webglPinWarp.dispose();
    for (const id of this.imagesByAssetId.keys()) this.releaseAsset(id);
  }
}
