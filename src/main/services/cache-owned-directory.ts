import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';

/** Check each existing component before following a bucket or creating its child. */
export async function cacheDirectory(root: string, directory: string, create = false): Promise<boolean> {
  const relative = path.relative(root, directory);
  if (path.isAbsolute(relative) || relative.split(path.sep).includes('..')) return false;
  let current = root;
  if (create) await mkdir(root, { recursive: true });
  for (const part of ['', ...relative.split(path.sep).filter(Boolean)]) {
    if (part) {
      current = path.join(current, part);
      if (create) await mkdir(current).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
    const info = await lstat(current).catch(() => null);
    if (!info?.isDirectory() || info.isSymbolicLink()) return false;
  }
  return true;
}
