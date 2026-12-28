import { realpathSync } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { createHash, type Hash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { matchesSelectedSourceSync, selectedSourceVersion, withSelectedSourceDigest, splitSelectedSourceVersion } from '../services/selected-source-version';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { z } from 'zod';
import type { ArsenalTransfer } from '../../shared/desktop-automation-api';
import { ArsenalCardSchema, ArsenalFilterSchema, type ArsenalTransferReport, type ArsenalCard } from '../../shared/fla-library-api';
import { decodeRgbaPng } from '../services/sprite-sheet-atlas';
import { ShelfNotice, type ShelfRecord, type ShelfRecords } from './arsenal-shelf-records';
import { queryWindowsFileAvailability } from '../services/windows-volume';
import type { ShelfTransferAuthorization } from './arsenal-shelf-transfer';

const Header = z.strictObject({
  format: z.literal('panda-arsenal-shelf-v1'), count: z.int().nonnegative(),
  filters: z.array(ArsenalFilterSchema.omit({ id: true })),
});

const RecordSchema = z.strictObject({
  card: ArsenalCardSchema, digest: z.string().regex(/^[0-9a-f]{64}$/u).optional(), cover: z.string().min(1),
});

export function sample(report: ArsenalTransferReport, card: ArsenalCard, index: number, offset = 0) {
  if (index < offset || report.samples.length >= 48) return;
  const { relativePath, libraryItemName: name } = card.candidate;
  report.samples.push({ id: card.id, name, relativePath, frameIndex: card.frameIndex });
}

function checkFile(file: string) {
  if (!path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.arsenal')
    throw new ShelfNotice('请选择 .arsenal 选集文件。');
}

// One serializer defines the exact content of a selected shelf for both
// the portable file and relocation preview. Covers are read through the
// saved-card identity guard, not from the original FLA or cache.
const headerLine = (records: ShelfRecords) =>
  JSON.stringify({ format: 'panda-arsenal-shelf-v1', count: records.items.length, filters: records.filters }) + '\n';
function recordLine(item: ShelfRecord): string | undefined {
  const image = item.cover();
  if (!image) return undefined;
  const record = { card: item.card, digest: item.digest, cover: Buffer.from(image).toString('base64') };
  return JSON.stringify({ ...record, check: crc32(JSON.stringify(record)) }) + '\n';
}
export function shelfSnapshotVersion(records: ShelfRecords, signal: AbortSignal): string {
  signal.throwIfAborted();
  const digest = createHash('sha256').update(headerLine(records));
  for (const item of records.items) {
    signal.throwIfAborted();
    const line = recordLine(item);
    if (line) digest.update(line);
  }
  return 'sha256:' + digest.digest('hex');
}

// A line holds one independent choice and its small PNG. A partial write
// leaves every preceding complete record readable. No database or source paths.
export async function backupShelf(records: ShelfRecords, action: Extract<ArsenalTransfer, { type: 'backup' }>,
  report: ArsenalTransferReport, signal: AbortSignal, authorize?: ShelfTransferAuthorization): Promise<ArsenalTransferReport> {
  checkFile(action.file);
  authorize?.(action.file);
  // Resolve only the containing directory of a new backup; the exclusive
  // creation still owns the path and never overwrites a pre-existing file.
  const parent = authorize ? await realpath(path.dirname(action.file)) : undefined;
  const outputPath = parent ? path.join(parent, path.basename(action.file)) : action.file;
  const check = () => {
    signal.throwIfAborted(); authorize?.(action.file); authorize?.(outputPath);
    if (parent && realpathSync(path.dirname(action.file)) !== parent)
      throw new ShelfNotice('保存位置已变化，停止备份；已完成记录可保留。');
  };
  check();
  if (action.apply && action.expectedSourceVersion) {
    // Compute the exact selected package before opening the destination. The
    // copy uses the same snapshotted card identities and checked covers.
    if (shelfSnapshotVersion(records, signal) !== action.expectedSourceVersion) throw new ShelfNotice('选集已变化，请重新预览。');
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
    await write(headerLine(records));
    for (const item of records.items) {
      check();
      const line = recordLine(item);
      if (!line) { report.damaged++; continue; }
      await write(line);
      sample(report, item.card, report.matched, action.sampleOffset);
      report.matched++;
      if (output) report.added++;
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

function parseRecord(line: string): ShelfRecord {
  const { check, ...raw } = JSON.parse(line);
  if (crc32(JSON.stringify(raw)) !== check) throw Error('Damaged record.');
  const { card, digest, cover } = RecordSchema.parse(raw);
  const { relativePath, archiveEntry } = card.candidate;
  if (card.frameIndex >= card.frameCount || [relativePath, archiveEntry].some(p => p !== undefined &&
    p.split('/').some(part => !part || part === '.' || part === '..' || /[\\:]/u.test(part) || part.includes('\0'))))
    throw Error('Invalid reference.');
  const bytes = Buffer.from(cover, 'base64');
  decodeRgbaPng(bytes, 384 * 384);
  return { card, digest, cover: () => bytes };
}

export async function restoreShelf(action: Extract<ArsenalTransfer, { type: 'restore' }>, report: ArsenalTransferReport,
  signal: AbortSignal, copy: (items: AsyncIterable<ShelfRecord>, filters: ShelfRecords['filters'], checkSource: () => void) => Promise<void>,
  authorize?: ShelfTransferAuthorization) {
  checkFile(action.file);
  authorize?.(action.file, true);
  // Reading a backup may hydrate a cloud placeholder even in read-only
  // preview. This guard is independent of write permissions and actor.
  if (await queryWindowsFileAvailability(action.file, signal) !== 'local')
    throw new ShelfNotice('备份文件尚未确认本地可用，请先手动取回。');
  authorize?.(action.file, true);
  const canonical = await realpath(action.file);
  const check = () => { signal.throwIfAborted(); authorize?.(action.file, true); authorize?.(canonical, true); };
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
    // Only potentially selected rows need a small content pin. Recheck each
    // line before inserting, so even a same-metadata overwrite during parsing
    // cannot substitute a new card after the complete-file hash check.
    const linePins = action.apply && action.expectedSourceVersion ? new Map<number, string>() : undefined;
    const lineDigest = (line: string) => createHash('sha256').update(line).digest('hex');
    if (action.apply && action.expectedSourceVersion) {
      const expected = splitSelectedSourceVersion(action.expectedSourceVersion);
      if (expected.metadata !== metadata || !expected.digest) throw new ShelfNotice('备份文件已变化，请重新预览。');
      // Hash the already-open file (not a second path), then use the same
      // descriptor to parse. A different file cannot substitute its contents.
      const hash = createHash('sha256');
      let index = 0;
      for await (const line of lines(input, signal, hash, check)) {
        if (index === 0) linePins!.set(index, lineDigest(line));
        else {
          try {
            const id = JSON.parse(line)?.card?.id;
            if (typeof id === 'string' && (!selected || selected.has(id))) linePins!.set(index, lineDigest(line));
          } catch { /* Damaged records are skipped by the real restore, as before. */ }
        }
        index++;
      }
      if (hash.digest('hex') !== expected.digest) throw new ShelfNotice('备份文件已变化，请重新预览。');
      await assertStable();
    }
    report.bytes = Number(stat.size);
    check();
    const line = (await reader.next()).value;
    check();
    if (linePins && (typeof line !== 'string' || linePins.get(0) !== lineDigest(line)))
      throw new ShelfNotice('备份文件已变化，请重新预览。');
    let data: unknown;
    try { data = line && JSON.parse(line); } catch { throw new ShelfNotice('备份文件头已损坏。'); }
    const header = Header.safeParse(data);
    if (!header.success) throw new ShelfNotice('无法读取选集备份。');
    const count = header.data.count;
    async function* rows() {
      let read = 0;
      for await (const value of reader) {
        check();
        read++;
        let record: ShelfRecord;
        try { record = parseRecord(value); }
        catch { report.damaged++; continue; }
        if (!selected || selected.has(record.card.id)) {
          if (linePins) {
            if (linePins.get(read) !== lineDigest(value)) throw new ShelfNotice('备份记录已变化，请重新预览。');
            await assertStable();
          }
          check();
          yield record;
        }
      }
      report.damaged += Math.max(0, count - read);
    }
    check();
    await copy(rows(), selected ? [] : header.data.filters, check);
    check();
    if (!selected) report.total += report.damaged;
    await assertStable();
    report.sourceVersion = withSelectedSourceDigest(metadata, digest.digest('hex'));
    if (action.apply && action.expectedSourceVersion && report.sourceVersion !== action.expectedSourceVersion)
      throw new ShelfNotice('备份文件已变化，请重新预览；已处理的完整记录可保留。');
    return report;
  } finally { await reader.return(); await input.close(); }
}
