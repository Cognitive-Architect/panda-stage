import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import { fromBufferPromise, fromFdPromise, getFileNameLowLevel, validateFileName, type Entry, type ZipFile } from 'yauzl';
import { FLA_IMPORT_LIMITS as limits } from '../../shared/fla-import-api';
import { matchesSelectedSource, selectedSourceVersion } from './selected-source-version';

export type ZipFlaMember = { archiveEntry: string; sourceVersion: string; bytes: number };

function nameOf(entry: Entry) {
  return getFileNameLowLevel(entry.generalPurposeBitFlag, entry.fileNameRaw, entry.extraFields, false);
}

function describe(entry: Entry, outer: string, archiveEntry: string): ZipFlaMember {
  const key = createHash('sha256').update(JSON.stringify([
    archiveEntry, entry.relativeOffsetOfLocalHeader, entry.crc32, entry.uncompressedSize,
  ])).digest('hex').slice(0, 32);
  return { archiveEntry, sourceVersion: 'zip:' + key + ':' + outer, bytes: entry.uncompressedSize };
}

export function outerZipVersion(version: string) {
  return version.slice(version.indexOf(':', 4) + 1);
}

// Inner names are identifiers only. They are never filesystem paths.
// Pin the outer file throughout enumeration, inflation and the final check.
async function withZip<T>(source: string, outer: string, visit: (archive: ZipFile) => Promise<T>) {
  if (!await matchesSelectedSource(source, outer)) throw Error('Archive changed.');
  const file = await open(source, 'r');
  try {
    if (selectedSourceVersion(await file.stat({ bigint: true })) !== outer) throw Error('Archive changed.');
    // Validate each decoded name independently so one bad path cannot hide
    // the other members. Use yauzl's Unicode extra fields and path rules.
    const archive = await fromFdPromise(file.fd, { autoClose: false, decodeStrings: false });
    if (archive.entryCount > limits.maxZipEntries) throw Error('Too many ZIP entries.');
    const result = await visit(archive);
    if (selectedSourceVersion(await file.stat({ bigint: true })) !== outer || !await matchesSelectedSource(source, outer)) {
      throw Error('Archive changed.');
    }
    return result;
  } finally { await file.close(); }
}

function usable(entry: Entry, name: string) {
  return entry.canDecodeFileData() && !entry.isEncrypted() && entry.uncompressedSize <= limits.maxSourceBytes &&
    name.length <= 32_767 && !validateFileName(name) && !name.includes('\0') &&
    !name.split('/').some(part => !part || part === '.' || part === '..' || /[:\\]/u.test(part));
}

export function listZipFlas(source: string, outer: string, signal: AbortSignal) {
  return withZip(source, outer, async archive => {
    const members: ZipFlaMember[] = [];
    let skipped = 0, nestedArchiveCount = 0, expanded = 0;
    for await (const entry of archive.eachEntry()) {
      signal.throwIfAborted();
      const name = nameOf(entry);
      if (/\.(zip|7z|rar)$/iu.test(name)) { nestedArchiveCount++; continue; }
      if (!/\.fla$/iu.test(name)) continue;
      if (!usable(entry, name) || expanded + entry.uncompressedSize > limits.maxExpandedArchiveBytes) {
        skipped++;
        continue;
      }
      expanded += entry.uncompressedSize;
      members.push(describe(entry, outer, name));
    }
    return { members, skipped, nestedArchiveCount };
  });
}

async function readMember(archive: ZipFile, entry: Entry, signal?: AbortSignal) {
  const bytes = Buffer.alloc(entry.uncompressedSize);
  let offset = 0;
  for await (const chunk of await archive.openReadStreamPromise(entry)) {
    signal?.throwIfAborted();
    if (offset + chunk.length > bytes.length) throw Error('Incorrect expanded size.');
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== bytes.length || crc32(bytes) !== entry.crc32) throw Error('Damaged ZIP member.');
  return bytes;
}

/** Handoff archives contain only explicitly chosen FLAs, stored without
 * compression. Verify both the exact inventory and the selected bytes. */
export async function verifyBundleZip(bytes: Buffer, expected: ReadonlyMap<string, string>) {
  const archive = await fromBufferPromise(bytes, { decodeStrings: false });
  const pending = new Map(expected);
  let remaining = bytes.length;
  try {
    if (archive.entryCount !== pending.size) return false;
    for await (const entry of archive.eachEntry()) {
      const name = nameOf(entry);
      if (!pending.has(name) || !usable(entry, name) || entry.compressionMethod !== 0 ||
          entry.uncompressedSize > remaining) return false;
      remaining -= entry.uncompressedSize;
      const content = await readMember(archive, entry);
      if (createHash('sha256').update(content).digest('hex') !== pending.get(name)) return false;
      pending.delete(name);
    }
    return !pending.size;
  } finally { archive.close(); }
}

export function readZipFla(source: string, version: string, signal?: AbortSignal) {
  const outer = outerZipVersion(version);
  return withZip(source, outer, async archive => {
    for await (const entry of archive.eachEntry()) {
      signal?.throwIfAborted();
      const name = nameOf(entry);
      if (!/\.fla$/iu.test(name) || !usable(entry, name)) continue;
      const found = describe(entry, outer, name);
      if (found.sourceVersion !== version) continue;
      const bytes = await readMember(archive, entry, signal);
      return { archiveEntry: found.archiveEntry, bytes };
    }
    throw Error('ZIP member changed.');
  });
}
