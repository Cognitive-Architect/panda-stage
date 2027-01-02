import { createHash } from 'node:crypto';
import { constants, promises as fs, type BigIntStats } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { libraryItemKey, makeSymbolAliasIndex, resolveSymbolAlias } from '../../shared/fla-xfl-symbol-aliases';
import JSZip from 'jszip';
import { queryWindowsFileAvailability } from './windows-volume';
import { readZipFla } from './fla-library-zip';
import { matchesSelectedSource, selectedSourceVersion, splitSelectedSourceVersion, SelectedSourceAccessDenied } from './selected-source-version';
import { promisify } from 'node:util';
import { setImmediate as yieldToMain } from 'node:timers/promises';
import { inflateRaw, inflateRawSync } from 'node:zlib';

const inflateRawAsync = promisify(inflateRaw);
import {
  FLA_IMPORT_LIMITS,
  type FlaImportErrorCode,
} from '../../shared/fla-import-api';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const OLE2_SIGNATURE = 0xe011cfd0;
const ZIP_COMMENT_LIMIT = 0xffff;

export interface FlaArchiveEntry {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  compressionMethod: number;
  dataOffset: number;
  isXml: boolean;
}

export interface FlaPreflightResult {
  sourcePath: string;
  basename: string;
  byteLength: number;
  sha256: string;
  bytes: Uint8Array;
  entries: FlaArchiveEntry[];
  containsActionScript: boolean;
  // Owned by this strict inspection only; not copied into the project or IPC.
  actorXml?: { text: Map<string, string>; labels: Map<string, string> };
}

export interface FlaSourceBytes {
  readonly fileVersion?: string;
  sourcePath: string;
  basename: string;
  byteLength: number;
  sha256: string;
  bytes: Uint8Array;
}

export class FlaPreflightError extends Error {
  readonly code: FlaImportErrorCode;

  constructor(code: FlaImportErrorCode, message: string) {
    super(message);
    this.name = 'FlaPreflightError';
    this.code = code;
  }
}

function fail(code: FlaImportErrorCode, message: string): never {
  throw new FlaPreflightError(code, message);
}

function readUInt16(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readUInt32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0) |
    ((bytes[offset + 1] ?? 0) << 8) |
    ((bytes[offset + 2] ?? 0) << 16) |
    ((bytes[offset + 3] ?? 0) << 24)
  ) >>> 0;
}

function isWithin(bytes: Uint8Array, offset: number, length: number): boolean {
  return (
    Number.isSafeInteger(offset) &&
    Number.isSafeInteger(length) &&
    offset >= 0 &&
    length >= 0 &&
    offset <= bytes.byteLength &&
    length <= bytes.byteLength - offset
  );
}

function decodeName(bytes: Uint8Array, offset: number, length: number): string {
  if (!isWithin(bytes, offset, length)) {
    fail('MALFORMED_ARCHIVE', 'ZIP filename exceeds the source boundary');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      bytes.slice(offset, offset + length),
    );
  } catch {
    fail('MALFORMED_ARCHIVE', 'ZIP filename is not valid UTF-8');
  }
}

function normalizedArchivePath(name: string): string {
  if (
    name.includes('\0') ||
    name.includes('\\') ||
    name.startsWith('/') ||
    name.startsWith('//') ||
    /^[a-zA-Z]:/u.test(name)
  ) {
    fail('MALFORMED_ARCHIVE', `Unsafe archive path: ${name}`);
  }

  const segments = name.split('/');
  const isDirectory = name.endsWith('/');
  const meaningfulSegments = isDirectory ? segments.slice(0, -1) : segments;
  if (
    meaningfulSegments.length === 0 ||
    meaningfulSegments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')
  ) {
    fail('MALFORMED_ARCHIVE', `Ambiguous archive path: ${name}`);
  }

  // Windows is case-insensitive and Unicode-normalizing filesystems can
  // collapse distinct spellings.  This key is only for collision detection;
  // no archive name is ever used as a filesystem path.
  return name.normalize('NFKC').toLocaleLowerCase('en-US');
}

function locateEndOfCentralDirectory(bytes: Uint8Array): number {
  const first = Math.max(0, bytes.byteLength - (22 + ZIP_COMMENT_LIMIT));
  for (let offset = bytes.byteLength - 22; offset >= first; offset -= 1) {
    if (isWithin(bytes, offset, 22) && readUInt32(bytes, offset) === EOCD_SIGNATURE) {
      const commentLength = readUInt16(bytes, offset + 20);
      if (offset + 22 + commentLength === bytes.byteLength) {
        return offset;
      }
    }
  }
  fail('MALFORMED_ARCHIVE', 'ZIP end-of-central-directory record is missing');
}

function readEntryData(bytes: Uint8Array, entry: FlaArchiveEntry, maximum: number = FLA_IMPORT_LIMITS.maxXmlBytes): Uint8Array {
  if (!isWithin(bytes, entry.dataOffset, entry.compressedSize)) {
    fail('MALFORMED_ARCHIVE', `ZIP entry data exceeds the source boundary: ${entry.name}`);
  }

  const compressed = bytes.slice(
    entry.dataOffset,
    entry.dataOffset + entry.compressedSize,
  );
  if (entry.compressionMethod === 0) {
    return compressed;
  }
  if (entry.compressionMethod === 8) {
    try {
      return new Uint8Array(
        inflateRawSync(compressed, {
          maxOutputLength: maximum + 1,
        }),
      );
    } catch (error) {
      fail(
        'MALFORMED_ARCHIVE',
        `ZIP entry could not be safely inflated: ${entry.name} (${String(error)})`,
      );
    }
  }
  fail(
    'MALFORMED_ARCHIVE',
    `Unsupported or unsafe ZIP compression method for ${entry.name}`,
  );
}

/**
 * Index the archive once, with every structural check the import preflight
 * performs (path safety and collisions, compression method, encryption, local
 * versus central agreement, per-entry and expanded budgets). XML entries are
 * not inflated here: callers read only the entries they need through
 * {@link readFlaArchiveEntryTextAsync}. This is the single archive reader used by
 * both the import preflight and the Main-side source preparation.
 */
export function indexFlaArchive(bytes: Uint8Array): { readonly entries: readonly FlaArchiveEntry[] } {
  return parseZip(bytes, false);
}

/**
 * Bounded async entry reader backed by libuv `inflateRaw` so Main-side
 * archive extraction stays responsive and cancellable across entries (R001).
 */
export async function readFlaArchiveEntryTextAsync(
  bytes: Uint8Array,
  entry: FlaArchiveEntry,
  maximum: number = FLA_IMPORT_LIMITS.maxXmlBytes,
): Promise<string> {
  if (!isWithin(bytes, entry.dataOffset, entry.compressedSize)) {
    fail('MALFORMED_ARCHIVE', `ZIP entry data exceeds the source boundary: ${entry.name}`);
  }
  const compressed = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
  let data: Uint8Array;
  if (entry.compressionMethod === 0) {
    data = compressed;
  } else if (entry.compressionMethod === 8) {
    try {
      const inflated = await inflateRawAsync(compressed, { maxOutputLength: maximum + 1 });
      data = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
    } catch (error) {
      fail(
        'MALFORMED_ARCHIVE',
        `ZIP entry could not be safely inflated: ${entry.name} (${String(error)})`,
      );
    }
  } else {
    fail(
      'MALFORMED_ARCHIVE',
      `Unsupported or unsafe ZIP compression method for ${entry.name}`,
    );
  }
  if (data.byteLength > maximum) {
    fail(
      'XML_LIMIT_EXCEEDED',
      `ZIP entry exceeds the bounded XML size limit: ${entry.name}`,
    );
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(data);
}

export function readSelectedFlaArchiveEntry(bytes: Uint8Array, entry: FlaArchiveEntry, maximum: number): Uint8Array {
  if (entry.uncompressedSize > maximum || entry.compressedSize > maximum) {
    fail('MEDIA_LIMIT_EXCEEDED', 'The selected embedded media exceeds the import byte limit.');
  }
  const data = readEntryData(bytes, entry, maximum);
  if (data.byteLength !== entry.uncompressedSize) {
    fail('MALFORMED_ARCHIVE', 'The selected embedded media has an incorrect stored length.');
  }
  return data;
}

function rejectExternalXmlMarkup(markup: string, entryName: string): void {
  // Namespace identifiers are names, not resource fetches. Keep the existing
  // policy on actual markup attributes and processing instructions.
  const policyMarkup = markup.replace(/\s+xmlns(?::[A-Za-z_][A-Za-z0-9_.-]*)?\s*=\s*(?:"[^"]*"|'[^']*')/gu, '');
  // Animate embeds an SVG as JSON inside brushParam. Treat only these
  // escaped namespace declarations as names. Keep checking every URL in
  // actual attributes, including xlink:href, in the same brush.
  const checked = entryName === 'PaintBrushDefinitions.xml' && markup.startsWith('<paintbrushdefinition ')
    ? policyMarkup.replaceAll(' xmlns=\\"http://www.w3.org/2000/svg\\"', '')
      .replaceAll(' xmlns:xlink=\\"http://www.w3.org/1999/xlink\\"', '')
    : policyMarkup;
  const lower = checked.toLocaleLowerCase('en-US');
  if (
    lower.includes('<!doctype') ||
    lower.includes('<!entity') ||
    lower.includes(' system ') ||
    lower.includes(' public ') ||
    lower.includes('xinclude') ||
    lower.includes('http://') ||
    lower.includes('https://') ||
    lower.includes('file:')
  ) {
    fail('MALFORMED_XFL', `External XML resources are not permitted: ${entryName}`);
  }
}

function decodeXmlCharacterReferences(value: string): string {
  return value.replace(/&#(?:x([0-9a-f]+)|(\d+));/giu, (reference, hexadecimal: string | undefined, decimal: string | undefined) => {
    const codePoint = Number.parseInt(hexadecimal ?? decimal ?? '', hexadecimal ? 16 : 10);
    const isXmlCharacter =
      codePoint === 0x09 ||
      codePoint === 0x0a ||
      codePoint === 0x0d ||
      (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
      (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
      (codePoint >= 0x10000 && codePoint <= 0x10ffff);
    return isXmlCharacter ? String.fromCodePoint(codePoint) : reference;
  });
}

function* validateXml(text: string, entryName: string, folderReferences = false, labels?: Map<string, string>): Generator<void, boolean> {
  if (!text.trim()) {
    if (entryName === 'DOMDocument.xml') fail('MALFORMED_XFL', 'DOMDocument.xml is empty');
    return false;
  }
  let depth = 0;
  let rootCount = 0;
  const stack: string[] = [];
  const namespaceFrames: Array<Array<{ prefix: string; previousValue?: string }>> = [];
  const namespaces = new Map<string, string>();
  const tokenPattern = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE\b|<!ENTITY\b|<\?[\s\S]*?\?>|<\/?([A-Za-z_][A-Za-z0-9_.:-]*)(?:\s+(?:"[^"]*"|'[^']*'|[^"'<>])*)?\s*\/?>/giu;

  let count = 0;
  for (const match of text.matchAll(tokenPattern)) {
    if (++count % 2048 === 0) yield;
    const token = match[0];
    if (token.startsWith('<!--') || token.startsWith('<![CDATA[')) continue;
    if (/^<!DOCTYPE\b/iu.test(token) || /^<!ENTITY\b/iu.test(token)) {
      fail('MALFORMED_XFL', `XML declarations are not permitted: ${entryName}`);
    }
    if (token.startsWith('<?')) {
      rejectExternalXmlMarkup(token, entryName);
      continue;
    }

    const tagName = match[1];
    if (!tagName) continue;
    rejectExternalXmlMarkup(token, entryName);

    if (token.startsWith('</')) {
      depth -= 1;
      if (depth < 0 || stack.pop() !== tagName) {
        fail('MALFORMED_XFL', `XML closing tag is malformed: ${entryName}`);
      }
      const namespaceChanges = namespaceFrames.pop() ?? [];
      for (const change of namespaceChanges) {
        if (change.previousValue === undefined) namespaces.delete(change.prefix);
        else namespaces.set(change.prefix, change.previousValue);
      }
      continue;
    }

    if (folderReferences) {
      const attributes = /\s([A-Za-z_][\w.:-]*)\s*=\s*(["'])([\s\S]*?)\2/gu;
      for (const [, key, , value] of token.matchAll(attributes)) {
        if (!key || !/^(?:href|bitmapDataHRef|soundDataHRef)$/iu.test(key)) continue;
        const ref = decodeXmlCharacterReferences(value ?? '').replaceAll('\\', '/').trim();
        if (/^(?:\/|[a-z][a-z\d+.-]*:)/iu.test(ref) || ref.includes('\0') ||
            ref.split('/').includes('..')) {
          fail('MALFORMED_XFL', 'The XFL contains a media or library reference outside the project folder.');
        }
      }
    }

    const namespaceChanges: Array<{ prefix: string; previousValue?: string }> = [];
    const namespacePattern = /\sxmlns(?::([A-Za-z_][A-Za-z0-9_.-]*))?\s*=\s*(["'])([\s\S]*?)\2/gu;
    for (const namespaceMatch of token.matchAll(namespacePattern)) {
      const prefix = namespaceMatch[1] ?? '';
      namespaceChanges.push({ prefix, previousValue: namespaces.get(prefix) });
      namespaces.set(prefix, decodeXmlCharacterReferences(namespaceMatch[3] ?? ''));
    }

    const separator = tagName.indexOf(':');
    const prefix = separator === -1 ? '' : tagName.slice(0, separator);
    const localName = separator === -1 ? tagName : tagName.slice(separator + 1);
    if (localName === 'include' && namespaces.get(prefix) === 'http://www.w3.org/2001/XInclude') {
      fail('MALFORMED_XFL', `XInclude is not permitted: ${entryName}`);
    }

    if (depth === 0) {
      if (labels && tagName === 'DOMSymbolItem' && /^LIBRARY\//iu.test(entryName)) {
        // Use the root token we already validated, not a second document scan.
        for (const [, key, , raw] of token.matchAll(/\s([A-Za-z_][\w.:-]*)\s*=\s*(["'])([\s\S]*?)\2/gu)) {
          if (key !== 'name' || !raw) continue;
          const name = decodeXmlCharacterReferences(raw.replaceAll('&amp;', '&#38;').replaceAll('&lt;', '&#60;')
            .replaceAll('&gt;', '&#62;').replaceAll('&quot;', '&#34;').replaceAll('&apos;', '&#39;')).trim();
          if (name && name.length <= 500) labels.set(entryName, name);
        }
      }
      rootCount += 1;
      if (rootCount > 1) fail('MALFORMED_XFL', `XML has multiple roots: ${entryName}`);
    }
    if (!token.endsWith('/>')) {
      depth += 1;
      stack.push(tagName);
      namespaceFrames.push(namespaceChanges);
      if (depth > FLA_IMPORT_LIMITS.maxRecursionDepth) {
        fail('XML_LIMIT_EXCEEDED', `XML nesting depth exceeds the limit: ${entryName}`);
      }
    } else {
      for (const change of namespaceChanges) {
        if (change.previousValue === undefined) namespaces.delete(change.prefix);
        else namespaces.set(change.prefix, change.previousValue);
      }
    }
  }

  if (depth !== 0 || stack.length !== 0 || rootCount !== 1) {
    fail('MALFORMED_XFL', `XML document is not balanced: ${entryName}`);
  }
  return /<script(?:\s|>)/iu.test(text) || /actionscript|doabc/iu.test(text);
}

function checkXmlSize(entry: FlaArchiveEntry): void {
  if (entry.uncompressedSize > FLA_IMPORT_LIMITS.maxXmlBytes) {
    fail('XML_LIMIT_EXCEEDED', `XML entry exceeds the limit: ${entry.name}`);
  }
}

function inspectXml(bytes: Uint8Array, entry: FlaArchiveEntry): boolean {
  if (!entry.isXml) return false;
  checkXmlSize(entry);
  const xmlBytes = readEntryData(bytes, entry);
  if (xmlBytes.byteLength > FLA_IMPORT_LIMITS.maxXmlBytes) {
    fail('XML_LIMIT_EXCEEDED', `Expanded XML entry exceeds the limit: ${entry.name}`);
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(xmlBytes);
  const check = validateXml(text, entry.name);
  let step = check.next();
  while (!step.done) step = check.next();
  return step.value;
}

function checkCancellation(signal?: AbortSignal): void {
  if (signal?.aborted) fail('USER_CANCELLED', 'FLA inspection was cancelled before parsing');
}

async function inspectXmlAsync(text: string, name: string, signal?: AbortSignal, folderReferences = false, labels?: Map<string, string>) {
  const check = validateXml(text, name, folderReferences, labels);
  let step = check.next();
  while (!step.done) {
    await yieldToMain();
    checkCancellation(signal);
    step = check.next();
  }
  return step.value;
}

function parseZip(bytes: Uint8Array, inspectXmlEntries = true): {
  entries: FlaArchiveEntry[];
  containsActionScript: boolean;
} {
  if (bytes.byteLength < 4 || readUInt32(bytes, 0) !== 0x04034b50) {
    if (bytes.byteLength >= 4 && readUInt32(bytes, 0) === OLE2_SIGNATURE) {
      fail('UNSUPPORTED_FLA_CONTAINER', 'Legacy OLE2 FLA containers are not supported in Slice 1');
    }
    fail('UNSUPPORTED_FLA_CONTAINER', 'The selected file is not a ZIP-based FLA container');
  }

  const eocd = locateEndOfCentralDirectory(bytes);
  const diskNumber = readUInt16(bytes, eocd + 4);
  const centralDisk = readUInt16(bytes, eocd + 6);
  const entriesOnDisk = readUInt16(bytes, eocd + 8);
  const entryCount = readUInt16(bytes, eocd + 10);
  const centralSize = readUInt32(bytes, eocd + 12);
  const centralOffset = readUInt32(bytes, eocd + 16);

  if (
    diskNumber !== 0 ||
    centralDisk !== 0 ||
    entriesOnDisk !== entryCount ||
    entryCount === 0xffff ||
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff
  ) {
    fail('MALFORMED_ARCHIVE', 'Multi-disk or ZIP64 archives are not supported');
  }
  if (entryCount > FLA_IMPORT_LIMITS.maxZipEntries) {
    fail('ARCHIVE_LIMIT_EXCEEDED', 'ZIP entry count exceeds the limit');
  }
  if (!isWithin(bytes, centralOffset, centralSize) || centralOffset + centralSize > eocd) {
    fail('MALFORMED_ARCHIVE', 'ZIP central directory exceeds the source boundary');
  }

  const entries: FlaArchiveEntry[] = [];
  const names = new Set<string>();
  let cursor = centralOffset;
  let expandedBytes = 0;
  let containsActionScript = false;

  for (let index = 0; index < entryCount; index += 1) {
    if (!isWithin(bytes, cursor, 46) || readUInt32(bytes, cursor) !== CENTRAL_SIGNATURE) {
      fail('MALFORMED_ARCHIVE', 'ZIP central directory entry is malformed');
    }

    const flags = readUInt16(bytes, cursor + 8);
    const compressionMethod = readUInt16(bytes, cursor + 10);
    const compressedSize = readUInt32(bytes, cursor + 20);
    const uncompressedSize = readUInt32(bytes, cursor + 24);
    const nameLength = readUInt16(bytes, cursor + 28);
    const extraLength = readUInt16(bytes, cursor + 30);
    const commentLength = readUInt16(bytes, cursor + 32);
    const localHeaderOffset = readUInt32(bytes, cursor + 42);
    const recordLength = 46 + nameLength + extraLength + commentLength;
    if (!isWithin(bytes, cursor, recordLength)) {
      fail('MALFORMED_ARCHIVE', 'ZIP central directory record is truncated');
    }

    const name = decodeName(bytes, cursor + 46, nameLength);
    const normalizedName = normalizedArchivePath(name);
    if (names.has(normalizedName)) {
      fail('MALFORMED_ARCHIVE', `Duplicate or ambiguous archive path: ${name}`);
    }
    names.add(normalizedName);

    const isXml = /\.xml$/iu.test(name);
    if (uncompressedSize > FLA_IMPORT_LIMITS.maxSingleEntryBytes) {
      if (isXml) {
        fail('XML_LIMIT_EXCEEDED', `XML entry exceeds the per-entry limit: ${name}`);
      }
      fail('ARCHIVE_LIMIT_EXCEEDED', `ZIP entry exceeds the per-entry limit: ${name}`);
    }
    expandedBytes += uncompressedSize;
    if (expandedBytes > FLA_IMPORT_LIMITS.maxExpandedArchiveBytes) {
      fail('ARCHIVE_LIMIT_EXCEEDED', 'Expanded ZIP size exceeds the limit');
    }
    if (compressionMethod !== 0 && compressionMethod !== 8) {
      fail('MALFORMED_ARCHIVE', `Unsupported ZIP compression method for ${name}`);
    }
    if ((flags & 0x1) !== 0) {
      fail('MALFORMED_ARCHIVE', `Encrypted ZIP entries are not supported: ${name}`);
    }
    if (!isWithin(bytes, localHeaderOffset, 30) || readUInt32(bytes, localHeaderOffset) !== LOCAL_SIGNATURE) {
      fail('MALFORMED_ARCHIVE', `ZIP local header is malformed: ${name}`);
    }
    const localNameLength = readUInt16(bytes, localHeaderOffset + 26);
    const localExtraLength = readUInt16(bytes, localHeaderOffset + 28);
    const localFlags = readUInt16(bytes, localHeaderOffset + 6);
    const localCompressionMethod = readUInt16(bytes, localHeaderOffset + 8);
    const localCompressedSize = readUInt32(bytes, localHeaderOffset + 18);
    const localUncompressedSize = readUInt32(bytes, localHeaderOffset + 22);
    if (localCompressionMethod !== compressionMethod) {
      fail('MALFORMED_ARCHIVE', `ZIP local and central compression differ: ${name}`);
    }
    if (
      (localFlags & 0x08) === 0 &&
      (localCompressedSize !== compressedSize || localUncompressedSize !== uncompressedSize)
    ) {
      fail('MALFORMED_ARCHIVE', `ZIP local and central sizes differ: ${name}`);
    }
    const localName = decodeName(bytes, localHeaderOffset + 30, localNameLength);
    if (normalizedArchivePath(localName) !== normalizedName) {
      fail('MALFORMED_ARCHIVE', `ZIP local and central names differ: ${name}`);
    }
    const dataOffset = localHeaderOffset + 30 + localNameLength + localExtraLength;
    if (!isWithin(bytes, dataOffset, compressedSize)) {
      fail('MALFORMED_ARCHIVE', `ZIP entry data is truncated: ${name}`);
    }

    const entry: FlaArchiveEntry = {
      name,
      compressedSize,
      uncompressedSize,
      compressionMethod,
      dataOffset,
      isXml,
    };
    entries.push(entry);
    if (inspectXmlEntries) {
      containsActionScript = inspectXml(bytes, entry) || containsActionScript;
    }
    cursor += recordLength;
  }

  if (cursor !== centralOffset + centralSize) {
    fail('MALFORMED_ARCHIVE', 'ZIP central directory has trailing or missing records');
  }
  if (!entries.some((entry) => entry.name === 'DOMDocument.xml')) {
    fail('MALFORMED_XFL', 'DOMDocument.xml is missing from the XFL archive');
  }

  return { entries, containsActionScript };
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function checkSourceSize(bytes: Uint8Array): void {
  if (bytes.byteLength > FLA_IMPORT_LIMITS.maxSourceBytes) {
    fail('ARCHIVE_LIMIT_EXCEEDED', 'The FLA source exceeds the byte limit');
  }
  if (bytes.byteLength === 0) {
    fail('UNSUPPORTED_FLA_CONTAINER', 'The FLA source is empty');
  }
}

export function preflightFlaBytes(
  bytes: Uint8Array,
  sourceBasename: string,
  sourcePath = '',
): FlaPreflightResult {
  checkSourceSize(bytes);
  const parsed = parseZip(bytes);
  return {
    sourcePath,
    basename: basename(sourceBasename),
    byteLength: bytes.byteLength,
    sha256: sha256(bytes),
    bytes: Uint8Array.from(bytes),
    entries: parsed.entries,
    containsActionScript: parsed.containsActionScript,
  };
}

const actorXmlEntry = (entry: FlaArchiveEntry) =>
  entry.isXml && /^(?:DOMDocument\.xml$|LIBRARY\/)/iu.test(entry.name);

// Under pressure, keep small shared parts and evict the largest unselected
// entries for requested roots. Labels only become known during strict checks.
// A cache preference never authorizes a symbol or changes validation order.
function actorXmlReservation(entries: readonly FlaArchiveEntry[], symbols: readonly string[], release: (name: string) => void) {
  const candidates = entries.filter(actorXmlEntry);
  if (candidates.reduce((n, e) => n + e.uncompressedSize, 0) <= FLA_IMPORT_LIMITS.maxXmlBytes) return;
  const roots = makeSymbolAliasIndex(symbols.map(name => ({ sourceLibraryItemName: libraryItemKey(name), userLabel: name })));
  const reserved = new Set<FlaArchiveEntry>();
  let space: number = FLA_IMPORT_LIMITS.maxXmlBytes;
  const optional: FlaArchiveEntry[] = [];
  for (const entry of candidates.sort((a, b) => a.uncompressedSize - b.uncompressedSize)) {
    if (entry.uncompressedSize > space) break;
    reserved.add(entry);
    space -= entry.uncompressedSize;
    optional.push(entry);
  }
  return (entry: FlaArchiveEntry, label: string | undefined) => {
    const root = entry.name === 'DOMDocument.xml' || resolveSymbolAlias(roots, libraryItemKey(entry.name)) ||
      (label && resolveSymbolAlias(roots, label));
    if (!root) return reserved.has(entry);
    if (reserved.delete(entry)) return true; // Pin a previously reserved slot.
    while (space < entry.uncompressedSize && optional.length) {
      const evicted = optional.pop()!;
      if (!reserved.delete(evicted)) continue;
      release(evicted.name);
      space += evicted.uncompressedSize;
    }
    if (entry.uncompressedSize > space) return false;
    space -= entry.uncompressedSize;
    return true;
  };
}

/** A file read or recovered copy is owned by Main. A hover without a path borrows its input. */
export async function preflightFlaBytesAsync(
  source: FlaSourceBytes | { bytes: Uint8Array; basename: string; sourcePath?: string },
  signal?: AbortSignal,
  actorSymbols?: readonly string[],
): Promise<FlaPreflightResult> {
  checkCancellation(signal);
  checkSourceSize(source.bytes);
  const bytes = source.sourcePath === undefined ? Uint8Array.from(source.bytes) : source.bytes;
  const { entries } = parseZip(bytes, false);
  let containsActionScript = false;
  const actorXml = actorSymbols?.length ? { text: new Map<string, string>(), labels: new Map<string, string>() } : undefined;
  // Bound the transient clone sent to the worker even for gigabyte-expanded archives.
  let remainingChars: number = FLA_IMPORT_LIMITS.maxXmlBytes;
  const reserve = actorXml && actorSymbols && actorXmlReservation(entries, actorSymbols, name => {
    remainingChars += actorXml.text.get(name)?.length ?? 0;
    actorXml.text.delete(name);
  });
  let xmlCount = 0;
  for (const entry of entries) {
    if (!entry.isXml) continue;
    checkXmlSize(entry);
    // Stored entries don't yield to libuv. Bound both long runs and large single documents.
    if (++xmlCount % 32 === 0) await yieldToMain();
    checkCancellation(signal);
    const text = await readFlaArchiveEntryTextAsync(bytes, entry);
    checkCancellation(signal);
    containsActionScript = await inspectXmlAsync(text, entry.name, signal, false, actorXml?.labels) || containsActionScript;
    if (actorXml && actorXmlEntry(entry)) {
      if (reserve && !reserve(entry, actorXml.labels.get(entry.name))) continue;
      if (text.length > remainingChars) continue;
      actorXml.text.set(entry.name, text);
      remainingChars -= text.length;
    }
  }
  checkCancellation(signal);
  return {
    sourcePath: source.sourcePath ?? '',
    basename: basename(source.basename),
    byteLength: bytes.byteLength,
    sha256: 'sha256' in source ? source.sha256 : sha256(bytes),
    bytes,
    entries,
    containsActionScript,
    ...(actorXml && { actorXml }),
  };
}

export async function preflightFlaSource(
  sourcePath: string,
  signal?: AbortSignal,
): Promise<FlaPreflightResult> {
  const source = await readFlaSourceBytes(sourcePath, signal);
  return preflightFlaBytesAsync(source, signal);
}

type XflFolderEntry = {
  readonly diskPath: string;
  readonly name: string;
  readonly stat: BigIntStats;
};

function sameXflEntry(before: BigIntStats, after: BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode &&
    before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function verifyXflEntry(before: BigIntStats, after: BigIntStats): void {
  if (!sameXflEntry(before, after)) {
    fail('MALFORMED_XFL', 'The XFL project changed while opening. Open the folder again.');
  }
}

async function readXflEntry(entry: XflFolderEntry, root: string, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  if (await queryWindowsFileAvailability(entry.diskPath, signal) !== 'local') {
    fail('SOURCE_CHANGED', 'An expanded source entry is not confirmed local. Retrieve that file before inspection.');
  }
  const canonicalPath = await fs.realpath(entry.diskPath);
  const inside = relative(root, canonicalPath);
  if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside) ||
      relative(entry.diskPath, canonicalPath) !== '') {
    fail('MALFORMED_XFL', 'XFL project files must be inside the selected folder.');
  }
  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const handle = await fs.open(entry.diskPath, flags);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) {
      fail('MALFORMED_XFL', 'XFL project files must be ordinary files rather than links.');
    }
    verifyXflEntry(entry.stat, stat);
    const bytes = Buffer.allocUnsafe(Number(stat.size));
    let read = 0;
    while (read < bytes.length) {
      signal?.throwIfAborted();
      const chunk = await handle.read(bytes, read, bytes.length - read, read);
      if (chunk.bytesRead === 0) break;
      read += chunk.bytesRead;
    }
    verifyXflEntry(entry.stat, await handle.stat({ bigint: true }));
    if (read !== bytes.length) {
      fail('MALFORMED_XFL', 'An XFL file changed while opening. Open the folder again.');
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

async function indexXflFolder(sourcePath: string, stub: boolean, signal?: AbortSignal) {
  try {
    const selectedRoot = stub ? dirname(sourcePath) : sourcePath;
    const selectedStat = await fs.lstat(selectedRoot, { bigint: true });
    if (!selectedStat.isDirectory() || selectedStat.isSymbolicLink()) {
      fail('MALFORMED_XFL', 'Select an XFL project folder directly.');
    }
    const root = await fs.realpath(selectedRoot);
    verifyXflEntry(selectedStat, await fs.lstat(root, { bigint: true }));
    if (stub) {
      const name = basename(sourcePath);
      const diskPath = join(root, name);
      const stat = await fs.lstat(diskPath, { bigint: true });
      if (!stat.isFile() || stat.size > 64n ||
          (await readXflEntry({ name, diskPath, stat }, root, signal)).toString('utf8').trim() !== 'PROXY-CS5') {
        fail('MALFORMED_XFL', 'Select a valid Animate .xfl stub next to DOMDocument.xml.');
      }
    }
    const entries: XflFolderEntry[] = [];
    const directories: Array<{ diskPath: string; stat: BigIntStats }> = [];
    const names = new Set<string>();
    let count = 0;
    let estimatedZipBytes = 256;
    let foundDocument = false;
    const walk = async (diskPath: string, prefix: string, depth: number, stat: BigIntStats): Promise<void> => {
      if (depth > FLA_IMPORT_LIMITS.maxRecursionDepth) {
        fail('ARCHIVE_LIMIT_EXCEEDED', 'The XFL folder nesting exceeds the import limit.');
      }
      directories.push({ diskPath, stat });
      const directory = await fs.opendir(diskPath);
      for await (const item of directory) {
        signal?.throwIfAborted();
        if (++count > FLA_IMPORT_LIMITS.maxZipEntries) {
          fail('ARCHIVE_LIMIT_EXCEEDED', 'The XFL folder contains too many entries.');
        }
        if (/[:\\]|[. ]$/u.test(item.name) ||
            Array.from(item.name).some((character) => character.charCodeAt(0) < 32)) {
          fail('MALFORMED_XFL', 'The XFL folder contains an invalid filename.');
        }
        const itemPath = join(diskPath, item.name);
        const itemStat = await fs.lstat(itemPath, { bigint: true });
        if (itemStat.isSymbolicLink() || (!itemStat.isDirectory() && (!itemStat.isFile() || itemStat.nlink !== 1n))) {
          fail('MALFORMED_XFL', 'The XFL project contains a linked or special entry.');
        }
        const name = prefix + item.name;
        const normalized = normalizedArchivePath(name);
        if (names.has(normalized)) {
          fail('MALFORMED_XFL', 'The XFL folder contains conflicting filenames.');
        }
        names.add(normalized);
        if (itemStat.isDirectory()) {
          if (relative(itemPath, await fs.realpath(itemPath)) !== '') {
            fail('MALFORMED_XFL', 'The XFL project contains a redirected folder.');
          }
          await walk(itemPath, name + '/', depth + 1, itemStat);
          continue;
        }
        const xml = extname(item.name).toLowerCase() === '.xml';
        if (itemStat.size > BigInt(xml ? FLA_IMPORT_LIMITS.maxXmlBytes : FLA_IMPORT_LIMITS.maxSingleEntryBytes)) {
          fail(xml ? 'XML_LIMIT_EXCEEDED' : 'ARCHIVE_LIMIT_EXCEEDED', 'An XFL project file exceeds the import limit.');
        }
        if (normalized.endsWith('/domdocument.xml')) {
          fail('MALFORMED_XFL', 'Select a single XFL project folder containing DOMDocument.xml.');
        }
        if (normalized === 'domdocument.xml') foundDocument = true;
        const archiveName = normalized === 'domdocument.xml' ? 'DOMDocument.xml' : name;
        estimatedZipBytes += Number(itemStat.size) + 128 + 4 * Buffer.byteLength(archiveName, 'utf8');
        if (estimatedZipBytes > FLA_IMPORT_LIMITS.maxSourceBytes) {
          fail('ARCHIVE_LIMIT_EXCEEDED', 'The XFL project exceeds the source byte limit.');
        }
        entries.push({ name: archiveName, diskPath: itemPath, stat: itemStat });
      }
    };

    await walk(root, '', 0, selectedStat);
    if (!foundDocument) fail('MALFORMED_XFL', 'Choose the XFL project folder that contains DOMDocument.xml.');
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    return { root, entries, directories };
  } catch (error) { return xflReadFailure(error, signal); }
}

function xflReadFailure(error: unknown, signal?: AbortSignal): never {
  if (signal?.aborted) fail('USER_CANCELLED', 'XFL inspection was cancelled before parsing');
  if (error instanceof FlaPreflightError) throw error;
  return fail('MALFORMED_XFL', 'The XFL project could not be read. Open the project folder again.');
}

// One identity per folder, regardless of how many .xfl launchers are beside
// the document. Discovery fingerprints only the names and filesystem metadata.
function folderVersion(entries: readonly XflFolderEntry[]) {
  const metadata = createHash('sha256');
  for (const entry of entries) metadata.update(JSON.stringify([entry.name, selectedSourceVersion(entry.stat)]));
  return 'xfl:' + metadata.digest('hex');
}

export async function expandedXflVersion(document: string, signal?: AbortSignal, requireLocal = false) {
  const { entries } = await indexXflFolder(dirname(document), false, signal);
  if (requireLocal) {
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (await queryWindowsFileAvailability(entry.diskPath, signal) !== 'local') {
        fail('SOURCE_CHANGED', 'An expanded source file is not confirmed local. Retrieve the needed original before inspecting the folder.');
      }
    }
  }
  return folderVersion(entries);
}

export async function* expandedXflLibraryEntries(document: string, signal: AbortSignal) {
  const { root, entries } = await indexXflFolder(dirname(document), false, signal);
  for (const entry of entries) {
    if (/^LIBRARY\/.*\.xml$/iu.test(entry.name)) {
      if (await queryWindowsFileAvailability(entry.diskPath, signal) !== 'local') {
        fail('SOURCE_CHANGED', 'An expanded source library entry is not confirmed local.');
      }
      yield { name: entry.name, bytes: await readXflEntry(entry, root, signal) };
    }
  }
}

async function readXflFolder(sourcePath: string, stub: boolean, signal?: AbortSignal,
  expected?: ReturnType<typeof splitSelectedSourceVersion>): Promise<FlaSourceBytes> {
  try {
    const { root, entries, directories } = await indexXflFolder(expected ? dirname(sourcePath) : sourcePath, stub, signal);
    if (expected && (folderVersion(entries) !== expected.metadata || await fs.realpath(sourcePath) !== sourcePath)) {
      fail('SOURCE_CHANGED', 'The expanded XFL project changed. Select it again.');
    }
    const zip = new JSZip();
    for (const entry of entries) {
      const bytes = await readXflEntry(entry, root, signal);
      if (/\.xml$/iu.test(entry.name)) {
        const text = bytes.toString('utf8');
        if (text.trim()) await inspectXmlAsync(text, entry.name, signal, true);
      }
      zip.file(entry.name, bytes, { createFolders: false, date: new Date(1980, 0, 1) });
    }
    for (const entry of [...entries, ...directories]) {
      signal?.throwIfAborted();
      verifyXflEntry(entry.stat, await fs.lstat(entry.diskPath, { bigint: true }));
    }

    // The existing parser sees one immutable source snapshot. STORE avoids
    // compressing all source media before structure-only inspection.
    const bytes = await zip.generateAsync({
      type: 'uint8array',
      compression: 'STORE',
      comment: sha256(Buffer.from(root, 'utf8')),
    });
    signal?.throwIfAborted();
    if (bytes.byteLength > FLA_IMPORT_LIMITS.maxSourceBytes) {
      fail('ARCHIVE_LIMIT_EXCEEDED', 'The XFL project exceeds the source byte limit.');
    }
    const digest = sha256(bytes);
    if (expected?.digest && digest !== expected.digest) fail('SOURCE_CHANGED', 'The selected XFL content changed.');
    return { sourcePath, basename: (basename(root).slice(0, 256) || 'Animate') + '.xfl', byteLength: bytes.byteLength, sha256: digest, bytes };
  } catch (error) { return xflReadFailure(error, signal); }
}

/**
 * Read a bounded source once so Main can first run the existing strict
 * preflight and, only after a strict rejection, inspect the same immutable
 * bytes with the C2 classifier.  No copy is written beside the source.
 */
export async function readFlaSourceBytes(
  sourcePath: string,
  signal?: AbortSignal,
  expectedSourceVersion?: string,
  assertSourceAccess?: (source: string, lexicalOnly: boolean) => void,
): Promise<FlaSourceBytes> {
  // The native Windows attribute probe can reject with AbortError. Keep
  // cancellation in the existing FLA preflight error contract on every OS.
  const checkCancellation = () => {
    if (signal?.aborted) fail('USER_CANCELLED', 'FLA inspection was cancelled before parsing');
  };
  const selectedPath = sourcePath;
  let localConfirmed = false;
  const guard = () => {
    if (!assertSourceAccess) return;
    try {
      assertSourceAccess(selectedPath, !localConfirmed);
      if (sourcePath !== selectedPath) assertSourceAccess(sourcePath, !localConfirmed);
    } catch (error) { throw new SelectedSourceAccessDenied(error); }
  };
  checkCancellation();
  guard();
  const availability = await queryWindowsFileAvailability(sourcePath, signal).catch(error => {
    checkCancellation();
    throw error;
  });
  checkCancellation();
  guard();
  if (availability !== 'local') {
    fail('SOURCE_CHANGED', 'The selected FLA source is not confirmed local. Retrieve that original before inspection.');
  }
  if (assertSourceAccess) {
    // This production entrypoint has no explicit expanded XFL or archive-member
    // grant contract; fail closed rather than silently authorize sibling reads.
    if (extname(selectedPath).toLowerCase() !== '.fla')
      fail('UNSUPPORTED_FLA_CONTAINER', 'Scoped episode production requires a local packaged FLA file.');
    sourcePath = await fs.realpath(selectedPath);
    guard();
    if (sourcePath !== selectedPath) {
      const canonicalAvailability = await queryWindowsFileAvailability(sourcePath, signal);
      checkCancellation();
      guard();
      if (canonicalAvailability !== 'local')
        fail('SOURCE_CHANGED', 'The resolved FLA source is not confirmed local.');
    }
    localConfirmed = true;
    guard();
    const pinned = await fs.lstat(sourcePath, { bigint: true });
    guard();
    if (!pinned.isFile()) fail('UNSUPPORTED_FLA_CONTAINER', 'Scoped episode production requires a local packaged FLA file.');
    expectedSourceVersion ??= selectedSourceVersion(pinned);
  }
  if (expectedSourceVersion) {
    // Pin the selected regular file with a handle. Every later FLA operation
    // uses the existing inspector's retained bytes and hashes, not this path.
    const expected = splitSelectedSourceVersion(expectedSourceVersion);
    if (extname(sourcePath).toLowerCase() === '.zip' && expected.metadata.startsWith('zip:')) {
      const selected = await readZipFla(sourcePath, expected.metadata, signal).catch(() => {
        if (signal?.aborted) return fail('USER_CANCELLED', 'ZIP selection cancelled.');
        return fail('SOURCE_CHANGED', 'The selected ZIP member changed or is unavailable.');
      });
      const digest = sha256(selected.bytes);
      if (expected.digest && expected.digest !== digest) return fail('SOURCE_CHANGED', 'The selected FLA changed.');
      return { sourcePath, basename: basename(selected.archiveEntry), byteLength: selected.bytes.length,
        sha256: digest, bytes: selected.bytes };
    }
    if (basename(sourcePath).toLowerCase() === 'domdocument.xml' && expected.metadata.startsWith('xfl:')) {
      return readXflFolder(sourcePath, false, signal, expected);
    }
    const changed = () => fail('SOURCE_CHANGED', 'The selected FLA source changed; select it again.');
    if (!(await matchesSelectedSource(sourcePath, expectedSourceVersion))) return changed();
    guard();
    const opened = await fs.open(sourcePath, 'r').catch(() => changed());
    try {
      const before = await opened.stat({ bigint: true });
      if (!before.isFile() || selectedSourceVersion(before) !== expected.metadata) return changed();
      guard();
      const size = Number(before.size);
      if (size > FLA_IMPORT_LIMITS.maxSourceBytes) {
        fail('ARCHIVE_LIMIT_EXCEEDED', 'The FLA source exceeds the byte limit');
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      while (offset < size) {
        if (signal?.aborted) fail('USER_CANCELLED', 'FLA inspection was cancelled before parsing');
        if (assertSourceAccess && selectedSourceVersion(await opened.stat({ bigint: true })) !== expected.metadata) return changed();
        guard();
        const { bytesRead } = await opened.read(bytes, offset, Math.min(1024 * 1024, size - offset), offset);
        guard();
        if (assertSourceAccess && selectedSourceVersion(await opened.stat({ bigint: true })) !== expected.metadata) return changed();
        guard();
        if (!bytesRead) return changed();
        offset += bytesRead;
      }
      if (signal?.aborted) fail('USER_CANCELLED', 'FLA inspection was cancelled before parsing');
      if (selectedSourceVersion(await opened.stat({ bigint: true })) !== expected.metadata ||
          !(await matchesSelectedSource(sourcePath, expectedSourceVersion))) return changed();
      guard();
      const digest = sha256(bytes);
      if (expected.digest && digest !== expected.digest) return changed();
      return { sourcePath, fileVersion: expected.metadata, basename: basename(sourcePath), byteLength: bytes.byteLength, sha256: digest, bytes };
    } catch (error) {
      if (error instanceof FlaPreflightError || error instanceof SelectedSourceAccessDenied) throw error;
      if (!(await matchesSelectedSource(sourcePath, expectedSourceVersion))) return changed();
      return fail('UNSUPPORTED_FLA_CONTAINER', 'The selected FLA source is not readable.');
    } finally { await opened.close(); }
  }
  let stat;
  try {
    stat = await fs.stat(sourcePath, { bigint: true });
  } catch {
    fail('UNSUPPORTED_FLA_CONTAINER', 'The selected FLA source is not readable');
  }
  const xflStub = extname(sourcePath).toLowerCase() === '.xfl';
  if (stat.isDirectory() || xflStub) return readXflFolder(sourcePath, xflStub && !stat.isDirectory(), signal);
  if (!stat.isFile()) {
    fail('UNSUPPORTED_FLA_CONTAINER', 'The selected FLA source is not a file');
  }
  if (stat.size > FLA_IMPORT_LIMITS.maxSourceBytes) {
    fail('ARCHIVE_LIMIT_EXCEEDED', 'The FLA source exceeds the byte limit');
  }

  let bytes: Buffer;
  try {
    bytes = await fs.readFile(sourcePath, { signal });
  } catch (error) {
    if (signal?.aborted) {
      fail('USER_CANCELLED', 'FLA inspection was cancelled before parsing');
    }
    fail('UNSUPPORTED_FLA_CONTAINER', `The selected FLA source is not readable: ${String(error)}`);
  }
  const ownedBytes = Uint8Array.from(bytes);
  return {
    sourcePath,
    basename: basename(sourcePath),
    byteLength: ownedBytes.byteLength,
    sha256: sha256(ownedBytes),
    bytes: ownedBytes,
    fileVersion: selectedSourceVersion(stat),
  };
}
