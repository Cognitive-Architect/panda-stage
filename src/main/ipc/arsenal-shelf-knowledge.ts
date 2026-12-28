import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { ActorTrialRecordSchema, ArsenalMaterialIdentity, ArsenalTaxonomyMappingSchema, MaterialComparison,
  type ActorTrialRecord, type ArsenalMaterialFile, type ArsenalTransferLinkIssue, type ArsenalTransferReport } from '../../shared/fla-library-api';
import { HashService } from '../services/HashService';
import { matchesSelectedSourceSync, selectedSourceVersion, splitSelectedSourceVersion } from '../services/selected-source-version';
import { outerZipVersion } from '../services/fla-library-zip';
import { queryWindowsFileAvailability } from '../services/windows-volume';
import { identifyLibrarySource } from './desktop-automation-library-index';
import { resolveLibraryContainedMetadata, resolveLibrarySource } from './desktop-automation-library';
import { decodeMaterialIdentity, isArsenalMaterialPair, materialIdentityKey } from './arsenal-material-links';
import { changeTaxonomy, taxonomyMappings } from './arsenal-taxonomy';
import { ShelfNotice } from './arsenal-shelf-records';

// Portable knowledge never carries projects, paths outside the selected root,
// permissions, cross-library membership or a claim of a new native proof.
export function portableRelative(value: string) {
  return value.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:\0]/u.test(part));
}
const Material = ArsenalMaterialIdentity.refine(row => portableRelative(row.relativePath) &&
  (!row.archiveEntry || portableRelative(row.archiveEntry)));
const Pair = { source: Material, sourceDigest: z.hash('sha256'), target: Material, targetDigest: z.hash('sha256') };
export const PortableKnowledgeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('taxonomy'), mapping: ArsenalTaxonomyMappingSchema.omit({ id: true }) }),
  z.strictObject({ kind: z.literal('links'), ...Pair, detached: z.boolean(), notes: z.array(MaterialComparison) }),
  z.strictObject({ kind: z.literal('suggestions'), ...Pair, reason: z.string().trim().min(1).max(400), rejected: z.boolean() }),
  z.strictObject({ kind: z.literal('trials'), record: ActorTrialRecordSchema.refine(row =>
    portableRelative(row.source.relativePath) && (!row.source.archiveEntry || portableRelative(row.source.archiveEntry))) }),
]);
export type PortableKnowledge = z.infer<typeof PortableKnowledgeSchema>;
export const MAX_PORTABLE_KNOWLEDGE_RECORDS = 4_096;
const MAX_PORTABLE_KNOWLEDGE_BYTES = 32 * 1024 * 1024;
const MAX_KNOWLEDGE_RECORD_BYTES = 4 * 1024 * 1024 - 128;
export function portableKnowledgeBudget() {
  let records = 0, bytes = 0;
  return (line: string) => {
    const size = Buffer.byteLength(line);
    if (++records > MAX_PORTABLE_KNOWLEDGE_RECORDS || size > MAX_KNOWLEDGE_RECORD_BYTES || (bytes += size) > MAX_PORTABLE_KNOWLEDGE_BYTES)
      throw new ShelfNotice('辅助知识超过本次安全处理容量，请缩小范围后重新预览；已处理的独立卡片保留。');
  };
}
export function knowledgeReport() {
  return { actorHistory: 0, taxonomy: 0, links: 0, trials: 0, suggestions: 0, added: 0,
    existing: 0, pending: 0, conflicts: 0, damaged: 0 };
}

export function collectShelfKnowledge(db: DatabaseSync, root: string): PortableKnowledge[] {
  const budget = portableKnowledgeBudget(), records: PortableKnowledge[] = [];
  const add = (row: unknown) => {
    const record = PortableKnowledgeSchema.parse(row);
    budget(JSON.stringify({ knowledge: record, check: 4_294_967_295 }));
    records.push(record);
  };
  for (const { category, term, relation } of taxonomyMappings(db, root)) add({ kind: 'taxonomy', mapping: { category, term, relation } });
  for (const row of db.prepare("SELECT source,source_digest,companion,companion_digest,detached,notes FROM material_links WHERE root=? AND source_digest<>'' AND companion_digest<>'' ORDER BY rowid").iterate(root))
    add({ kind: 'links', source: decodeMaterialIdentity(row.source), sourceDigest: row.source_digest,
      target: decodeMaterialIdentity(row.companion), targetDigest: row.companion_digest, detached: row.detached === 1, notes: JSON.parse(String(row.notes)) });
  for (const row of db.prepare("SELECT source,source_digest,target,target_digest,evidence,rejected FROM material_related WHERE root=? AND origin='suggestion' ORDER BY rowid").iterate(root))
    add({ kind: 'suggestions', source: decodeMaterialIdentity(row.source), sourceDigest: row.source_digest,
      target: decodeMaterialIdentity(row.target), targetDigest: row.target_digest, rejected: row.rejected === 1,
      reason: JSON.parse(String(row.evidence)).reason });
  for (const row of db.prepare('SELECT record FROM actor_trials WHERE root=? ORDER BY rowid').iterate(root))
    add({ kind: 'trials', record: JSON.parse(String(row.record)) });
  return records;
}

// Stable destination-scoped UUID for an imported historical trial. The
// source ID remains in the receipt only, and retries cannot overwrite local
// feedback, even in a second root within the original profile.
function trialId(dest: string, sourceId: string) {
  const bytes = createHash('sha256').update(JSON.stringify(['arsenal-portable-trial', dest, sourceId])).digest('hex');
  return [bytes.slice(0, 8), bytes.slice(8, 12), '5' + bytes.slice(13, 16), '8' + bytes.slice(17, 20), bytes.slice(20, 32)].join('-');
}

// IDs establish lineage, not authority or equivalence of arbitrary trials.
// Compare immutable native evidence too; feedback belongs to the target and
// must survive even if the incoming historical copy contains an older note.
function trialEvidence(row: ActorTrialRecord) {
  return JSON.stringify([row.importedFrom ?? row.id, row.source.relativePath,
    row.source.archiveEntry ?? null, row.source.libraryItemName, row.source.sourceVersion, row.sourceDigest,
    row.jobId, row.previewId, row.sequenceId, row.range.startFrameIndex, row.range.endFrameIndex,
    row.recordedAt, row.outcome, row.fps ?? null]);
}

export async function copyShelfKnowledge(db: DatabaseSync, dest: string, records: readonly PortableKnowledge[], apply: boolean | undefined,
  report: NonNullable<ArsenalTransferReport['knowledge']>, addProblem: (row: ArsenalTransferLinkIssue) => void,
  signal: AbortSignal, check: () => void, allowed?: (file: string) => void) {
  const hashes = new HashService();
  async function pin(item: ArsenalMaterialFile, expected: string) {
    check();
    const requested = path.join(dest, item.relativePath);
    allowed?.(requested);
    const mayRead = (file: string) => { check(); allowed?.(file); return true; };
    try {
      if (item.sourceVersion.startsWith('xfl:')) return;
      if (item.archiveEntry) {
        const file = await resolveLibrarySource({ root: dest, relativePath: item.relativePath, archiveEntry: item.archiveEntry }, 'relocate', hashes, signal, mayRead);
        if (file.reason || splitSelectedSourceVersion(file.selectedVersion).digest !== expected) return;
        return { item: { ...item, sourceVersion: file.sourceVersion }, file: file.source,
          pin: outerZipVersion(file.sourceVersion) };
      }
      const file = await resolveLibraryContainedMetadata({ root: dest, relativePath: item.relativePath }, mayRead);
      if (file.reason || /\.zip$/iu.test(item.relativePath) || path.basename(item.relativePath).toLowerCase() === 'domdocument.xml') return;
      if (await queryWindowsFileAvailability(file.source, signal) !== 'local') return;
      mayRead(file.source);
      const version = selectedSourceVersion(file.before);
      if ((await hashes.hashFile(file.source, signal, version)).hex !== expected) return;
      return { item: { ...item, sourceVersion: version }, file: file.source, pin: version };
    } catch (error) {
      if (error instanceof ShelfNotice) throw error;
      signal.throwIfAborted();
      return;
    }
  }
  type Link = Extract<PortableKnowledge, { kind: 'links' }>;
  type Pinned = Awaited<ReturnType<typeof pin>>;
  // Keep the final version checks and the following writes on the same turn.
  function verifiedPair(a: Pinned, b: Pinned) {
    check();
    if (!a || !b || ![a, b].every(pin => matchesSelectedSourceSync(pin.file, pin.pin))) return;
    allowed?.(a.file); allowed?.(b.file);
    return [a, b] as const;
  }
  function linkConflict(group: Link[], conflict: ArsenalTransferLinkIssue['conflict']) {
    const { source, target } = group[0]!;
    report.conflicts += group.length;
    report.conflictingPairs = (report.conflictingPairs ?? 0) + 1;
    addProblem({ reason: 'conflicts', conflict, relativePath: source.relativePath, archiveEntry: source.archiveEntry,
      companionPath: target.relativePath, records: group.length });
  }
  const linkGroups = new Map<string, Link[]>();
  const fold = (s: string) => s.trim().replace(/[A-Z]/gu, c => c.toLowerCase());
  let taxonomy = taxonomyMappings(db, dest);
  const plannedTrials = new Map<string, ActorTrialRecord>();
  for (const record of records) {
    check();
    report[record.kind]++;
    if (record.kind === 'taxonomy') {
      const { category, term, relation } = record.mapping;
      const existing = taxonomy.find(row => [row.category, row.term].some(x => fold(x) === fold(category)) &&
        [row.category, row.term].some(x => fold(x) === fold(term)));
      if (existing) { report[existing.relation === relation ? 'existing' : 'conflicts']++; continue; }
      if (fold(category) === fold(term) || taxonomy.length >= 128) { report.conflicts++; continue; }
      if (apply) { taxonomy = changeTaxonomy(db, dest, { type: 'taxonomy-add', mapping: record.mapping }); report.added++; }
      else taxonomy.push({ id: randomUUID(), ...record.mapping }); // count conflicts within a preview too
      continue;
    }
    if (record.kind === 'trials') {
      const historical = record.record, importedFrom = historical.importedFrom ?? historical.id;
      allowed?.(path.join(dest, historical.source.relativePath));
      const id = trialId(dest, importedFrom);
      const ids = [importedFrom, historical.id, id] as const;
      const existing = db.prepare('SELECT record FROM actor_trials WHERE root=? AND id IN (?,?,?)').all(dest, ...ids)
        .map(row => ActorTrialRecordSchema.parse(JSON.parse(String(row.record))));
      // Preview the same intra-package deduplication as execution without
      // inserting anything. An ID collision with a different native witness
      // is a conflict, never authority to replace or merge a local trial.
      for (const key of new Set(ids)) {
        const planned = plannedTrials.get(key);
        if (planned) existing.push(planned);
      }
      if (existing.length) {
        report[existing.every(row => trialEvidence(row) === trialEvidence(historical)) ? 'existing' : 'conflicts']++;
        continue;
      }
      const source = historical.source;
      const transferred = ActorTrialRecordSchema.parse({ ...historical, id, importedFrom });
      if (apply) {
        const result = db.prepare('INSERT OR IGNORE INTO actor_trials(id,root,source_key,record) VALUES(?,?,?,?)')
          .run(id, dest, JSON.stringify([source.relativePath, source.archiveEntry ?? null, source.libraryItemName]), JSON.stringify(transferred));
        report[Number(result.changes) === 1 ? 'added' : 'conflicts']++;
      } else plannedTrials.set(id, transferred);
      continue;
    }
    // Only a content-confirmed pair is rebound. The package retains an
    // unresolved relation for an explicit retry when its original files arrive.
    if (record.kind === 'links' ? !isArsenalMaterialPair(record.source.relativePath, record.target.relativePath) || !!record.target.archiveEntry :
      record.source.relativePath === record.target.relativePath || !identifyLibrarySource(record.source.relativePath).kind ||
        !identifyLibrarySource(record.target.relativePath).kind) {
      report.conflicts++; continue;
    }
    if (record.kind === 'links') {
      // The logical pair and content digests survive historical metadata
      // changes. Group before any asynchronous pin: otherwise a transient
      // unavailable source or a changed destination timestamp could hide
      // one side of a contradictory decision.
      allowed?.(path.join(dest, record.source.relativePath));
      allowed?.(path.join(dest, record.target.relativePath));
      const key = JSON.stringify([record.source.relativePath, record.source.archiveEntry ?? null, record.sourceDigest,
        record.target.relativePath, record.target.archiveEntry ?? null, record.targetDigest]);
      const group = linkGroups.get(key);
      if (group) group.push(record);
      else linkGroups.set(key, [record]);
      continue;
    }
    const pair = verifiedPair(await pin(record.source, record.sourceDigest), await pin(record.target, record.targetDigest));
    if (!pair) { report.pending++; continue; }
    const [a, b] = pair;
    const source = materialIdentityKey(a.item), target = materialIdentityKey(b.item);
    const evidence = JSON.stringify({ reason: record.reason });
    const args = [dest, source, record.sourceDigest, target, record.targetDigest, 'suggestion', evidence] as const;
    if (db.prepare('SELECT 1 FROM material_related WHERE root=? AND source=? AND source_digest=? AND target=? AND target_digest=? AND origin=? AND evidence=?').get(...args)) { report.existing++; continue; }
    if (db.prepare("SELECT 1 FROM material_related WHERE root=? AND source_digest=? AND target_digest=? AND origin='suggestion' AND json_extract(evidence,'$.reason')=? AND json_extract(source,'$[0]')=? AND json_extract(source,'$[2]') IS ? AND json_extract(target,'$[0]')=? AND json_extract(target,'$[2]') IS ?")
      .get(dest, record.sourceDigest, record.targetDigest, record.reason, a.item.relativePath, a.item.archiveEntry ?? null, b.item.relativePath, b.item.archiveEntry ?? null)) {
      // A metadata-only change must not resurrect a previously rejected
      // suggestion. Preserve the older local decision and request review.
      report.conflicts++; continue;
    }
    if (Number(db.prepare('SELECT count(*) AS n FROM material_related WHERE root=? AND source=? AND source_digest=?').get(dest, source, record.sourceDigest)?.n) >= 48) { report.conflicts++; continue; }
    if (apply) {
      db.prepare('INSERT OR IGNORE INTO material_related(id,root,source,source_digest,target,target_digest,origin,evidence,rejected) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(randomUUID(), ...args, record.rejected ? 1 : 0);
      report.added++;
    }
  }
  for (const group of linkGroups.values()) {
    check();
    const record = group[0]!;
    const decision = JSON.stringify([record.detached, record.notes]);
    if (group.some(row => JSON.stringify([row.detached, row.notes]) !== decision)) {
      // The package carries no trusted decision chronology. Preview and
      // apply both leave contradictory historical decisions untouched.
      linkConflict(group, group.some(row => row.detached !== record.detached) ? 'link-state' : 'link-notes');
      continue;
    }
    if (group.some(row => row.source.sourceVersion.startsWith('xfl:') || row.target.sourceVersion.startsWith('xfl:'))) {
      report.pending += group.length;
      continue;
    }
    // Equivalent decisions need only one coherent destination proof.
    const pair = verifiedPair(await pin(record.source, record.sourceDigest), await pin(record.target, record.targetDigest));
    if (!pair) { report.pending += group.length; continue; }
    const [a, b] = pair;
    const source = materialIdentityKey(a.item), target = materialIdentityKey(b.item);
    const args = [dest, source, target, record.sourceDigest, record.targetDigest] as const;
    if (db.prepare('SELECT 1 FROM material_links WHERE root=? AND source=? AND companion=? AND source_digest=? AND companion_digest=?').get(...args)) {
      // Always keep the destination's current manual notes and detach state.
      report.existing += group.length;
      continue;
    }
    if (db.prepare("SELECT 1 FROM material_links WHERE root=? AND source_digest=? AND companion_digest=? AND json_extract(source,'$[0]')=? AND json_extract(source,'$[2]') IS ? AND json_extract(companion,'$[0]')=? AND json_extract(companion,'$[2]') IS ?")
      .get(dest, record.sourceDigest, record.targetDigest, a.item.relativePath, a.item.archiveEntry ?? null, b.item.relativePath, b.item.archiveEntry ?? null)) {
      linkConflict(group, 'link-local');
      continue;
    }
    if (apply) {
      const inserted = db.prepare('INSERT OR IGNORE INTO material_links(root,source,companion,source_digest,companion_digest,detached,notes) VALUES(?,?,?,?,?,?,?)')
        .run(...args, record.detached ? 1 : 0, JSON.stringify(record.notes));
      report.added += Number(inserted.changes);
      report.existing += group.length - Number(inserted.changes);
    } else report.existing += group.length - 1; // equivalent incoming duplicates
  }

}
