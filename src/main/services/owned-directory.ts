import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import { link, rmdir, unlink } from 'node:fs/promises';
import { selectedSourceVersion } from './selected-source-version';
import path from 'node:path';

export class OwnedDirectoryChangedError extends Error {
  constructor(message = '本次操作的目录身份已变化，保留未知目录供人工核对。') { super(message); }
}
const key = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;

/** Capture a newly reserved or explicitly selected local directory's identity.
 * Contents and mtimes may legitimately change during production. */
export function pinOwnedDirectory(directory: string): () => void {
  const absolute = path.resolve(directory);
  const identity = () => {
    try {
      const stat = lstatSync(absolute, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink() || !stat.ino ||
          key(realpathSync.native(absolute)) !== key(absolute)) throw new OwnedDirectoryChangedError();
      return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
    } catch { throw new OwnedDirectoryChangedError(); }
  };
  const pinned = identity();
  return () => { if (identity() !== pinned) throw new OwnedDirectoryChangedError(); };
}

export interface OwnedFileIdentity { dev: bigint; ino: bigint; birthtimeNs: bigint }

/** Bounded to one explicitly reserved private tree. Never discover ownership
 * by scanning a directory: only the producer that created a file/dir records
 * its identity. Cleanup unlinks known leaves and removes empty known dirs. */
export class OwnedTreeLedger {
  private readonly directories = new Map<string, () => void>();
  private readonly files = new Map<string, OwnedFileIdentity>();
  private readonly finalized = new Map<string, string>();
  private readonly documents = new Map<string, { digest: string; bytes: number }>();
  private readonly root: string;
  private pendingCleanup = false;
  get cleanupPending() { return this.pendingCleanup; }
  markCleanupPending() { this.pendingCleanup = true; }
  constructor(root: string) { this.root = path.resolve(root); }
  private within(base: string, file: string): boolean {
    const relative = path.relative(base, file);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
  }
  private local(file: string): string {
    const absolute = path.resolve(file);
    if (!this.within(this.root, absolute)) throw new OwnedDirectoryChangedError();
    return absolute;
  }
  trackDirectory(directory: string, check: () => void) { this.directories.set(this.local(directory), check); }
  trackFile(file: string, identity: OwnedFileIdentity, expected?: { digest: string; bytes: number }) {
    if (!identity.ino) throw new OwnedDirectoryChangedError();
    const absolute = this.local(file);
    this.files.set(absolute, identity);
    this.finalized.delete(absolute);
    if (expected) this.documents.set(absolute, expected);
    else this.documents.delete(absolute);
  }
  forgetFile(file: string) {
    const absolute = this.local(file);
    this.files.delete(absolute); this.finalized.delete(absolute); this.documents.delete(absolute);
  }
  private checkAncestors(file: string) {
    let directory = path.resolve(file);
    while (this.within(this.root, directory)) {
      const check = this.directories.get(directory);
      if (!check) throw new OwnedDirectoryChangedError();
      check();
      if (directory === this.root) return;
      directory = path.dirname(directory);
    }
    throw new OwnedDirectoryChangedError();
  }
  assertFile(file: string, rollback = false) {
    const absolute = this.local(file), pinned = this.files.get(absolute);
    if (!pinned) throw new OwnedDirectoryChangedError();
    this.checkAncestors(path.dirname(absolute));
    const current = lstatSync(absolute, { bigint: true });
    if (!current.isFile() || current.ino !== pinned.ino || current.dev !== pinned.dev || current.birthtimeNs !== pinned.birthtimeNs ||
        this.finalized.has(absolute) && this.finalized.get(absolute) !== selectedSourceVersion(current))
      throw new OwnedDirectoryChangedError();
    const document = this.documents.get(absolute);
    // Sidecars bind authored bytes before the first await after linking.
    // Recheck on rollback, not on every intervening publication guard.
    if (document && (rollback || !this.finalized.has(absolute))) this.assertDocument(absolute, current, document);
  }
  // Recovery JSON is small compared with media. Hash exactly the authored
  // bytes through a fixed fd, bounded by the already-known text length. A
  // hard-link install may alter ctime, but may not alter document content.
  private assertDocument(file: string, selected: BigIntStats, document: { digest: string; bytes: number }) {
    if (selected.size !== BigInt(document.bytes)) throw new OwnedDirectoryChangedError();
    const version = selectedSourceVersion(selected);
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (selectedSourceVersion(fstatSync(fd, { bigint: true })) !== version) throw new OwnedDirectoryChangedError();
      const digest = createHash('sha256'), chunk = Buffer.alloc(Math.min(64 * 1024, Math.max(document.bytes, 1)));
      let bytes = 0;
      while (bytes < document.bytes) {
        const count = readSync(fd, chunk, 0, Math.min(chunk.length, document.bytes - bytes), null);
        if (!count) throw new OwnedDirectoryChangedError();
        digest.update(chunk.subarray(0, count)); bytes += count;
      }
      if (digest.digest('hex') !== document.digest || selectedSourceVersion(fstatSync(fd, { bigint: true })) !== version ||
          selectedSourceVersion(lstatSync(file, { bigint: true })) !== version) throw new OwnedDirectoryChangedError();
    } finally { closeSync(fd); }
  }
  finalizeDocument(file: string, content: string) {
    this.assertFile(file);
    this.documents.set(this.local(file), { digest: createHash('sha256').update(content, 'utf8').digest('hex'), bytes: Buffer.byteLength(content) });
    this.assertFile(file);
  }
  finalizeFile(file: string, version: string) {
    this.assertFile(file);
    this.finalized.set(this.local(file), version);
    this.assertFile(file);
  }
  assertFinalizedFiles() { for (const file of new Set([...this.finalized.keys(), ...this.documents.keys()])) this.assertFile(file); }
  /** Consume an exclusive private staging inode only. Link never overwrites
   * an unexpected target. Unsupported volumes use the verified copy path. */
  async transferFile(source: string, target: string, destination: OwnedTreeLedger, guard: () => void): Promise<boolean> {
    guard(); this.assertFile(source);
    destination.checkAncestors(path.dirname(destination.local(target)));
    const identity = lstatSync(source, { bigint: true });
    if (identity.nlink !== 1n) throw new OwnedDirectoryChangedError();
    try { await link(source, target); }
    catch (error) {
      if (['EXDEV', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
      throw error;
    }
    try {
      destination.trackFile(target, identity);
      guard(); this.assertFile(source); destination.assertFile(target);
      await unlink(source);
      this.forgetFile(source);
      guard(); destination.assertFile(target);
      if (lstatSync(target, { bigint: true }).nlink !== 1n) throw new OwnedDirectoryChangedError();
      return true;
    } catch (error) {
      // Both names can point at the very same inode, including after a
      // failed unlink. Neither still proves ownership of its current bytes.
      destination.forgetFile(target); destination.markCleanupPending();
      this.forgetFile(source); this.markCleanupPending();
      throw error;
    }
  }

  get retainedDocument() {
    const file = this.documents.keys().next().value;
    return file && path.relative(this.root, file).split(path.sep).join('/');
  }

  async cleanupWithin(directory = this.root): Promise<boolean> {
    const root = this.local(directory);
    let complete = true;
    for (const file of this.files.keys()) {
      if (!this.within(root, file)) continue;
      try {
        this.assertFile(file, true);
        await unlink(file); this.forgetFile(file);
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { this.forgetFile(file); } else complete = false; }
    }
    const directories = [...this.directories.keys()].filter(dir => this.within(root, dir)).sort((a, b) => b.length - a.length);
    for (const dir of directories) {
      try {
        this.checkAncestors(dir);
        await rmdir(dir); this.directories.delete(dir);
      } catch (error) { complete = false; if ((error as NodeJS.ErrnoException).code === 'ENOENT') this.directories.delete(dir); }
    }
    try { lstatSync(root); return false; }
    catch (error) { return complete && (error as NodeJS.ErrnoException).code === 'ENOENT'; }
  }
}
