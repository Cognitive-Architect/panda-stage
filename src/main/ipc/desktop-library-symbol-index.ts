import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { LibrarySymbol } from '../services/fla-library-symbols';
import type { StageSymbol } from '../services/fla-stage-symbols';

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

// A fresh file stat and containment check must precede every lookup. A hit
// supplies names only. Inspection and placement always reopen the chosen source.
export function createLibrarySymbolIndex(userData?: string) {
  let database: DatabaseSync | undefined;
  let unavailable = false;

  function openIndex() {
    if (database || unavailable) return database;
    try {
      const sqlite = process.getBuiltinModule('node:sqlite');
      if (!sqlite) throw Error('No embedded SQLite.');
      const file = userData ? path.join(userData, INDEX_NAME) : ':memory:';
      const info = userData && lstatSync(file, { throwIfNoEntry: false });
      if (info && !info.isFile()) throw Error('Invalid cache path.');
      database = new sqlite.DatabaseSync(file);
      // This database can always be regenerated. A short journal in memory
      // avoids a disk sync for each of thousands of independent package reads.
      database.exec(`
        PRAGMA trusted_schema=OFF;
        PRAGMA journal_mode=MEMORY;
        PRAGMA synchronous=OFF;
        PRAGMA max_page_count=${userData ? 32768 : 4096};
        CREATE TABLE IF NOT EXISTS symbols (
          id INTEGER PRIMARY KEY, source TEXT NOT NULL UNIQUE, version TEXT NOT NULL, payload TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS legacy_labels AS SELECT source, version FROM symbols;
        CREATE UNIQUE INDEX IF NOT EXISTS legacy_by_source ON legacy_labels(source);
      `);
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
  }

  function entry(source: string, version: string, deep: boolean, member?: string) {
    const key = createHash('sha256').update(JSON.stringify([source, member, deep])).digest('hex');
    const db = openIndex();
    return {
      // One-time snapshot of pre-upgrade metadata, so existing boards can
      // be looked up after a change to the filesystem's change-time field.
      legacyVersion(): string | undefined {
        try {
          const value = db?.prepare('SELECT version FROM legacy_labels WHERE source=?').get(key)?.version;
          return typeof value === 'string' ? value : undefined;
        } catch { return; }
      },
      read(): Rows | undefined {
        if (!db) return;
        try {
          const row = db.prepare('SELECT payload FROM symbols WHERE source=? AND version=? AND length(CAST(payload AS BLOB))<=?')
            .get(key, version, MAX_BYTES_PER_FILE);
          if (typeof row?.payload !== 'string') return;
          return (deep ? libraryRows : stageRows).parse(JSON.parse(row.payload));
        } catch { return; }
      },
      write(rows: Rows) {
        if (!db) return;
        try {
          const payload = JSON.stringify(rows);
          if (Buffer.byteLength(payload) > MAX_BYTES_PER_FILE) return;
          db.prepare('INSERT OR REPLACE INTO symbols(source,version,payload) VALUES(?,?,?)').run(key, version, payload);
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
