import type { Project, Shot } from '../models';
import { resolveShotCoverageMasks } from '../coverage-mask';
import type { ObservationSilhouetteProbe } from '../../shared/desktop-frame-observation';

const allowedTimelineEvents = new Set(['move', 'scale', 'shake', 'flip', 'opacity']);
const lane = (role: 'tip' | 'torso' | 'front' | 'clipped-tip', layers: Iterable<string>) =>
  ({ role, layers: new Set(layers) });
/** Native pixel contours ignore author clips; the visibility pass preserves the
 * exact formal footprint masks of the relevant PNGs and source-over foreground. */
export function planFlatSilhouette(project: Project, shot: Shot, { tipLayerId, torsoLayerId }: ObservationSilhouetteProbe) {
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
    hasFront: front.size > 0, hasTipMask: tipMaskId !== undefined,
    lanes: [lane('tip', [tip.id]), lane('torso', [torso.id]),
      ...(front.size ? [lane('front', front)] : []),
      ...(tipMaskId ? [lane('clipped-tip', [tip.id, tipMaskId])] : [])],
  };
}

export function flatSilhouetteProjection(project: Project, shotId: string, included: ReadonlySet<string>): Project {
  return { ...project, shots: project.shots.map(shot => shot.id !== shotId ? shot : {
    ...shot, backgroundLayerId: null, dialogues: shot.dialogues.map(line => ({ ...line, subtitleHidden: true })),
    layers: shot.layers.map(layer => included.has(layer.id) ? layer
      : { ...layer, visible: false, maskTargets: undefined }),
  }) };
}
