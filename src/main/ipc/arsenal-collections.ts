import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ArsenalCardSchema, ArsenalCollectionSchema, type ArsenalCollectionAction, type ArsenalCollectionResult } from '../../shared/fla-library-api';
import { isLibraryDescendant } from './desktop-automation-library-index';
import { ShelfNotice } from './arsenal-shelf-records';

const groups = {
  all: '',
  locked: " AND json_extract(card, '$.decision')='locked'",
  active: " AND json_extract(card, '$.decision') IN ('keep','locked')",
  excluded: " AND json_extract(card, '$.decision')='exclude'",
  approved: " AND json_extract(card, '$.approved')=1",
  'director-approved': " AND json_extract(card, '$.approved')=1 AND json_extract(card, '$.approvedBy') IN ('director','both')",
  recommended: " AND json_extract(card, '$.approved')=1 AND json_extract(card, '$.approvedBy') IN ('agent','both')",
  preferred: " AND json_extract(card, '$.preference')='prefer'",
  avoided: " AND json_extract(card, '$.preference')='avoid'",
  favorites: " AND json_extract(card, '$.favorite')=1",
};

// The existing shelf and dynamic collection must match literal filters identically.
export function literalShelfFilter(category?: keyof typeof groups, query?: string) {
  const group = category ? groups[category] : '';
  const terms = query?.trim().split(/\s+/u).filter(Boolean) ?? [];
  const match = terms.length ? ` AND NOT EXISTS (
        SELECT 1 FROM json_each(?) term WHERE instr(lower(
          json_extract(card,'$.candidate.libraryItemName') || ' ' || json_extract(card,'$.candidate.relativePath') ||
          ' ' || coalesce(json_extract(card,'$.actor'),'') ||
          ' #' || json_extract(card,'$.candidate.code') || ' ' || json_extract(card,'$.note') ||
          ' ' || (SELECT coalesce(group_concat(value,' '),'') FROM json_each(card,'$.tags'))
        ), lower(term.value))=0)` : '';
  return { group, match, args: terms.length ? [JSON.stringify(terms)] : [] };
}

type Allowed = (file: string) => boolean;
type Collection = NonNullable<ArsenalCollectionResult['selected']>;
const fold = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name;
const same = (a: string, b: string) => fold(a) === fold(b);

function liveRoot(directory: string, allowed: Allowed) {
  const lexical = path.resolve(directory);
  try {
    if (!allowed(lexical) || !lstatSync(lexical).isDirectory()) return;
    const canonical = realpathSync.native(lexical);
    // Do not register a lexical alias as a second source or lose restrictions
    // attached to its descendants when persisting the canonical root.
    if (same(lexical, canonical) && allowed(canonical)) return canonical;
  } catch { /* A disconnected/restricted source is omitted, never recreated. */ }
}

function visibleCard(root: string, relative: string, allowed: Allowed) {
  const file = path.resolve(root, relative);
  try {
    if (!allowed(root) || !isLibraryDescendant(root, file) || !allowed(file)) return false;
    // Metadata-only. Never open or realpath the leaf (which may be cloud-only).
    const parent = realpathSync.native(path.dirname(file));
    const canonical = path.join(parent, path.basename(file));
    return same(file, canonical) && allowed(canonical) && lstatSync(file).isFile();
  } catch { return false; }
}

function rowCollection(row: Record<string, unknown>): Collection {
  return ArsenalCollectionSchema.parse({ id: row.id, name: row.name, group: row.category, query: row.query });
}

/** Collections own references only; the existing choices table retains cards, labels and pixels. */
export function runArsenalCollections(db: DatabaseSync, directory: string, action: ArsenalCollectionAction, allowed: Allowed): ArsenalCollectionResult {
  const current = liveRoot(directory, allowed);
  const empty = (): ArsenalCollectionResult => ({ kind: 'collections', collections: [], rows: [], next: null });
  if (!current) {
    if (action.type === 'collections') return empty();
    throw new ShelfNotice('集合当前不可访问。');
  }
  const rootCurrent = (root: string) => {
    const actual = liveRoot(root, allowed);
    return actual !== undefined && same(root, actual);
  };
  const select = db.prepare('SELECT id,name,category,query FROM cross_collections WHERE id=?');
  const roots = db.prepare('SELECT DISTINCT root FROM cross_collection_members WHERE collection=? ORDER BY root');
  const permitted = (id: string) => roots.all(id).some(row => rootCurrent(String(row.root)));
  const listing = () => db.prepare('SELECT c.id,c.name,c.category,c.query FROM cross_collections c ' +
    'WHERE EXISTS(SELECT 1 FROM cross_collection_members m WHERE m.collection=c.id AND m.root=?) ORDER BY c.rowid DESC LIMIT 96')
    .all(current).map(rowCollection);
  if (action.type === 'collections') return { ...empty(), collections: listing() };

  const id = action.type === 'collection-create' ? randomUUID() : action.id;
  if (action.type !== 'collection-create' && !permitted(id)) throw new ShelfNotice('集合当前不可访问。');
  if (action.type === 'collection-create' || action.type === 'collection-add') {
    const membership = action.membership;
    const ids = membership.mode === 'dynamic' ? [''] : [...new Set(membership.ids)];
    if (membership.mode === 'explicit') {
      const lookup = db.prepare('SELECT card FROM choices WHERE root=? AND id=?');
      if (ids.some(cardId => {
        const row = lookup.get(current, cardId);
        return !row || !visibleCard(current, ArsenalCardSchema.parse(JSON.parse(String(row.card))).candidate.relativePath, allowed);
      })) throw new ShelfNotice('候选不在当前授权素材目录。');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      if (action.type === 'collection-create') db.prepare('INSERT INTO cross_collections VALUES(?,?,?,?)')
        .run(id, action.name, action.group, action.query);
      const insert = db.prepare('INSERT OR IGNORE INTO cross_collection_members VALUES(?,?,?)');
      for (const card of ids) insert.run(id, current, card);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  const found = select.get(id);
  if (!found) throw new ShelfNotice('集合当前不可访问。');
  const selected = rowCollection(found);
  const offset = action.type === 'collection-read' ? action.offset ?? 0 : 0;
  const visibleRoots = roots.all(id).map(row => String(row.root)).filter(rootCurrent);
  const { group, match, args } = literalShelfFilter(selected.group, selected.query);
  const rows: ArsenalCollectionResult['rows'] = [];
  let skipped = 0;
  for (const root of visibleRoots) {
    const dynamic = !!db.prepare("SELECT 1 FROM cross_collection_members WHERE collection=? AND root=? AND card=''").get(id, root);
    const matches = dynamic ? '(' + ('1=1' + group + match) + ')' : '0';
    const explicit = 'EXISTS(SELECT 1 FROM cross_collection_members m WHERE m.collection=? AND m.root=choices.root AND m.card=choices.id)';
    const search = db.prepare('SELECT card, ' + explicit + ' AS explicit, ' + matches +
      ' AS dynamic FROM choices WHERE root=? AND (' + explicit + ' OR ' + matches + ') ORDER BY rowid DESC');
    const bindArgs = dynamic ? args : [];
    for (const row of search.iterate(id, ...bindArgs, root, id, ...bindArgs)) {
      const card = ArsenalCardSchema.parse(JSON.parse(String(row.card)));
      if (!visibleCard(root, card.candidate.relativePath, allowed)) continue;
      if (skipped++ < offset) continue;
      rows.push({ root, currentRoot: same(root, current), card, explicit: !!row.explicit, dynamic: !!row.dynamic });
      if (rows.length === 49) break;
    }
    if (rows.length === 49) break;
  }
  return { kind: 'collections', collections: listing(), selected, rows: rows.slice(0, 48),
    next: rows.length > 48 ? offset + 48 : null };
}
