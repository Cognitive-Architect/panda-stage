import type { BigIntStats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';

/** Metadata identity for a single selected file, not a media content hash. */
export function selectedSourceVersion(file: BigIntStats): string {
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].map(value => value.toString(36)).join(':');
}

// Directory scans and ordinary previews stay metadata-only. Explicit selection
// carries the bytes' digest too: a same-size overwrite can preserve Windows metadata.
export function withSelectedSourceDigest(version: string, digest: string): string {
  return version + ':sha256:' + digest;
}

export function splitSelectedSourceVersion(version: string) {
  const match = /^(.*):sha256:([0-9a-f]{64})$/u.exec(version);
  return match ? { metadata: match[1]!, digest: match[2] } : { metadata: version, digest: undefined };
}

export async function matchesSelectedSource(path: string, expectedVersion: string): Promise<boolean> {
  try {
    const current = await lstat(path, { bigint: true });
    return current.isFile() && selectedSourceVersion(current) === splitSelectedSourceVersion(expectedVersion).metadata && await realpath(path) === path;
  } catch {
    return false;
  }
}

export class SelectedSourceChangedError extends Error {
  constructor() {
    super('The selected source changed; select it again.');
  }
}
