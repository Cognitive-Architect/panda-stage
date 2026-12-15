import type { BigIntStats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';

/** Metadata identity for a single selected file, not a media content hash. */
export function selectedSourceVersion(file: BigIntStats): string {
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].map(value => value.toString(36)).join(':');
}

export async function matchesSelectedSource(path: string, expectedVersion: string): Promise<boolean> {
  try {
    const current = await lstat(path, { bigint: true });
    return current.isFile() && selectedSourceVersion(current) === expectedVersion && await realpath(path) === path;
  } catch {
    return false;
  }
}

export class SelectedSourceChangedError extends Error {
  constructor() {
    super('The selected source changed; select it again.');
  }
}
