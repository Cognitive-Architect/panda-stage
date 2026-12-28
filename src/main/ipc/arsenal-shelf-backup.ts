import { realpathSync } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { createHash, type Hash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { matchesSelectedSourceSync, selectedSourceVersion, withSelectedSourceDigest, splitSelectedSourceVersion } from '../services/selected-source-version';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { z } from 'zod';
import type { ArsenalTransfer } from '../../shared/desktop-automation-api';
import { ArsenalActorCorrectionSchema, ArsenalCardSchema, ArsenalFilterSchema, type ArsenalTransferReport, type ArsenalCard } from '../../shared/fla-library-api';
import { decodeRgbaPng } from '../services/sprite-sheet-atlas';
import { createTransferActorPlan, ShelfNotice, type ShelfRecord, type ShelfRecords, type TransferActorPlan } from './arsenal-shelf-records';
import { queryWindowsFileAvailability } from '../services/windows-volume';
import type { ShelfTransferAuthorization } from './arsenal-shelf-transfer';
import { MAX_PORTABLE_KNOWLEDGE_RECORDS, PortableKnowledgeSchema, dossierChainManifest, dossierChainSelection, portableKnowledgeBudget, portableRelative, type PortableKnowledge } from './arsenal-shelf-knowledge';

const Header = z.strictObject({
  format: z.enum(['panda-arsenal-shelf-v1', 'panda-arsenal-shelf-v2']), count: z.int().nonnegative(),
  filters: z.array(ArsenalFilterSchema.omit({ id: true })), knowledgeCount: z.int().nonnegative().optional(), dossierChains: z.array(z.hash('sha256')).max(MAX_PORTABLE_KNOWLEDGE_RECORDS).optional(),
});
const HistorySchema = z.strictObject({ entries: z.array(ArsenalActorCorrectionSchema).max(16), omitted: z.int().nonnegative() });
const RecordSchema = z.strictObject({
  card: ArsenalCardSchema, digest: z.string().regex(/^[0-9a-f]{64}$/u).optional(), cover: z.string().min(1),
  history: z.unknown().optional(),
});
const appendCheck = (record: object) => JSON.stringify({ ...record, check: crc32(JSON.stringify(record)) }) + '\n';


export function sample(report: ArsenalTransferReport, card: ArsenalCard, index: number, offset = 0) {
  if (index < offset || report.samples.length >= 48) return;
  const { relativePath, libraryItemName: name } = card.candidate;
  report.samples.push({ id: card.id, name, relativePath, frameIndex: card.frameIndex });
}

// Build the receiver's preview from the checksummed rows restore will use.
export function readBundleShelf(bytes: Buffer) {
  const lines = bytes.toString('utf8').trimEnd().split('\n');
  const header = Header.parse(JSON.parse(lines.shift()!));
  if (header.filters.length || lines.length > MAX_PORTABLE_KNOWLEDGE_RECORDS) throw new ShelfNotice('完整包不能包含私人筛选。');
  const items: ShelfRecord[] = [], knowledge: PortableKnowledge[] = [];
  for (const line of lines) {
    const row = checkedRecord(JSON.parse(line));
    if ('knowledge' in row) knowledge.push(PortableKnowledgeSchema.parse(row.knowledge));
    else items.push(parseRecord(row, true));
  }
  if (header.count !== items.length || (header.knowledgeCount ?? 0) !== knowledge.length ||
      JSON.stringify(header.dossierChains ?? []) !== JSON.stringify(dossierChainManifest(knowledge)))
    throw new ShelfNotice('交接包记录与清单不符。');
  return { items, knowledge };
}

function checkFile(file: string) {
  if (!path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.arsenal')
    throw new ShelfNotice('请选择 .arsenal 选集文件。');
}

// One serializer defines the exact content of a selected shelf for both
// the portable file and relocation preview. Covers are read through the
// saved-card identity guard, not from the original FLA or cache.
const headerLine = (records: ShelfRecords, knowledge: readonly PortableKnowledge[]) =>
  JSON.stringify({ format: knowledge.length || records.items.some(item => item.history) ? 'panda-arsenal-shelf-v2' : 'panda-arsenal-shelf-v1', count: records.items.length, filters: records.filters,
    ...(knowledge.length ? { knowledgeCount: knowledge.length, dossierChains: dossierChainManifest(knowledge) } : {}) }) + '\n';
const knowledgeLine = (record: PortableKnowledge) => appendCheck({ knowledge: record });
function recordLine(item: ShelfRecord): string | undefined {
  const image = item.cover();
  if (!image) return undefined;
  const record = { card: item.card, digest: item.digest, cover: Buffer.from(image).toString('base64'), ...(item.history ? { history: item.history } : {}) };
  return appendCheck(record);
}
// The combined folder uses the same checksummed rows as a normal restore.
export function bundleShelfBytes(records: ShelfRecords, knowledge: PortableKnowledge[]) {
  const lines = [headerLine(records, knowledge)];
  const budget = portableKnowledgeBudget();
  for (const item of records.items) {
    const line = recordLine(item);
    if (!line) throw new ShelfNotice('所选卡片已变化，请重新核对。');
    budget(line);
    lines.push(line);
  }
  for (const row of knowledge) {
    const line = knowledgeLine(row);
    budget(line);
    lines.push(line);
  }
  return Buffer.from(lines.join(''));
}
export function shelfSnapshotVersion(records: ShelfRecords, signal: AbortSignal, knowledge: readonly PortableKnowledge[] = []): string {
  signal.throwIfAborted();
  const digest = createHash('sha256').update(headerLine(records, knowledge));
  for (const item of records.items) {
    signal.throwIfAborted();
    const line = recordLine(item);
    if (line) digest.update(line);
  }
  for (const record of knowledge) { signal.throwIfAborted(); digest.update(knowledgeLine(record)); }
  return 'sha256:' + digest.digest('hex');
}

// A line holds one independent choice and its small PNG. A partial write
// leaves every preceding complete record readable. No database or source paths.
export async function backupShelf(records: ShelfRecords, knowledge: readonly PortableKnowledge[], action: Extract<ArsenalTransfer, { type: 'backup' }>,
  report: ArsenalTransferReport, signal: AbortSignal, authorize?: ShelfTransferAuthorization, assertStore?: () => void): Promise<ArsenalTransferReport> {
  assertStore?.();
  checkFile(action.file);
  authorize?.(action.file);
  // Resolve only the containing directory of a new backup; the exclusive
  // creation still owns the path and never overwrites a pre-existing file.
  const parent = authorize ? await realpath(path.dirname(action.file)) : undefined;
  const outputPath = parent ? path.join(parent, path.basename(action.file)) : action.file;
  const check = () => {
    signal.throwIfAborted(); assertStore?.(); authorize?.(action.file); authorize?.(outputPath);
    if (parent && realpathSync.native(path.dirname(action.file)) !== parent)
      throw new ShelfNotice('保存位置已变化，停止备份；已完成记录可保留。');
  };
  check();
  if (action.apply && action.expectedSourceVersion) {
    // Compute the exact selected package before opening the destination. The
    // copy uses the same snapshotted card identities and checked covers.
    if (shelfSnapshotVersion(records, signal, knowledge) !== action.expectedSourceVersion) throw new ShelfNotice('选集已变化，请重新预览。');
  }
  const digest = createHash('sha256');
  check();
  const output = action.apply ? await open(outputPath, 'wx', 0o600).catch(error => {
    if (error.code === 'EEXIST') throw new ShelfNotice('备份文件已存在，请另取文件名。');
    throw new ShelfNotice('无法创建备份，请更换保存位置。');
  }) : undefined;
  const write = async (line: string) => {
    check();
    report.bytes += Buffer.byteLength(line);
    digest.update(line);
    if (output) await output.writeFile(line);
    check();
  };
  try {
    check();
    report.total = records.items.length;
    report.filters = records.filters.length;
    await write(headerLine(records, knowledge));
    for (const item of records.items) {
      check();
      const line = recordLine(item);
      if (!line) { report.damaged++; continue; }
      await write(line);
      if (item.history && report.knowledge) {
        report.knowledge.actorHistory++;
        if (output) report.knowledge.added++;
      }
      sample(report, item.card, report.matched, action.sampleOffset);
      report.matched++;
      if (output) report.added++;
    }
    for (const record of knowledge) {
      check();
      await write(knowledgeLine(record));
      if (report.knowledge) {
        report.knowledge[record.kind] = (report.knowledge[record.kind] ?? 0) + 1;
        if (output) report.knowledge.added++;
      }
    }
    check();
    report.sourceVersion = 'sha256:' + digest.digest('hex');
    if (action.apply && action.expectedSourceVersion && report.sourceVersion !== action.expectedSourceVersion)
      throw new ShelfNotice('选集已变化，请重新预览；已写入的完整记录可保留。');
    return report;
  } finally { await output?.close(); }
}

// The largest cover generated by the shelf is 384 x 384. Bound a damaged
// line before JSON parsing, and start again at the following newline.
async function* lines(file: FileHandle, signal: AbortSignal, digest: Hash, check?: () => void) {
  check?.();
  let pending = '', oversized = false;
  const decoder = new StringDecoder('utf8');
  for await (const chunk of file.createReadStream({ start: 0, autoClose: false, signal })) {
    check?.();
    digest.update(chunk);
    const lines = decoder.write(chunk).split('\n');
    for (const [index, piece] of lines.entries()) {
      if (index) {
        check?.();
        yield oversized ? '' : pending;
        pending = '';
        oversized = false;
      }
      if (pending.length + piece.length > 4 * 1024 * 1024) oversized = true;
      if (!oversized) pending += piece;
    }
  }
  const tail = decoder.end();
  if (!oversized && pending.length + tail.length <= 4 * 1024 * 1024) pending += tail;
  else if (tail) oversized = true;
  check?.();
  if (pending || oversized) yield oversized ? '' : pending;
}

function checkedRecord(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Damaged record.');
  const { check, ...raw } = value as Record<string, unknown>;
  if (crc32(JSON.stringify(raw)) !== check) throw Error('Damaged record.');
  return raw;
}
function parseRecord(raw: object, includeHistory: boolean, report?: NonNullable<ArsenalTransferReport['knowledge']>, coverVerified = false): ShelfRecord {
  const { card, digest, cover, history } = RecordSchema.parse(raw);
  const { relativePath, archiveEntry } = card.candidate;
  if (card.frameIndex >= card.frameCount || [relativePath, archiveEntry].some(p => p !== undefined &&
    p.split('/').some(part => !part || part === '.' || part === '..' || /[\\:]/u.test(part) || part.includes('\0'))))
    throw Error('Invalid reference.');
  const bytes = Buffer.from(cover, 'base64');
  if (!coverVerified) decodeRgbaPng(bytes, 384 * 384);
  if (includeHistory && history !== undefined) {
    const parsed = HistorySchema.safeParse(history);
    if (parsed.success && parsed.data.entries.every(({ candidate }) => portableRelative(candidate.relativePath) &&
        (!candidate.archiveEntry || portableRelative(candidate.archiveEntry))))
      return { card, digest, history: parsed.data, cover: () => bytes };
    if (report) report.damaged++;
  }
  // A malformed or unchecked auxiliary history is not a damaged cover.
  return { card, digest, cover: () => bytes };
}

export async function restoreShelf(action: Extract<ArsenalTransfer, { type: 'restore' }>, report: ArsenalTransferReport,
  signal: AbortSignal, copy: (items: AsyncIterable<ShelfRecord>, filters: ShelfRecords['filters'], checkSource: () => void, knowledge: PortableKnowledge[], actors: TransferActorPlan) => Promise<void>,
  authorize?: ShelfTransferAuthorization, assertStore?: () => void) {
  assertStore?.();
  checkFile(action.file);
  authorize?.(action.file, true);
  // Reading a backup may hydrate a cloud placeholder even in read-only
  // preview. This guard is independent of write permissions and actor.
  if (await queryWindowsFileAvailability(action.file, signal) !== 'local')
    throw new ShelfNotice('备份文件尚未确认本地可用，请先手动取回。');
  authorize?.(action.file, true);
  const canonical = await realpath(action.file);
  const check = () => { signal.throwIfAborted(); assertStore?.(); authorize?.(action.file, true); authorize?.(canonical, true); };
  check();
  if (await queryWindowsFileAvailability(canonical, signal) !== 'local')
    throw new ShelfNotice('备份文件尚未确认本地可用，请先手动取回。');
  check();
  const input = await open(canonical, 'r');
  const digest = createHash('sha256');
  const reader = lines(input, signal, digest, check);
  try {
    check();
    const stat = await input.stat({ bigint: true });
    check();
    if (!stat.isFile()) throw new ShelfNotice('请选择选集备份文件。');
    const metadata = selectedSourceVersion(stat);
    const assertStable = async () => {
      check();
      if (selectedSourceVersion(await input.stat({ bigint: true })) !== metadata ||
          (authorize ? !matchesSelectedSourceSync(action.file, metadata, canonical) :
            selectedSourceVersion(await lstat(canonical, { bigint: true })) !== metadata || await realpath(action.file) !== canonical))
        throw new ShelfNotice('备份文件已变化，请重新预览。');
      check();
    };
    const selected = action.ids && new Set(action.ids);
    // A streamed preflight creates the selected actor-group plan before any
    // write (also needed for preview and a fresh explicit restore). Retain
    // only compact group/frame keys and selected-record digests, not PNGs
    // or complete decoded records. Exact line pins let the actual pass reuse
    // successful cover validation without decoding the same PNG twice.
    const linePins = new Map<number, { digest: string; coverVerified?: true }>();
    const actors = createTransferActorPlan();
    const lineDigest = (line: string) => createHash('sha256').update(line).digest('hex');
    const expected = action.apply && action.expectedSourceVersion ? splitSelectedSourceVersion(action.expectedSourceVersion) : undefined;
    if (expected && (expected.metadata !== metadata || !expected.digest)) throw new ShelfNotice('备份文件已变化，请重新预览。');
    const hash = createHash('sha256');
    let index = 0;
    const preflightBudget = portableKnowledgeBudget();
    for await (const line of lines(input, signal, hash, check)) {
      if (index === 0) {
        linePins.set(index, { digest: lineDigest(line) });
        if (!expected) {
          let header: unknown;
          try { header = JSON.parse(line); } catch { throw new ShelfNotice('备份文件头已损坏。'); }
          if (!Header.safeParse(header).success) throw new ShelfNotice('无法读取选集备份。');
        }
      } else {
        let decoded: { card?: { id?: unknown }; knowledge?: unknown } | undefined;
        try { decoded = JSON.parse(line); } catch { /* The actual pass reports damaged records. */ }
        const id = decoded?.card?.id;
        if (decoded?.knowledge && action.includeKnowledge && !selected) {
          preflightBudget(line);
          linePins.set(index, { digest: lineDigest(line) });
        } else if (!action.knowledgeOnly && typeof id === 'string' && (!selected || selected.has(id))) {
          const pin: { digest: string; coverVerified?: true } = { digest: lineDigest(line) };
          linePins.set(index, pin);
          try {
            const record = parseRecord(checkedRecord(decoded), false);
            actors.add(record);
            pin.coverVerified = true;
          } catch { /* Damaged rows have no valid actor decision. */ }
        }
      }
      index++;
    }
    const plannedDigest = hash.digest('hex');
    if (expected && plannedDigest !== expected.digest) throw new ShelfNotice('备份文件已变化，请重新预览。');
    if (!linePins.has(0)) throw new ShelfNotice('备份文件头已损坏。');
    await assertStable();
    report.bytes = Number(stat.size);
    check();
    const line = (await reader.next()).value;
    check();
    if (typeof line !== 'string' || linePins.get(0)?.digest !== lineDigest(line))
      throw new ShelfNotice('备份文件已变化，请重新预览。');
    let data: unknown;
    try { data = line && JSON.parse(line); } catch { throw new ShelfNotice('备份文件头已损坏。'); }
    const header = Header.safeParse(data);
    if (!header.success) throw new ShelfNotice('无法读取选集备份。');
    const headerData = header.data;
    const hasKnowledge = headerData.format === 'panda-arsenal-shelf-v2';
    const count = headerData.count, knowledgeCount = hasKnowledge ? headerData.knowledgeCount ?? 0 : 0;
    if (action.includeKnowledge && !selected && knowledgeCount > MAX_PORTABLE_KNOWLEDGE_RECORDS)
      throw new ShelfNotice('辅助知识超过本次安全处理容量，请缩小范围后重新预览。');
    const knowledge: PortableKnowledge[] = [], damagedKnowledge: PortableKnowledge[] = [], budget = portableKnowledgeBudget();
    let unidentifiedKnowledgeDamage = false;
    let verifiedDigest: string | undefined;
    async function* rows() {
      let read = 0, knowledgeRead = 0, index = 0;
      for await (const value of reader) {
        check();
        index++;
        let decoded: unknown;
        try { decoded = JSON.parse(value); }
        catch { read++; report.damaged++; continue; }
        if (decoded && typeof decoded === 'object' && 'knowledge' in decoded) {
          knowledgeRead++;
          if (!action.includeKnowledge || selected || !report.knowledge) continue;
          budget(value);
          let raw: object;
          try { raw = checkedRecord(decoded); } catch {
            report.knowledge.damaged++;
            // Only a schema-valid identity can localize damage; its contents
            // are never supplied to the writer or returned as evidence.
            const damaged = PortableKnowledgeSchema.safeParse(decoded.knowledge);
            if (damaged.success) damagedKnowledge.push(damaged.data);
            else unidentifiedKnowledgeDamage = true;
            continue;
          }
          const parsed = z.strictObject({ knowledge: PortableKnowledgeSchema }).safeParse(raw);
          if (!parsed.success || knowledgeRead > knowledgeCount) {
            report.knowledge.damaged++;
            unidentifiedKnowledgeDamage = true;
            continue;
          }
          if (linePins.get(index)?.digest !== lineDigest(value)) throw new ShelfNotice('备份记录已变化，请重新预览。');
          if (action.apply) await assertStable();
          knowledge.push(parsed.data.knowledge);
          continue;
        }
        read++;
        if (action.knowledgeOnly) continue;
        const pin = linePins.get(index);
        // A selected row changed since planning: do not let its newly
        // supplied metadata participate in the older actor decisions.
        if (pin && pin.digest !== lineDigest(value)) throw new ShelfNotice('备份记录已变化，请重新预览。');
        let record: ShelfRecord;
        try { record = parseRecord(checkedRecord(decoded), !!action.includeKnowledge && hasKnowledge, report.knowledge, pin?.coverVerified); }
        catch { report.damaged++; continue; }
        if (!selected || selected.has(record.card.id)) {
          if (!pin?.coverVerified) throw new ShelfNotice('备份记录已变化，请重新预览。');
          if (action.apply) await assertStable();
          check();
          yield record;
        }
      }
      report.damaged += Math.max(0, count - read);
      if (report.knowledge && !selected) {
        const missing = Math.max(0, knowledgeCount - knowledgeRead);
        report.knowledge.damaged += missing;
        unidentifiedKnowledgeDamage ||= missing > 0;
      }
      if (action.knowledgeOnly) {
        // No card writes are possible in this mode. Finish authenticating the
        // package before handing any selected correction chain to the writer.
        await assertStable();
        verifiedDigest = digest.digest('hex');
        if (verifiedDigest !== plannedDigest) throw new ShelfNotice('备份文件已变化，请重新预览。');
      }
      if (report.knowledge && !selected) {
        const chosen = dossierChainSelection(knowledge, action.knowledgeDossierIds, action.sampleOffset ?? 0, report, damagedKnowledge, unidentifiedKnowledgeDamage, headerData.dossierChains);
        knowledge.splice(0, knowledge.length, ...chosen);
      }
    }
    check();
    await copy(rows(), selected || action.knowledgeOnly ? [] : headerData.filters, check, knowledge, actors);
    check();
    if (!selected && !action.knowledgeOnly) report.total += report.damaged;
    await assertStable();
    const actualDigest = verifiedDigest ?? digest.digest('hex');
    if (actualDigest !== plannedDigest) throw new ShelfNotice('备份文件已变化，请重新预览；已处理的完整记录可保留。');
    report.sourceVersion = withSelectedSourceDigest(metadata, actualDigest);
    if (action.apply && action.expectedSourceVersion && report.sourceVersion !== action.expectedSourceVersion)
      throw new ShelfNotice('备份文件已变化，请重新预览；已处理的完整记录可保留。');
    return report;
  } finally { await reader.return(); await input.close(); }
}
