import type { Project, Shot } from '../models';
import type { ObservationSilhouetteProbe } from '../../shared/desktop-frame-observation';

const allowedTimelineEvents = new Set(['move', 'scale', 'shake', 'flip', 'opacity']);
/** Three passes on the same author-pixel grid: two independent contours and
 * the normal source-over image composed in front of the tip. Scene features
 * that cannot survive this precise visibility projection are not measured. */
export function planFlatSilhouette(project: Project, shot: Shot, { tipLayerId, torsoLayerId }: ObservationSilhouetteProbe) {
  const tip = shot.layers.find(layer => layer.id === tipLayerId);
  const torso = shot.layers.find(layer => layer.id === torsoLayerId);
  const background = shot.layers.find(layer => layer.id === shot.backgroundLayerId);
  const sources = new Set(project.assets.filter(asset => asset.kind === 'image' && asset.mimeType === 'image/png').map(asset => asset.id));
  if (!tip || !torso || tip === torso || tip.id === shot.backgroundLayerId || torso.id === shot.backgroundLayerId ||
      (background && background.zIndex > tip.zIndex) || shot.camera || shot.sharedSceneLink || shot.timelineEvents.some(event => !allowedTimelineEvents.has(event.type)) ||
      new Set(shot.layers.map(layer => layer.zIndex)).size !== shot.layers.length ||
      shot.layers.some(layer => layer.source.kind !== 'asset' || !sources.has(layer.source.assetId) ||
        layer.visualPlaceholder || layer.localProp || layer.parentLayerId || layer.parentAttachment || layer.parentSpaceOffset ||
        layer.parentKeys?.length || layer.depth || layer.depthKeys?.length || layer.cameraSpace === 'screen' || layer.maskTargets ||
        layer.visualEffects || layer.effectStack?.length || layer.adjustment || layer.pinWarp || layer.particleEmitter ||
        layer.proceduralMotion?.length || layer.shotMotion?.tracks.some(track => track.property === 'appearance.visible'))) return;
  return [new Set([tip.id]), new Set([torso.id]), new Set(shot.layers.filter(layer =>
    layer.id !== shot.backgroundLayerId && layer.zIndex > tip.zIndex).map(layer => layer.id))] as const;
}

export function flatSilhouetteProjection(project: Project, shotId: string, included: ReadonlySet<string>): Project {
  return { ...project, shots: project.shots.map(shot => shot.id !== shotId ? shot : {
    ...shot, backgroundLayerId: null, dialogues: shot.dialogues.map(line => ({ ...line, subtitleHidden: true })),
    layers: shot.layers.map(layer => ({ ...layer, visible: layer.visible && included.has(layer.id) })),
  }) };
}
