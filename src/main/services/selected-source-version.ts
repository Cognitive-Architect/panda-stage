import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { queryWindowsFileAvailability } from './windows-volume';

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

/** Trusted local source grant failed; callers must not downgrade this to media errors. */
export class SelectedSourceAccessDenied extends Error {
  constructor(cause: unknown) { super('Source access authorization was withdrawn.', { cause }); }
}

/** Read a selected local regular file through one pinned descriptor. No
 * selected path is reopened for bytes, including after revocation. */
async function withScopedSelectedSource(source: string, assertSourceAccess: (source: string, lexicalOnly: boolean) => void,
  consume: (chunk: Buffer) => Promise<void>, maxBytes = Number.MAX_SAFE_INTEGER) {
  let canonical = source;
  let localConfirmed = false;
  const guard = () => {
    try {
      assertSourceAccess(source, !localConfirmed);
      if (canonical !== source) assertSourceAccess(canonical, !localConfirmed);
    } catch (error) { throw new SelectedSourceAccessDenied(error); }
  };
  const ensureLocal = async (file: string) => {
    guard();
    const availability = await queryWindowsFileAvailability(file);
    guard();
    if (availability !== 'local') throw new SelectedSourceChangedError();
  };
  await ensureLocal(source);
  canonical = await realpath(source);
  guard();
  if (canonical !== source) await ensureLocal(canonical);
  localConfirmed = true;
  guard();
  const selected = await lstat(canonical, { bigint: true });
  guard();
  if (!selected.isFile() || selected.size > BigInt(maxBytes)) throw new SelectedSourceChangedError();
  const version = selectedSourceVersion(selected);
  const assertSelected = async () => {
    guard();
    if (await realpath(source) !== canonical || !await matchesSelectedSource(canonical, version))
      throw new SelectedSourceChangedError();
    guard();
  };
  await assertSelected();
  const input = await open(canonical, 'r');
  try {
    // A path swapping back to its old identity while the asynchronous open
    // settles cannot authorize bytes from the wrong descriptor.
    const assertOpened = async () => {
      if (selectedSourceVersion(await input.stat({ bigint: true })) !== version) throw new SelectedSourceChangedError();
      guard();
    };
    await assertOpened();
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    const size = Number(selected.size);
    for (let offset = 0; offset < size;) {
      await assertSelected();
      await assertOpened();
      const { bytesRead } = await input.read(chunk, 0, Math.min(chunk.length, size - offset), offset);
      guard();
      await assertSelected();
      await assertOpened();
      if (!bytesRead) throw new SelectedSourceChangedError();
      await consume(chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
    await assertSelected();
    await assertOpened();
  } finally { await input.close(); }
  await assertSelected();
  return assertSelected;
}

/** The formal importer subsequently hashes/inspects only the owned copy. */
export async function copyScopedSelectedSource(source: string, destination: string,
  assertSourceAccess: (source: string, lexicalOnly: boolean) => void): Promise<void> {
  const output = await open(destination, 'wx', 0o600);
  let complete = false;
  try {
    let offset = 0;
    const assertCurrent = await withScopedSelectedSource(source, assertSourceAccess, async chunk => {
      let written = 0;
      while (written < chunk.length) {
        const { bytesWritten } = await output.write(chunk, written, chunk.length - written, offset + written);
        if (!bytesWritten) throw new Error('Could not stage selected media.');
        written += bytesWritten;
      }
      offset += chunk.length;
    });
    await output.sync();
    await assertCurrent();
    complete = true;
  } finally {
    try { await output.close(); } finally { if (!complete) await unlink(destination).catch(() => undefined); }
  }
}

/** Small structured documents are parsed only from bounded pinned bytes. */
export async function readScopedSelectedSourceBytes(source: string, assertSourceAccess: (source: string, lexicalOnly: boolean) => void,
  maxBytes: number) {
  const chunks: Buffer[] = [];
  const assertCurrent = await withScopedSelectedSource(source, assertSourceAccess, async chunk => {
    chunks.push(Buffer.from(chunk));
  }, maxBytes);
  return { bytes: Buffer.concat(chunks), assertCurrent };
}
