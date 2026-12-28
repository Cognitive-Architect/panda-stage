import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

// Disposable CPU results only. Paths, prompts, raw image data and casting decisions stay out of this file.
export function createVisualCache(userData: string) {
  let db: DatabaseSync | undefined, disabled = false;

  function close() {
    disabled = true;
    try { db?.close(); } catch { /* This never affects the source. */ }
    db = undefined;
  }

  function open() {
    if (db || disabled) return db;
    try {
      const file = path.join(userData, 'desktop-library-visual-v1.sqlite');
      const stat = lstatSync(file, { throwIfNoEntry: false });
      const sqlite = process.getBuiltinModule('node:sqlite');
      if (!sqlite || (stat && !stat.isFile())) return;
      db = new sqlite.DatabaseSync(file);
      db.exec(`
        PRAGMA trusted_schema=OFF;
        PRAGMA journal_mode=MEMORY;
        PRAGMA synchronous=OFF;
        PRAGMA max_page_count=16384;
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
        try {
          const result = cache?.prepare('SELECT vector FROM features WHERE source=? AND version=? AND length(vector)=?')
            .get(key, version, length * 4);
          if (!(result?.vector instanceof Uint8Array)) return;
          const values = new Float32Array(new Uint8Array(result.vector).buffer);
          return values.every(Number.isFinite) ? values : undefined;
        } catch { return; }
      },
      write(values: Float32Array) {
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
