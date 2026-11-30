import {
  resolveFlaGraphicSymbolChildren,
  type FlaGraphicShapeNodeOverride,
  type FlaGraphicStructure,
  type FlaGraphicStructureFrame,
  type FlaGraphicStructureNode,
} from '../../../domain';

export interface StructureTreeRow {
  readonly key: string;
  readonly label: string;
  readonly type: 'layer' | FlaGraphicStructureNode['type'];
  readonly path: readonly string[];
  readonly node: FlaGraphicStructureNode | null;
  readonly children: readonly StructureTreeRow[];
  /** Authored layer index for `type === 'layer'` rows (content-layer target). */
  readonly layerIndex?: number;
  readonly regionRef?: string;
  readonly extractedFromPath?: readonly string[];
}

function friendlyTail(value: string, fallback: string): string {
  const tail = value.split(/[\\/]/).pop()?.trim() ?? '';
  // Capture-generated identities are provenance, not creator-facing names.
  return !tail || /^(?:[0-9a-f]{8}-|[0-9a-f]{16,}(?:\.[^.]+)?$|fla-(?:group|node|shape|bitmap|symbol)-|(?:group|node|shape)[-_:]?\d|.*\[\d+\])/i.test(tail)
    ? fallback : tail;
}

function readableGroupName(
  node: Extract<FlaGraphicStructureNode, { type: 'group' }>,
  structure?: FlaGraphicStructure,
): string | null {
  const ownName = friendlyTail(node.groupId, '');
  if (ownName) return ownName;
  // Breadth first: prefer the nearest authored identity, then sibling draw order.
  let descendants = [...node.children].sort((a, b) => a.drawOrder - b.drawOrder);
  for (let depth = 0; depth < 64 && descendants.length; depth++) {
    const next: FlaGraphicStructureNode[] = [];
    for (const child of descendants) {
      const name = child.type === 'symbol' ? friendlyTail(child.symbolRef, '')
        : child.type === 'bitmap' ? (friendlyTail(child.bitmapRef, '') || friendlyTail(child.sourceBasename ?? '', '')).replace(/\.[^.]+$/, '')
          : child.type === 'group' ? friendlyTail(child.groupId, '') : '';
      if (name) return name;
      const children = child.type === 'group' ? child.children
        : child.type === 'symbol' ? resolveFlaGraphicSymbolChildren(child, structure) : [];
      next.push(...[...children].sort((a, b) => a.drawOrder - b.drawOrder));
    }
    descendants = next;
  }
  return null;
}

export function structureNodeLabel(node: FlaGraphicStructureNode, structure?: FlaGraphicStructure): string {
  switch (node.type) {
    case 'symbol': return friendlyTail(node.symbolRef, '元件');
    case 'bitmap': return friendlyTail(node.sourceBasename ?? node.bitmapRef, '位图');
    case 'group': return readableGroupName(node, structure) ?? '未命名';
    case 'opaque': return ({ shape: '形状', text: '文本', filter: '滤镜', symbol: '元件', unknown: '对象' })[node.opaqueKind];
  }
}

/** UI projection only: occurrence paths remain the editor's authored node paths. */
export function projectStructureTree(
  frame: FlaGraphicStructureFrame,
  structure: FlaGraphicStructure,
  frameShapeOverrides?: Readonly<Record<string, FlaGraphicShapeNodeOverride>>,
): StructureTreeRow[] {
  const visit = (nodes: readonly FlaGraphicStructureNode[], parent: readonly string[], depth: number): StructureTreeRow[] => {
    let unnamedGroupCount = 0;
    return [...nodes].sort((a, b) => a.drawOrder - b.drawOrder).flatMap(node => {
      const path = [...parent, node.id];
      const pathKey = JSON.stringify(path);
      const children = depth < 64
        ? node.type === 'group' ? node.children
          : node.type === 'symbol' ? resolveFlaGraphicSymbolChildren(node, structure) : []
        : [];
      const label = node.type === 'group'
        ? readableGroupName(node, structure) ?? `未命名 ${++unnamedGroupCount}`
        : structureNodeLabel(node, structure);
      const baseRow: StructureTreeRow = {
        key: pathKey,
        label,
        type: node.type,
        path,
        node,
        children: visit(children, path, depth + 1),
      };
      const shapeOverride = frameShapeOverrides?.[pathKey];
      if (!shapeOverride || shapeOverride.extractedRegions.length === 0) {
        return [baseRow];
      }
      const extractedRows: StructureTreeRow[] = shapeOverride.extractedRegions.map((entry) => {
        const entryPath = [...parent, entry.id];
        const entryNode: FlaGraphicStructureNode = {
          id: entry.id,
          type: 'opaque',
          drawOrder: node.drawOrder,
          localTransform: entry.localTransform,
          opaqueKind: 'shape',
          fallbackScope: 'subtree',
          ...(node.type === 'opaque' && node.sourceRef ? { sourceRef: node.sourceRef } : {}),
          ...(node.type === 'opaque' && node.fallbackAssetId
            ? { fallbackAssetId: node.fallbackAssetId }
            : {}),
          fallbackViewBox: {
            x: entry.baseViewBox.x,
            y: entry.baseViewBox.y,
            width: Math.max(1e-6, entry.baseViewBox.width),
            height: Math.max(1e-6, entry.baseViewBox.height),
          },
        };
        return {
          key: JSON.stringify(entryPath),
          label: entry.displayName,
          type: 'opaque',
          path: entryPath,
          node: entryNode,
          children: [],
          regionRef: entry.regionRef,
          extractedFromPath: path,
        };
      });
      return [baseRow, ...extractedRows];
    });
  };
  return frame.layers.map((layer, index) => ({
    key: `layer:${index}`, label: layer.name || `图层 ${index + 1}`, type: 'layer', path: [], node: null,
    layerIndex: index,
    children: visit(layer.nodes, [], 0),
  }));
}

export function structureAncestorKeys(path: readonly string[]): string[] {
  return path.slice(0, -1).map((_, index) => JSON.stringify(path.slice(0, index + 1)));
}
