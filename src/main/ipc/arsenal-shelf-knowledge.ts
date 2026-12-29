import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { ActorTrialRecordSchema, ArsenalMaterialIdentity, ArsenalAuthorField, ArsenalDossierCategory, ArsenalDossierRecordSchema, arsenalDossierFields, ArsenalTaxonomyMappingSchema, MaterialComparison,
  type ActorTrialRecord, type ArsenalMaterialFile, type ArsenalTransferLinkIssue, type ArsenalTransferReport } from '../../shared/fla-library-api';
import { HashService } from '../services/HashService';
import { matchesSelectedSourceSync, selectedSourceVersion, splitSelectedSourceVersion } from '../services/selected-source-version';
import { outerZipVersion } from '../services/fla-library-zip';
import { queryWindowsFileAvailability } from '../services/windows-volume';
import { identifyLibrarySource } from './desktop-automation-library-index';
import { resolveLibraryContainedMetadata, resolveLibrarySource } from './desktop-automation-library';
import { decodeMaterialIdentity, isArsenalMaterialPair, materialIdentityKey, readPinnedAuthorText } from './arsenal-material-links';
import { isAuthorText } from './arsenal-author-notes';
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
  z.strictObject({ kind: z.literal('authorNotes'), ...Pair, field: ArsenalAuthorField, value: z.string().trim().min(1).max(400) }),
  z.strictObject({ kind: z.literal('dossiers'), source: Material, sourceDigest: z.hash('sha256'), category: ArsenalDossierCategory,
    record: ArsenalDossierRecordSchema.omit({ relatedUseId: true, useEvidence: true }) }).refine(row =>
      arsenalDossierFields[row.category].includes(row.record.entry.field)),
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
  return { actorHistory: 0, taxonomy: 0, links: 0, trials: 0, suggestions: 0, dossiers: 0, authorNotes: 0, added: 0,
    existing: 0, pending: 0, conflicts: 0, damaged: 0 };
}

// Relative source references only, never private notes, proof links, permissions
// or original bytes. This is an inventory of the selected portable records,
// not an assertion that the destination has those files or usage rights.
type KnowledgeSourceStatus = 'verified' | 'pending';
const knowledgeReferenceKey = (source: ArsenalMaterialFile) => JSON.stringify([source.relativePath, source.archiveEntry ?? null]);
const knowledgeVersionKey = (source: ArsenalMaterialFile, digest: string) => JSON.stringify([knowledgeReferenceKey(source), digest]);

export function knowledgeSourceInventory(records: readonly PortableKnowledge[], offset = 0,
  availability: ReadonlyMap<string, KnowledgeSourceStatus> = new Map()): NonNullable<ArsenalTransferReport['knowledgeSources']> {
  const sources = new Map<string, { relativePath: string; archiveEntry?: string; versions: Set<string> }>();
  for (const record of records) {
    const references = record.kind === 'taxonomy' ? [] : record.kind === 'trials' ? [[record.record.source, record.record.sourceDigest] as const] :
      record.kind === 'dossiers' ? [[record.source, record.sourceDigest] as const] :
        [[record.source, record.sourceDigest] as const, [record.target, record.targetDigest] as const];
    for (const [source, digest] of references) {
      const { relativePath, archiveEntry } = source;
      const key = knowledgeReferenceKey(source);
      const row = sources.get(key) ?? { relativePath, ...(archiveEntry && { archiveEntry }), versions: new Set<string>() };
      row.versions.add(knowledgeVersionKey(source, digest));
      sources.set(key, row);
    }
  }
  return { total: sources.size, samples: [...sources.values()].slice(offset, offset + 48).map(({ versions, ...source }) => {
    const statuses = [...versions].map(key => availability.get(key));
    return { ...source, availability: statuses.includes('pending') ? 'pending' : statuses.every(status => status === 'verified') ? 'verified' : 'not-checked',
      rights: 'separate-authorization' };
  }) };
}

type DossierChainRecord = Extract<PortableKnowledge, { kind: 'dossiers' }>;
const dossierChainKey = (record: DossierChainRecord) => JSON.stringify([record.source.relativePath, record.source.archiveEntry ?? null,
  record.sourceDigest, record.category, record.record.entry.field]);

export function completeDossierChain(group: readonly DossierChainRecord[]) {
  return group.every((row,i) => row.record.priorId === group[i-1]?.record.id) &&
    new Set(group.map(row => row.record.id)).size === group.length;
}
export function redactDossier(row: DossierChainRecord): DossierChainRecord {
  return { ...row, record: { ...row.record, note: '交接时未附私人备注' } };
}

export function dossierGroups(records: readonly PortableKnowledge[]) {
  const groups = new Map<string, DossierChainRecord[]>();
  for (const row of records) {
    if (row.kind !== 'dossiers') continue;
    const key = dossierChainKey(row);
    const group = groups.get(key);
    if (group) group.push(row); else groups.set(key, [row]);
  }
  return groups;
}
const dossierChainId = (group: readonly DossierChainRecord[]) => createHash('sha256').update(JSON.stringify(group)).digest('hex');

// Newly written backups pin each chain independently. The manifest is only
// opaque content digests (no private notes) and old backups remain readable.
export function dossierChainManifest(records: readonly PortableKnowledge[]) {
  return [...dossierGroups(records).values()].map(dossierChainId);
}

// Selection tokens cover complete correction chains, not individual history
// records. Neither preview inventory nor the token exposes correction notes.
export function dossierChainSelection(records: readonly PortableKnowledge[], selected: readonly string[] | undefined,
  offset: number, report: ArsenalTransferReport, damaged: readonly PortableKnowledge[] = [], unidentifiedDamage = false,
  expectedChains?: readonly string[]) {
  const groups = dossierGroups(records);
  const blockedKeys = new Set<string>();
  if (expectedChains) {
    const expected = new Set(expectedChains);
    for (const [key, group] of groups) if (!expected.has(dossierChainId(group))) blockedKeys.add(key);
  } else {
    // For a legacy package use the good records as the chain owner. A bad
    // row's category/path is not trusted over its actual predecessor or
    // a good successor linking back to its ID.
    const bad = damaged.filter((row): row is DossierChainRecord => row.kind === 'dossiers');
    // A broken checksum invalidates the payload's self-described kind as
    // well. Without a per-chain manifest an unlinked row has no independent
    // chain identity, even when it claims to be a standalone correction.
    unidentifiedDamage ||= bad.length !== damaged.length;
    const badById = new Map<string, DossierChainRecord[]>(), badByPrior = new Map<string, DossierChainRecord[]>();
    const goodById = new Map<string, Set<string>>(), goodByPrior = new Map<string, Set<string>>();
    function indexBad(index: Map<string, DossierChainRecord[]>, key: string, row: DossierChainRecord) {
      const bucket = index.get(key);
      if (bucket) bucket.push(row); else index.set(key, [row]);
    }
    function indexGood(index: Map<string, Set<string>>, id: string, key: string) {
      const bucket = index.get(id);
      if (bucket) bucket.add(key); else index.set(id, new Set([key]));
    }
    for (const [key, group] of groups) for (const row of group) {
      indexGood(goodById, row.record.id, key);
      if (row.record.priorId) indexGood(goodByPrior, row.record.priorId, key);
    }
    for (const row of bad) {
      indexBad(badById, row.record.id, row);
      if (row.record.priorId) indexBad(badByPrior, row.record.priorId, row);
    }
    // Visit each bad connected component once. Consume adjacency buckets
    // after expansion so repeated corrupt IDs cannot trigger repeated scans.
    const visited = new Set<DossierChainRecord>();
    const EMPTY_KEYS = new Set<string>();
    for (const row of bad) {
      if (visited.has(row)) continue;
      const connected = new Set<string>();
      let linkedToGood = false;
      const pending: DossierChainRecord[] = [];
      function enqueue(next: DossierChainRecord) {
        if (!visited.has(next)) { visited.add(next); pending.push(next); }
      }
      function expandBad(index: Map<string, DossierChainRecord[]>, id: string) {
        const bucket = index.get(id);
        index.delete(id);
        for (const next of bucket ?? []) enqueue(next);
      }
      function expandGood(index: Map<string, Set<string>>, id: string) {
        const bucket = index.get(id);
        // A processed valid bucket already marked its owners blocked;
        // later components sharing an ID are still known to have a witness.
        if (bucket) linkedToGood = true;
        for (const key of bucket ?? []) connected.add(key);
        if (bucket) index.set(id, EMPTY_KEYS);
      }
      enqueue(row);
      for (const current of pending) {
        const { id, priorId } = current.record;
        // In legacy files neither damaged identity field is authoritative.
        // A conflicting self-declared key might be the true chain when the
        // corrupted field is priorId rather than category. Preserve both.
        const declared = dossierChainKey(current);
        if (groups.has(declared)) blockedKeys.add(declared);
        expandBad(badById, id);
        expandBad(badByPrior, id);
        expandGood(goodById, id);
        expandGood(goodByPrior, id);
        if (priorId) {
          expandBad(badById, priorId);
          expandGood(goodById, priorId);
        }
      }
      for (const key of connected) blockedKeys.add(key);
      if (!linkedToGood) unidentifiedDamage = true;
    }
    if (unidentifiedDamage) for (const key of groups.keys()) blockedKeys.add(key);
  }
  // A broken predecessor chain is never a selectable or writable prefix.
  for (const [key, group] of groups) if (!completeDossierChain(group)) blockedKeys.add(key);
  const blocked = (row: PortableKnowledge) => row.kind === 'dossiers' && blockedKeys.has(dossierChainKey(row));
  const entries = [...groups.values()].filter(group => !blocked(group[0]!)).map(group => {
    const first = group[0]!;
    const id = dossierChainId(group);
    const { relativePath, archiveEntry } = first.source;
    return { group, summary: { id, relativePath, ...(archiveEntry && { archiveEntry }),
      sourceDigest: first.sourceDigest, category: first.category, field: first.record.entry.field, records: group.length } };
  });
  const selection = selected ? new Set(selected) : undefined;
  const target = selection ? entries.filter(entry => selection.has(entry.summary.id)) : entries;
  if (selection && target.length !== selection.size)
    throw new ShelfNotice('所选知识已变化或备份知识不完整，请重新预览。');
  report.knowledgeDossiers = { total: target.length, samples: target.slice(offset, offset + 48).map(entry => entry.summary) };
  if (!selection && report.knowledge) {
    const pending = records.filter(blocked).length;
    report.knowledge.dossiers = (report.knowledge.dossiers ?? 0) + pending;
    report.knowledge.pending += pending;
  }
  return selection ? target.flatMap(entry => entry.group) : records.filter(row => !blocked(row));
}

export function collectShelfKnowledge(db: DatabaseSync, root: string, scope: 'backup' | 'handoff' | 'bundle' = 'backup'): PortableKnowledge[] {
  const budget = portableKnowledgeBudget(), records: PortableKnowledge[] = [];
  const add = (row: unknown) => {
    const record = PortableKnowledgeSchema.parse(row);
    if (scope === 'backup') budget(JSON.stringify({ knowledge: record, check: 4_294_967_295 }));
    records.push(record);
  };
  if (scope === 'backup') {
    for (const { category, term, relation } of taxonomyMappings(db, root)) add({ kind: 'taxonomy', mapping: { category, term, relation } });
    for (const row of db.prepare("SELECT source,source_digest,companion,companion_digest,detached,notes FROM material_links WHERE root=? AND source_digest<>'' AND companion_digest<>'' ORDER BY rowid").iterate(root))
      add({ kind: 'links', source: decodeMaterialIdentity(row.source), sourceDigest: row.source_digest,
        target: decodeMaterialIdentity(row.companion), targetDigest: row.companion_digest, detached: row.detached === 1, notes: JSON.parse(String(row.notes)) });
    for (const row of db.prepare("SELECT source,source_digest,target,target_digest,evidence,rejected FROM material_related WHERE root=? AND origin='suggestion' ORDER BY rowid").iterate(root))
      add({ kind: 'suggestions', source: decodeMaterialIdentity(row.source), sourceDigest: row.source_digest,
        target: decodeMaterialIdentity(row.target), targetDigest: row.target_digest, rejected: row.rejected === 1,
        reason: JSON.parse(String(row.evidence)).reason });
    for (const row of db.prepare('SELECT source,source_digest,document,document_digest,field,value FROM material_author_notes WHERE root=? ORDER BY rowid').iterate(root))
      add({ kind: 'authorNotes', source: decodeMaterialIdentity(row.source), sourceDigest: row.source_digest,
        target: decodeMaterialIdentity(row.document), targetDigest: row.document_digest, field: row.field, value: row.value });
  }
  // Do not export private saved-project proof pointers, or descendants of a
  // proof-linked correction chain. Those need explicit project-scope support.
  for (const row of db.prepare(`SELECT d.source,d.source_digest,d.category,d.record FROM material_dossiers d WHERE d.root=?
    AND NOT EXISTS (SELECT 1 FROM material_dossiers private WHERE private.root=d.root AND private.source=d.source
      AND private.source_digest=d.source_digest AND private.category=d.category AND private.field=d.field AND private.related_use_id IS NOT NULL)
    ORDER BY d.rowid`).iterate(root))
    add({ kind: 'dossiers', source: decodeMaterialIdentity(row.source), sourceDigest: row.source_digest,
      category: row.category, record: JSON.parse(String(row.record)) });
  if (scope === 'handoff') return records;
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

async function readKnowledgePin(dest: string, item: ArsenalMaterialFile, expected: string, hashes: HashService, signal: AbortSignal, check: () => void, allowed?: (file: string) => void) {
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

// Separate local, explicitly selected handoff from a personal backup. Only
// complete dossier chains are currently eligible; private reasons, author
// excerpts, trial feedback, free-form link notes and all other rows stay local.
export async function selectDossierHandoff(records: readonly PortableKnowledge[], root: string,
  ids: string[] | undefined, offset: number, sourceOffset: number, report: ArsenalTransferReport, signal: AbortSignal,
  check: () => void, allowed?: (file: string) => void): Promise<PortableKnowledge[]> {
  const selected = dossierChainSelection(records, ids, offset, report);
  // Inventory browsing is not authorization to save, and never reads originals.
  if (!ids) return [];
  const availability = new Map<string, KnowledgeSourceStatus>();
  const hashes = new HashService();
  const pins = new Map<string, Awaited<ReturnType<typeof readKnowledgePin>>>();
  const dossiers = selected.filter((row): row is DossierChainRecord => row.kind === 'dossiers');
  for (const row of dossiers) {
    const key = knowledgeVersionKey(row.source, row.sourceDigest);
    if (!pins.has(key)) pins.set(key, await readKnowledgePin(root, row.source, row.sourceDigest, hashes, signal, check, allowed));
  }
  check();
  for (const [key, pin] of pins) {
    if (pin) allowed?.(pin.file);
    availability.set(key, pin && matchesSelectedSourceSync(pin.file, pin.pin) ? 'verified' : 'pending');
  }
  report.knowledgeSources = knowledgeSourceInventory(dossiers, sourceOffset, availability);
  const eligible = new Map<string, DossierChainRecord[]>();
  // The existing dossier restore accepts at most 64 records per field.
  // Preview must show every semantic value in an eligible chain; never save
  // an unreviewable prefix or silently truncate free-form semantic values.
  for (const group of dossierGroups(dossiers).values()) {
    const first = group[0]!;
    if (group.length > 64 || availability.get(knowledgeVersionKey(first.source, first.sourceDigest)) !== 'verified') continue;
    eligible.set(dossierChainId(group), group);
  }
  if (report.knowledgeDossiers) for (const summary of report.knowledgeDossiers.samples) {
    const rows = eligible.get(summary.id) ?? [];
    summary.handoffValues = rows.map(({ record }) => ({
      value: record.entry.value, basis: record.basis,
      enteredBy: record.enteredBy, recordedAt: record.recordedAt,
    }));
  }
  const outgoing = [...eligible.values()].flat();
  const unavailable = dossiers.length - outgoing.length;
  if (report.knowledge) {
    report.knowledge.pending += unavailable;
    report.knowledge.dossiers = (report.knowledge.dossiers ?? 0) + unavailable;
  }
  // No original bytes or permissions are exported. Even a verified source
  // reference requires a separate recipient authorization after import.
  const budget = portableKnowledgeBudget();
  return outgoing.map(row => {
    const redacted = redactDossier(row);
    budget(JSON.stringify({ knowledge: redacted, check: 4_294_967_295 }));
    return redacted;
  });
}

export async function copyShelfKnowledge(db: DatabaseSync, dest: string, records: readonly PortableKnowledge[], apply: boolean | undefined,
  report: NonNullable<ArsenalTransferReport['knowledge']>, addProblem: (row: ArsenalTransferLinkIssue) => void,
  signal: AbortSignal, check: () => void, allowed?: (file: string) => void, availability = new Map<string, KnowledgeSourceStatus>(),
  correction?: { selected: NonNullable<ArsenalTransferReport['knowledgeDossiers']>['samples'][number]; priorId?: string }) {
  const hashes = new HashService();
  async function pin(item: ArsenalMaterialFile, expected: string) {
    const evidence = await readKnowledgePin(dest, item, expected, hashes, signal, check, allowed);
    availability.set(knowledgeVersionKey(item, expected), evidence ? 'verified' : 'pending');
    return evidence;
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
  type Dossier = Extract<PortableKnowledge, { kind: 'dossiers' }>;
  const dossierGroups = new Map<string, Dossier[]>();
  type Note = Extract<PortableKnowledge, { kind: 'authorNotes' }>;
  const noteGroups = new Map<string, Note[]>();
  const plannedTrials = new Map<string, ActorTrialRecord>();
  for (const record of records) {
    check();
    report[record.kind] = (report[record.kind] ?? 0) + 1;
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
    if (record.kind === 'dossiers') {
      const key = dossierChainKey(record);
      const group = dossierGroups.get(key);
      if (group) group.push(record); else dossierGroups.set(key, [record]);
      continue;
    }
    if (record.kind === 'authorNotes') {
      const key = JSON.stringify([record.source.relativePath, record.source.archiveEntry ?? null,
        record.sourceDigest, record.target.relativePath, record.targetDigest, record.field]);
      const group = noteGroups.get(key);
      if (group) group.push(record); else noteGroups.set(key, [record]);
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

  const plannedDossierCounts = new Map<string, number>();
  for (const group of dossierGroups.values()) {
    const first = group[0]!;
    const sourceKey = JSON.stringify([first.source.relativePath, first.source.archiveEntry ?? null]);
    const conflict = () => {
      report.conflicts += group.length;
      report.conflictingPairs = (report.conflictingPairs ?? 0) + 1;
      addProblem({ reason: 'conflicts', conflict: 'dossier-local', relativePath: first.source.relativePath,
        archiveEntry: first.source.archiveEntry, companionPath: first.source.relativePath, records: group.length });
    };
    if (!identifyLibrarySource(first.source.relativePath).kind || group.length > 64 ||
        group.some((item, i) => item.record.priorId !== (i ? group[i - 1]?.record.id : undefined)) ||
        new Set(group.map(item => item.record.id)).size !== group.length) { conflict(); continue; }
    const pinned = await pin(first.source, first.sourceDigest);
    check();
    if (!pinned || !matchesSelectedSourceSync(pinned.file, pinned.pin)) {
      if (correction?.priorId) throw new ShelfNotice('原件已变化，请重新预览。');
      report.pending += group.length; continue;
    }
    allowed?.(pinned.file);
    const source = materialIdentityKey(pinned.item);
    const field = first.record.entry.field;
    // Compare only the selected field of this exact physical source. Historical
    // versions and private project evidence never become an adoption target.
    const local = db.prepare('SELECT source,record,related_use_id FROM material_dossiers WHERE root=? AND source_key=? AND source_digest=? AND category=? AND field=? ORDER BY rowid')
      .all(dest, sourceKey, first.sourceDigest, first.category, field);
    const semantic = (row: Dossier['record']) => JSON.stringify([row.entry, row.basis, row.note, row.enteredBy, row.recordedAt]);
    let pending = group;
    let priorId: string | undefined;
    const current = local.every(row => row.source === source && !row.related_use_id)
      ? local.map(row => ArsenalDossierRecordSchema.parse(JSON.parse(String(row.record)))) : [];
    const last = current.at(-1);
    if (correction?.priorId && (last?.id !== correction.priorId || correction.selected.id !== dossierChainId(group)))
      throw new ShelfNotice('本机档案已变化，请重新预览。');
    if (local.length) {
      if (!last) { conflict(); continue; }
      // A hand edit may sit between two imported corrections. Keep it in
      // place and skip the incoming history already present in order.
      let seen = 0;
      for (const row of current) if (group[seen] && semantic(row) === semantic(group[seen]!.record)) seen++;
      if (seen === group.length && semantic(last) === semantic(group.at(-1)!.record)) {
        report.existing += group.length;
        continue;
      }
      if (!correction?.priorId) {
        if (!apply && correction && last.entry.value !== group.at(-1)!.record.entry.value)
          correction.selected.comparison = { priorId: last.id, local: last.entry.value, incoming: group.map(row => row.record.entry.value) };
        conflict();
        continue;
      }
      // Adopting an older endpoint creates a new correction linked to the
      // latest local edit, even when the entire older chain was seen before.
      priorId = last.id;
      pending = group.slice(Math.min(seen, group.length - 1));
    }
    const count = Number(db.prepare('SELECT count(*) AS n FROM material_dossiers WHERE root=? AND source=? AND source_digest=? AND category=?')
      .get(dest, source, first.sourceDigest, first.category)?.n);
    const countKey = JSON.stringify([source, first.sourceDigest, first.category]);
    const planned = plannedDossierCounts.get(countKey) ?? 0;
    if (count + planned + pending.length > 64) {
      if (correction?.priorId) throw new ShelfNotice('当前档案已达记录上限，旧依据仍保留。');
      conflict(); continue;
    }
    if (!apply) { plannedDossierCounts.set(countKey, planned + group.length); continue; }
    // The field's linked correction chain is a single atomic unit. A retry
    // sees all of it or none; no orphaned priorId can become current.
    db.exec('SAVEPOINT portable_dossier');
    try {
      for (const row of pending) {
        const id = randomUUID();
        const record = { ...row.record, id, ...(priorId ? { priorId } : {}) };
        db.prepare('INSERT INTO material_dossiers(id,root,source_key,source,source_digest,category,field,record,related_use_id) VALUES(?,?,?,?,?,?,?,?,NULL)')
          .run(id, dest, sourceKey, source, first.sourceDigest, first.category, field, JSON.stringify(record));
        priorId = id;
      }
      db.exec('RELEASE portable_dossier');
      report.existing += group.length - pending.length;
      report.added += pending.length;
    } catch (error) {
      db.exec('ROLLBACK TO portable_dossier; RELEASE portable_dossier');
      throw error;
    }
  }
  const plannedNoteCounts = new Map<string, number>();
  for (const group of noteGroups.values()) {
    const first = group[0]!;
    const conflict = () => {
      report.conflicts += group.length;
      report.conflictingPairs = (report.conflictingPairs ?? 0) + 1;
      addProblem({ reason: 'conflicts', conflict: 'author-local', relativePath: first.source.relativePath,
        archiveEntry: first.source.archiveEntry, companionPath: first.target.relativePath, records: group.length });
    };
    if (!identifyLibrarySource(first.source.relativePath).kind || !isAuthorText(first.target.relativePath) || first.target.archiveEntry || first.target.relativePath === first.source.relativePath ||
        path.posix.dirname(first.source.relativePath) !== path.posix.dirname(first.target.relativePath)) { conflict(); continue; }
    const pair = verifiedPair(await pin(first.source, first.sourceDigest), await pin(first.target, first.targetDigest));
    if (!pair) { report.pending += group.length; continue; }
    const [a, b] = pair;
    const source = materialIdentityKey(a.item), document = materialIdentityKey(b.item);
    // Preserve a detach even when file metadata changed. The formal author
    // reader will also hide the notes for a currently detached document.
    const linkKey = JSON.stringify([first.source.relativePath, first.source.archiveEntry ?? null, first.sourceDigest,
      first.target.relativePath, null, first.targetDigest]);
    if (linkGroups.get(linkKey)?.some(row => row.detached) || db.prepare("SELECT 1 FROM material_links WHERE root=? AND source_digest=? AND companion_digest=? AND detached=1 AND json_extract(source,'$[0]')=? AND json_extract(source,'$[2]') IS ? AND json_extract(companion,'$[0]')=?")
      .get(dest, first.sourceDigest, first.targetDigest, first.source.relativePath, first.source.archiveEntry ?? null, first.target.relativePath)) { conflict(); continue; }
    const values = [...new Set(group.map(row => row.value))];
    const text = readPinnedAuthorText(b.file, b.pin, first.targetDigest);
    if (text === undefined || !values.every(value => text.includes(value))) { conflict(); continue; }
    if (!verifiedPair(a, b)) { report.pending += group.length; continue; }
    const local = db.prepare("SELECT source,document,value FROM material_author_notes WHERE root=? AND source_digest=? AND document_digest=? AND field=? AND json_extract(source,'$[0]')=? AND json_extract(source,'$[2]') IS ? AND json_extract(document,'$[0]')=?")
      .all(dest, first.sourceDigest, first.targetDigest, first.field, first.source.relativePath, first.source.archiveEntry ?? null, first.target.relativePath);
    if (local.length) {
      if (local.every(row => row.source === source && row.document === document && values.includes(String(row.value))) &&
          values.every(value => local.some(row => row.value === value))) report.existing += group.length;
      else conflict();
      continue;
    }
    const count = Number(db.prepare('SELECT count(*) AS n FROM material_author_notes WHERE root=? AND source=? AND source_digest=?').get(dest, source, first.sourceDigest)?.n);
    const countKey = JSON.stringify([source, first.sourceDigest]);
    const planned = plannedNoteCounts.get(countKey) ?? 0;
    if (count + planned + values.length > 64) { conflict(); continue; }
    if (!apply) plannedNoteCounts.set(countKey, planned + values.length);
    if (apply) {
      db.exec('SAVEPOINT portable_author_notes');
      try {
        for (const value of values) db.prepare('INSERT INTO material_author_notes(root,source,source_digest,document,document_digest,field,value) VALUES(?,?,?,?,?,?,?)')
          .run(dest, source, first.sourceDigest, document, first.targetDigest, first.field, value);
        db.exec('RELEASE portable_author_notes');
        report.added += values.length;
        report.existing += group.length - values.length;
      } catch (error) {
        db.exec('ROLLBACK TO portable_author_notes; RELEASE portable_author_notes');
        throw error;
      }
    }
  }

}
