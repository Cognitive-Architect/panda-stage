import { SaxesParser } from 'saxes';
import { libraryItemKey, makeSymbolAliasIndex, resolveSymbolAlias } from '../../shared/fla-xfl-symbol-aliases';
import type { StageSymbol } from './fla-stage-symbols';

export type SymbolDefinition = { sourceLibraryItemName: string; userLabel: string; references: Set<string> };
export type LibrarySymbol = {
  libraryItemName: string;
  displayName: string;
  location: 'stage' | 'nested' | 'unplaced' | 'unknown';
  stageOwner?: string;
  parents: string[];
  dependencies: string[];
  parentCount: number;
  dependencyCount: number;
};

// Keep the library key used by the renderer separate from the authored label.
export function definitionReader(entryName: string) {
  const parser = new SaxesParser({ xmlns: true });
  const sourceLibraryItemName = libraryItemKey(entryName);
  let symbol: SymbolDefinition | undefined;
  const stack: string[] = [];
  parser.on('doctype', () => { throw Error('Unexpected document type in library entry.'); });
  parser.on('opentag', tag => {
    stack.push(tag.local);
    if (stack.length === 1 && tag.local === 'DOMSymbolItem' && sourceLibraryItemName) {
      symbol = { sourceLibraryItemName, userLabel: tag.attributes.name?.value.trim() || sourceLibraryItemName,
        references: new Set() };
    }
    if (!symbol || tag.local !== 'DOMSymbolInstance' || !stack.includes('DOMFrame') || !stack.includes('elements')) return;
    const ref = tag.attributes.libraryItemName?.value;
    if (ref && ref !== '__Camera__') symbol.references.add(ref);
  });
  parser.on('closetag', () => { stack.pop(); });
  return { parser, result: () => symbol };
}

export function resolveLibrarySymbols(stage: StageSymbol[], definitions: SymbolDefinition[], incomplete: boolean) {
  const aliases = makeSymbolAliasIndex(definitions);
  const names = new Map<string, SymbolDefinition>();
  const parents = new Map<string, Set<string>>();
  const dependencies = new Map<string, Set<string>>();
  const placed = new Map<string, StageSymbol>();
  const owner = new Map<string, string>();
  const queue: string[] = [];
  for (const definition of definitions) {
    const name = definition.sourceLibraryItemName;
    if (names.has(name)) incomplete = true;
    names.set(name, definition);
    const children = new Set<string>();
    for (const ref of definition.references) {
      const child = resolveSymbolAlias(aliases, ref);
      if (!child) { incomplete = true; continue; }
      children.add(child);
      const containers = parents.get(child) ?? new Set<string>();
      containers.add(name);
      parents.set(child, containers);
    }
    dependencies.set(name, children);
  }
  for (const entry of stage) {
    const name = resolveSymbolAlias(aliases, entry.libraryItemName);
    if (!name) { incomplete = true; continue; }
    const previous = placed.get(name);
    if (previous) { previous.occurrences += entry.occurrences; continue; }
    placed.set(name, { ...entry, libraryItemName: name });
    owner.set(name, name);
    queue.push(name);
  }
  // Breadth-first reachability. Repeated references and cycles cannot loop;
  // only a stage-reachable parent may lend a part its stage owner.
  for (let i = 0; i < queue.length; i++) {
    const parent = queue[i]!;
    for (const child of dependencies.get(parent) ?? []) {
      if (owner.has(child)) continue;
      owner.set(child, owner.get(parent)!);
      queue.push(child);
    }
  }
  for (const key of names.keys()) if (!owner.has(key)) queue.push(key);
  const rows: LibrarySymbol[] = queue.map(libraryItemName => {
    const placement = placed.get(libraryItemName);
    const stageOwner = owner.get(libraryItemName);
    const containers = [...(parents.get(libraryItemName) ?? [])];
    const children = [...(dependencies.get(libraryItemName) ?? [])];
    return { ...placement, libraryItemName, displayName: names.get(libraryItemName)!.userLabel,
      location: placement ? 'stage' : stageOwner ? 'nested' : incomplete ? 'unknown' : 'unplaced',
      ...(!placement && stageOwner ? { stageOwner } : {}),
      parents: containers.slice(0, 8), dependencies: children.slice(0, 8),
      parentCount: containers.length, dependencyCount: children.length };
  });
  return { rows, incomplete };
}
