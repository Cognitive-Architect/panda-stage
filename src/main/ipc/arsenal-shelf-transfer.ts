import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ArsenalTransfer } from '../../shared/desktop-automation-api';
import type { ArsenalCard, ArsenalTransferReport } from '../../shared/fla-library-api';
import { backupShelf, restoreShelf, sample, shelfSnapshotVersion } from './arsenal-shelf-backup';
import { HashService } from '../services/HashService';
import { splitSelectedSourceVersion } from '../services/selected-source-version';
import { actorKey, keyFor, sameSymbol, savedShelf, type ShelfRecords, type ShelfRecord, ShelfNotice } from './arsenal-shelf-records';
import { libraryTargetCode, openLibraryRoot, resolveLibrarySource } from './desktop-automation-library';

type Reason = 'missing' | 'changed' | 'conflicts' | 'unverified';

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
  const report: ArsenalTransferReport = { total: 0, matched: 0, added: 0, existing: 0, missing: 0, changed: 0,
    conflicts: 0, unverified: 0, filters: 0, issues: [], next: null, bytes: 0, samples: [], detached: 0, damaged: 0 };
  if (action.type === 'restore') {
    const dest = await openLibraryRoot(directory);
    return restoreShelf(action, report, signal, (items, filters) => copyShelf(db, dest, items, filters, action, signal, report));
  }
  const records = await savedShelf(db, directory, action.ids);
  if (action.type === 'backup') return backupShelf(records, action, report, signal);
  report.sourceVersion = shelfSnapshotVersion(records, signal);
  if (action.apply && action.expectedSourceVersion && report.sourceVersion !== action.expectedSourceVersion)
    throw new ShelfNotice('选集已变化，请重新预览。');
  const dest = await openLibraryRoot(action.destination);
  await copyShelf(db, dest, records.items, records.filters, action, signal, report);
  return report;
}

async function copyShelf(db: DatabaseSync, dest: string, items: AsyncIterable<ShelfRecord> | ShelfRecord[],
  filters: ShelfRecords['filters'], action: ArsenalTransfer, signal: AbortSignal, report: ArsenalTransferReport) {
  const offset = action.issueOffset ?? 0;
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
  for await (const item of items) {
    signal.throwIfAborted();
    const { card, digest } = item;
    sample(report, card, report.total++, action.sampleOffset);
    const { relativePath, archiveEntry, libraryItemName, sourceTimelineIndex } = card.candidate;
    const key = JSON.stringify([relativePath, archiveEntry]);
    const file = digest ? files.get(key) ?? await locate(dest, card.candidate, hashes, signal) : 'unverified';
    signal.throwIfAborted();
    if (digest) files.set(key, file);
    const detached = typeof file === 'string' || file.digest !== digest;
    let candidate: ArsenalCard['candidate'];
    if (detached) {
      // A backup may be the only copy of the artwork notes. Keep these
      // browsable without treating its metadata or cover as a live source.
      issue(card, typeof file === 'string' ? file : 'changed');
      if (action.type !== 'restore') continue;
      candidate = { relativePath, archiveEntry, libraryItemName, sourceTimelineIndex,
        sourceVersion: 'shelf:' + card.candidate.code, code: card.candidate.code };
    } else {
      candidate = { relativePath, archiveEntry, libraryItemName, sourceTimelineIndex, sourceVersion: file.sourceVersion,
        code: libraryTargetCode(file.source, file.sourceVersion, libraryItemName, sourceTimelineIndex) };
    }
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
    if (detached) report.detached++;
    else report.matched++;
  }
  signal.throwIfAborted();
  const addFilter = db.prepare('INSERT OR IGNORE INTO saved_filters(id,root,category,query) VALUES(?,?,?,?)');
  const hasFilter = db.prepare('SELECT 1 FROM saved_filters WHERE root=? AND category=? AND query=?');
  for (const filter of filters) {
    if (hasFilter.get(dest, filter.group, filter.query)) continue;
    if (action.apply) addFilter.run(randomUUID(), dest, filter.group, filter.query);
    report.filters++;
  }
}
