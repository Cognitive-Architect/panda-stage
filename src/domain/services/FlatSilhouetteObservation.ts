import { evaluatePreparedShotAtTime } from '../evaluate-shot-at-time';
import { prepareShotCached } from '../prepared-shot';
import { evaluatedLayerWorldMatrix } from '../layer-parent-space';
import { transformRectToWorldBounds } from '../layout/excalidrawBoundsMath';
import { resolveExportFrameAuthoringTime } from '../timeline/frame-grid';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { prepareShotCamera } from '../shot-camera';
import { shotWithRetainedInterpolation } from '../retained-shot-interpolation';
import { resolveLayerVisualParts, visualPartBounds } from '../selectors/visualParts';
import type { LayerVisualPart } from '../selectors/visualParts';
import type { Project, Shot } from '../models';
import { resolveShotCoverageMasks } from '../coverage-mask';
import type { ObservationSilhouetteProbe } from '../../shared/desktop-frame-observation';

const allowedTimelineEvents = new Set(['move', 'scale', 'shake', 'flip', 'opacity']);
export type SilhouetteCaptureGrid = { x: number; y: number; stageSize?: { width: number; height: number } };
const lane = (role: 'tip' | 'torso' | 'front' | 'clipped-tip' | 'full-tip', layers: Iterable<string>,
  parts?: ReadonlySet<string>, offset?: SilhouetteCaptureGrid) => ({ role, layers: new Set(layers), parts, offset });

// Match the formal authoring clock and dialogue state for every isolated view.
function nativeFrame(project: Project, shot: Shot, time: number) {
  return projectShotDialogueVisual(project, shot, evaluatePreparedShotAtTime(prepareShotCached(project, shot), time, {
    graphicFrameTimeMs: resolveExportFrameAuthoringTime(time, shot.durationMs),
  }));
}

/** Bounds prove containment only, never alpha or occlusion. A bounded integer
 * pan lets the existing native Stage draw the complete isolated tip at the
 * original resolution. For a whole PNG-backed layer, carry its evaluated
 * world transform into the fit check. Never infer visibility from bounds. */
function completeTipOffset(project: Project, shot: Shot, layerId: string, partId: string | undefined,
  times: readonly number[], frames?: ReadonlyMap<number, ReturnType<typeof nativeFrame>>): SilhouetteCaptureGrid | undefined {
  if (!times.length || shot.retainedBeyondDuration?.cameraKeys?.length || shot.camera && shot.camera.mode !== 'static') return;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  try {
    for (const time of times) {
      const evaluation = frames?.get(time) ?? nativeFrame(project, shot, time);
      const evaluated = evaluation.layers.find(row => row.id === layerId);
      if (!evaluated?.visible || evaluated.opacity <= 0 || evaluated.parentSpaceUnavailable ||
          evaluated.effectiveDepth || evaluated.effectiveCameraSpace === 'screen') return;
      const visual = resolveLayerVisualParts(project, shot, evaluated, time);
      const owner = visual.ownerTransform;
      if (partId && (evaluated.parentSpace || owner.scaleX !== 1 || owner.scaleY !== 1 || owner.flipX || owner.rotationDeg % 360 !== 0)) return;
      if (visual.explicitCompositionCrop || visual.compositionCrop || visual.history?.length) return;
      const parts = visual.parts.filter(part => part.visible !== false && (part.opacity ?? 1) > 0 &&
        (!partId || part.source.kind === 'adaptive-part' && part.source.characterPartId === partId));
      if (!parts.length || (partId && parts.length !== 1) || parts.some(part => part.compositionClips?.length || part.bitmapSkinStatus?.fallback ||
          (part.bitmapSkin?.flippedTriangleCount ?? 0) > 0 || part.flaGraphic || part.nestedGroup || part.particleBatch)) return;
      const bounds = transformRectToWorldBounds(visualPartBounds(parts, visual.headGroup),
        evaluatedLayerWorldMatrix({ ...evaluated, ...owner }));
      if (!bounds || bounds.width <= 0 || bounds.height <= 0) return;
      // Include a conservative raster margin, not a painted-area estimate.
      left = Math.min(left, Math.floor(bounds.minX) - 2);
      top = Math.min(top, Math.floor(bounds.minY) - 2);
      right = Math.max(right, Math.ceil(bounds.maxX) + 2);
      bottom = Math.max(bottom, Math.ceil(bounds.maxY) + 2);
    }
  } catch { return; }
  // Prefer more space below/right to translating a scaled character. The
  // renderer can round some edge alphas differently after even an integer
  // pan. Keep the exact native origin, pixel pitch and existing area budget.
  if (!partId && left >= 0 && top >= 0 && (right > project.width || bottom > project.height)) {
    const width = 2 * Math.ceil(right / 2), height = 2 * Math.ceil(bottom / 2);
    if (width <= 8192 && height <= 8192 && width * height <= project.width * project.height) {
      return { x: 0, y: 0, stageSize: { width, height } };
    }
  }
  if (right - left > project.width || bottom - top > project.height) return;
  const x = left < 0 ? -left : right > project.width ? project.width - right : 0;
  const y = top < 0 ? -top : bottom > project.height ? project.height - bottom : 0;
  // Avoid unbounded or unsupported camera positions. Existing camera schema is
  // authoritative at Main's formal preparation boundary.
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || Math.abs(x) > 10_000 || Math.abs(y) > 10_000) return;
  return { x, y };
}
// A controller is not an occluder. For a whole character we can use the
// composited layer's native alpha, as long as isolation preserves the
// evaluated transform, expression and PNG drawing instructions at each time.
function verifiedLayerIsolation(project: Project, shot: Shot, times: readonly number[], lanes: ReturnType<typeof lane>[],
  pngIds: ReadonlySet<string>, tipId: string) {
  const draw = (model: Project, target: Shot, time: number, scene = nativeFrame(model, target, time)) => {
    const visible = new Map<string, string>();
    for (const row of scene.layers) {
      if (row.control || !row.visible || row.opacity <= 0) continue;
      if (row.parentSpaceUnavailable || row.parentAttachmentFallback || row.effectiveDepth || row.effectiveCameraSpace === 'screen') return;
      const visual = resolveLayerVisualParts(model, target, row, time);
      if (visual.history?.length || visual.explicitCompositionCrop || visual.compositionCrop || !visual.parts.length ||
          visual.parts.some(part => !part.assetId || !pngIds.has(part.assetId) || part.flaGraphic || part.bitmapSkin ||
            part.vectorSkin || part.nestedGroup || part.particleBatch || part.compositionClips?.length)) return;
      visible.set(row.id, JSON.stringify([row.parentSpace, row.opacity, visual.ownerTransform, visual.headGroup, visual.parts]));
    }
    return visible;
  };
  const views = lanes.map(({ layers }) => {
    const model = flatSilhouetteProjection(project, shot.id, layers);
    return { model, layers, target: model.shots.find(row => row.id === shot.id)! };
  });
  const verified = new Map<number, ReturnType<typeof nativeFrame>>();
  for (const time of times) {
    try {
      const frame = nativeFrame(project, shot, time);
      const original = draw(project, shot, time, frame);
      if (!original?.has(tipId)) continue;
      if (views.every(({ model, layers, target }) => {
        const isolated = draw(model, target, time);
        // A layer fading to zero must disappear from BOTH views for that
        // frame. Never carry a failed comparison across the whole window.
        return isolated && [...isolated.keys()].every(id => layers.has(id)) &&
          [...layers].every(id => isolated.get(id) === original.get(id));
      })) verified.set(time, frame);
    } catch { /* Only this frame lacks a proven isolated drawing. */ }
  }
  return verified;
}

/** Report a local limitation of the requested probe without restricting editing. */
export function silhouetteUnavailableReason(shot: Shot, probe: ObservationSilhouetteProbe) {
  if (probe.tipPartId) return '无法单独核对这些部件，请选同一角色中可见的指尖和躯干，缩短观察范围后重试。';
  if (!hasFixedSilhouetteCamera(shot) || shot.sharedSceneLink)
    return '此镜头有运镜、自动取景或共享布景，无法核对独立图层。可在成片预览中逐帧查看遮挡。';
  if (shot.layers.some(row => row.effectStack?.length || row.visualEffects || row.particleEmitter || row.adjustment || row.pinWarp))
    return '当前效果会影响轮廓，无法分离遮挡量。可在成片预览中逐帧对照。';
  if (resolveShotCoverageMasks(shot).issues.length) return '遮罩关系有冲突，请先核对遮罩目标。';
  return '无法核实图层顺序或可见轮廓，请选择可见的 PNG 图层或合成角色，缩短观察范围后重试。';
}

/** Native pixel contours ignore author clips; the visibility pass preserves the
 * exact formal footprint masks of the relevant PNGs and source-over foreground. */
export function planFlatSilhouette(project: Project, shot: Shot, probe: ObservationSilhouetteProbe, times: readonly number[] = []) {
  const { tipLayerId, torsoLayerId } = probe;
  if (probe.tipPartId && probe.torsoPartIds) return planPartSilhouette(project, shot, probe.tipLayerId, probe.tipPartId, probe.torsoPartIds, times, !!probe.includeVisibilityBreakdown);
  const tip = shot.layers.find(layer => layer.id === tipLayerId);
  const torso = shot.layers.find(layer => layer.id === torsoLayerId);
  const background = shot.layers.find(layer => layer.id === shot.backgroundLayerId);
  const masks = resolveShotCoverageMasks(shot);
  const controls = new Set(shot.layers.filter(layer => layer.source.kind === 'control').map(layer => layer.id));
  const mixed = shot.layers.some(layer => layer.source.kind !== 'asset');
  if (mixed && (!probe.includeVisibilityBreakdown || !times.length)) return;
  const actors = new Set(project.characters.filter(actor => actor.mode === 'composite' || actor.mode === 'single-image').map(actor => actor.id));
  const sources = new Map(project.assets.flatMap(asset => asset.kind === 'image' && asset.mimeType === 'image/png'
    ? [[asset.id, asset] as const] : []));
  const drawable = shot.layers.filter(layer => layer.visible && !controls.has(layer.id) && !masks.maskLayerIds.has(layer.id));
  const eligible = (layer: Shot['layers'][number] | undefined) =>
    !!layer && layer.id !== shot.backgroundLayerId && drawable.includes(layer);
  if (!tip || !eligible(tip) || tip === torso || (torsoLayerId ? !eligible(torso) : !probe.includeVisibilityBreakdown || probe.includeProtrusion) ||
      masks.issues.length ||
      (background && (background.zIndex > tip.zIndex || masks.maskLayerIds.has(background.id))) ||
      !hasFixedSilhouetteCamera(shot) || shot.sharedSceneLink || shot.timelineEvents.some(event => !allowedTimelineEvents.has(event.type) &&
        !(mixed && event.type === 'expression' && shot.layers.some(layer => layer.id === event.layerId && layer.source.kind === 'character'))) ||
      new Set(drawable.map(layer => layer.zIndex)).size !== drawable.length ||
      shot.layers.some(layer => {
        const png = layer.source.kind === 'asset' && sources.get(layer.source.assetId);
        const actor = layer.source.kind === 'character' && actors.has(layer.source.characterId);
        const held = layer.parentLayerId && controls.has(layer.parentLayerId);
        return (!png && !actor && !controls.has(layer.id)) || (masks.maskLayerIds.has(layer.id) && (!png || !png.width || !png.height)) ||
          layer.visualPlaceholder || layer.localProp || (!held && (layer.parentLayerId || layer.parentSpaceOffset)) || layer.parentAttachment ||
          layer.parentKeys?.length || layer.depth || layer.depthKeys?.length || layer.cameraSpace === 'screen' ||
          layer.visualEffects || layer.effectStack?.length || layer.adjustment || layer.pinWarp || layer.particleEmitter ||
          layer.proceduralMotion?.length || layer.shotMotion?.tracks.some(track => track.property === 'appearance.visible');
      })) return;
  const front = new Set(drawable.filter(layer => layer.id !== shot.backgroundLayerId && layer.zIndex > tip.zIndex).map(layer => layer.id));
  for (const id of front) {
    const maskId = masks.maskLayerIdByTarget.get(id);
    if (maskId) front.add(maskId);
  }
  const tipMaskId = masks.maskLayerIdByTarget.get(tip.id);
  const lanes = [lane('tip', [tip.id])];
  if (torso) lanes.push(lane('torso', [torso.id]));
  if (front.size) lanes.push(lane('front', front));
  if (tipMaskId) lanes.push(lane('clipped-tip', [tip.id, tipMaskId]));
  const frames = mixed ? verifiedLayerIsolation(project, shot, times, lanes, new Set(sources.keys()), tip.id) : undefined;
  if (frames && !frames.size) return;
  const fullContourOffset = probe.includeVisibilityBreakdown
    ? completeTipOffset(project, shot, tip.id, undefined, frames ? [...frames.keys()] : times, frames) : undefined;
  if (fullContourOffset && (fullContourOffset.x || fullContourOffset.y || fullContourOffset.stageSize))
    lanes.push(lane('full-tip', [tip.id], undefined, fullContourOffset));
  return { hasFront: front.size > 0, hasTipMask: !!tipMaskId, fullContourOffset, lanes,
    wholeCharacter: tip.source.kind === 'character', verifiedLayerTimes: frames && new Set(frames.keys()), verifiedPartTimes: undefined };
}

export function flatSilhouetteProjection(project: Project, shotId: string, included: ReadonlySet<string>, parts?: ReadonlySet<string>, offset?: SilhouetteCaptureGrid): Project {
  return { ...project, shots: project.shots.map(shot => shot.id !== shotId ? shot : {
    ...shot, ...(offset && !offset.stageSize && { camera: { mode: 'manual' as const, keys: [{
      timeMs: 0, centerX: project.width / 2 - offset.x, centerY: project.height / 2 - offset.y,
      zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' as const,
    }] } }), backgroundLayerId: null, dialogues: shot.dialogues.map(line => ({ ...line, subtitleHidden: true })),
    layers: shot.layers.map(layer => included.has(layer.id) || layer.source.kind === 'control' ? (() => {
      if (!parts || layer.source.kind !== 'character') return layer;
      const characterId = layer.source.characterId;
      const character = project.characters.find(row => row.id === characterId);
      if (character?.mode !== 'adaptive-parts') return layer;
      return { ...layer, characterPartOverrides: { ...layer.characterPartOverrides,
        ...Object.fromEntries(character.parts.filter(part => !parts.has(part.partId)).map(part =>
          [part.partId, { ...layer.characterPartOverrides?.[part.partId], visible: false }])) } };
    })()
      : { ...layer, visible: false, maskTargets: undefined }),
  }) };
}

// Narrow native Part isolation: retain the Character definition, source pivot,
// animation and Bone graph; prove evaluated selected visuals identical to the
// original at each requested time before accepting pixels from a private lane.
// No front/occlusion inference is made within this single Character.
function hasFixedSilhouetteCamera(shot: Shot): boolean {
  // A shortened shot can retain its first future interpolation endpoint.
  // Inspect precisely the same effective keys as the formal camera evaluator.
  const camera = shotWithRetainedInterpolation(shot).camera;
  if (!camera || camera.mode === 'static') return true;
  // Speaker/automatic framing depends on the visible scene. A held authored
  // manual camera does not; the formal renderer can retain exactly that grid.
  if (camera.mode !== 'manual') return false;
  const first = camera.keys[0];
  return !first || camera.keys.every(key => key.centerX === first.centerX && key.centerY === first.centerY &&
    key.zoom === first.zoom && key.rotationDeg === first.rotationDeg);
}
function planPartSilhouette(project: Project, shot: Shot, layerId: string, tipId: string, torsoIds: readonly string[], times: readonly number[], includeFull: boolean) {
  const layer = shot.layers.find(row => row.id === layerId);
  if (layer?.source.kind !== 'character' || layerId === shot.backgroundLayerId ||
      !hasFixedSilhouetteCamera(shot) || shot.sharedSceneLink || shot.layers.some(row => row.maskTargets?.length || row.adjustment) ||
      layer.visualEffects || layer.effectStack?.length || layer.depth || layer.depthKeys?.length ||
      layer.parentLayerId || layer.parentAttachment || layer.parentKeys?.length || layer.parentSpaceOffset ||
      layer.cameraSpace === 'screen' || layer.pinWarp || layer.particleEmitter) return;
  const characterId = layer.source.characterId;
  const character = project.characters.find(row => row.id === characterId);
  if (character?.mode !== 'adaptive-parts' || ![tipId, ...torsoIds].every(id => character.parts.some(part => part.partId === id))) return;
  const lanes = [lane('tip', [layerId], new Set([tipId])), lane('torso', [layerId], new Set(torsoIds))];
  const projected = lanes.map(row => flatSilhouetteProjection(project, shot.id, row.layers, row.parts));
  const draw = (model: Project, time: number, isolated = false) => {
    const target = model.shots.find(row => row.id === shot.id)!;
    const evaluation = nativeFrame(model, target, time);
    if (isolated && evaluation.layers.some(row => row.id !== layerId && !row.control && row.visible && row.opacity > 0)) return;
    const owner = evaluation.layers.find(row => row.id === layerId);
    if (!owner?.visible || owner.opacity <= 0 || owner.parentSpaceUnavailable) return;
    const visual = resolveLayerVisualParts(model, target, owner, time);
    return { owner: visual.ownerTransform, alpha: owner.opacity, headGroup: visual.headGroup,
      camera: prepareShotCamera(model, target, 'static')(time),
      parts: visual.parts.filter(part => part.visible !== false && (part.opacity ?? 1) > 0) };
  };
  const idOf = (part: LayerVisualPart) => part.source.kind === 'adaptive-part' ? part.source.characterPartId : undefined;
  const png = new Set(project.assets.filter(asset => asset.kind === 'image' && asset.mimeType === 'image/png').map(asset => asset.id));
  const verifiedPartTimes = new Set(times.filter(time => {
    try {
      const original = draw(project, time);
      if (!original) return false;
      return lanes.every((row, index) => {
        const wanted = row.parts!;
        const expected = original.parts.filter(part => wanted.has(idOf(part) ?? ''));
        if (expected.length !== wanted.size || new Set(expected.map(idOf)).size !== wanted.size ||
            expected.some(part => !part.assetId || !png.has(part.assetId) || part.flaGraphic || part.vectorSkin?.fallback ||
              part.bitmapSkinStatus?.fallback || (part.bitmapSkin?.flippedTriangleCount ?? 0) > 0 || part.nestedGroup || part.particleBatch ||
              (part.compositionClips?.length ?? 0) > 0)) return false;
        const isolated = draw(projected[index]!, time, true);
        return !!isolated && JSON.stringify(isolated) === JSON.stringify({ ...original, parts: expected });
      });
    } catch { return false; }
  }));
  if (!verifiedPartTimes.size) return;
  // The native owner is composited into one raster before the owner transform.
  // Isolated Part contours prove location, not source-over transmittance of
  // separately transformed rasters. Keep visibility unknown until that common
  // pre-transform composition grid has been verified by the native renderer.
  const fullContourOffset = includeFull && verifiedPartTimes.size === times.length
    ? completeTipOffset(project, shot, layerId, tipId, times) : undefined;
  if (fullContourOffset && (fullContourOffset.x || fullContourOffset.y))
    lanes.push(lane('full-tip', [layerId], new Set([tipId]), fullContourOffset));
  return { hasFront: false, hasTipMask: false, lanes, verifiedPartTimes, verifiedLayerTimes: undefined, fullContourOffset, wholeCharacter: false };
}
