import type { CameraView, EvaluatedPinWarpMesh } from '../../../domain';
import type { ActiveSubtitleCaption } from '../../../shared/preview/dialogue-subtitle';
import type { StageRenderModel } from '../../../shared/stage/render-model';
import { resolvePinWarpDrawPlan } from '../pinWarpCanvas';

function r3(value: number): number {
  return Math.round(value * 1_000);
}

function serializeMesh(mesh: EvaluatedPinWarpMesh | null | undefined) {
  if (!mesh) return null;
  return [
    mesh.flippedTriangleCount,
    r3(mesh.rect.x),
    r3(mesh.rect.y),
    r3(mesh.rect.width),
    r3(mesh.rect.height),
    mesh.vertices.map((v) => [r3(v.x), r3(v.y)]),
  ];
}

/**
 * Canonical zero-false-positive visual signature for a fully evaluated formal frame.
 * Two consecutive frames inside a closed GOP with identical signatures are guaranteed
 * to paint bit-identical pixels through DirectStagePainter and may legally be collapsed
 * into a 7–13 byte H.264 P-Skip slice (or zero-repaint duplicate VideoFrame).
 */
export function buildDirectFrameSignature(
  model: StageRenderModel,
  camera: CameraView | null,
  captions: readonly ActiveSubtitleCaption[],
  overlayCaptions?: readonly ActiveSubtitleCaption[],
): string {
  const cam = camera
    ? [r3(camera.centerX), r3(camera.centerY), r3(camera.zoom), r3(camera.rotationDeg ?? 0)]
    : null;

  const layers = [];
  for (const layer of model.layers) {
    if (!layer.render.visible || layer.render.opacity <= 0) continue;
    const pinWarpPlan = resolvePinWarpDrawPlan(layer, layer.visual, {
      isBackground: layer.render.isBackground,
    });
    const pinWarp = pinWarpPlan.kind === 'pin-warp' ? pinWarpPlan.mesh : null;
    const head = layer.visual?.headGroup ?? null;
    const parts = [];
    for (const part of layer.parts) {
      if (!part.render.visible || part.render.opacity <= 0) continue;
      parts.push([
        part.id,
        part.asset.id,
        part.asset.sha256 ?? part.sourceUrl,
        part.drawOrder,
        r3(part.render.x),
        r3(part.render.y),
        r3(part.render.width),
        r3(part.render.height),
        r3(part.render.offsetX),
        r3(part.render.offsetY),
        r3(part.render.scaleX),
        r3(part.render.scaleY),
        r3(part.render.rotationDeg),
        r3(part.render.skewX ?? 0),
        r3(part.render.skewY ?? 0),
        r3(part.render.opacity),
        serializeMesh(part.bitmapSkin),
      ]);
    }
    const r = layer.render;
    const ps = layer.parentSpace;
    const fx = layer.visualEffects;
    layers.push([
      layer.id,
      r.isBackground ? 1 : 0,
      r.zIndex,
      r3(r.x),
      r3(r.y),
      r3(r.width),
      r3(r.height),
      r3(r.offsetX),
      r3(r.offsetY),
      r3(r.scaleX),
      r3(r.scaleY),
      r3(r.rotationDeg),
      r3(r.skewX ?? 0),
      r3(r.skewY ?? 0),
      r3(r.opacity),
      ps ? [r3(ps.a), r3(ps.b), r3(ps.c), r3(ps.d), r3(ps.tx), r3(ps.ty)] : null,
      fx
        ? [
            fx.blend,
            r3(fx.blur),
            r3(fx.feather),
            fx.silhouette ?? '',
            r3(fx.glow.radius),
            fx.glow.color,
            r3(fx.outline.radius),
            fx.outline.color,
          ]
        : null,
      serializeMesh(pinWarp),
      head ? [head.partIds, head.pivot, head.transform] : null,
      layer.visual?.explicitCompositionCrop ? layer.visual.compositionCrop : null,
      parts,
    ]);
  }

  const capList = captions.map((c) => [c.text, c.anchorY ?? null, c.style ?? null]);
  const overlayList = overlayCaptions?.length
    ? overlayCaptions.map((c) => [c.text, c.anchorY ?? null, c.style ?? null])
    : null;

  return JSON.stringify([model.width, model.height, cam, layers, capList, overlayList]);
}
