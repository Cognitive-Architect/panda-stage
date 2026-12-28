import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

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

// Bounded final publication check after asynchronous work has settled. This
// only compares local filesystem metadata and canonical spelling, never reads
// media bytes or requests a cloud download.
export function matchesSelectedSourceSync(file: string, expectedVersion: string, canonicalPath = file): boolean {
  try {
    const current = lstatSync(file, { bigint: true });
    // Never realpath the leaf in a synchronous publication sweep: a cloud
    // provider could have evicted it after the last async attribute probe.
    // Parent canonical identity and the pinned inode/metadata establish the
    // already-validated source path without opening the selected file. Use
    // the native resolver, like fs/promises.realpath during selection: the
    // JS realpath walker does not expand Windows 8.3 directory aliases.
    const fold = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
    return current.isFile() && !current.isSymbolicLink() &&
      selectedSourceVersion(current) === splitSelectedSourceVersion(expectedVersion).metadata &&
      fold(path.join(realpathSync.native(path.dirname(file)), path.basename(file))) === fold(canonicalPath);
  } catch {
    return false;
  }
}

export class SelectedSourceChangedError extends Error {
  constructor() {
    super('The selected source changed; select it again.');
  }
}
