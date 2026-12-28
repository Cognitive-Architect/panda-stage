import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ArsenalAuthorField, arsenalDossierFields, ArsenalRelatedUseSchema, ArsenalMaterialIdentity, ArsenalMaterialResultSchema, type ArsenalRelatedScope, type ArsenalMaterialAction, type ArsenalMaterialFile } from '../../shared/fla-library-api';
import type { z } from 'zod';
import { queryWindowsFileAvailability } from '../services/windows-volume';
import { HashService } from '../services/HashService';
import { listZipFlas, outerZipVersion } from '../services/fla-library-zip';
import { matchesSelectedSourceSync, selectedSourceVersion, splitSelectedSourceVersion } from '../services/selected-source-version';
import { identifyLibrarySource, isLibraryDescendant } from './desktop-automation-library-index';
import { isPairedPreview, resolveLibrarySource } from './desktop-automation-library';
import { authorClaims, authorCompanionTokens, directoryAuthorText, isAuthorText, sameAuthorStem, summarizeAuthorDocuments } from './arsenal-author-notes';
import type { ArsenalRelatedUseProof } from './arsenal-related-use';
import { ShelfNotice } from './arsenal-shelf-records';

type Result = z.infer<typeof ArsenalMaterialResultSchema>;
type Link = Extract<Result, { kind: 'material-links' }>['materials'][number];
type Comparison = Link['comparisons'][number];
export type MaterialSelection = { sourcePath: string; sourceVersion: string; archiveEntry?: string; sourceDigest?: string;
  libraryItemName: string; sourceTimelineIndex?: number; frameIndex: number; frameCount: number };
const isSource = (file: string) => /\.(fla|zip)$/iu.test(file);
const isDescription = (file: string) => /\.(txt|md)$/iu.test(file);
const paired = (source: string, companion: string) => isPairedPreview(source, companion) ||
  (isDescription(companion) && isPairedPreview(source, companion.replace(/\.[^.]+$/u, '.png')));
const identity = ({ relativePath, sourceVersion, archiveEntry }: ArsenalMaterialFile) =>
  JSON.stringify([relativePath, sourceVersion, archiveEntry ?? null]);

function decodeMaterialIdentity(value: unknown) {
  const [relativePath, sourceVersion, archiveEntry] = JSON.parse(String(value));
  return ArsenalMaterialIdentity.parse({ relativePath, sourceVersion, ...(archiveEntry ? { archiveEntry } : {}) });
}

export { identity as materialIdentityKey, decodeMaterialIdentity, paired as isArsenalMaterialPair };

export function readPinnedAuthorText(target: string, version: string, sha256: string): string | undefined {
  let fd: number | undefined;
  try {
    const initial = lstatSync(target, { bigint: true });
    if (!initial.isFile() || initial.size > 65_536n || selectedSourceVersion(initial) !== version) return undefined;
    fd = openSync(target, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    if (selectedSourceVersion(fstatSync(fd, { bigint: true })) !== version) return undefined;
    const bytes = Buffer.alloc(Number(initial.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) return undefined;
      offset += count;
    }
    return selectedSourceVersion(fstatSync(fd, { bigint: true })) === version &&
      selectedSourceVersion(lstatSync(target, { bigint: true })) === version &&
      createHash('sha256').update(bytes).digest('hex') === sha256 ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : undefined;
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

type Saved = { detached: boolean; comparisons: Comparison[] };
function readStored(db: DatabaseSync, root: string, source: ArsenalMaterialFile, companion: ArsenalMaterialFile,
  sourceDigest: string, companionDigest: string): Saved {
  const row = db.prepare('SELECT detached,notes FROM material_links WHERE root=? AND source=? AND companion=? AND source_digest=? AND companion_digest=?')
    .get(root, identity(source), identity(companion), sourceDigest, companionDigest);
  return { detached: row?.detached === 1, comparisons: row ? JSON.parse(String(row.notes)) as Comparison[] : [] };
}
export async function materialDetached(db: DatabaseSync, root: string, source: ArsenalMaterialFile, companion: ArsenalMaterialFile) {
  const result = await runMaterialLinks(db, root, { type: 'material-links', anchor: source }, () => true, undefined, companion);
  return result.kind === 'material-links' && result.materials[0]?.detached === true;
}

// Persist director-selected comparisons in the existing local shelf database,
// not in the original file, adjacent sidecar, or rebuildable search index.
export async function runMaterialLinks(db: DatabaseSync, root: string, action: ArsenalMaterialAction,
  allowed: (file: string) => boolean, select?: (jobId: string, previewId: string) => MaterialSelection | undefined, exactCompanion?: ArsenalMaterialFile,
  allowedLexically: (file: string) => boolean = allowed,
  relatedUse?: (scope: ArsenalRelatedScope, sourceDigest: string, targetDigest: string, paths: string[]) => Promise<ArsenalRelatedUseProof | undefined> | undefined,
  mayReadUse?: (projectId: string, paths: string[], local: boolean) => boolean,
  enteredBy: 'director' | 'agent' = 'director', avoidRejected = false): Promise<Result> {
  const signal = new AbortController().signal;
  // All callers reach this only after local-availability and containment checks.
  // Re-read current permissions synchronously before exposing data or writing.
  // Never canonicalize a lexically denied path.
  function permittedNow(item: ArsenalMaterialFile) {
    const target = path.join(root, item.relativePath);
    try {
      const version = item.archiveEntry && item.sourceVersion.startsWith('zip:')
        ? outerZipVersion(item.sourceVersion) : item.sourceVersion;
      // The exact source helper establishes the local regular-file metadata
      // and canonical parent without opening/canonicalizing an evicted leaf.
      // Once the parent is canonical, its joined leaf is the lexical target;
      // the lexical policy check covers the same ancestors without a second
      // potentially hydrating realpath inside the general permission helper.
      return isLibraryDescendant(root, target) && allowedLexically(target) &&
        matchesSelectedSourceSync(target, version) && allowedLexically(target);
    } catch { return false; }
  }
  function assertPermitted(...items: ArsenalMaterialFile[]) {
    if (!items.every(permittedNow)) throw new ShelfNotice('当前素材不可读取或版本已变化。');
  }
  async function currentlyLocal(item: ArsenalMaterialFile) {
    const target = path.join(root, item.relativePath);
    return allowedLexically(target) && await queryWindowsFileAvailability(target, signal).then(value => value === 'local', () => false);
  }
  function assertCurrentPins(...pins: { target: string; sourceVersion: string }[]) {
    if (!pins.every(pin => matchesSelectedSourceSync(pin.target, pin.sourceVersion)))
      throw new ShelfNotice('素材版本已变化，请重新核对。');
  }
  async function file(relativePath: string) {
    const parts = relativePath.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || /[\\:\0]/u.test(part))) {
      throw new ShelfNotice('素材路径无效。');
    }
    let target = root;
    for (const [index, part] of parts.entries()) {
      target = path.join(target, part);
      if (index === parts.length - 1 && (!allowedLexically(target) || await queryWindowsFileAvailability(target, signal) !== 'local')) {
        throw new ShelfNotice('素材尚未到本机或当前不可读取。');
      }
      const info = await lstat(target);
      if (info.isSymbolicLink() || await realpath(target) !== target || !isLibraryDescendant(root, target)) throw new ShelfNotice('素材路径无效。');
    }
    if (!allowed(target)) throw new ShelfNotice('当前素材不可读取。');
    const info = await lstat(target, { bigint: true });
    if (!info.isFile()) throw new ShelfNotice('请选择素材文件。');
    return { target, info, sourceVersion: selectedSourceVersion(info) };
  }
  async function verify(item: ArsenalMaterialFile) {
    const current = await file(item.relativePath);
    if (item.archiveEntry) {
      // A ZIP member requires its exact recorded identity, not the outer file.
      const resolved = await resolveLibrarySource({ root, relativePath: item.relativePath,
        archiveEntry: item.archiveEntry, expectedSource: item.sourceVersion }, false, new HashService(), signal, allowedLexically);
      if (!resolved.reason && resolved.kind === 'fla' && allowed(resolved.source)) return current;
    } else if (!/\.zip$/iu.test(item.relativePath) && current.sourceVersion === item.sourceVersion) return current;
    throw new ShelfNotice('素材版本已变化，请重新搜索。');
  }
  async function discovered(relativePath: string): Promise<ArsenalMaterialFile | undefined> {
    const current = await file(relativePath);
    if (/\.zip$/iu.test(relativePath)) {
      const { members, skipped } = await listZipFlas(current.target, current.sourceVersion, signal);
      if (members.length !== 1 || skipped) return;
      const { archiveEntry, sourceVersion } = members[0]!;
      return { relativePath, archiveEntry, sourceVersion };
    }
    return { relativePath, sourceVersion: current.sourceVersion };
  }
  async function digest(item: ArsenalMaterialFile) {
    const current = await verify(item);
    if (item.archiveEntry) {
      const resolved = await resolveLibrarySource({ root, relativePath: item.relativePath, archiveEntry: item.archiveEntry,
        expectedSource: item.sourceVersion }, true, new HashService(), signal, allowedLexically);
      if (resolved.reason || !allowed(resolved.source)) throw new ShelfNotice('素材版本已变化，请重新搜索。');
      return splitSelectedSourceVersion(resolved.selectedVersion).digest!;
    }
    return (await new HashService().hashFile(current.target, signal, current.sourceVersion)).hex;
  }
  async function stored(source: ArsenalMaterialFile, companion: ArsenalMaterialFile): Promise<Saved> {
    // Name-only discovery never hashes unrelated files. Only recheck a pair
    // with an existing content-bound correction; old versions stay stored.
    if (!db.prepare("SELECT 1 FROM material_links WHERE root=? AND source=? AND companion=? AND source_digest<>'' AND companion_digest<>'' LIMIT 1")
      .get(root, identity(source), identity(companion))) return { detached: false, comparisons: [] };
    const [sourceDigest, companionDigest] = await Promise.all([digest(source), digest(companion)]);
    return readStored(db, root, source, companion, sourceDigest, companionDigest);
  }
  function comparisonPage(saved: Saved, offset = 0) {
    return { detached: saved.detached, comparisons: saved.comparisons.slice(offset, offset + 8),
      ...(saved.comparisons.length > offset + 8 ? { nextComparisonOffset: offset + 8 } : {}) };
  }
  async function readDescription(file: ArsenalMaterialFile) {
    if (!isAuthorText(file.relativePath)) throw new ShelfNotice('请选择 UTF-8 文本说明。');
    const current = await verify(file);
    if (current.info.size > 65_536n) throw new ShelfNotice('说明太长，请直接查阅原件。');
    const handle = await open(current.target, 'r');
    let text: string, sha256: string;
    try {
      const buffer = Buffer.alloc(Number(current.info.size));
      if (selectedSourceVersion(await handle.stat({ bigint: true })) !== current.sourceVersion ||
          (await handle.read(buffer, 0, buffer.length, 0)).bytesRead !== buffer.length ||
          selectedSourceVersion(await handle.stat({ bigint: true })) !== current.sourceVersion) {
        throw new ShelfNotice('说明版本已变化，请重新查看。');
      }
      await verify(file);
      // Plain data only, no markdown execution or external loading.
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      sha256 = createHash('sha256').update(buffer).digest('hex');
    } finally { await handle.close(); }
    assertPermitted(file);
    return { text, sha256 };
  }
  // Final author report validation is bounded to at most eight 64 KiB files.
  // The caller has just checked local availability without opening leaves.
  // No awaited work after these checks can expose an earlier stale report.
  function currentAuthorText(doc: ArsenalMaterialFile & { sha256: string }) {
    return permittedNow(doc) && readPinnedAuthorText(path.join(root, doc.relativePath), doc.sourceVersion, doc.sha256) !== undefined && permittedNow(doc);
  }
  if (action.type === 'material-description') {
    if (!isDescription(action.file.relativePath)) throw new ShelfNotice('请选择 TXT 或 Markdown 说明。');
    const { text } = await readDescription(action.file);
    assertPermitted(action.file);
    return { kind: 'material-description', text };
  }
  if (action.type === 'material-dossier' || action.type === 'material-dossier-record') {
    const { anchor, category } = action;
    const selected = await verify(anchor);
    if (!identifyLibrarySource(anchor.relativePath).kind) throw new ShelfNotice('请选择正式素材。');
    const sourceKey = JSON.stringify([anchor.relativePath, anchor.archiveEntry ?? null]);
    const hasExact = db.prepare('SELECT 1 FROM material_dossiers WHERE root=? AND source=? AND category=? LIMIT 1')
      .get(root, identity(anchor), category);
    const sourceDigest = action.type === 'material-dossier-record' || hasExact ? await digest(anchor) : undefined;
    const fields = arsenalDossierFields[category];
    type Report = Extract<Result, { kind: 'material-dossier' }>;
    type Record = NonNullable<Report['fields'][number]['current']>;
    const rows = () => sourceDigest ? db.prepare('SELECT id,field,record,related_use_id FROM material_dossiers WHERE root=? AND source=? AND source_digest=? AND category=? ORDER BY rowid DESC LIMIT 65')
      .all(root, identity(anchor), sourceDigest, category) : [];
    async function useProof(id: string) {
      if (!sourceDigest) return;
      const row = db.prepare("SELECT target,target_digest,evidence FROM material_related WHERE id=? AND root=? AND source=? AND source_digest=? AND origin='used' AND rejected=0")
        .get(id, root, identity(anchor), sourceDigest);
      if (!row) return;
      const target = decodeMaterialIdentity(row.target);
      const use = ArsenalRelatedUseSchema.parse(JSON.parse(String(row.evidence)));
      const verified = await verify(target);
      if (!mayReadUse?.(use.projectId, [selected.target, verified.target], true) || await digest(target) !== row.target_digest) return;
      return { id, target, targetPath: verified.target, version: verified.sourceVersion, projectId: use.projectId };
    }
    type Proof = NonNullable<Awaited<ReturnType<typeof useProof>>>;
    const local = async (file: string) => allowedLexically(file) && await queryWindowsFileAvailability(file, signal) === 'local';
    function proofCurrent(proof: Proof) {
      try {
        return permittedNow(proof.target) &&
          selectedSourceVersion(lstatSync(proof.targetPath, { bigint: true })) === proof.version &&
          !!mayReadUse?.(proof.projectId, [selected.target, proof.targetPath], true);
      } catch { return false; }
    }
    function assertSource() {
      assertPermitted(anchor);
      if (selectedSourceVersion(lstatSync(selected.target, { bigint: true })) !== selected.sourceVersion)
        throw new ShelfNotice('素材版本已变化，请重新核对。');
    }
    if (action.type === 'material-dossier-record') {
      const proof = action.relatedUseId ? await useProof(action.relatedUseId).catch(() => undefined) : undefined;
      if (action.relatedUseId && !proof) throw new ShelfNotice('未找到当前素材确切的已保存共用证明。');
      if (await digest(anchor) !== sourceDigest) throw new ShelfNotice('素材版本已变化，请重新核对。');
      const [anchorLocal, proofLocal] = await Promise.all([local(selected.target), proof ? local(proof.targetPath) : false]);
      if (!anchorLocal || (proof && (!proofLocal || !proofCurrent(proof)))) throw new ShelfNotice('素材或共用证明当前不可读取。');
      assertSource();
      const existing = rows();
      const previous = existing.find(row => row.field === action.entry.field);
      if (previous?.id !== action.priorId) throw new ShelfNotice('当前档案已变化，请重新读取后纠正。');
      if (existing.length >= 64) throw new ShelfNotice('当前档案已达记录上限，旧依据仍保留。');
      const id = randomUUID();
      const record = { id, entry: action.entry, basis: action.basis, note: action.note, enteredBy, recordedAt: Date.now(),
        ...(action.priorId && { priorId: action.priorId }) };
      db.prepare('INSERT INTO material_dossiers(id,root,source_key,source,source_digest,category,field,record,related_use_id) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id, root, sourceKey, identity(anchor), sourceDigest!, category, action.entry.field, JSON.stringify(record), action.relatedUseId ?? null);
      return { kind: 'material-dossier-recorded' };
    }
    const existing = rows();
    // Historical proof pointers stay private unless both exact source and
    // target are still accessible and current. No duplicated project data.
    const proofs = new Map<string, Proof | undefined>();
    for (const row of existing) if (row.related_use_id && !proofs.has(String(row.related_use_id))) {
      const id = String(row.related_use_id);
      proofs.set(id, await useProof(id).catch(() => undefined));
    }
    if (sourceDigest && await digest(anchor) !== sourceDigest) throw new ShelfNotice('素材版本已变化，请重新核对。');
    const [anchorLocal, ...locals] = await Promise.all([local(selected.target),
      ...[...proofs.values()].map(proof => proof ? local(proof.targetPath) : false)]);
    if (!anchorLocal) throw new ShelfNotice('素材当前不可读取。');
    assertSource();
    if (rows().map(row => row.id).join(',') !== existing.map(row => row.id).join(',') ||
        (!sourceDigest && db.prepare('SELECT 1 FROM material_dossiers WHERE root=? AND source=? AND category=? LIMIT 1')
          .get(root, identity(anchor), category))) throw new ShelfNotice('档案已变化，请重新读取。');
    const currentProofs = new Set([...proofs.entries()].flatMap(([id, proof], index) =>
      proof && locals[index] && proofCurrent(proof) ? [id] : []));
    const records: Record[] = existing.map(row => {
      const record = JSON.parse(String(row.record));
      const id = row.related_use_id && String(row.related_use_id);
      return { ...record, ...(id ? (currentProofs.has(id) ? { relatedUseId: id, useEvidence: 'saved-co-use' }
        : { useEvidence: 'unavailable' }) : {}) };
    });
    const previous = db.prepare('SELECT count(*) AS n FROM material_dossiers WHERE root=? AND source_key=? AND category=? AND (source<>? OR source_digest<>?)')
      .get(root, sourceKey, category, identity(anchor), sourceDigest ?? '');
    const previousRows = db.prepare('SELECT source,source_digest,record FROM material_dossiers WHERE root=? AND source_key=? AND category=? AND (source<>? OR source_digest<>?) ORDER BY rowid DESC LIMIT 16')
      .all(root, sourceKey, category, identity(anchor), sourceDigest ?? '');
    return ArsenalMaterialResultSchema.parse({ kind: 'material-dossier', category, previousVersionRecords: Number(previous?.n ?? 0),
      previous: previousRows.map(row => ({ sourceVersion: decodeMaterialIdentity(row.source).sourceVersion,
        sourceDigest: row.source_digest, record: JSON.parse(String(row.record)) })),
      fields: fields.map(field => {
        const history = records.filter(record => record.entry.field === field);
        const [current, ...older] = history;
        return { field, status: current?.basis ?? 'unknown', ...(current && { current }), history: older };
      }) });
  }
  if (action.type === 'material-related' || action.type === 'material-related-discover' || action.type === 'material-related-target' ||
      action.type === 'material-related-add' || action.type === 'material-related-reject') {
    const { anchor } = action;
    const current = await verify(anchor);
    if (!identifyLibrarySource(anchor.relativePath).kind) throw new ShelfNotice('请选择正式素材。');
    type RelatedResult = Extract<Result, { kind: 'material-related' }>;
    function mediaTarget(relativePath: string) {
      return relativePath !== anchor.relativePath && !!identifyLibrarySource(relativePath).kind;
    }
    if (action.type === 'material-related-target') {
      if (!mediaTarget(action.relativePath)) throw new ShelfNotice('请选择另一份正式素材。');
      const target = await discovered(action.relativePath);
      if (!target) throw new ShelfNotice('来源不可用或不能唯一定位。');
      assertPermitted(anchor, target);
      return { kind: 'material-related-target', target };
    }
    const sourceDigest = await digest(anchor);
    const rows = () => db.prepare('SELECT * FROM material_related WHERE root=? AND source=? AND source_digest=? ORDER BY rowid LIMIT 49')
      .all(root, identity(anchor), sourceDigest);
    const pairRejected = (target: ArsenalMaterialFile, targetDigest: string) => !!db.prepare(
      "SELECT 1 FROM material_related WHERE root=? AND source=? AND source_digest=? AND target=? AND target_digest=? AND origin IN ('suggestion','author') AND rejected=1 LIMIT 1")
      .get(root, identity(anchor), sourceDigest, identity(target), targetDigest);
    if (action.type === 'material-related-discover') {
      // Explicit discovery records exact author evidence via the same owner
      // as manual related-add. No project write, inference, download or
      // directory-wide rendering. A single ambiguous archive is not a match.
      const execute = (next: ArsenalMaterialAction) => runMaterialLinks(db, root, next, allowed,
        select, undefined, allowedLexically, relatedUse, mayReadUse, enteredBy, next.type === 'material-related-add');
      const author = await execute({ type: 'material-author', anchor });
      if (author.kind !== 'material-author') throw new ShelfNotice('作者说明暂不可核对。');
      const existing = rows();
      let incomplete = author.incomplete;
      let attempted = 0;
      const seen = new Set<string>();
      discovery: for (const doc of author.documents) {
        // Only a source-specific note is enough to associate a lone filename
        // with this anchor. Directory notes and archive members require an
        // explicit pair, which remain supported through manual related-add.
        if (anchor.archiveEntry || !sameAuthorStem(anchor.relativePath, doc.relativePath)) { incomplete = true; continue; }
        const { tokens, incomplete: truncated } = authorCompanionTokens(doc.text, token => !!identifyLibrarySource(token).kind);
        incomplete ||= truncated;
        for (const token of tokens) {
          const relativePath = token.includes('/') ? token : path.posix.join(path.posix.dirname(doc.relativePath), token);
          if (!mediaTarget(relativePath) || seen.has(relativePath)) continue;
          seen.add(relativePath);
          if (attempted >= 12) { incomplete = true; break discovery; }
          attempted++;
          try {
            const target = await discovered(relativePath);
            if (!target) { incomplete = true; continue; }
            // A rejection remains authoritative for exactly this material
            // pair, even if a later author note mentions it again. Old source
            // or target versions must not silently approve a replacement.
            if (existing.some(row => {
              if (row.target !== identity(target)) return false;
              if (row.rejected === 1) return true;
              if (row.origin !== 'author') return false;
              const evidence = JSON.parse(String(row.evidence)) as { relativePath?: string; sourceVersion?: string; sha256?: string };
              return evidence.relativePath === doc.relativePath && evidence.sourceVersion === doc.sourceVersion && evidence.sha256 === doc.sha256;
            })) continue;
            await execute({ type: 'material-related-add', anchor, target,
              origin: { kind: 'author', document: { relativePath: doc.relativePath, sourceVersion: doc.sourceVersion },
                documentDigest: doc.sha256, quote: token } });
          } catch { incomplete = true; }
        }
      }
      const report = await execute({ type: 'material-related', anchor });
      if (report.kind !== 'material-related') throw new ShelfNotice('配套记录暂不可核对。');
      return { ...report, incomplete: report.incomplete || incomplete };
    }
    if (action.type === 'material-related-reject') {
      const row = db.prepare("SELECT * FROM material_related WHERE id=? AND root=? AND source=? AND source_digest=? AND origin IN ('suggestion','author')")
        .get(action.id, root, identity(anchor), sourceDigest);
      if (!row) throw new ShelfNotice('只可撤回当前版本的待选搭配，不改实拍共用证据。');
      const target = decodeMaterialIdentity(row.target);
      const targetInitial = await verify(target);
      const [sourceFinal, targetFinal] = await Promise.all([digest(anchor), digest(target)]);
      if (sourceFinal !== sourceDigest || targetFinal !== row.target_digest) throw new ShelfNotice('素材已变化，请重新核对。');
      if (!(await Promise.all([currentlyLocal(anchor), currentlyLocal(target)])).every(Boolean))
        throw new ShelfNotice('素材当前不可读取。');
      assertPermitted(anchor, target);
      assertCurrentPins(current, targetInitial);
      db.prepare("UPDATE material_related SET rejected=? WHERE root=? AND source=? AND source_digest=? AND target=? AND target_digest=? AND origin IN ('suggestion','author')")
        .run(action.rejected ? 1 : 0, root, identity(anchor), sourceDigest, identity(target), targetFinal);
      return { kind: 'material-related-recorded' };
    }
    if (action.type === 'material-related-add') {
      const { target, origin } = action;
      if (!mediaTarget(target.relativePath)) throw new ShelfNotice('请选择另一份正式素材。');
      const targetInitial = await verify(target);
      const targetDigest = await digest(target);
      let evidence: unknown;
      let authorDoc: ArsenalMaterialFile | undefined;
      if (origin.kind === 'author') {
        authorDoc = origin.document;
        const doc = await readDescription(authorDoc);
        const token = (value: string) => origin.quote.split(/[\s"'“”‘’、，,：:；;（）()[\]{}]+/u).includes(value) ||
          origin.quote === value || origin.quote.includes(' + value + ') || origin.quote.includes('“' + value + '”');
        const mentions = (file: string) => token(file) ||
          (path.posix.dirname(file) === path.posix.dirname(authorDoc!.relativePath) && token(path.posix.basename(file)));
        if (doc.sha256 !== origin.documentDigest || !doc.text.includes(origin.quote) || !mentions(target.relativePath) ||
            !(sameAuthorStem(anchor.relativePath, authorDoc.relativePath) && !anchor.archiveEntry) && !mentions(anchor.relativePath)) {
          throw new ShelfNotice('作者原文必须明确包含所选配套件及其来源，请重新摘录。');
        }
        evidence = { ...authorDoc, sha256: doc.sha256, quote: origin.quote };
      } else if (origin.kind === 'suggestion') evidence = { reason: origin.reason };
      const [sourceFinal, targetFinal, finalDoc] = await Promise.all([digest(anchor), digest(target),
        authorDoc ? readDescription(authorDoc) : undefined]);
      if (sourceFinal !== sourceDigest || targetFinal !== targetDigest) throw new ShelfNotice('素材已变化，请重新核对。');
      const available = await Promise.all([anchor, target, ...(authorDoc ? [authorDoc] : [])].map(async item => {
        const file = path.join(root, item.relativePath);
        return allowedLexically(file) && await queryWindowsFileAvailability(file, signal) === 'local';
      }));
      if (!available.every(Boolean)) throw new ShelfNotice('有配套原件或说明当前不可读取。');
      assertPermitted(anchor, target);
      if (selectedSourceVersion(lstatSync(current.target, { bigint: true })) !== current.sourceVersion ||
          selectedSourceVersion(lstatSync(targetInitial.target, { bigint: true })) !== targetInitial.sourceVersion)
        throw new ShelfNotice('素材已变化，请重新核对。');
      if (authorDoc && origin.kind === 'author') {
        if (finalDoc?.sha256 !== origin.documentDigest || !finalDoc.text.includes(origin.quote) ||
            !currentAuthorText({ ...authorDoc, sha256: origin.documentDigest }) ||
            readStored(db, root, anchor, authorDoc, sourceDigest, origin.documentDigest).detached) throw new ShelfNotice('原文已变化，请重新查看。');
      }
      assertPermitted(anchor, target);
      if (origin.kind === 'used') {
        const files = [current.target, path.join(root, target.relativePath)];
        const proof = await relatedUse?.(origin.scope, sourceDigest, targetDigest, files);
        if (!proof) throw new ShelfNotice('未找到此已保存镜头中的两份确切入镜/入轨记录。');
        const [sourceVerified, targetVerified] = await Promise.all([digest(anchor), digest(target)]);
        if (sourceVerified !== sourceDigest || targetVerified !== targetDigest) throw new ShelfNotice('素材已变化，请重新核对。');
        const localProof = await Promise.all([proof.localNow(), ...files.map(file => allowedLexically(file) &&
          queryWindowsFileAvailability(file).then(value => value === 'local'))]);
        if (!localProof.every(Boolean)) throw new ShelfNotice('工程或素材当前不可读取。');
        assertPermitted(anchor, target);
        if (selectedSourceVersion(lstatSync(current.target, { bigint: true })) !== current.sourceVersion ||
            selectedSourceVersion(lstatSync(targetInitial.target, { bigint: true })) !== targetInitial.sourceVersion ||
            !mayReadUse?.(origin.scope.projectId, files, true) || !proof.stillCurrent())
          throw new ShelfNotice('已保存镜头或当前权限已变化，请重新核对。');
        evidence = proof.receipt;
      }
      const serialized = JSON.stringify(evidence);
      if (!serialized) throw new ShelfNotice('尚无可保存的配套依据。');
      // An explicit discovery must not append a new recommendation if the
      // director rejected this exact pair during an earlier awaited proof.
      const rejected = origin.kind !== 'used' && pairRejected(target, targetDigest);
      if (avoidRejected && rejected) return { kind: 'material-related-recorded' };
      const duplicate = db.prepare('SELECT id FROM material_related WHERE root=? AND source=? AND source_digest=? AND target=? AND target_digest=? AND origin=? AND evidence=?')
        .get(root, identity(anchor), sourceDigest, identity(target), targetDigest, origin.kind, serialized);
      if (!duplicate) {
        if (rows().length >= 48) throw new ShelfNotice('此来源的配套记录已达上限。');
        db.prepare('INSERT INTO material_related(id,root,source,source_digest,target,target_digest,origin,evidence,rejected) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(randomUUID(), root, identity(anchor), sourceDigest, identity(target), targetDigest, origin.kind, serialized, Number(rejected));
      }
      return { kind: 'material-related-recorded' };
    }
    const approved = rows();
    const results: RelatedResult['items'] = [];
    const targetMetadata = new Map<string, string>();
    let incomplete = approved.length > 48;
    for (const row of approved.slice(0, 48)) {
      const target = decodeMaterialIdentity(row.target);
      const targetPath = path.join(root, target.relativePath);
      if (!allowedLexically(targetPath)) { incomplete = true; continue; }
      const evidence = JSON.parse(String(row.evidence));
      const origin = String(row.origin) as RelatedResult['items'][number]['origin'];
      const available = await verify(target).then(async verified => {
        targetMetadata.set(String(row.id), verified.sourceVersion);
        return await digest(target) === row.target_digest;
      }, () => false).catch(() => false);
      let author: RelatedResult['items'][number]['author'];
      if (origin === 'author') {
        try {
          const file = { relativePath: String(evidence.relativePath), sourceVersion: String(evidence.sourceVersion) };
          const doc = await readDescription(file);
          if (doc.sha256 === evidence.sha256 && doc.text.includes(evidence.quote)) author = evidence;
        } catch { /* Missing or changed text is not current evidence. */ }
      }
      results.push({ id: String(row.id), target, origin, status: available && (origin !== 'author' || author) ? 'available' : 'unavailable',
        ...(author && { author }), ...(origin === 'suggestion' && { reason: evidence.reason }),
        ...(origin === 'used' && { use: evidence }) });
    }
    if (await digest(anchor) !== sourceDigest) throw new ShelfNotice('素材已变化，请重新核对。');
    const local = async (file: ArsenalMaterialFile) => {
      const target = path.join(root, file.relativePath);
      return allowedLexically(target) && await queryWindowsFileAvailability(target, signal) === 'local';
    };
    const [sourceLocal, ...checks] = await Promise.all([local(anchor), ...results.map(async row => ({
      target: row.status === 'available' ? await local(row.target) : false,
      author: row.author ? await local(row.author) : false,
    }))]);
    if (!sourceLocal) throw new ShelfNotice('素材当前不可读取。');
    assertPermitted(anchor);
    if (selectedSourceVersion(lstatSync(current.target, { bigint: true })) !== current.sourceVersion)
      throw new ShelfNotice('素材已变化，请重新核对。');
    const permitted = results.filter((row, index) => {
      const check = checks[index] as { target: boolean; author: boolean };
      if (!allowedLexically(path.join(root, row.target.relativePath))) return false;
      if (row.status === 'available') {
        try {
          if (!check.target || !permittedNow(row.target) ||
              selectedSourceVersion(lstatSync(path.join(root, row.target.relativePath), { bigint: true })) !== targetMetadata.get(row.id))
            row.status = 'unavailable';
        } catch { row.status = 'unavailable'; }
      }
      if (row.use && !mayReadUse?.(row.use.projectId, [current.target, path.join(root, row.target.relativePath)],
        row.status === 'available')) return false;
      if (row.origin === 'author' && (!row.author || !check.author || !currentAuthorText(row.author) ||
          readStored(db, root, anchor, row.author, sourceDigest, row.author.sha256).detached)) return false;
      // Re-read the current rejection decision after any asynchronous hash.
      const latest = db.prepare('SELECT target_digest FROM material_related WHERE id=?').get(row.id);
      if (row.origin !== 'used' && latest && pairRejected(row.target, String(latest.target_digest))) row.status = 'rejected';
      return true;
    });
    incomplete ||= permitted.length !== results.length;
    return ArsenalMaterialResultSchema.parse({ kind: 'material-related', items: permitted, incomplete });
  }
  if (action.type === 'material-author' || action.type === 'material-author-record') {
    const { anchor } = action;
    const current = await verify(anchor);
    const parent = path.posix.dirname(anchor.relativePath);
    const docAllowed = (file: ArsenalMaterialFile) => path.posix.dirname(file.relativePath) === parent &&
      file.relativePath !== anchor.relativePath && isAuthorText(file.relativePath);
    if (action.type === 'material-author-record') {
      const { document, documentDigest, field, value } = action;
      if (!docAllowed(document)) throw new ShelfNotice('请选择当前素材同目录的原文说明。');
      if ((await stored(anchor, document)).detached) throw new ShelfNotice('该说明已解除关联。');
      const sourceDigest = await digest(anchor);
      const first = await readDescription(document);
      if (first.sha256 !== documentDigest || !first.text.includes(value)) throw new ShelfNotice('说明已变化或摘录不在原文，请重新核对。');
      const [sourceFinal, docFinal] = await Promise.all([digest(anchor), readDescription(document)]);
      if (sourceFinal !== sourceDigest || docFinal.sha256 !== documentDigest || !docFinal.text.includes(value)) {
        throw new ShelfNotice('素材或说明已变化，请重新查看。');
      }
      if (!(await Promise.all([currentlyLocal(anchor), currentlyLocal(document)])).every(Boolean))
        throw new ShelfNotice('素材或说明当前不可读取。');
      // The small, explicitly selected text is rechecked by the existing
      // bounded final digest reader. No await follows these final checks.
      if (!currentAuthorText({ ...document, sha256: documentDigest })) throw new ShelfNotice('说明已变化，请重新核对。');
      assertPermitted(anchor, document);
      assertCurrentPins(current);
      const prior = readStored(db, root, anchor, document, sourceDigest, documentDigest);
      if (prior.detached) throw new ShelfNotice('该说明已解除关联。');
      if (db.prepare('SELECT 1 FROM material_author_notes WHERE root=? AND source=? AND source_digest=? AND document=? AND document_digest=? AND field=? AND value=?')
        .get(root, identity(anchor), sourceDigest, identity(document), documentDigest, field, value)) return { kind: 'material-author-recorded' };
      const count = db.prepare('SELECT count(*) AS n FROM material_author_notes WHERE root=? AND source=? AND source_digest=?')
        .get(root, identity(anchor), sourceDigest);
      if (Number(count?.n ?? 0) >= 64) throw new ShelfNotice('已达到当前素材人工摘录上限。');
      db.prepare('INSERT OR IGNORE INTO material_author_notes(root,source,source_digest,document,document_digest,field,value) VALUES(?,?,?,?,?,?,?)')
        .run(root, identity(anchor), sourceDigest, identity(document), documentDigest, field, value);
      return { kind: 'material-author-recorded' };
    }
    type AuthorResult = Extract<Result, { kind: 'material-author' }>;
    const documents: AuthorResult['documents'] = [];
    const hasNotes = db.prepare('SELECT 1 FROM material_author_notes WHERE root=? AND source=? LIMIT 1').get(root, identity(anchor));
    const sourceDigest = hasNotes ? await digest(anchor) : undefined;
    const currentRows = sourceDigest ? db.prepare('SELECT document,document_digest,field,value FROM material_author_notes WHERE root=? AND source=? AND source_digest=? LIMIT 65')
      .all(root, identity(anchor), sourceDigest) : [];
    const explicitPaths = new Set(currentRows.flatMap(row => {
      try {
        const [relativePath] = JSON.parse(String(row.document));
        return typeof relativePath === 'string' ? [relativePath] : [];
      } catch { return []; }
    }));
    const names = (await readdir(path.dirname(current.target))).sort();
    const candidates = names.map(name => parent === '.' ? name : parent + '/' + name)
      .filter(relativePath => docAllowed({ relativePath, sourceVersion: '' }) &&
        (sameAuthorStem(anchor.relativePath, relativePath) || directoryAuthorText(relativePath) || explicitPaths.has(relativePath)))
      .sort((a, b) => Number(!sameAuthorStem(anchor.relativePath, a)) - Number(!sameAuthorStem(anchor.relativePath, b)));
    let incomplete = candidates.length > 8 || currentRows.length > 64 || currentRows.some(row => {
      try { return !candidates.includes(JSON.parse(String(row.document))[0]); } catch { return true; }
    });
    for (const relativePath of candidates.slice(0, 8)) {
      const candidate = await discovered(relativePath).catch(() => undefined);
      if (!candidate) { incomplete = true; continue; }
      try {
        if ((await stored(anchor, candidate)).detached) continue;
        const doc = await readDescription(candidate);
        const linked = !anchor.archiveEntry && sameAuthorStem(anchor.relativePath, relativePath);
        const storedClaims = currentRows.filter(row => row.document === identity(candidate) && row.document_digest === doc.sha256);
        const explicit = storedClaims.length > 0;
        const parsed = linked ? authorClaims(doc.text) : { claims: [], incomplete: false };
        incomplete ||= parsed.incomplete || (explicitPaths.has(relativePath) && !explicit);
        const claims = [...parsed.claims];
        for (const row of storedClaims) {
          const field = ArsenalAuthorField.safeParse(row.field), value = String(row.value);
          if (field.success && doc.text.includes(value) && !claims.some(claim => claim.field === field.data && claim.value === value)) {
            if (claims.length >= 64) { incomplete = true; break; }
            claims.push({ field: field.data, value, manual: true });
          }
        }
        documents.push({ ...candidate, ...doc, scope: explicit ? 'confirmed' : linked ? 'same-stem' : 'directory', claims });
      } catch { incomplete = true; }
    }
    // A correction may have been created while another document was read.
    // Only hash the selected source when exact pair history or manual evidence
    // exists; the final DB gate below also covers a newly created pair.
    const hasPairHistory = (doc: ArsenalMaterialFile) => !!db.prepare(
      'SELECT 1 FROM material_links WHERE root=? AND source=? AND companion=? LIMIT 1')
      .get(root, identity(anchor), identity(doc));
    const finalSourceDigest = sourceDigest !== undefined || documents.some(hasPairHistory) ? await digest(anchor) : undefined;
    if (sourceDigest && finalSourceDigest !== sourceDigest) throw new ShelfNotice('素材版本已变化，请重新查看。');
    const finalAnchor = await verify(anchor);
    // Check availability after all earlier asynchronous text reads. Do not
    // canonicalize or open a cloud-only / denied document during this pass.
    const local = await Promise.all([anchor, ...documents].map(async doc => {
      const target = path.join(root, doc.relativePath);
      return allowedLexically(target) && await queryWindowsFileAvailability(target, signal) === 'local';
    }));
    if (!local[0]) throw new ShelfNotice('素材尚未到本机或当前不可读取。');
    assertPermitted(anchor);
    if (selectedSourceVersion(lstatSync(finalAnchor.target, { bigint: true })) !== finalAnchor.sourceVersion)
      throw new ShelfNotice('素材版本已变化，请重新查看。');
    const permitted = documents.filter((doc, index) => {
      if (!local[index + 1] || !currentAuthorText(doc)) return false;
      // These synchronous exact digest lookups are last: a concurrent detach
      // during any earlier await must not expose the old claims. If a pair
      // first appeared after the source digest check, conservatively omit it.
      return !hasPairHistory(doc) || (!!finalSourceDigest &&
        !readStored(db, root, anchor, doc, finalSourceDigest, doc.sha256).detached);
    });
    incomplete ||= permitted.length !== documents.length;
    return ArsenalMaterialResultSchema.parse(summarizeAuthorDocuments(permitted, incomplete));
  }
  if (action.type === 'material-links') {
    const { anchor } = action;
    const current = await verify(anchor);
    const materials: Link[] = [];
    if (exactCompanion) {
      const companionPin = await verify(exactCompanion);
      const saved = await stored(anchor, exactCompanion);
      if (!(await Promise.all([currentlyLocal(anchor), currentlyLocal(exactCompanion)])).every(Boolean))
        throw new ShelfNotice('素材当前不可读取。');
      assertPermitted(anchor, exactCompanion);
      assertCurrentPins(current, companionPin);
      return { kind: 'material-links', materials: [{ ...exactCompanion, kind: 'preview', ...comparisonPage(saved) }] };
    }
    const fromSource = isSource(anchor.relativePath);
    if (fromSource && anchor.archiveEntry) {
      const { members, skipped } = await listZipFlas(current.target, current.sourceVersion, signal);
      if (members.length !== 1 || skipped) {
        if (!await currentlyLocal(anchor)) throw new ShelfNotice('素材当前不可读取。');
        assertPermitted(anchor); assertCurrentPins(current); return { kind: 'material-links', materials: [] };
      }
    }
    const parent = path.posix.dirname(anchor.relativePath);
    const names = await readdir(path.dirname(current.target));
    const offset = action.offset ?? 0;
    let skipped = 0, next: number | undefined;
    for (const name of names.sort()) {
      const relativePath = parent === '.' ? name : parent + '/' + name;
      const sourcePath = fromSource ? anchor.relativePath : relativePath;
      const companionPath = fromSource ? relativePath : anchor.relativePath;
      if (!paired(sourcePath, companionPath)) continue;
      const other = await discovered(relativePath).catch(() => undefined);
      if (!other) continue;
      if (skipped < offset) { skipped++; continue; }
      if (materials.length >= 48) { next = offset + 48; break; }
      const [source, companion] = fromSource ? [anchor, other] : [other, anchor];
      const saved = await stored(source, companion);
      // Explicit detach remains visible as evidence but is not a valid link.
      materials.push({ ...other, kind: !fromSource ? 'source' : isDescription(other.relativePath) ? 'description' : 'preview', ...comparisonPage(saved, action.comparisonOffset) });
    }
    // Recheck only this returned page, not the rest of the directory. A
    // companion may be evicted after discovery while the anchor verifies.
    await verify(anchor);
    const [anchorLocal, ...companionLocal] = await Promise.all([currentlyLocal(anchor), ...materials.map(currentlyLocal)]);
    if (!anchorLocal) throw new ShelfNotice('素材当前不可读取。');
    assertPermitted(anchor);
    assertCurrentPins(current);
    return ArsenalMaterialResultSchema.parse({ kind: 'material-links',
      materials: materials.filter((item, index) => companionLocal[index] && permittedNow(item)), next });
  }
  const { source, companion } = action;
  if (!paired(source.relativePath, companion.relativePath)) throw new ShelfNotice('配图与当前来源不匹配。');
  const currentSource = await verify(source);
  const currentCompanion = await verify(companion);
  if (!allowed(currentSource.target) || !allowed(currentCompanion.target)) throw new ShelfNotice('当前素材不可读取。');
  const [sourceDigest, companionDigest] = await Promise.all([digest(source), digest(companion)]);
  const saved = readStored(db, root, source, companion, sourceDigest, companionDigest);
  if (action.type === 'material-note') {
    if (saved.detached) throw new ShelfNotice('已解除关联，请先确认恢复关联。');
    const item = select?.(action.jobId, action.previewId);
    if (!item || item.sourcePath !== currentSource.target || item.sourceVersion !== source.sourceVersion ||
        item.archiveEntry !== source.archiveEntry || item.frameIndex >= item.frameCount) {
      throw new ShelfNotice('请先预览当前版本的画格。');
    }
    if (!item.sourceDigest || item.sourceDigest !== sourceDigest || action.companionDigest !== companionDigest) {
      throw new ShelfNotice('素材版本已变化，请重新预览。');
    }
    const target = { ...(item.sourceTimelineIndex === undefined ? { libraryItemName: item.libraryItemName }
      : { sourceTimelineIndex: item.sourceTimelineIndex }), frameIndex: item.frameIndex, frameCount: item.frameCount };
    const { companionTimeMs, text } = action;
    const note = { target, companionTimeMs, text };
    if (!saved.comparisons.some(item => JSON.stringify(item) === JSON.stringify(note))) {
      saved.comparisons.push(note);
    }
  } else saved.detached = action.type === 'material-detach';
  const [finalSourceDigest, finalCompanionDigest] = await Promise.all([digest(source), digest(companion)]);
  if (sourceDigest !== finalSourceDigest || companionDigest !== finalCompanionDigest) throw new ShelfNotice('素材版本已变化，请重新预览。');
  if (!(await Promise.all([currentlyLocal(source), currentlyLocal(companion)])).every(Boolean))
    throw new ShelfNotice('素材当前不可读取。');
  assertPermitted(source, companion);
  assertCurrentPins(currentSource, currentCompanion);
  // Re-read after I/O so two independent notes cannot replace each other.
  const latest = readStored(db, root, source, companion, sourceDigest, companionDigest);
  if (action.type === 'material-note') {
    if (latest.detached) throw new ShelfNotice('已解除关联，请先确认恢复关联。');
    for (const note of saved.comparisons) {
      if (!latest.comparisons.some(item => JSON.stringify(item) === JSON.stringify(note))) latest.comparisons.push(note);
    }
  } else latest.detached = saved.detached;
  db.prepare('INSERT INTO material_links(root,source,companion,source_digest,companion_digest,detached,notes) VALUES(?,?,?,?,?,?,?) ' +
    'ON CONFLICT(root,source,companion,source_digest,companion_digest) DO UPDATE SET detached=excluded.detached,notes=excluded.notes')
    .run(root, identity(source), identity(companion), sourceDigest, companionDigest, latest.detached ? 1 : 0, JSON.stringify(latest.comparisons));
  return { kind: 'material-links', materials: [{ ...companion,
    kind: isDescription(companion.relativePath) ? 'description' : 'preview', ...comparisonPage(latest) }] };
}
