import type { EvaluatedFlaGraphicVisual, LayerVisualHeadGroup, VisualLocalRect } from '../../domain';
import type { StageRenderPart, StageRenderResource } from '../../shared/stage/render-model';

interface LocalStageParts {
  ownerLayerId: string;
  composite: boolean;
  scheduleLayerDraw: boolean;
  visualBounds: VisualLocalRect;
  headGroup: LayerVisualHeadGroup | null;
  structuredVisual?: EvaluatedFlaGraphicVisual;
  parts: readonly StageRenderPart[];
  resources?: readonly StageRenderResource[];
  images: ReadonlyMap<string, unknown>;
}

const equalValues = <T extends object>(left: T, right: T): boolean =>
  left === right || (Object.keys(left).length === Object.keys(right).length &&
    (Object.keys(left) as (keyof T)[]).every(key => Object.is(left[key], right[key])));
const sameHead = (left: LayerVisualHeadGroup | null, right: LayerVisualHeadGroup | null): boolean =>
  left === right || Boolean(left && right && left.id === right.id &&
    equalValues(left.pivot, right.pivot) && equalValues(left.transform, right.transform) &&
    left.partIds.length === right.partIds.length && left.partIds.every((id, i) => id === right.partIds[i]));

/** Compare only the source-owned pixels and their local geometry. Root motion,
 * the camera and other objects remain on the existing outer Stage path. Exact
 * FLA visual objects include the resolved ordinal, overrides and instance tint. */
export function canRetainStagePartNodes(before: LocalStageParts, after: LocalStageParts): boolean {
  const leftResources = before.resources ?? [];
  const rightResources = after.resources ?? [];
  if (before.ownerLayerId !== after.ownerLayerId || before.composite !== after.composite ||
      before.scheduleLayerDraw !== after.scheduleLayerDraw || before.structuredVisual !== after.structuredVisual ||
      !equalValues(before.visualBounds, after.visualBounds) || !sameHead(before.headGroup, after.headGroup) ||
      before.parts.length !== after.parts.length || leftResources.length !== rightResources.length) return false;
  const sameSource = (left: StageRenderResource, right: StageRenderResource): boolean =>
    left.id === right.id && left.sourceUrl === right.sourceUrl && left.asset === right.asset &&
    before.images.get(left.id) === after.images.get(right.id);
  return before.parts.every((part, index) => {
    const next = after.parts[index]!;
    return sameSource(part, next) && part.slot === next.slot && part.drawOrder === next.drawOrder &&
      part.flaGraphic === next.flaGraphic && part.nestedGroup === next.nestedGroup && part.particleBatch?.frameKey === next.particleBatch?.frameKey &&
      (part.compositionClips === next.compositionClips || JSON.stringify(part.compositionClips) === JSON.stringify(next.compositionClips)) &&
      equalValues(part.render, next.render);
  }) && leftResources.every((resource, index) => sameSource(resource, rightResources[index]!));
}
