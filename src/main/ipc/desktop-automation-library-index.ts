import { createHash, randomUUID } from 'node:crypto';
import { constants, watch, type FSWatcher } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { declaredMimeTypeForAssetPath } from '../../shared/asset-import-api';
import { writeDurableJsonFile } from '../services/fla-commit-primitives';
import { createLibrarySymbolIndex } from './desktop-library-symbol-index';
import { listZipFlas } from '../services/fla-library-zip';
import { selectedSourceVersion } from '../services/selected-source-version';
import { privateArsenalCacheFile, type ArsenalCacheFileGuard } from '../services/arsenal-cache-path';

const MAX_SHARED_LISTINGS = 16;
const MAX_WATCHED_DIRECTORIES = 32;
const MAX_INDEX_DIRECTORIES = 256;
const MAX_INDEX_DIRECTORY_ENTRIES = 2_000;
const MAX_INDEX_BYTES = 512 * 1024;
// Directory metadata is not a filesystem watcher. Periodic rescan also
// repairs missed notifications/coarse metadata on external filesystems.
const FRESH_FOR_MS = 5 * 60_000;
const INDEX_NAME = 'desktop-library-index-v1.json';
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function identifyLibrarySource(name: string) {
  if (path.basename(name).toLowerCase() === 'domdocument.xml') {
    return { extension: 'xfl', kind: 'fla' as const, mime: undefined };
  }
  const extension = path.extname(name).slice(1).toLowerCase();
  if (extension === 'apng') return { extension, kind: 'video' as const, mime: 'image/apng' as const };
  const mime = declaredMimeTypeForAssetPath(name);
  const kind: 'fla' | 'image' | 'audio' | 'video' | 'psd' | null = extension === 'psd' ? 'psd'
    : extension === 'fla' || extension === 'zip' ? 'fla'
    : mime === 'image/gif' || mime?.startsWith('video/') ? 'video'
    : mime?.startsWith('image/') ? 'image' : mime?.startsWith('audio/') ? 'audio' : null;
  return { extension, kind, mime };
}

function isContainedName(name: string) {
  return name.length > 0 && name !== '.' && name !== '..' && !name.includes('\0') && !/[\\/]/u.test(name) &&
    path.basename(name) === name && !path.isAbsolute(name);
}

export function isLibraryDescendant(root: string, child: string): boolean {
  const relative = path.relative(root, child);
  return Boolean(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

const rowSchema = z.object({
  name: z.string().max(1024).refine(isContainedName),
  directory: z.boolean(),
}).strict();
const storedListingSchema = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/u),
  version: z.string().min(1).max(256),
  indexedAtMs: z.number().int().nonnegative(),
  rows: z.array(rowSchema).max(MAX_INDEX_DIRECTORY_ENTRIES),
}).strict();
const persistedIndexSchema = z.object({
  version: z.literal(1),
  listings: z.array(storedListingSchema).max(MAX_INDEX_DIRECTORIES),
}).strict();
type Row = z.infer<typeof rowSchema>;
type Listing = z.infer<typeof storedListingSchema>;

function isFresh(listing: Pick<Listing, 'indexedAtMs'>, now = Date.now()) {
  return listing.indexedAtMs <= now && now - listing.indexedAtMs < FRESH_FOR_MS;
}

/** A disposable search hint, never an authorization or import receipt. */
export function createDesktopLibraryDirectoryIndex(userData?: string, symbolCacheMiB?: number, guard?: ArsenalCacheFileGuard, resources?: import('../services/arsenal-storage').ArsenalResourcePolicy) {
  const symbols = createLibrarySymbolIndex(userData, symbolCacheMiB, guard, resources?.canWrite);
  type Members = Awaited<ReturnType<typeof listZipFlas>>;
  const archives = new Map<string, { version: string; listing: Members; weight: number; indexedAtMs: number }>();
  let archiveSize = 0;

  // The caller checks the live, contained outer file first. Reuse only
  // member names and versions. Explicit selection always reopens the ZIP.
  async function readArchive(source: string, version: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const cached = archives.get(source);
    if (cached?.version === version && isFresh(cached)) return cached.listing;
    if (cached) { archives.delete(source); archiveSize -= cached.weight; }
    const listing = await listZipFlas(source, version, signal);
    const weight = source.length + 128 + listing.members.reduce((sum, member) =>
      sum + member.archiveEntry.length + member.sourceVersion.length + 128, 0);
    const budget = 2 * 1024 * 1024;
    if (!stopped && weight <= budget && !archives.has(source)) {
      archives.set(source, { version, listing, weight, indexedAtMs: Date.now() });
      archiveSize += weight;
      while (archiveSize > budget) {
        const oldest = archives.keys().next().value!;
        archiveSize -= archives.get(oldest)!.weight;
        archives.delete(oldest);
      }
    }
    return listing;
  }
  const targetPath = userData && path.join(userData, INDEX_NAME);
  const listings = new Map<string, Listing>();
  // A watcher cannot report changes that occurred while Main was closed.
  // Reconcile saved names once when their directory is reached, without
  // scanning the rest of the library or disposing the versioned symbol index.
  const unverifiedListings = new WeakSet<Listing>();
  const pending = new Map<string, Promise<readonly Row[]>>();
  const watched = new Map<string, { watcher: FSWatcher; generation: number }>();
  let nextGeneration = 0;
  let stopped = false;
  let loaded: Promise<void> | undefined;
  let writing: Promise<void> | undefined;
  let changed = false;

  const keep = (listing: Listing) => {
    listings.delete(listing.key);
    listings.set(listing.key, listing);
    if (listings.size > MAX_INDEX_DIRECTORIES) listings.delete(listings.keys().next().value!);
  };

  // Only live, authorized, recently read directories receive a watch. A
  // notification invalidates a hint, never supplies a candidate or a grant.
  const ensureWatch = (key: string, directory: string) => {
    if (!targetPath || stopped) return;
    const previous = watched.get(key);
    if (previous) {
      watched.delete(key);
      watched.set(key, previous);
      return previous;
    }
    try {
      const watcher = watch(directory, { persistent: false });
      const record = { watcher, generation: ++nextGeneration };
      const invalidate = () => {
        if (watched.get(key) !== record) return;
        record.generation = ++nextGeneration;
        if (listings.delete(key)) changed = true;
      };
      watcher.on('change', (event, name) => {
        // Known in-place writes keep the name index valid; result metadata
        // always comes from the current contained candidate, not the hint.
        if (event === 'rename' || name === null) invalidate();
      });
      watcher.on('error', () => {
        invalidate();
        if (watched.get(key) === record) watched.delete(key);
        watcher.close();
      });
      watched.set(key, record);
      if (watched.size > MAX_WATCHED_DIRECTORIES) {
        const oldest = watched.keys().next().value!;
        watched.get(oldest)!.watcher.close();
        watched.delete(oldest);
        // Keep the listing just like an unwatched volume. Each read
        // still validates its directory version, containment and expiry.
      }
      return record;
    } catch {
      // Unsupported volume or watch resource limit: metadata and TTL still
      // validate every read, including all candidate containment checks.
      return;
    }
  };

  async function load() {
    if (!targetPath || !privateArsenalCacheFile(targetPath, guard)) return;
    try {
      const info = await lstat(targetPath);
      if (!info.isFile() || info.size > MAX_INDEX_BYTES) return;
      const file = await open(targetPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const current = await file.stat();
        if (!current.isFile() || current.size > MAX_INDEX_BYTES ||
            current.ino !== info.ino || current.dev !== info.dev) return;
        const bytes = Buffer.alloc(current.size + 1);
        let read = 0;
        while (read < bytes.length) {
          const result = await file.read(bytes, read, bytes.length - read, read);
          if (!result.bytesRead) break;
          read += result.bytesRead;
        }
        if (read !== current.size) return;
        const saved = persistedIndexSchema.parse(JSON.parse(bytes.subarray(0, read).toString('utf8')));
        for (const listing of saved.listings) {
          if (isFresh(listing) && listing.rows.every((row, index) =>
            (row.directory || identifyLibrarySource(row.name).kind !== null) &&
            (index === 0 || compare(listing.rows[index - 1]!.name, row.name) < 0))) {
            keep(listing);
            unverifiedListings.add(listing);
          }
        }
      } finally { await file.close(); }
    } catch {
      // Missing, corrupt, inaccessible or obsolete cache: enumerate live.
    }
  }

  async function read(root: string, directory: string, refresh = false,
    onTransfer?: (name: string, target: string) => void): Promise<readonly Row[]> {
    await resources?.refresh();
    await (loaded ??= load());
    const before = await lstat(directory, { bigint: true });
    if (!before.isDirectory() || before.isSymbolicLink()) throw new Error('Not a directory.');
    const canonical = await realpath(directory);
    if (canonical !== directory || (canonical !== root && !isLibraryDescendant(root, canonical))) {
      throw new Error('Directory escapes root or traverses a link.');
    }
    const key = createHash('sha256').update(JSON.stringify([root, directory, 'media-v3'])).digest('hex');
    const version = selectedSourceVersion(before);
    const watchRecord = ensureWatch(key, directory);
    const generation = watchRecord?.generation;
    const cached = listings.get(key);
    const matching = !refresh && cached?.version === version && isFresh(cached);
    if (matching && !unverifiedListings.has(cached)) {
      keep(cached);
      return cached.rows;
    }
    // Keep an unverified, otherwise matching hint for comparison only.
    // It cannot be returned until a live enumeration validates its names.
    if (!matching && listings.delete(key)) changed = true;
    const pendingKey = key + ':' + version + ':' + (generation ?? 0);
    const previous = pending.get(pendingKey);
    if (previous && !refresh) return previous;
    const listing = readLive();
    if (!previous && pending.size >= MAX_SHARED_LISTINGS) return listing;
    pending.set(pendingKey, listing);
    try { return await listing; }
    finally { if (pending.get(pendingKey) === listing) pending.delete(pendingKey); }

    async function readLive(): Promise<readonly Row[]> {
      const entries = await readdir(canonical, { withFileTypes: true });
      // Transient download names are diagnostic only. Never cache them or read their contents.
      if (onTransfer) {
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const target = entry.name.replace(/\.(?:baiduyun\.downloading|downloading|crdownload|part|download)$/iu, '');
          if (target !== entry.name && identifyLibrarySource(target).kind) onTransfer(entry.name, target);
        }
      }
      const rows = entries.flatMap(entry => entry.isDirectory() ||
        (entry.isFile() && identifyLibrarySource(entry.name).kind !== null)
        ? [{ name: entry.name, directory: entry.isDirectory() }] : []);
      rows.sort((a, b) => compare(a.name, b.name));
      if (entries.length <= MAX_INDEX_DIRECTORY_ENTRIES &&
          rows.every(row => row.name.length <= 1024 && isContainedName(row.name)) &&
          selectedSourceVersion(await lstat(directory, { bigint: true })) === version && !stopped &&
          pending.get(pendingKey) === listing &&
          (!watchRecord || (watched.get(key) === watchRecord && watchRecord.generation === generation))) {
        if (matching && listings.get(key) === cached &&
            rows.length === cached.rows.length && rows.every((row, i) =>
              row.name === cached.rows[i]!.name && row.directory === cached.rows[i]!.directory)) {
          unverifiedListings.delete(cached);
          keep(cached);
          return cached.rows;
        }
        keep({ key, version, indexedAtMs: Date.now(), rows });
        changed = true;
      }
      return rows;
    }
  }

  async function flush(): Promise<void> {
    await resources?.refresh();
    if (!targetPath || !changed || resources?.canWrite() === false || !privateArsenalCacheFile(targetPath, guard)) return;
    while (writing) await writing;
    if (!changed || resources?.canWrite() === false || !privateArsenalCacheFile(targetPath, guard)) return;
    changed = false;
    const filePath = targetPath;
    const entries: Listing[] = [];
    let bytes = 64; // Envelope, newline and separators.
    const now = Date.now();
    for (const listing of [...listings.values()].reverse()) {
      if (!isFresh(listing, now)) continue;
      const length = Buffer.byteLength(JSON.stringify(listing), 'utf8') + 1;
      if (bytes + length > MAX_INDEX_BYTES) continue;
      entries.push(listing);
      bytes += length;
    }
    writing = writeDurableJsonFile({ version: 1, listings: entries.reverse() }, {
      targetPath: filePath,
      temporaryPath: path.join(path.dirname(filePath), '.library-index-' + randomUUID() + '.tmp'),
      maxBytes: MAX_INDEX_BYTES,
      label: 'Desktop library index',
      beforeWrite: () => { if (resources?.canWrite() === false || !privateArsenalCacheFile(filePath, guard)) throw Error('Cache write unavailable.'); },
      afterSync: () => { if (resources?.canWrite() === false || !privateArsenalCacheFile(filePath, guard)) throw Error('Cache write unavailable.'); },
    }).catch(() => { if (resources?.canWrite() === false) changed = true; });
    try { await writing; }
    finally { writing = undefined; }
  }
  function close(): void {
    stopped = true;
    symbols.close();
    archives.clear();
    archiveSize = 0;
    for (const { watcher } of watched.values()) watcher.close();
    watched.clear();
  }
  return { read, readArchive, flush, close, symbols };
}
