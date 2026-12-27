import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ArsenalTransfer } from '../../shared/desktop-automation-api';
import type { ArsenalCard } from '../../shared/fla-library-api';
import { HashService } from '../services/HashService';
import { splitSelectedSourceVersion } from '../services/selected-source-version';
import { actorKey, keyFor, sameSymbol, savedShelf, type ShelfRecords } from './arsenal-shelf-records';
import { librarySymbolCode, openLibraryRoot, resolveLibrarySource } from './desktop-automation-library';

type Reason = 'missing' | 'changed' | 'conflicts' | 'unverified';
type Issue = { id: string; relativePath: string; name: string; archiveEntry?: string; reason: Reason };

async function locate(root: string, candidate: ArsenalCard['candidate'], hashes: HashService, signal: AbortSignal) {
  try {
    const { relativePath, archiveEntry } = candidate;
    const result = await resolveLibrarySource({ root, relativePath, archiveEntry }, 'relocate', hashes, signal);
    if (result.reason === 'AMBIGUOUS_MEMBER') return 'conflicts' as const;
    if (result.reason === 'MISSING_MEMBER') return 'missing' as const;
    if (result.reason || !result.selectedVersion) return 'unverified' as const;
    return { source: result.source, sourceVersion: result.sourceVersion,
      digest: splitSelectedSourceVersion(result.selectedVersion).digest };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' as const : 'unverified' as const;
  }
}

// Each inserted row is independent and idempotent. A stopped copy can be
// retried without deleting either shelf or overriding destination decisions.
export async function transferShelf(db: DatabaseSync, directory: string, action: ArsenalTransfer, signal = new AbortController().signal) {
  const records = await savedShelf(db, directory, action.ids);
  return copyVerified(db, records, action, signal);
}

async function copyVerified(db: DatabaseSync, records: ShelfRecords, action: ArsenalTransfer, signal: AbortSignal) {
  const dest = await openLibraryRoot(action.destination);
  const offset = action.issueOffset ?? 0;
  const report = { total: records.items.length, matched: 0, added: 0, existing: 0, missing: 0, changed: 0,
    conflicts: 0, unverified: 0, filters: 0, issues: [] as Issue[], next: null as number | null };
  let problems = 0;
  const issue = (card: ArsenalCard, reason: Reason) => {
    report[reason]++;
    if (problems++ < offset) return;
    if (report.issues.length >= 48) { report.next = offset + 48; return; }
    const { libraryItemName: name, archiveEntry, relativePath } = card.candidate;
    report.issues.push({ id: card.id, relativePath, name, archiveEntry, reason });
  };
  const hashes = new HashService();
  const files = new Map<string, Awaited<ReturnType<typeof locate>>>();
  const existing = db.prepare('SELECT 1 FROM choices WHERE root=? AND identity=?');
  const otherActor = db.prepare("SELECT 1 FROM choices WHERE " + sameSymbol + " AND json_extract(card,'$.actor') IS NOT ? LIMIT 1");
  const insert = db.prepare('INSERT OR IGNORE INTO choices(id,root,identity,card,image) VALUES(?,?,?,?,?)');
  for (const item of records.items) {
    signal.throwIfAborted();
    const { card, digest } = item;
    if (!digest) { issue(card, 'unverified'); continue; }
    const { relativePath, archiveEntry, libraryItemName } = card.candidate;
    const key = JSON.stringify([relativePath, archiveEntry]);
    const file = files.get(key) ?? await locate(dest, card.candidate, hashes, signal);
    signal.throwIfAborted();
    files.set(key, file);
    if (typeof file === 'string') { issue(card, file); continue; }
    if (file.digest !== digest) { issue(card, 'changed'); continue; }
    const { sourceVersion } = file;
    const candidate = { relativePath, archiveEntry, libraryItemName, sourceVersion,
      code: librarySymbolCode(file.source, sourceVersion, libraryItemName) };
    const identity = keyFor(candidate, card.frameIndex, digest);
    if (existing.get(dest, identity)) { report.existing++; continue; }
    if (existing.get(dest, keyFor(candidate, card.frameIndex)) ||
        otherActor.get(dest, actorKey(candidate, libraryItemName), card.actor ?? null)) {
      issue(card, 'conflicts');
      continue;
    }
    if (action.apply) {
      const image = item.cover();
      if (!image) { issue(card, 'conflicts'); continue; }
      const moved = { ...card, id: randomUUID(), candidate };
      if (!insert.run(moved.id, dest, identity, JSON.stringify(moved), image).changes) { issue(card, 'conflicts'); continue; }
      report.added++;
    }
    report.matched++;
  }
  signal.throwIfAborted();
  const addFilter = db.prepare('INSERT OR IGNORE INTO saved_filters(id,root,category,query) VALUES(?,?,?,?)');
  const hasFilter = db.prepare('SELECT 1 FROM saved_filters WHERE root=? AND category=? AND query=?');
  for (const filter of records.filters) {
    if (hasFilter.get(dest, filter.group, filter.query)) continue;
    if (action.apply) addFilter.run(randomUUID(), dest, filter.group, filter.query);
    report.filters++;
  }
  return report;
}
