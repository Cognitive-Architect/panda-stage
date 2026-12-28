import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ArsenalTaxonomyMappingSchema, type ArsenalTaxonomyMapping, type ArsenalShelfAction } from '../../shared/fla-library-api';
import { ShelfNotice } from './arsenal-shelf-records';

type Change = Extract<ArsenalShelfAction, { type: 'taxonomy-add' | 'taxonomy-remove' }>;
const fold = (s: string) => s.trim().replace(/[A-Z]/gu, c => c.toLowerCase());

export function taxonomyMappings(db: DatabaseSync, root: string) {
  return db.prepare('SELECT id,category,term,relation FROM taxonomy_mappings WHERE root=? ORDER BY rowid').all(root)
    .map(row => ArsenalTaxonomyMappingSchema.parse(row));
}

export function changeTaxonomy(db: DatabaseSync, root: string, action: Change) {
  if (action.type === 'taxonomy-remove') {
    db.prepare('DELETE FROM taxonomy_mappings WHERE root=? AND id=?').run(root, action.id);
  } else {
    const { category, term, relation } = action.mapping;
    if (fold(category) === fold(term)) throw new ShelfNotice('请选择两个不同的分类词。');
    const rows = taxonomyMappings(db, root);
    const existing = rows.find(row => [row.category, row.term].some(x => fold(x) === fold(category)) &&
      [row.category, row.term].some(x => fold(x) === fold(term)));
    if (existing && existing.relation !== relation) throw new ShelfNotice('请先移除原来的词义关系。');
    if (!existing) {
      if (rows.length >= 128) throw new ShelfNotice('本目录分类词关系已满，请先移除不用的关系。');
      db.prepare('INSERT INTO taxonomy_mappings(id,root,category,term,relation) VALUES(?,?,?,?,?)')
        .run(randomUUID(), root, category, term, relation);
    }
  }
  return taxonomyMappings(db, root);
}

// Direct, reversible relations only. A near word never silently joins synonym
// groups, and no transitive chain changes the meaning of a saved card.
export function taxonomyExpansions(rows: ArsenalTaxonomyMapping[], query: string, relation: 'synonym' | 'related') {
  const key = fold(query);
  const words = new Map<string, string>();
  for (const row of rows) {
    if (row.relation !== relation) continue;
    const word = fold(row.category) === key ? row.term : fold(row.term) === key ? row.category : undefined;
    if (word) words.set(fold(word), word);
  }
  return Array.from(words.values());
}
