import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { ArsenalTransfer } from '../../shared/desktop-automation-api';
import { ArsenalCardSchema, type ArsenalCard, type ArsenalTransferReport } from '../../shared/fla-library-api';
import { backupShelf, restoreShelf, sample, shelfSnapshotVersion } from './arsenal-shelf-backup';
import { HashService } from '../services/HashService';
import { matchesSelectedSourceSync, splitSelectedSourceVersion } from '../services/selected-source-version';
import { actorHistory, actorIdentityKey, actorTargetKey, createTransferActorPlan, keyFor, sameActorSource, savedShelf, type ShelfRecords, type ShelfRecord, type TransferActorPlan, ShelfNotice } from './arsenal-shelf-records';
import { outerZipVersion } from '../services/fla-library-zip';
import { libraryTargetCode, openLibraryRoot, resolveLibrarySource } from './desktop-automation-library';
import { collectShelfKnowledge, copyShelfKnowledge, knowledgeReport, knowledgeSourceInventory, selectDossierHandoff, type PortableKnowledge } from './arsenal-shelf-knowledge';
import { identifyLibrarySource } from './desktop-automation-library-index';

export type ShelfTransferAuthorization = (file: string, covers?: boolean, subtree?: boolean) => void;
// Set by the native picker from its own reviewed selection. The automation
// transfer contract deliberately has no option for overriding a local edit.
type TransferAction = ArsenalTransfer & { correctionPriorId?: string };

type Reason = 'missing' | 'changed' | 'conflicts' | 'unverified';

// Match the formal directory identity used for retained native operations.
// A spelling alone is not a pin: an allowed directory can be replaced by a
// different, also allowed junction between two selected-file reads.
const destinationChanged = () => new ShelfNotice('目标目录已变化，迁移停止；先前已完成的独立记录保留，请重新预览。');
const fold = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;

// The fingerprint contains no path or raw filesystem identifiers. Directory
// mtime changes during normal use; canonical path + stable object identity
// deliberately do not bind those unrelated mutations. Use the native
// resolver, like the async root selection: the JS resolver can retain
// Windows 8.3 aliases even when the directory itself has not changed.
function destinationVersion(requested: string, canonical: string) {
  try {
    const stat = lstatSync(canonical, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || fold(realpathSync.native(requested)) !== fold(canonical))
      throw destinationChanged();
    return createHash('sha256').update(JSON.stringify([fold(canonical), stat.dev.toString(), stat.ino.toString(),
      stat.birthtimeNs.toString()])).digest('hex');
  } catch { throw destinationChanged(); }
}

export function pinDestination(requested: string, canonical: string, expected?: string) {
  const version = destinationVersion(requested, canonical);
  if (expected && version !== expected) throw destinationChanged();
  return { version, check: () => {
    if (destinationVersion(requested, canonical) !== version) throw destinationChanged();
  } };
}

// Opening a copied shelf must still refer to the directory just copied.
export function checkShelfDestination(requested: string, expected: string) {
  try {
    if (destinationVersion(requested, realpathSync.native(requested)) !== expected) throw destinationChanged();
  } catch { throw destinationChanged(); }
}


async function locate(root: string, candidate: ArsenalCard['candidate'], hashes: HashService, signal: AbortSignal, authorize?: (file: string) => void) {
  try {
    const { relativePath, archiveEntry } = candidate;
    authorize?.(path.resolve(root, relativePath));
    const result = await resolveLibrarySource({ root, relativePath, archiveEntry }, 'relocate', hashes, signal,
      authorize && (file => { authorize(file); return true; }));
    if (result.reason === 'AMBIGUOUS_MEMBER') return 'conflicts' as const;
    if (result.reason === 'MISSING_MEMBER') return 'missing' as const;
    if (result.reason || !result.selectedVersion) return 'unverified' as const;
    authorize?.(result.source);
    return { source: result.source, sourceVersion: result.sourceVersion,
      digest: splitSelectedSourceVersion(result.selectedVersion).digest };
  } catch (error) {
    if (error instanceof ShelfNotice) throw error;
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' as const : 'unverified' as const;
  }
}

// Each inserted row is independent and idempotent. A stopped copy can be
// retried without deleting either shelf or overriding destination decisions.
export async function transferShelf(db: DatabaseSync, directory: string, action: TransferAction,
  signal = new AbortController().signal, authorize?: ShelfTransferAuthorization, assertStore?: () => void) {
  if (action.correctionPriorId && (authorize || action.type !== 'restore' || !action.apply || action.knowledgeDossierIds?.length !== 1))
    throw new ShelfNotice('仅可在工作台核对一组档案后采用来件。');
  if (action.knowledgeOnly && (!action.includeKnowledge || action.ids))
    throw new ShelfNotice('仅辅助知识不能与所选卡片混合。');
  if (action.type === 'backup' && ((action.knowledgeHandoff && (!action.includeKnowledge || !action.knowledgeOnly || action.ids)) ||
      (action.knowledgeDossierIds && (!action.knowledgeHandoff || !action.knowledgeDossierIds.length ||
        action.knowledgeDossierIds.length > 48 || new Set(action.knowledgeDossierIds).size !== action.knowledgeDossierIds.length)) ||
      (action.knowledgeHandoff && action.apply && (!action.knowledgeDossierIds?.length || !action.expectedSourceVersion))))
    throw new ShelfNotice('知识交接须先选定并预览完整档案，不能直接保存全部记录。');
  if (action.type === 'restore' && action.knowledgeDossierIds &&
      (!action.knowledgeOnly || !action.includeKnowledge || action.ids ||
        (action.apply && (!action.expectedSourceVersion || !action.expectedDestinationVersion))))
    throw new ShelfNotice('定向知识恢复须先预览仅辅助知识，并同时核对备份与目标版本。');
  // An explicit fresh transfer may revalidate from scratch. A confirmation
  // of an earlier preview must carry both pins; a legacy source-only request
  // cannot silently adopt a different directory under the selected pathname.
  if (action.type !== 'backup' && action.apply &&
      (Boolean(action.expectedSourceVersion) !== Boolean(action.expectedDestinationVersion)))
    throw new ShelfNotice('迁移或恢复须同时核对来源和目标版本，请重新预览。');
  const report: ArsenalTransferReport = { total: 0, matched: 0, added: 0, existing: 0, missing: 0, changed: 0,
    conflicts: 0, unverified: 0, filters: 0, issues: [], next: null, bytes: 0, samples: [], detached: 0, damaged: 0 };
  if (action.includeKnowledge) report.knowledge = knowledgeReport();
  const sourceCovers = action.type !== 'restore';
  let canonical = directory, destCanonical = action.type === 'relocate' ? action.destination : directory;
  let checkDestination: (() => void) | undefined;
  const check = () => {
    signal.throwIfAborted(); assertStore?.();
    authorize?.(directory, sourceCovers, true);
    authorize?.(canonical, sourceCovers, true);
    if (action.type === 'relocate') {
      authorize?.(action.destination, false, true);
      authorize?.(destCanonical, false, true);
    }
    checkDestination?.();
  };
  check();
  // Resolve and pin before awaiting any source records. The native preview
  // passes this same fingerprint on confirmation; never adopt a replacement
  // directory simply because it now occupies the same selected pathname.
  if (action.type !== 'backup') {
    const requested = action.type === 'restore' ? directory : action.destination;
    const dest = destCanonical = await openLibraryRoot(requested);
    if (action.type === 'restore') canonical = dest;
    const pin = pinDestination(requested, dest, action.apply ? action.expectedDestinationVersion : undefined);
    report.destinationVersion = pin.version;
    checkDestination = pin.check;
    check();
  }
  if (action.type === 'restore') {
    const dest = destCanonical;
    const restored = await restoreShelf(action, report, signal, (items, filters, checkSource, knowledge, actors) => copyShelf(db, dest, items, filters, knowledge, actors, action, signal, report, () => { check(); checkSource(); }, authorize),
      authorize && ((file, covers) => { check(); authorize(file, covers); }), assertStore);
    check();
    return restored;
  }
  const records = await savedShelf(db, directory, action.ids, (authorize || assertStore) ? (root => { canonical = root; check(); }) : undefined, action.includeKnowledge, action.knowledgeOnly);
  let knowledge = action.includeKnowledge && !action.ids ? collectShelfKnowledge(db, records.root, action.type === 'backup' && action.knowledgeHandoff ? 'handoff' : 'backup') : [];
  if (!records.items.length && !records.filters.length && !knowledge.length) throw new ShelfNotice('原目录没有可迁移的选集。');
  check();
  if (action.type === 'backup') {
    if (action.knowledgeHandoff) {
      knowledge = await selectDossierHandoff(knowledge, records.root, action.knowledgeDossierIds, action.sampleOffset ?? 0,
        action.knowledgeSourceOffset ?? 0, report, signal, check,
        authorize && (file => { check(); authorize(file, true); }));
      if (action.apply && !knowledge.length)
        throw new ShelfNotice('所选档案没有已核对的原件，暂不能保存交接包。');
    } else if (report.knowledge) report.knowledgeSources = knowledgeSourceInventory(knowledge, action.knowledgeSourceOffset);
    const backedUp = await backupShelf(records, knowledge, action, report, signal,
      authorize && ((file, covers) => { check(); authorize(file, covers); }), assertStore);
    check();
    return backedUp;
  }
  report.sourceVersion = shelfSnapshotVersion(records, signal, knowledge);
  if (action.apply && action.expectedSourceVersion && report.sourceVersion !== action.expectedSourceVersion)
    throw new ShelfNotice('选集已变化，请重新预览。');
  check();
  const actors = createTransferActorPlan();
  for (const item of records.items) { signal.throwIfAborted(); actors.add(item); }
  await copyShelf(db, destCanonical, records.items, records.filters, knowledge, actors, action, signal, report, check, authorize);
  check();
  return report;
}

async function copyShelf(db: DatabaseSync, dest: string, items: AsyncIterable<ShelfRecord> | ShelfRecord[],
  filters: ShelfRecords['filters'], knowledge: readonly PortableKnowledge[], actors: TransferActorPlan, action: TransferAction, signal: AbortSignal, report: ArsenalTransferReport,
  check: () => void, authorize?: ShelfTransferAuthorization) {
  check();
  const offset = action.issueOffset ?? 0;
  let problems = 0;
  type Problem = ArsenalTransferReport['issues'][number];
  const addProblem = (row: Problem) => {
    if (problems++ < offset) return;
    if (report.issues.length >= 48) { report.next = offset + 48; return; }
    report.issues.push(row);
  };
  const issue = (card: ArsenalCard, reason: Reason, conflict?: Extract<Problem, { id: string }>['conflict'], local?: ArsenalCard) => {
    report[reason]++;
    const { libraryItemName: name, archiveEntry, relativePath } = card.candidate;
    addProblem({ id: card.id, relativePath, name, archiveEntry, reason, frameIndex: card.frameIndex, ...(conflict ? { conflict } : {}),
      ...(local && { incomingActor: card.actor ?? null, localActor: local.actor ?? null }) });
  };
  const hashes = new HashService();
  // Only a consecutive run can reuse its pin. Returning to A after an
  // awaited B (or streamed restore record) must hash the actual A again.
  let last: { key: string; file: Awaited<ReturnType<typeof locate>> } | undefined;
  const current = (file: Awaited<ReturnType<typeof locate>>, relativePath: string) =>
    typeof file !== 'string' && !file.sourceVersion.startsWith('xfl:') && matchesSelectedSourceSync(path.resolve(dest, relativePath),
      file.sourceVersion.startsWith('zip:') ? outerZipVersion(file.sourceVersion) : file.sourceVersion, file.source);
  const authorizeTarget = authorize && ((file: string) => { check(); authorize(file); });
  const existing = db.prepare('SELECT id,card,actor_history FROM choices WHERE root=? AND identity=?');
  const fillHistory = db.prepare('UPDATE choices SET actor_history=? WHERE root=? AND id=? AND actor_history IS ? AND card=?');
  const assignedActor = db.prepare('SELECT 1 FROM choices WHERE ' + sameActorSource + ' LIMIT 1');
  const otherActor = db.prepare("SELECT 1 FROM choices WHERE " + sameActorSource + " AND json_extract(card,'$.actor') IS NOT ? LIMIT 1");
  const insert = db.prepare('INSERT OR IGNORE INTO choices(id,root,identity,card,image,actor_history) VALUES(?,?,?,?,?,?)');
  for await (const item of items) {
    check();
    const { card, digest, history } = item;
    if (history && report.knowledge) report.knowledge.actorHistory++;
    sample(report, card, report.total++, action.sampleOffset);
    const { relativePath, archiveEntry, libraryItemName, sourceTimelineIndex } = card.candidate;
    const key = JSON.stringify([relativePath, archiveEntry]);
    // A bundle's DOMDocument is not its complete content/permission pin:
    // other XML and assets could change independently. Until the formal
    // owner can prove them all, do not probe or reopen expanded targets.
    const expanded = identifyLibrarySource(relativePath).extension === 'xfl' || card.candidate.sourceVersion.startsWith('xfl:');
    let file = digest && !expanded ? action.type !== 'restore' && last?.key === key && typeof last.file !== 'string' &&
      current(last.file, relativePath) ? last.file
      : await locate(dest, card.candidate, hashes, signal, authorizeTarget) : 'unverified';
    check();
    if (typeof file !== 'string') {
      authorizeTarget?.(file.source);
      if (!current(file, relativePath)) file = 'unverified';
    }
    last = { key, file };
    const detached = typeof file === 'string' || file.digest !== digest;
    let candidate: ArsenalCard['candidate'];
    if (typeof file === 'string' || file.digest !== digest) {
      // A backup may be the only copy of the artwork notes. Keep these
      // browsable without treating its metadata or cover as a live source.
      issue(card, typeof file === 'string' ? file : 'changed');
      if (action.type !== 'restore') { if (history && report.knowledge) report.knowledge.pending++; continue; }
      candidate = { relativePath, archiveEntry, libraryItemName, sourceTimelineIndex,
        sourceVersion: 'shelf:' + card.candidate.code, code: card.candidate.code };
    } else {
      candidate = { relativePath, archiveEntry, libraryItemName, sourceTimelineIndex, sourceVersion: file.sourceVersion,
        code: libraryTargetCode(file.source, file.sourceVersion, libraryItemName, sourceTimelineIndex) };
    }
    const identity = keyFor(candidate, card.frameIndex, digest);
    check();
    // Competing records for exactly one frame have no unique source choice,
    // including when an existing destination card could receive its history.
    // Never let the first incoming record supply that card's missing history.
    if (actors.duplicate(identity)) {
      issue(card, 'conflicts', 'duplicate-frame');
      if (history && report.knowledge) report.knowledge.conflicts++;
      continue;
    }
    const present = existing.get(dest, identity);
    if (present) {
      report.existing++;
      const local = ArsenalCardSchema.parse(JSON.parse(String(present.card)));
      if ((local.actor ?? null) !== (card.actor ?? null)) {
        issue(card, 'conflicts', 'existing-actor', local);
        if (history && report.knowledge) report.knowledge.conflicts++;
        continue;
      }
      if (history && report.knowledge) {
        const localHistory = actorHistory(present.actor_history);
        if (JSON.stringify(localHistory) === JSON.stringify(history)) report.knowledge.existing++;
        else if (localHistory.entries.length || localHistory.omitted) report.knowledge.conflicts++;
        else if (action.apply) {
          // A previous cards-only restore may be supplemented. The matched
          // card's identity and current manual label are unchanged, and a
          // local correction history is never overwritten. Reuse the same
          // last synchronous source/destination guards as the new-card path:
          // the director may have changed only the source history while the
          // destination hash was in flight, even returning to the old label.
          check();
          if (!item.cover()) { report.knowledge.conflicts++; continue; }
          check();
          if (!detached && !current(file, relativePath)) { report.knowledge.pending++; continue; }
          if (fillHistory.run(JSON.stringify(history), dest, present.id!, present.actor_history ?? null, present.card!).changes)
            report.knowledge.added++;
          else report.knowledge.conflicts++;
        }
      }
      continue;
    }
    const actorTarget = actorTargetKey(candidate), actorIdentity = actorIdentityKey({ ...card, candidate }, identity);
    // Incoming contradictory labels are not authority to assign an empty
    // actor group. If the target already has a consistent local assignment,
    // only matching incoming frames can proceed.
    const conflict = otherActor.get(dest, actorTarget, actorIdentity, card.actor ?? null) ? 'target-actor' :
      actors.mixed(actorTarget, actorIdentity) && !assignedActor.get(dest, actorTarget, actorIdentity) ? 'incoming-actor' : undefined;
    if (existing.get(dest, keyFor(candidate, card.frameIndex)) || conflict) {
      issue(card, 'conflicts', conflict);
      if (history && report.knowledge) report.knowledge.conflicts++;
      continue;
    }
    if (action.apply) {
      check();
      const image = item.cover();
      if (!image) { issue(card, 'conflicts'); if (history && report.knowledge) report.knowledge.conflicts++; continue; }
      check();
      if (!detached && !current(file, relativePath)) { issue(card, 'unverified'); if (history && report.knowledge) report.knowledge.pending++; continue; }
      const moved = { ...card, id: randomUUID(), candidate };
      if (!insert.run(moved.id, dest, identity, JSON.stringify(moved), image, history && report.knowledge ? JSON.stringify(history) : null).changes) { issue(card, 'conflicts'); if (history && report.knowledge) report.knowledge.conflicts++; continue; }
      report.added++;
      if (history && report.knowledge) report.knowledge.added++;
    }
    if (detached) report.detached++;
    else report.matched++;
  }
  check();
  const addFilter = db.prepare('INSERT OR IGNORE INTO saved_filters(id,root,category,query) VALUES(?,?,?,?)');
  const hasFilter = db.prepare('SELECT 1 FROM saved_filters WHERE root=? AND category=? AND query=?');
  for (const filter of filters) {
    check();
    if (hasFilter.get(dest, filter.group, filter.query)) continue;
    if (action.apply) addFilter.run(randomUUID(), dest, filter.group, filter.query);
    report.filters++;
  }
  check();
  if (report.knowledge) {
    const availability = new Map<string, 'verified' | 'pending'>();
    const selected = !authorize && action.type === 'restore' && action.knowledgeDossierIds?.length === 1
      ? report.knowledgeDossiers?.samples.find(row => row.id === action.knowledgeDossierIds![0]) : undefined;
    if (action.correctionPriorId && !selected) throw new ShelfNotice('所选档案已变化，请重新预览。');
    await copyShelfKnowledge(db, dest, knowledge, action.apply, report.knowledge, addProblem, signal, check, authorizeTarget, availability,
      selected && { selected, priorId: action.correctionPriorId });
    report.knowledgeSources = knowledgeSourceInventory(knowledge, action.knowledgeSourceOffset, availability);
  }
  check();
}
