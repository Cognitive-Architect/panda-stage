import type { FlaGraphicDefinition, Layer } from '../models';
import { isFlaGraphicEditableSubtreeShapeNode, resolveFlaGraphicSymbolChildren,
  type FlaGraphicStructureNode } from '../models/flaGraphicStructure';
import { resolveFlaGraphicTimelineTarget } from '../models/flaGraphicTimeline';
import { flaGraphicInstanceNodePathKey } from '../models/flaGraphicInstanceOverrides';
import { resolveInstanceDrawings, setFlaShapeRegionSolidFillColor, type FlaGraphicShapeNodeOverride, type FlaGraphicShapeOverrides } from '../fla-shape-vector';

export type GraphicPaletteInput = {
  shotId: string; layerId: string; animationId: string;
  layerNames?: readonly string[];
  colors?: readonly { from: string; to: string }[];
};
type Shape = Extract<FlaGraphicStructureNode, { type: 'opaque' }>;
type Geometry = FlaGraphicShapeNodeOverride;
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
  read: ReadDrawing, seed: (node: Shape, svg: string) => Geometry | undefined) {
  const structure = definition.structure!;
  const palette = new Map<string, string>();
  for (const pair of input.colors ?? []) {
    const from = pair.from.toUpperCase(), to = pair.to.toUpperCase();
    if (!/^#[\dA-F]{6}$/u.test(from) || !/^#[\dA-F]{6}$/u.test(to)) throw Error('请选择有效的原色和新色。');
    if (palette.has(from)) throw Error('同一种原色只能指定一个新色。');
    palette.set(from, to);
  }
  const sources = new Map<string, string | undefined>();
  const drawings = new Map<string, Geometry | undefined>();
  const names = new Set<string>(), counts = new Map<string, number>();
  const existing = resolveInstanceDrawings(layer.flaGraphicInstanceShapeOverrides);
  const changes: FlaGraphicShapeOverrides = {};
  let changedRegions = 0, skippedShapes = 0;
  const resolve = async (node: Shape) => {
    const id = node.fallbackAssetId;
    if (!id) return;
    const key = JSON.stringify([id, node.sourceRef, node.fallbackViewBox]);
    if (!drawings.has(key)) {
      if (!sources.has(id)) sources.set(id, await read(id));
      const svg = sources.get(id);
      drawings.set(key, svg ? seed(node, svg) : undefined);
    }
    return drawings.get(key);
  };

  for (const frame of structure.frames) {
    if (frame.holdFromOrdinal !== undefined) continue;
    const frameKey = String(frame.ordinal);
    for (const part of frame.layers) {
      names.add(part.name);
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
        const current = existing?.[frameKey]?.[key] ??
          definition.flaGraphicSharedShapeOverrides?.[frameKey]?.[key] ?? await resolve(node);
        if (!current || current.hasUnrenderableResidue || current.bitmapFillRegionRefs?.length ||
            current.regions.some(r => r.fill.kind === 'preserved')) { skippedShapes++; continue; }
        let changed = false;
        const regions = current.regions.map(region => {
          if (region.fill.kind !== 'solid' || !region.fill.color || !region.fill.opacity ||
              current.excludedRegionRefs.includes(region.regionRef)) return region;
          const from = region.fill.color.toUpperCase();
          counts.set(from, (counts.get(from) ?? 0) + 1);
          const to = palette.get(from);
          if (!to || to === from) return region;
          changed = true;
          changedRegions++;
          return setFlaShapeRegionSolidFillColor(region, to);
        });
        if (changed) {
          const overrides = changes[frameKey] ??= { ...existing?.[frameKey] };
          overrides[key] = { ...current, regions };
        }
      }
    }
  }
  const colors = [...counts].map(([color, occurrences]) => ({ color, occurrences }))
    .sort((a, b) => b.occurrences - a.occurrences || a.color.localeCompare(b.color));
  return { changes, report: { layerNames: [...names], colors, changedRegions,
    changedFrames: Object.keys(changes).length, skippedShapes } };
}
