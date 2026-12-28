import { paletteReplacementMatch, type PalettePair, type GraphicPaletteRecipe } from '../graphic-palette';
import type { FlaGraphicDefinition, Layer } from '../models';
import { isFlaGraphicEditableSubtreeShapeNode, resolveFlaGraphicSymbolChildren,
  type FlaGraphicStructureNode } from '../models/flaGraphicStructure';
import { resolveFlaGraphicTimelineTarget } from '../models/flaGraphicTimeline';
import { flaGraphicInstanceNodePathKey } from '../models/flaGraphicInstanceOverrides';
import {
  FlaEditableShapeRegionSchema, FlaGraphicShapeNodeOverrideSchema, resolveInstanceDrawings,
  setFlaShapeRegionSolidFillColor, type FlaGraphicShapeNodeOverride, type FlaGraphicShapeOverrides,
} from '../fla-shape-vector';

export type GraphicPaletteInput = {
  shotId: string; layerId: string; animationId: string;
  recipeName?: string;
  layerNames?: readonly string[];
  colors?: readonly PalettePair[];
  visibility?: readonly { name: string; visible: boolean }[];
  /** An ordered replay of already recorded color/visibility steps, not a new art workflow. */
  recipeSteps?: readonly GraphicPaletteRecipe[];

};
type Shape = Extract<FlaGraphicStructureNode, { type: 'opaque' }>;
type Geometry = FlaGraphicShapeNodeOverride;
export type PaletteDrawingCache = Map<string, Geometry | undefined>;
export type ReadDrawing = (assetId: string) => Promise<string | undefined>;

// A held frame shares its owner's drawing. Walk the authored cells once,
// including nested symbol instances under their full path in this layer.
function* shapes(nodes: readonly FlaGraphicStructureNode[], definition: FlaGraphicDefinition,
  parent: string[] = []): Generator<{ node: Shape; path: string[] }> {
  for (const node of nodes) {
    const path = [...parent, node.id];
    if (node.type === 'group') yield* shapes(node.children, definition, path);
    else if (node.type === 'symbol') yield* shapes(resolveFlaGraphicSymbolChildren(node, definition.structure), definition, path);
    else if (node.type === 'opaque' && node.opaqueKind === 'shape') yield { node, path };
  }
}

export async function planInstanceColors(definition: FlaGraphicDefinition, layer: Layer, input: GraphicPaletteInput,
  read: ReadDrawing, seed: (node: Shape, svg: string) => Geometry | undefined,
  drawings: PaletteDrawingCache = new Map()) {
  const structure = definition.structure!;
  const replace = paletteReplacementMatch(input.colors ?? []);
  const matchedPairIndexes = new Set<number>();
  const sources = new Map<string, string | undefined>();
  const names = new Set(structure.frames.flatMap(frame => frame.layers.map(part => part.name)));
  const counts = new Map<string, number>();
  const hidden = new Set(layer.flaGraphicHiddenLayers);
  const requested = new Map(input.visibility?.map(({ name, visible }) => [name, visible]));
  const visibility = [...requested].filter(([name, visible]) => names.has(name) && hidden.has(name) === visible)
    .map(([name, visible]) => ({ name, visible }));
  for (const { name, visible } of visibility) {
    if (visible) hidden.delete(name);
    else hidden.add(name);
  }
  const changedFrames = new Set<number>();
  const existing = resolveInstanceDrawings(layer.flaGraphicInstanceShapeOverrides);
  const changes: FlaGraphicShapeOverrides = {};
  let changedRegions = 0, skippedShapes = 0;
  const cacheKey = (node: Shape) => JSON.stringify([node.fallbackAssetId, node.fallbackViewBox]);
  function resolve(node: Shape) {
    if (!node.fallbackAssetId) return;
    const id = cacheKey(node);
    if (!drawings.has(id)) {
      const svg = sources.get(node.fallbackAssetId);
      // Source addresses vary between exposures of identical art. Bind the
      // address at the edited cell, never to the cached geometry.
      const drawing = svg ? seed({ ...node, sourceRef: undefined }, svg) : undefined;
      // A dense ornament may render fine yet exceed the editable drawing format.
      // Check once per source so both preview and apply leave only that part alone.
      drawings.set(id, drawing && FlaGraphicShapeNodeOverrideSchema.safeParse(drawing).success
        ? drawing : undefined);
    }
    return drawings.get(id);
  }

  for (const frame of structure.frames) {
    if (frame.holdFromOrdinal !== undefined) continue;
    const frameKey = String(frame.ordinal);
    const cells: { key: string; node: Shape; authored?: Geometry }[] = [];
    const needed = new Set<string>();
    for (const part of frame.layers) {
      if (visibility.some(row => row.name === part.name)) changedFrames.add(frame.ordinal);
      if (hidden.has(part.name)) continue;
      if (input.layerNames && !input.layerNames.includes(part.name)) continue;
      for (const { node, path } of shapes(part.nodes, definition)) {
        if (!isFlaGraphicEditableSubtreeShapeNode(node)) { skippedShapes++; continue; }
        // An instance override on a tween target would freeze the authored animation.
        if (structure.shapeTweenTracks?.length) {
          const target = resolveFlaGraphicTimelineTarget(structure, frame.ordinal, path);
          if (target && structure.shapeTweenTracks.some(t => t.target.nodeTrackId === target.trackId &&
              t.target.ownerKind === target.ownerKind && (t.target.ownerSymbolDefId ?? null) === target.ownerSymbolDefId)) {
            skippedShapes++;
            continue;
          }
        }
        const key = flaGraphicInstanceNodePathKey(path);
        const authored = existing?.[frameKey]?.[key] ?? definition.flaGraphicSharedShapeOverrides?.[frameKey]?.[key];
        cells.push({ key, node, authored });
        if (!authored && node.fallbackAssetId && !sources.has(node.fallbackAssetId) && !drawings.has(cacheKey(node))) {
          needed.add(node.fallbackAssetId);
        }
      }
    }
    // Overlap independent image reads, then apply them in original drawing order.
    const ids = [...needed];
    for (let i = 0; i < ids.length; i += 8) {
      await Promise.all(ids.slice(i, i + 8).map(async id => sources.set(id, await read(id))));
    }
    for (const { key, node, authored } of cells) {
      const current = authored ?? resolve(node);
      if (!current || (!authored && !FlaEditableShapeRegionSchema.shape.sourceShapeRef.safeParse(node.sourceRef).success) ||
          current.hasUnrenderableResidue || current.bitmapFillRegionRefs?.length ||
          current.regions.some(r => r.fill.kind === 'preserved')) { skippedShapes++; continue; }
      let changed = false;
      const regions = current.regions.map(region => {
        if (region.fill.kind !== 'solid' || !region.fill.color || !region.fill.opacity ||
            current.excludedRegionRefs.includes(region.regionRef)) return region;
        const from = region.fill.color.toUpperCase();
        counts.set(from, (counts.get(from) ?? 0) + 1);
        const { color: to, pairIndex } = replace(from);
        if (pairIndex !== undefined) {
          const pair = input.colors![pairIndex]!;
          // An exact identity rule is intentional protection. Otherwise a
          // winning range must actually change at least one authored color.
          if (to !== from || pair.from.toUpperCase() === pair.to.toUpperCase()) matchedPairIndexes.add(pairIndex);
        }
        if (to === from) return region;
        changed = true;
        changedRegions++;
        return setFlaShapeRegionSolidFillColor(region, to);
      });
      if (changed) {
        changedFrames.add(frame.ordinal);
        const overrides = changes[frameKey] ??= { ...existing?.[frameKey] };
        overrides[key] = { ...current, regions: !authored && node.sourceRef
          ? regions.map(region => ({ ...region, sourceShapeRef: node.sourceRef })) : regions };
      }
    }
  }
  const colors = [...counts].map(([color, occurrences]) => {
    const replacement = replace(color).color;
    return { color, occurrences, ...(replacement !== color ? { replacement } : {}) };
  })
    .sort((a, b) => b.occurrences - a.occurrences || a.color.localeCompare(b.color));
  const missingLayers = [...new Set([...(input.layerNames ?? []), ...requested.keys()])].filter(name => !names.has(name));
  return { changes, visibility, matchedPairIndexes: [...matchedPairIndexes], changedOrdinals: [...changedFrames], report: { layerNames: [...names], hiddenLayers: [...hidden], missingLayers,
    colors, changedRegions, changedFrames: changedFrames.size, skippedShapes } };
}
