import { evaluatePreparedShotAtTime } from '../evaluate-shot-at-time';
import { prepareShotCached } from '../prepared-shot';
import { resolveExportFrameAuthoringTime } from '../timeline/frame-grid';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { prepareShotCamera } from '../shot-camera';
import { shotWithRetainedInterpolation } from '../retained-shot-interpolation';
import { resolveLayerVisualParts } from '../selectors/visualParts';
import type { LayerVisualPart } from '../selectors/visualParts';
import type { Project, Shot } from '../models';
import { resolveShotCoverageMasks } from '../coverage-mask';
import type { ObservationSilhouetteProbe } from '../../shared/desktop-frame-observation';

const allowedTimelineEvents = new Set(['move', 'scale', 'shake', 'flip', 'opacity']);
const lane = (role: 'tip' | 'torso' | 'front' | 'clipped-tip', layers: Iterable<string>, parts?: ReadonlySet<string>) =>
  ({ role, layers: new Set(layers), parts });
/** Native pixel contours ignore author clips; the visibility pass preserves the
 * exact formal footprint masks of the relevant PNGs and source-over foreground. */
export function planFlatSilhouette(project: Project, shot: Shot, probe: ObservationSilhouetteProbe, times: readonly number[] = []) {
  const { tipLayerId, torsoLayerId } = probe;
  if (probe.tipPartId && probe.torsoPartIds) return planPartSilhouette(project, shot, probe.tipLayerId, probe.tipPartId, probe.torsoPartIds, times);
  const tip = shot.layers.find(layer => layer.id === tipLayerId);
  const torso = shot.layers.find(layer => layer.id === torsoLayerId);
  const background = shot.layers.find(layer => layer.id === shot.backgroundLayerId);
  const masks = resolveShotCoverageMasks(shot);
  const sources = new Map(project.assets.flatMap(asset => asset.kind === 'image' && asset.mimeType === 'image/png'
    ? [[asset.id, asset] as const] : []));
  if (!tip?.visible || !torso?.visible || tip === torso || tip.id === shot.backgroundLayerId || torso.id === shot.backgroundLayerId ||
      masks.issues.length || masks.maskLayerIds.has(tip.id) || masks.maskLayerIds.has(torso.id) ||
      (background && (background.zIndex > tip.zIndex || masks.maskLayerIds.has(background.id))) ||
      shot.camera || shot.sharedSceneLink || shot.timelineEvents.some(event => !allowedTimelineEvents.has(event.type)) ||
      new Set(shot.layers.map(layer => layer.zIndex)).size !== shot.layers.length ||
      shot.layers.some(layer => {
        const png = layer.source.kind === 'asset' && sources.get(layer.source.assetId);
        return !png || (masks.maskLayerIds.has(layer.id) && (!png.width || !png.height)) ||
          layer.visualPlaceholder || layer.localProp || layer.parentLayerId || layer.parentAttachment || layer.parentSpaceOffset ||
          layer.parentKeys?.length || layer.depth || layer.depthKeys?.length || layer.cameraSpace === 'screen' ||
          layer.visualEffects || layer.effectStack?.length || layer.adjustment || layer.pinWarp || layer.particleEmitter ||
          layer.proceduralMotion?.length || layer.shotMotion?.tracks.some(track => track.property === 'appearance.visible');
      })) return;
  const front = new Set(shot.layers.filter(layer => layer.visible && layer.id !== shot.backgroundLayerId &&
    !masks.maskLayerIds.has(layer.id) && layer.zIndex > tip.zIndex).map(layer => layer.id));
  for (const id of front) {
    const maskId = masks.maskLayerIdByTarget.get(id);
    if (maskId) front.add(maskId);
  }
  const tipMaskId = masks.maskLayerIdByTarget.get(tip.id);
  return {
    // A truly empty foreground has exactly zero attenuation; do not queue an
    // empty Stage projection (the formal renderer needs a loaded layer).
    hasFront: front.size > 0, hasTipMask: tipMaskId !== undefined, verifiedPartTimes: undefined as ReadonlySet<number> | undefined,
    lanes: [lane('tip', [tip.id]), lane('torso', [torso.id]),
      ...(front.size ? [lane('front', front)] : []),
      ...(tipMaskId ? [lane('clipped-tip', [tip.id, tipMaskId])] : [])],
  };
}

export function flatSilhouetteProjection(project: Project, shotId: string, included: ReadonlySet<string>, parts?: ReadonlySet<string>): Project {
  return { ...project, shots: project.shots.map(shot => shot.id !== shotId ? shot : {
    ...shot, backgroundLayerId: null, dialogues: shot.dialogues.map(line => ({ ...line, subtitleHidden: true })),
    layers: shot.layers.map(layer => included.has(layer.id) ? (() => {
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
function hasFixedPartCamera(shot: Shot): boolean {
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
function planPartSilhouette(project: Project, shot: Shot, layerId: string, tipId: string, torsoIds: readonly string[], times: readonly number[]) {
  const layer = shot.layers.find(row => row.id === layerId);
  if (layer?.source.kind !== 'character' || layerId === shot.backgroundLayerId ||
      !hasFixedPartCamera(shot) || shot.sharedSceneLink || shot.layers.some(row => row.maskTargets?.length || row.adjustment) ||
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
    // Match hidden-export authoring-clock and dialogue projection rather than
    // proving the plain pose and then drawing different visual source Parts.
    const evaluation = projectShotDialogueVisual(model, target, evaluatePreparedShotAtTime(prepareShotCached(model, target), time, {
      graphicFrameTimeMs: resolveExportFrameAuthoringTime(time, target.durationMs),
    }));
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
  return { hasFront: false, hasTipMask: false, lanes, verifiedPartTimes };
}
