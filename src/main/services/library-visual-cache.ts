import { createHash } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { arsenalCacheFileIdentity, privateArsenalCacheFile, type ArsenalCacheFileGuard } from './arsenal-cache-path';

// Disposable CPU results only. Paths, prompts, raw image data and casting decisions stay out of this file.
export function createVisualCache(userData: string, cacheMiB = 64, guard?: ArsenalCacheFileGuard, canWrite = () => true) {
  let db: DatabaseSync | undefined, disabled = false;
  let openedIdentity: string | undefined;

  function close() {
    disabled = true;
    try { db?.close(); } catch { /* This never affects the source. */ }
    db = undefined;
  }

  const file = path.join(userData, 'desktop-library-visual-v1.sqlite');
  const safe = () => {
    try { return privateArsenalCacheFile(file, guard) && (!db || openedIdentity === arsenalCacheFileIdentity(file)); }
    catch { return false; }
  };
  function current(cache: DatabaseSync | undefined) {
    if (!safe()) { close(); return false; }
    return !!cache && cache === db;
  }
  function open() {
    if (!safe()) { close(); return; }
    if (db || disabled) return db;
    if (!canWrite()) return;
    try {
      const sqlite = process.getBuiltinModule('node:sqlite');
      if (!sqlite) return;
      const previous = arsenalCacheFileIdentity(file);
      db = new sqlite.DatabaseSync(file);
      openedIdentity = arsenalCacheFileIdentity(file);
      if (!openedIdentity || (previous && previous !== openedIdentity) || !safe()) { close(); return; }
      db.exec(`
        PRAGMA trusted_schema=OFF;
        PRAGMA journal_mode=MEMORY;
        PRAGMA synchronous=OFF;
        PRAGMA max_page_count=${Math.floor(cacheMiB * 1024 * 1024 / Number(db.prepare("PRAGMA page_size").get()?.page_size ?? 4096))};
        CREATE TABLE IF NOT EXISTS features (
          id INTEGER PRIMARY KEY, source TEXT NOT NULL UNIQUE, version TEXT NOT NULL, vector BLOB NOT NULL
        ) STRICT;
      `);
      return db;
    } catch { close(); return; }
  }

  function entry(source: string, version: string, method: string, framing: string, region: unknown) {
    const cache = open();
    const key = createHash('sha256').update(JSON.stringify([source, method, framing, region])).digest('hex');
    return {
      read(length: number) {
        if (!current(cache)) return;
        try {
          const result = cache?.prepare('SELECT vector FROM features WHERE source=? AND version=? AND length(vector)=?')
            .get(key, version, length * 4);
          if (!(result?.vector instanceof Uint8Array)) return;
          const values = new Float32Array(new Uint8Array(result.vector).buffer);
          return values.every(Number.isFinite) ? values : undefined;
        } catch { return; }
      },
      write(values: Float32Array) {
        if (!canWrite() || !current(cache)) return;
        try {
          cache?.prepare('INSERT OR REPLACE INTO features(source, version, vector) VALUES(?, ?, ?)')
            .run(key, version, Buffer.from(values.buffer, values.byteOffset, values.byteLength));
        } catch (error) {
          if (error instanceof Error && 'errcode' in error && error.errcode === 13) {
            try { cache?.exec('DELETE FROM features WHERE id IN (SELECT id FROM features ORDER BY id LIMIT 1024)'); return; }
            catch { /* A full or corrupt cache can be bypassed. */ }
          }
          close();
        }
      },
    };
  }
  return { entry, close };
}
