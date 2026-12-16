import {
  pruneFlaGraphicInstanceTransformOverrides,
  type Project,
} from './models';

function equalSnapshotValue(previous: unknown, next: unknown): boolean {
  return previous === next || JSON.stringify(previous) === JSON.stringify(next);
}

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
  const previousShots = new Map(previous.shots.map(shot => [shot.id, shot]));
  const sameAnimations = previous.animations === next.animations;
  const indexAnimations = (project: Project) => new Map(
    project.animations.map((animation) => [animation.id, animation]),
  );
  let nextAnimations: ReturnType<typeof indexAnimations> | undefined;
  let previousAnimations: ReturnType<typeof indexAnimations> | undefined;
  const sameGraphicDependencies = new Map<string, boolean>();
  let projectChanged = false;
  const shots = next.shots.map((shot) => {
    const previousShot = previousShots.get(shot.id);
    if (previousShot === shot && sameAnimations) return shot;
    let previousLayers: Map<string, Project['shots'][number]['layers'][number]> | undefined;
    let shotChanged = false;
    const layers = shot.layers.map((layer) => {
      const overrides = layer.flaGraphicInstanceTransformOverrides;
      const shapeOverrides = layer.flaGraphicInstanceShapeOverrides;
      if (!overrides && !shapeOverrides) return layer;
      // Layer IDs are only unique within their Shot. Never compare sources
      // against a second occurrence in a different Shot.
      previousLayers ??= new Map(previousShot?.layers.map(prior => [prior.id, prior]));
      const prior = previousLayers.get(layer.id);
      if (
        prior &&
        !equalSnapshotValue(prior.source, layer.source)
      ) {
        projectChanged = true;
        shotChanged = true;
        const withoutOverrides = { ...layer };
        delete withoutOverrides.flaGraphicInstanceTransformOverrides;
        delete withoutOverrides.flaGraphicInstanceShapeOverrides;
        return withoutOverrides;
      }
      if (layer.source.kind !== 'animation') return layer;
      nextAnimations ??= indexAnimations(next);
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
      let sameDependencies = sameGraphicDependencies.get(definition.id);
      if (sameDependencies === undefined) {
        previousAnimations ??= previous.animations === next.animations
          ? nextAnimations : indexAnimations(previous);
        const oldDefinition = previousAnimations.get(definition.id);
        const priorGraphic = oldDefinition && 'kind' in oldDefinition
          ? oldDefinition : undefined;
        // Check a shared definition at most once per transaction, even when
        // many shots have distinct instance overrides for the same Graphic.
        sameDependencies = equalSnapshotValue(priorGraphic?.structure, definition.structure) &&
          equalSnapshotValue(priorGraphic?.flaGraphicSharedShapeOverrides, definition.flaGraphicSharedShapeOverrides);
        sameGraphicDependencies.set(definition.id, sameDependencies);
      }
      if (sameDependencies && equalSnapshotValue(prior?.flaGraphicInstanceShapeOverrides, shapeOverrides)) {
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
