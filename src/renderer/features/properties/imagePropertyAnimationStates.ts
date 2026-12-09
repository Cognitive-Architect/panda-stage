import { layerRootMotionClip, recognizePositionChain, type Layer, type Point, type Shot } from '../../../domain';

export type ImagePropertyAnimationState = 'static' | 'evaluated' | 'key' | 'draft';
export type ImageTransformProperty = 'position' | 'scale' | 'rotation';

export function imagePropertyAnimationStates(
  shot: Shot, layer: Layer, timeMs: number, usesRootMotion: boolean,
  positionDraft?: { draft: Point; mainPosition: Point },
): Record<ImageTransformProperty, ImagePropertyAnimationState> {
  const tracks = usesRootMotion ? layerRootMotionClip(layer)?.tracks.filter(
    track => track.target.kind === 'layer' && track.target.layerId === layer.id,
  ) ?? [] : [];
  const stateFor = (properties: readonly string[]): ImagePropertyAnimationState => {
    const matching = tracks.filter(track => properties.includes(track.property) && track.keys.length > 0);
    return matching.some(track => track.keys.some(key => key.timeMs === timeMs))
      ? 'key' : matching.length > 0 ? 'evaluated' : 'static';
  };
  let position = stateFor(['transform.offsetX', 'transform.offsetY']);
  if (!usesRootMotion) {
    const chain = recognizePositionChain({ shot, layer });
    if (chain.status === 'playback-only') {
      position = 'evaluated';
    } else if (chain.status === 'editable') {
      position = chain.chain.points.some(point => point.kind === 'key' && point.timeMs === timeMs) ? 'key' : 'evaluated';
    }
  }
  if (positionDraft && (positionDraft.draft.x !== positionDraft.mainPosition.x ||
    positionDraft.draft.y !== positionDraft.mainPosition.y)) {
    position = 'draft';
  }
  return {
    position,
    scale: stateFor(['transform.scaleX', 'transform.scaleY']),
    rotation: stateFor(['transform.rotationDeg']),
  };
}
