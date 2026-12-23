import { invertAffineMatrix, multiplyAffineMatrices } from '../shared/affine-matrix';
import { isFlaGraphicDefinition } from './models/animation';
import { hasAdaptiveBasis, type AdaptiveShotMotion } from './models/animationCore';
import {
  resolveCharacterPartVisualSource,
  type AdaptivePartsCharacter,
  type CharacterPartTransform,
  type CharacterPartVisualSource,
} from './models/character';
import type { CharacterPartInstanceAdjustment, Layer } from './models/layer';
import type { Project } from './models/project';
import type { CharacterPartAttachmentEvent, TimelineEvent } from './models/timeline-event';
import { evaluateFlaGraphicVisual } from './evaluate-fla-graphic';
import { measureFlaGraphicSubtreeBounds } from './fla-graphic-subtree';
import {
  CharacterPartSourceBoundsSchema,
  characterPartSourceBounds,
  type CharacterPartSourceBounds,
} from './geometry/characterPartLayout';

type Point = { x: number; y: number };
const centerOf = ({ x, y, width, height }: CharacterPartSourceBounds): Point => ({
  x: x + width / 2,
  y: y + height / 2,
});

/** The stable frozen/live source without measuring Graphic geometry. */
export function resolveCharacterPartInstanceBaseSource(
  layer: Layer, character: AdaptivePartsCharacter, partId: string,
): CharacterPartVisualSource | undefined {
  if (hasAdaptiveBasis(layer.shotMotion)) {
    return layer.shotMotion.adaptiveBasis.parts.find(part => part.target.partId === partId)?.visualSource;
  }
  const part = character.parts.find(entry => entry.partId === partId);
  return part ? resolveCharacterPartVisualSource(part) : undefined;
}

/** The reference Part, never the current replacement or already-posed output. */
export function characterPartInstanceBase(
  project: Project, layer: Layer, character: AdaptivePartsCharacter, partId: string,
) {
  if (hasAdaptiveBasis(layer.shotMotion)) {
    const basis = layer.shotMotion.adaptiveBasis.parts.find(part => part.target.partId === partId);
    return basis ? { source: basis.visualSource, transform: basis.baseTransform, pivot: basis.pivot, visible: basis.visible } : undefined;
  }
  const part = character.parts.find(entry => entry.partId === partId);
  if (!part) return undefined;
  const source = resolveCharacterPartVisualSource(part);
  // Use the same pivot as the first authored Clip—not the replacement or
  // temporarily visible Graphic bounds—so first keying cannot jump.
  const bounds = characterPartSourceBounds({ partId, visualSource: source }, project.animations, project.assets);
  return {
    source,
    visible: part.visible,
    transform: multiplyAffineMatrices(character.sourceRootTransform, part.restTransform),
    pivot: bounds ? centerOf(bounds) : { x: 0, y: 0 },
  };
}

export function characterPartInstanceSourceBounds(
  project: Project, partId: string, source: CharacterPartVisualSource,
) {
  if (source.kind === 'fla-graphic' && !source.nodePath && !source.regionRef && !source.regionVector) {
    const definition = project.animations.find(item => item.id === source.animationId);
    if (definition && isFlaGraphicDefinition(definition) && definition.structure) {
      const visual = evaluateFlaGraphicVisual({
        definition,
        frameOrdinal: source.poseFrameOrdinal ?? definition.frames[0]?.ordinal ?? 0,
        mode: 'instance',
        instanceTransformOverrides: source.instanceTransformOverrides,
      });
      const tight = visual ? measureFlaGraphicSubtreeBounds(visual, project.assets) : null;
      if (tight) return tight;
      const { anchor, canvas } = definition.source;
      return { x: -anchor.x, y: -anchor.y, width: canvas.width, height: canvas.height };
    }
  }
  return characterPartSourceBounds({ partId, visualSource: source }, project.animations, project.assets);
}

/** UI alpha measurements are decoded bitmap pixels; the Part uses uncropped source units. */
export function characterPartVisibleBoundsInSource(
  source: CharacterPartVisualSource, measured: CharacterPartSourceBounds | undefined, fallback: CharacterPartSourceBounds,
): CharacterPartSourceBounds {
  if (measured === undefined) return fallback;
  const bounds = CharacterPartSourceBoundsSchema.parse(measured);
  if (source.kind === 'fla-graphic') return bounds;
  const { crop, exportScale } = source.imageMapping;
  const x = crop.x + bounds.x / exportScale;
  const y = crop.y + bounds.y / exportScale;
  const right = Math.min(crop.x + crop.width, x + bounds.width / exportScale);
  const bottom = Math.min(crop.y + crop.height, y + bounds.height / exportScale);
  const clampedX = Math.max(crop.x, x);
  const clampedY = Math.max(crop.y, y);
  return right > clampedX && bottom > clampedY
    ? { x: clampedX, y: clampedY, width: right - clampedX, height: bottom - clampedY }
    : fallback;
}

export function characterPartInstanceAlignment(input: {
  originalBounds: CharacterPartSourceBounds;
  replacementBounds: CharacterPartSourceBounds;
  sizeMode: 'fit' | 'original';
  /** A registered point in each source space, when both sources prove one. */
  anchors?: { original: Point; replacement: Point };
}): CharacterPartTransform {
  const { originalBounds, replacementBounds, sizeMode, anchors } = input;
  const from = anchors?.replacement ?? centerOf(replacementBounds);
  const to = anchors?.original ?? centerOf(originalBounds);
  const scale = sizeMode === 'fit' ? originalBounds.width / replacementBounds.width : 1;
  return { a: scale, b: 0, c: 0, d: scale, tx: to.x - scale * from.x, ty: to.y - scale * from.y };
}

export function characterPartSourcePoint(
  transform: CharacterPartTransform, point: Point,
): Point {
  return {
    x: transform.a * point.x + transform.c * point.y + transform.tx,
    y: transform.b * point.x + transform.d * point.y + transform.ty,
  };
}

export function characterPartSourcePointFromCharacter(
  transform: CharacterPartTransform, point: Point,
): Point | undefined {
  const inverse = invertAffineMatrix(transform);
  return inverse ? characterPartSourcePoint(inverse, point) : undefined;
}

export const NEUTRAL_PART_INSTANCE_ADJUSTMENT: Readonly<CharacterPartInstanceAdjustment> = {
  offsetX: 0, offsetY: 0, rotationDeg: 0, scaleX: 1, scaleY: 1,
};

/** Apply authoring controls in the Character axes around the stable authored pivot. */
export function withCharacterPartInstanceAdjustment(
  basis: CharacterPartTransform, pivotInSource: Point, adjustment?: CharacterPartInstanceAdjustment,
): CharacterPartTransform {
  if (!adjustment) return basis;
  const center = characterPartSourcePoint(basis, pivotInSource);
  const radians = adjustment.rotationDeg * Math.PI / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const a = cos * adjustment.scaleX;
  const b = sin * adjustment.scaleX;
  const c = -sin * adjustment.scaleY;
  const d = cos * adjustment.scaleY;
  return multiplyAffineMatrices({
    a, b, c, d,
    tx: center.x + adjustment.offsetX - a * center.x - c * center.y,
    ty: center.y + adjustment.offsetY - b * center.x - d * center.y,
  }, basis);
}

/** Effective pose basis shared by the image and the mounted child; replacement alignment is only visual. */
export function withCharacterPartInstanceBasisAdjustments(
  clip: AdaptiveShotMotion, layer: Layer, protectedParts: ReadonlySet<string>,
): AdaptiveShotMotion {
  const overrides = layer.characterPartOverrides;
  if (!overrides) return clip;
  const parts = clip.adaptiveBasis.parts.map(basis => {
    const partId = basis.target.partId;
    const adjustment = protectedParts.has(partId) ? undefined : overrides[partId]?.adjustment;
    return adjustment
      ? { ...basis, baseTransform: withCharacterPartInstanceAdjustment(basis.baseTransform, basis.pivot, adjustment) }
      : basis;
  });
  return parts.every((part, index) => part === clip.adaptiveBasis.parts[index])
    ? clip : { ...clip, adaptiveBasis: { ...clip.adaptiveBasis, parts } };
}

/** Saved source validity is checked through ProjectSchema; renderer additionally handles lost files. */
export function isCharacterPartInstanceSourceAvailable(
  project: Project, source: CharacterPartVisualSource, isImageUnavailable?: (assetId: string) => boolean,
): boolean {
  if (source.kind === 'fla-graphic') {
    const definition = project.animations.find(item => item.id === source.animationId);
    return !!definition && isFlaGraphicDefinition(definition) && !!definition.structure;
  }
  return !isImageUnavailable?.(source.assetId) && project.assets.some(asset =>
    asset.id === source.assetId && asset.kind === 'image' &&
    asset.width === Math.round(source.imageMapping.crop.width * source.imageMapping.exportScale) &&
    asset.height === Math.round(source.imageMapping.crop.height * source.imageMapping.exportScale));
}

/** Latest authored attachment for each stable Part at an absolute Shot time. */
export function resolveCharacterPartAttachmentsAtTime(
  events: readonly TimelineEvent[], layerId: string, timeMs: number,
): ReadonlyMap<string, CharacterPartAttachmentEvent> {
  const active = new Map<string, CharacterPartAttachmentEvent>();
  for (const event of events) {
    if (event.type !== 'character-part-attachment' || event.layerId !== layerId || event.startMs > timeMs) continue;
    const previous = active.get(event.partId);
    if (!previous || event.startMs > previous.startMs) active.set(event.partId, event);
  }
  return active;
}

export function resolveCharacterPartAttachmentAtTime(
  events: readonly TimelineEvent[], layerId: string, partId: string, timeMs: number,
): CharacterPartAttachmentEvent | undefined {
  return resolveCharacterPartAttachmentsAtTime(events, layerId, timeMs).get(partId);
}
