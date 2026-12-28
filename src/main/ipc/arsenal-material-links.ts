import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ArsenalAuthorField, ArsenalMaterialResultSchema, type ArsenalMaterialAction, type ArsenalMaterialFile } from '../../shared/fla-library-api';
import type { z } from 'zod';
import { queryWindowsFileAvailability } from '../services/windows-volume';
import { HashService } from '../services/HashService';
import { listZipFlas } from '../services/fla-library-zip';
import { selectedSourceVersion, splitSelectedSourceVersion } from '../services/selected-source-version';
import { isLibraryDescendant } from './desktop-automation-library-index';
import { isPairedPreview, resolveLibrarySource } from './desktop-automation-library';
import { authorClaims, directoryAuthorText, isAuthorText, sameAuthorStem, summarizeAuthorDocuments } from './arsenal-author-notes';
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
  allowedLexically: (file: string) => boolean = allowed): Promise<Result> {
  const signal = new AbortController().signal;
  // All callers reach this only after local-availability and containment checks.
  // Re-read current permissions synchronously before exposing data or writing.
  // Never canonicalize a lexically denied path.
  function permittedNow(item: ArsenalMaterialFile) {
    const target = path.join(root, item.relativePath);
    try {
      return isLibraryDescendant(root, target) && allowedLexically(target) &&
        realpathSync(target) === target && allowed(target);
    } catch { return false; }
  }
  function assertPermitted(...items: ArsenalMaterialFile[]) {
    if (!items.every(permittedNow)) throw new ShelfNotice('当前素材不可读取。');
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
    const target = path.join(root, doc.relativePath);
    if (!permittedNow(doc)) return false;
    let fd: number | undefined;
    try {
      const initial = lstatSync(target, { bigint: true });
      if (!initial.isFile() || initial.size > 65_536n || selectedSourceVersion(initial) !== doc.sourceVersion) return false;
      fd = openSync(target, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      if (selectedSourceVersion(fstatSync(fd, { bigint: true })) !== doc.sourceVersion) return false;
      const bytes = Buffer.alloc(Number(initial.size));
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!count) return false;
        offset += count;
      }
      return selectedSourceVersion(fstatSync(fd, { bigint: true })) === doc.sourceVersion &&
        selectedSourceVersion(lstatSync(target, { bigint: true })) === doc.sourceVersion &&
        createHash('sha256').update(bytes).digest('hex') === doc.sha256 && permittedNow(doc);
    } catch { return false; }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  if (action.type === 'material-description') {
    if (!isDescription(action.file.relativePath)) throw new ShelfNotice('请选择 TXT 或 Markdown 说明。');
    const { text } = await readDescription(action.file);
    assertPermitted(action.file);
    return { kind: 'material-description', text };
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
      assertPermitted(anchor, document);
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
      await verify(exactCompanion);
      const saved = await stored(anchor, exactCompanion);
      assertPermitted(anchor, exactCompanion);
      return { kind: 'material-links', materials: [{ ...exactCompanion, kind: 'preview', ...comparisonPage(saved) }] };
    }
    const fromSource = isSource(anchor.relativePath);
    if (fromSource && anchor.archiveEntry) {
      const { members, skipped } = await listZipFlas(current.target, current.sourceVersion, signal);
      if (members.length !== 1 || skipped) { assertPermitted(anchor); return { kind: 'material-links', materials: [] }; }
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
    // Check the selected files again before returning references.
    await verify(anchor);
    assertPermitted(anchor);
    return ArsenalMaterialResultSchema.parse({ kind: 'material-links', materials: materials.filter(permittedNow), next });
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
  assertPermitted(source, companion);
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
