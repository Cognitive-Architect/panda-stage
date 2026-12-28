import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ActorTrialRecordSchema, type ActorTrialRecord, type ArsenalShelfAction } from '../../shared/fla-library-api';
import { HashService } from '../services/HashService';
import { matchesSelectedSourceSync, selectedSourceVersion, splitSelectedSourceVersion } from '../services/selected-source-version';
import { isLibraryDescendant } from './desktop-automation-library-index';
import { openLibraryRoot, resolveLibraryContainedMetadata, resolveLibrarySource } from './desktop-automation-library';
import { ShelfNotice, supportsSingleContainerActorProof } from './arsenal-shelf-records';

type Action = Extract<ArsenalShelfAction, { type: 'actor-trials' | 'actor-trial-feedback' }>;
const key = (item: Action['anchor']) => JSON.stringify([item.relativePath, item.archiveEntry ?? null, item.libraryItemName]);
// All native outcomes are written by the trusted rehearsal owner, never by a
// renderer/Agent command accepting a caller's claimed success.
export async function recordActorTrial(db: DatabaseSync, directory: string, selected: {
  sourcePath: string; sourceVersion: string; sourceDigest?: string; archiveEntry?: string;
  libraryItemName: string; sourceTimelineIndex?: number;
}, evidence: Pick<ActorTrialRecord, 'jobId' | 'previewId' | 'sequenceId' | 'range' | 'outcome' | 'fps'>, signal: AbortSignal) {
  if (!selected.sourceDigest || selected.sourceTimelineIndex !== undefined) return false;
  const root = await openLibraryRoot(directory);
  if (!isLibraryDescendant(root, selected.sourcePath)) return false;
  const source = { relativePath: path.relative(root, selected.sourcePath).split(path.sep).join('/'),
    sourceVersion: selected.sourceVersion, archiveEntry: selected.archiveEntry, libraryItemName: selected.libraryItemName };
  if (!supportsSingleContainerActorProof(source)) return false;
  const resolved = await resolveLibrarySource({ root, ...source, expectedSource: source.sourceVersion }, true, new HashService(), signal);
  signal.throwIfAborted();
  if (resolved.reason || resolved.kind !== 'fla' || resolved.source !== selected.sourcePath ||
      splitSelectedSourceVersion(resolved.selectedVersion).digest !== selected.sourceDigest ||
      !matchesSelectedSourceSync(resolved.source, selectedSourceVersion(resolved.before), resolved.source)) return false;
  const record = ActorTrialRecordSchema.parse({ id: randomUUID(), source, sourceDigest: selected.sourceDigest,
    ...evidence, recordedAt: Date.now(), feedback: [] });
  db.prepare('INSERT INTO actor_trials(id,root,source_key,record) VALUES(?,?,?,?)').run(record.id, root, key(source), JSON.stringify(record));
  return true;
}

export async function runActorTrials(db: DatabaseSync, directory: string, action: Action,
  enteredBy: 'agent' | 'director', allowed: (file: string) => boolean) {
  const signal = new AbortController().signal;
  if (!allowed(path.resolve(directory))) throw new ShelfNotice('当前素材不可读取。');
  const root = await openLibraryRoot(directory);
  const source = action.anchor;
  const pieces = source.relativePath.split('/');
  if (pieces.some(part => !part || part === '.' || part === '..' || /[\\:\0]/u.test(part))) throw new ShelfNotice('素材路径无效。');
  const requested = path.join(root, source.relativePath);
  if (!isLibraryDescendant(root, requested) || !allowed(requested)) throw new ShelfNotice('当前素材不可读取。');
  // No directory scan or decode: inspect only the selected version, and never
  // infer success from a similar filename or actor label.
  const existing = db.prepare('SELECT 1 FROM actor_trials WHERE root=? AND source_key=? LIMIT 1').get(root, key(source));
  const supportsProof = supportsSingleContainerActorProof(source);
  const needsCheck = existing || action.type === 'actor-trial-feedback';
  const absentOnly = (error: unknown) => {
    // A removed material does not erase previously observed receipts. Other
    // failures (including unsafe symlink traversal and permission errors)
    // must not be interpreted as ordinary absent media.
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  };
  const candidate = { root, ...source, expectedSource: source.sourceVersion };
  const pin = supportsProof && needsCheck ? await resolveLibrarySource(candidate, true, new HashService(), signal, allowed).catch(absentOnly) : undefined;
  // A legacy expanded receipt may still be read, but no implicit bundle
  // availability/content read or current version proof is attempted.
  const historical = !supportsProof && needsCheck ? await resolveLibraryContainedMetadata(candidate, allowed).catch(absentOnly) : undefined;
  if (!allowed(path.resolve(directory)) || !allowed(requested) || pin?.reason === 'AGENT_PREVIEW_DISABLED' ||
      pin && !pin.reason && !allowed(pin.source) || historical?.reason ||
      historical && (!allowed(historical.source) ||
        !matchesSelectedSourceSync(requested, selectedSourceVersion(historical.before), historical.source)))
    throw new ShelfNotice('当前素材不可读取。');
  const digest = pin && !pin.reason && pin.kind === 'fla' &&
    matchesSelectedSourceSync(requested, selectedSourceVersion(pin.before), pin.source)
    ? splitSelectedSourceVersion(pin.selectedVersion).digest : undefined;
  const isCurrent = (row: ActorTrialRecord) => !row.importedFrom && !!digest && row.source.sourceVersion === source.sourceVersion && row.sourceDigest === digest;
  if (action.type === 'actor-trial-feedback') {
    const row = db.prepare('SELECT record FROM actor_trials WHERE root=? AND source_key=? AND id=?').get(root, key(source), action.id);
    const record = row && ActorTrialRecordSchema.parse(JSON.parse(String(row.record)));
    if (!record || !isCurrent(record)) throw new ShelfNotice('试演版本已变化，需要重新核对。');
    if (record.feedback.length >= 8) throw new ShelfNotice('已达到本次试演反馈上限。');
    record.feedback.push({ note: action.note, enteredBy, recordedAt: Date.now() });
    db.prepare('UPDATE actor_trials SET record=? WHERE root=? AND id=?').run(JSON.stringify(record), root, record.id);
  }
  const offset = action.type === 'actor-trials' ? action.offset ?? 0 : 0;
  const rows = db.prepare('SELECT record FROM actor_trials WHERE root=? AND source_key=? ORDER BY rowid DESC LIMIT 25 OFFSET ?')
    .all(root, key(source), offset).map(row => ActorTrialRecordSchema.parse(JSON.parse(String(row.record))));
  return { kind: 'actor-trials' as const, items: rows.slice(0, 24).map(row => ({ ...row,
    version: isCurrent(row) ? 'current' as const : 'needs-recheck' as const })), next: rows.length > 24 ? offset + 24 : null };
}
