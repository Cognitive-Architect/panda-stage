import { createHash } from 'node:crypto';
import path from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { z } from 'zod';
import type { LibrarySymbol } from '../services/fla-library-symbols';
import { arsenalCacheFileIdentity, privateArsenalCacheFile, type ArsenalCacheFileGuard } from '../services/arsenal-cache-path';
import { foldSymbolName, type StageSymbol } from '../services/fla-stage-symbols';

const INDEX_NAME = 'desktop-library-symbols-v1.sqlite';
const MAX_BYTES_PER_FILE = 2 * 1024 * 1024;
const stage = z.strictObject({
  libraryItemName: z.string().min(1), scene: z.string(), sceneIndex: z.int().positive(),
  layer: z.string(), frame: z.int().positive(), occurrences: z.int().positive(),
});
const library = stage.partial().extend({
  libraryItemName: stage.shape.libraryItemName, displayName: z.string(),
  location: z.enum(['stage', 'nested', 'unplaced', 'unknown']), stageOwner: z.string().optional(),
  parents: z.array(z.string()).max(8), dependencies: z.array(z.string()).max(8),
  parentCount: z.int().nonnegative(), dependencyCount: z.int().nonnegative(),
});
const stageRows = z.array(stage);
const libraryRows = z.array(library);
type Rows = (StageSymbol | LibrarySymbol)[];

function nameList(rows: Rows) {
  return rows.map(row => {
    const name = foldSymbolName(row.libraryItemName);
    if (!('displayName' in row) || row.displayName === row.libraryItemName) return name;
    return name + '\n' + foldSymbolName(row.displayName);
  }).join('\n');
}

// Keep the hot name list small and separately readable. Long lists of
// placements repeat field names and layer metadata, so compress the detail
// only when useful and keep old JSON entries readable in place.
function pack(json: string, size: number) {
  if (size < 4096) return json;
  const compressed = 'z:' + deflateRawSync(json, { level: 1 }).toString('base64');
  return compressed.length < size ? compressed : json;
}

// A fresh file stat and containment check must precede every lookup. A hit
// supplies names only. Inspection and placement always reopen the chosen source.
export function createLibrarySymbolIndex(userData?: string, cacheMiB = 128, guard?: ArsenalCacheFileGuard, canWrite = () => true) {
  let database: DatabaseSync | undefined;
  let openedIdentity: string | undefined;
  let unavailable = false;
  let readLegacy: StatementSync | undefined;
  let readCodes: StatementSync | undefined;
  let storeCodes: StatementSync | undefined;
  let readNames: StatementSync | undefined;
  let readDetails: StatementSync | undefined;

  // Keep just the compact text, never the decoded rows, XML or images.
  // Cap total text at 32M UTF-16 units and the number of small records too.
  type Hints = { version: string; names?: string; codes?: string; previous?: string | null };
  const hot = new Map<string, Hints>();
  const chars = (item: Hints) => (item.names?.length ?? 0) + (item.codes?.length ?? 0);
  let storedChars = 0;
  function forget(key: string) {
    const old = hot.get(key);
    if (old) { storedChars -= chars(old); hot.delete(key); }
  }
  function remember(key: string, item: Hints) {
    forget(key);
    hot.set(key, item);
    storedChars += chars(item);
    while (hot.size > 16_384 || storedChars > 32 * 1024 * 1024) forget(hot.keys().next().value!);
  }

  const file = userData ? path.join(userData, INDEX_NAME) : ':memory:';
  const safe = () => {
    try { return !userData || (privateArsenalCacheFile(file, guard) && (!database || openedIdentity === arsenalCacheFileIdentity(file))); }
    catch { return false; }
  };
  function current(db: DatabaseSync | undefined) {
    if (!safe()) { close(); return false; }
    return !!db && db === database;
  }
  function openIndex() {
    if (!safe()) { close(); return; }
    if (database || unavailable) return database;
    if (!canWrite()) return;
    try {
      const sqlite = process.getBuiltinModule('node:sqlite');
      if (!sqlite) throw Error('No embedded SQLite.');
      const previous = userData ? arsenalCacheFileIdentity(file) : undefined;
      database = new sqlite.DatabaseSync(file);
      openedIdentity = userData ? arsenalCacheFileIdentity(file) : undefined;
      if ((userData && (!openedIdentity || (previous && previous !== openedIdentity))) || !safe()) { close(); return; }
      // This database can always be regenerated. A short journal in memory
      // avoids a disk sync for each of thousands of independent package reads.
      database.exec(`
        PRAGMA trusted_schema=OFF;
        PRAGMA journal_mode=MEMORY;
        PRAGMA synchronous=OFF;
        PRAGMA max_page_count=${userData ? Math.floor(cacheMiB * 1024 * 1024 / Number(database.prepare("PRAGMA page_size").get()?.page_size ?? 4096)) : 4096};
        CREATE TABLE IF NOT EXISTS symbols (
          id INTEGER PRIMARY KEY, source TEXT NOT NULL UNIQUE, version TEXT NOT NULL, payload TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS legacy_labels AS SELECT source, version FROM symbols;
        CREATE UNIQUE INDEX IF NOT EXISTS legacy_by_source ON legacy_labels(source);
      `);
      const columns = database.prepare('PRAGMA table_info(symbols)').all().map(row => row.name);
      if (!columns.includes('names')) database.exec('ALTER TABLE symbols ADD COLUMN names TEXT');
      if (!columns.includes('codes')) database.exec('ALTER TABLE symbols ADD COLUMN codes TEXT');
      readLegacy = database.prepare('SELECT version FROM legacy_labels WHERE source=?');
      readCodes = database.prepare('SELECT codes FROM symbols WHERE source=? AND version=?');
      storeCodes = database.prepare('UPDATE symbols SET codes=? WHERE source=? AND version=?');
      readNames = database.prepare('SELECT names FROM symbols WHERE source=? AND version=?');
      readDetails = database.prepare('SELECT payload FROM symbols WHERE source=? AND version=? AND length(CAST(payload AS BLOB))<=?');
      return database;
    } catch {
      close();
      return undefined;
    }
  }

  function close() {
    unavailable = true;
    try { database?.close(); } catch { /* Cache failures cannot block a live search. */ }
    database = undefined;
    readLegacy = readCodes = storeCodes = readNames = readDetails = undefined;
    hot.clear();
    storedChars = 0;
  }

  function entry(source: string, version: string, deep: boolean, member?: string) {
    const key = createHash('sha256').update(JSON.stringify([source, member, deep])).digest('hex');
    const db = openIndex();
    function hints() {
      const value = hot.get(key);
      return value?.version === version ? value : undefined;
    }
    return {
      // One-time snapshot of pre-upgrade metadata, so existing boards can
      // be looked up after a change to the filesystem's change-time field.
      legacyVersion(): string | undefined {
        if (!current(db)) return;
        try {
          const current = hints();
          if (current?.previous !== undefined) return current.previous ?? undefined;
          const value = readLegacy?.get(key)?.version;
          const previous = typeof value === 'string' ? value : null;
          if (readLegacy) remember(key, { ...current, version, previous });
          return previous ?? undefined;
        } catch { return; }
      },
      // Hints only. A code hit must still match an individual row in the
      // selected file. Preserve the pre-upgrade code family if present.
      codes(previous?: string) {
        if (!current(db)) return;
        try {
          const prefix = (previous ?? '') + '\n';
          const current = hints();
          const stored = current?.codes ?? readCodes?.get(key, version)?.codes;
          if (typeof stored === 'string' && !current?.codes) remember(key, { ...current, version, codes: stored });
          if (typeof stored === 'string' && stored.startsWith(prefix)) return stored.slice(prefix.length);
        } catch { /* Try the regular symbol list. */ }
      },
      saveCodes(value: string, previous?: string) {
        if (!canWrite() || !current(db)) return;
        try {
          const codes = (previous ?? '') + '\n' + value;
          if (value.length <= MAX_BYTES_PER_FILE && storeCodes?.run(codes, key, version).changes)
            remember(key, { ...hints(), version, codes });
        } catch { /* A full cache must not hide live matches. */ }
      },
      read(maybeIn?: (names: string) => boolean): Rows | undefined {
        if (!current(db)) return;
        try {
          const current = hints();
          const names = maybeIn && (current?.names ?? readNames?.get(key, version)?.names);
          if (current?.names === undefined && typeof names === 'string') remember(key, { ...current, version, names });
          if (maybeIn && typeof names === 'string' && !maybeIn(names)) return [];
          const raw = readDetails?.get(key, version, MAX_BYTES_PER_FILE)?.payload;
          if (typeof raw !== 'string') return;
          const json = raw.startsWith('z:') ? inflateRawSync(Buffer.from(raw.slice(2), 'base64'),
            { maxOutputLength: MAX_BYTES_PER_FILE }).toString('utf8') : raw;
          const rows = (deep ? libraryRows : stageRows).parse(JSON.parse(json));
          if (names === null) this.write(rows);
          return rows;
        } catch { return; }
      },
      write(rows: Rows) {
        if (!canWrite() || !db || !current(db)) return;
        try {
          const payload = JSON.stringify(rows);
          const size = Buffer.byteLength(payload);
          if (size > MAX_BYTES_PER_FILE) return;
          const names = nameList(rows);
          db.prepare('INSERT OR REPLACE INTO symbols(source,version,payload,names) VALUES(?,?,?,?)')
            .run(key, version, pack(payload, size), names);
          remember(key, { version, names, previous: hints()?.previous });
        } catch (error) {
          // SQLITE_FULL: make room for newer entries on the next write.
          if (error instanceof Error && 'errcode' in error && error.errcode === 13) {
            try { db.exec('DELETE FROM symbols WHERE id IN (SELECT id FROM symbols ORDER BY id LIMIT 1024)'); return; }
            catch { /* Unavailable storage falls back to live parsing. */ }
          }
          close();
        }
      },
    };
  }
  return { entry, close };
}
