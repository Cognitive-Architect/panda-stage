import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { declaredMimeTypeForAssetPath } from '../../shared/asset-import-api';
import { writeDurableJsonFile } from '../services/fla-commit-primitives';
import { selectedSourceVersion } from '../services/selected-source-version';

const MAX_SHARED_LISTINGS = 16;
const MAX_INDEX_DIRECTORIES = 256;
const MAX_INDEX_DIRECTORY_ENTRIES = 2_000;
const MAX_INDEX_BYTES = 512 * 1024;
// Directory metadata is not a filesystem watcher. Periodic rescan also
// repairs missed notifications/coarse metadata on external filesystems.
const FRESH_FOR_MS = 5 * 60_000;
const INDEX_NAME = 'desktop-library-index-v1.json';
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function identifyLibrarySource(name: string) {
  const extension = path.extname(name).slice(1).toLowerCase();
  const mime = declaredMimeTypeForAssetPath(name);
  const kind: 'fla' | 'image' | 'audio' | null = extension === 'fla' ? 'fla'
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

function isFresh(listing: Listing, now = Date.now()) {
  return listing.indexedAtMs <= now && now - listing.indexedAtMs < FRESH_FOR_MS;
}

/** A disposable search hint, never an authorization or import receipt. */
export function createDesktopLibraryDirectoryIndex(userData?: string) {
  const targetPath = userData && path.join(userData, INDEX_NAME);
  const listings = new Map<string, Listing>();
  const pending = new Map<string, Promise<readonly Row[]>>();
  let loaded: Promise<void> | undefined;
  let writing: Promise<void> | undefined;
  let changed = false;

  const keep = (listing: Listing) => {
    listings.delete(listing.key);
    listings.set(listing.key, listing);
    if (listings.size > MAX_INDEX_DIRECTORIES) listings.delete(listings.keys().next().value!);
  };

  async function load() {
    if (!targetPath) return;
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
            (index === 0 || compare(listing.rows[index - 1]!.name, row.name) < 0))) keep(listing);
        }
      } finally { await file.close(); }
    } catch {
      // Missing, corrupt, inaccessible or obsolete cache: enumerate live.
    }
  }

  async function read(root: string, directory: string): Promise<readonly Row[]> {
    await (loaded ??= load());
    const before = await lstat(directory, { bigint: true });
    if (!before.isDirectory() || before.isSymbolicLink()) throw new Error('Not a directory.');
    const canonical = await realpath(directory);
    if (canonical !== directory || (canonical !== root && !isLibraryDescendant(root, canonical))) {
      throw new Error('Directory escapes root or traverses a link.');
    }
    const key = createHash('sha256').update(JSON.stringify([root, directory])).digest('hex');
    const version = selectedSourceVersion(before);
    const cached = listings.get(key);
    if (cached?.version === version && isFresh(cached)) {
      keep(cached);
      return cached.rows;
    }
    if (listings.delete(key)) changed = true;
    const pendingKey = key + ':' + version;
    const previous = pending.get(pendingKey);
    if (previous) return previous;
    const listing = readLive();
    if (pending.size >= MAX_SHARED_LISTINGS) return listing;
    pending.set(pendingKey, listing);
    try { return await listing; }
    finally { pending.delete(pendingKey); }

    async function readLive(): Promise<readonly Row[]> {
      const entries = await readdir(canonical, { withFileTypes: true });
      const rows = entries.flatMap(entry => entry.isDirectory() ||
        (entry.isFile() && identifyLibrarySource(entry.name).kind !== null)
        ? [{ name: entry.name, directory: entry.isDirectory() }] : []);
      rows.sort((a, b) => compare(a.name, b.name));
      if (entries.length <= MAX_INDEX_DIRECTORY_ENTRIES &&
          rows.every(row => row.name.length <= 1024 && isContainedName(row.name)) &&
          selectedSourceVersion(await lstat(directory, { bigint: true })) === version) {
        keep({ key, version, indexedAtMs: Date.now(), rows });
        changed = true;
      }
      return rows;
    }
  }

  async function flush(): Promise<void> {
    if (!targetPath || !changed) return;
    while (writing) await writing;
    if (!changed) return;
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
    }).catch(() => undefined);
    try { await writing; }
    finally { writing = undefined; }
  }
  return { read, flush };
}
