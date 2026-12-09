import {
  pruneFlaGraphicInstanceTransformOverrides,
  type Project,
} from './models';

/**
 * Reconciles per-Layer FLA Graphic instance overrides when transitioning from a
 * previous Project snapshot to a restored or edited Project snapshot. Shared by
 * EditorProjectStore and Main-side restore adoption verification so both sides
 * agree on legitimate restore normalization.
 */
export function reconcileFlaGraphicLayerOverrides(
  previous: Project,
  next: Project,
): Project {
  const previousLayers = new Map(
    previous.shots.flatMap((shot) =>
      shot.layers.map((layer) => [layer.id, layer] as const),
    ),
  );
  const nextAnimations = new Map(
    next.animations.map((animation) => [animation.id, animation]),
  );
  const previousAnimations = new Map(
    previous.animations.map((animation) => [animation.id, animation]),
  );
  let projectChanged = false;
  const shots = next.shots.map((shot) => {
    let shotChanged = false;
    const layers = shot.layers.map((layer) => {
      const overrides = layer.flaGraphicInstanceTransformOverrides;
      const shapeOverrides = layer.flaGraphicInstanceShapeOverrides;
      if (!overrides && !shapeOverrides) return layer;
      const prior = previousLayers.get(layer.id);
      if (
        prior &&
        JSON.stringify(prior.source) !== JSON.stringify(layer.source)
      ) {
        projectChanged = true;
        shotChanged = true;
        const withoutOverrides = { ...layer };
        delete withoutOverrides.flaGraphicInstanceTransformOverrides;
        delete withoutOverrides.flaGraphicInstanceShapeOverrides;
        return withoutOverrides;
      }
      if (layer.source.kind !== 'animation') return layer;
      const definition = nextAnimations.get(layer.source.animationId);
      if (
        !definition ||
        !('kind' in definition) ||
        definition.kind !== 'fla-graphic' ||
        !definition.structure
      ) {
        projectChanged = true;
        shotChanged = true;
        const withoutOverrides = { ...layer };
        delete withoutOverrides.flaGraphicInstanceTransformOverrides;
        delete withoutOverrides.flaGraphicInstanceShapeOverrides;
        return withoutOverrides;
      }
      if (!overrides) return layer;
      const previousDefinition = previousAnimations.get(
        layer.source.animationId,
      );
      if (
        JSON.stringify(
          previousDefinition && 'kind' in previousDefinition
            ? previousDefinition.structure
            : undefined,
        ) === JSON.stringify(definition.structure) &&
        JSON.stringify(
          previousDefinition && 'kind' in previousDefinition
            ? previousDefinition.flaGraphicSharedShapeOverrides
            : undefined,
        ) === JSON.stringify(definition.flaGraphicSharedShapeOverrides) &&
        JSON.stringify(prior?.flaGraphicInstanceShapeOverrides) ===
          JSON.stringify(shapeOverrides)
      ) {
        return layer;
      }
      const pruned = pruneFlaGraphicInstanceTransformOverrides(
        overrides,
        definition.structure,
        {
          instanceShapeOverrides: shapeOverrides,
          sharedShapeOverrides: definition.flaGraphicSharedShapeOverrides,
        },
      );
      if (pruned === overrides) return layer;
      projectChanged = true;
      shotChanged = true;
      const withoutOverrides = { ...layer };
      delete withoutOverrides.flaGraphicInstanceTransformOverrides;
      return pruned
        ? { ...withoutOverrides, flaGraphicInstanceTransformOverrides: pruned }
        : withoutOverrides;
    });
    return shotChanged ? { ...shot, layers } : shot;
  });
  return projectChanged ? { ...next, shots } : next;
}
