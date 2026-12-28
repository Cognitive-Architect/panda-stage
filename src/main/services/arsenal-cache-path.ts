import { lstatSync, realpathSync } from 'node:fs';

export type ArsenalCacheFileGuard = (file: string) => boolean;

/** Rebuildable index files must never alias user data, even when opened lazily. */
export function privateArsenalCacheFile(file: string, guard?: ArsenalCacheFileGuard): boolean {
  try {
    if (guard && !guard(file)) return false;
    // Both caches use MEMORY journals. Unexpected disk journals could be
    // recovered by SQLite while opening, before the intended schema is read.
    if (file.endsWith('.sqlite') && ['-journal', '-wal', '-shm'].some(suffix =>
      lstatSync(file + suffix, { throwIfNoEntry: false }))) return false;
    const info = lstatSync(file, { throwIfNoEntry: false });
    return !info || (info.isFile() && info.nlink === 1 && (!guard || realpathSync(file) === file));
  } catch { return false; }
}

/** Identity of the actual cache file, independent of its changing contents. */
export function arsenalCacheFileIdentity(file: string): string | undefined {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return info ? `${info.dev}:${info.ino}` : undefined;
}
