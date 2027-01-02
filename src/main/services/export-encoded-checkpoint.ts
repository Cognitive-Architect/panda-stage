import { createHash } from 'node:crypto';
import { constants, createReadStream, type Stats } from 'node:fs';
import { copyFile, link, lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

// One complete picture track or mixed edition. Individual GOPs have their
// own, much smaller limit. A three-minute 4.8 Mbit/s delivery fits this slot.
export const ENCODED_TRACK_BYTES = 128 * 1024 * 1024;
// Valid derived checkpoints are managed by capacity/value eviction (#2722 Q18),
// never dropped by a fixed 24-hour TTL. Only abandoned .pending temp files age out after 1 hour.
const pendingTtlMs = 60 * 60_000;
const validDigest = /^[0-9a-f]{64}$/u;
const maximumMarkerBytes = 512;
export type PictureProtection = Pick<Electron.SafeStorage, 'encryptStringAsync' | 'decryptStringAsync' | 'isEncryptionAvailable'>;

async function digestFile(file: string, signal: AbortSignal) {
  const digest = createHash('sha256');
  // Read at most 1 MiB at a time so a full episode needs tens of reads
  // instead of thousands. Preserve the same byte-for-byte verification.
  for await (const chunk of createReadStream(file, { signal, highWaterMark: 1024 * 1024 })) digest.update(chunk);
  return digest.digest('hex');
}

// Both paths are private staging files. Only a volume boundary justifies a
// bounded copy. In particular, never retry EEXIST by replacing a destination.
export async function stageTrack(source: string, destination: string, independent: boolean) {
  // A file that may become a user's editable deliverable must not share its
  // filesystem identity with a private checkpoint, even on the same volume.
  if (independent) {
    // FICLONE requests an independent CoW file where supported. Unlike
    // FICLONE_FORCE the same exclusive operation also works on ordinary disks.
    await copyFile(source, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    return 'copy';
  }
  try {
    await link(source, destination);
    return 'link';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await copyFile(source, destination, constants.COPYFILE_EXCL);
    return 'copy';
  }
}

// On Windows copyFile preserves the cache's mtime. Only stamp an independent
// delivery, never a private hard link or the original cached track.
export async function stampDeliveryTime(destination: string, staged: Stats) {
  const delivery = await open(destination, 'r+');
  try {
    const live = await delivery.stat();
    if (!staged.isFile() || live.dev !== staged.dev || live.ino !== staged.ino) {
      throw new Error('Staged delivery changed before publication.');
    }
    const now = new Date();
    await delivery.utimes(now, now);
  } finally { await delivery.close(); }
}

/** One complete independent video track, never partial GOPs or the final user output. */
export class EncodedExportCheckpoint {
  private checkedDigest?: string;
  // Only bytes actually staged by this object qualify, never an index hint.
  get verifiedDigest() { return this.checkedDigest; }
  constructor(private readonly directory: string, private readonly identity: string, private readonly byteLimit = ENCODED_TRACK_BYTES,
    private readonly owner?: string, private readonly priority = false) {}

  /** Read-only hint for planning. Never authorizes publishing a track. */
  static async inspect(directory: string, byteLimit = ENCODED_TRACK_BYTES, includeExpired = false) {
    void includeExpired;
    const video = path.join(directory, 'silent.track');
    const marker = path.join(directory, 'silent.json');
    try {
      const dir = await lstat(directory);
      if (!dir.isDirectory() || dir.isSymbolicLink()) return;
      const record = await lstat(marker);
      if (!record.isFile() || record.isSymbolicLink() || record.size > maximumMarkerBytes) return;
      const fd = await open(marker, 'r');
      let parsed: { priority?: unknown; owner?: unknown; key?: unknown; digest?: unknown; size?: unknown; proof?: unknown };
      try {
        const opened = await fd.stat();
        if (!opened.isFile() || opened.dev !== record.dev || opened.ino !== record.ino || opened.size !== record.size) return;
        const bytes = Buffer.alloc(record.size);
        if ((await fd.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) return;
        parsed = JSON.parse(bytes.toString('utf8'));
      } finally { await fd.close(); }
      if (typeof parsed.key !== 'string' || typeof parsed.digest !== 'string' || !validDigest.test(parsed.digest) ||
          typeof parsed.size !== 'number' || parsed.size <= 0 || parsed.size > byteLimit) return;
      const original = await lstat(video);
      if (!original.isFile() || original.isSymbolicLink() || original.size !== parsed.size) return;
      const owner = typeof parsed.owner === 'string' && validDigest.test(parsed.owner) ? parsed.owner : undefined;
      const proof = typeof parsed.proof === 'string' && /^[a-zA-Z0-9+/]+={0,2}$/u.test(parsed.proof) ? parsed.proof : undefined;
      return { owner, proof, priority: parsed.priority === true, markerInfo: record, key: parsed.key, digest: parsed.digest, size: parsed.size, original, modified: record.mtimeMs, expiresAt: Number.MAX_SAFE_INTEGER };
    } catch { return; }
  }

  async available() {
    return (await EncodedExportCheckpoint.inspect(this.directory, this.byteLimit))?.key === this.identity;
  }

  async restore(destination: string, signal: AbortSignal, independent = false,
    inspectSegment?: (bytes: Uint8Array) => void): Promise<boolean> {
    this.checkedDigest = undefined;
    const video = path.join(this.directory, 'silent.track');
    let ownsDestination = false;
    try {
      const parsed = await EncodedExportCheckpoint.inspect(this.directory, this.byteLimit);
      if (!parsed || parsed.key !== this.identity) return false;
      const { original } = parsed;
      signal.throwIfAborted();
      const mode = await stageTrack(video, destination, independent);
      ownsDestination = true;
      const staged = await lstat(destination);
      if (!staged.isFile() || staged.isSymbolicLink() ||
          (mode === 'link' && (staged.ino !== original.ino || staged.dev !== original.dev)) ||
          staged.size !== parsed.size) return false;
      if (inspectSegment) {
        // The direct MP4 reader needs the bytes of a bounded GOP anyway.
        // Hash and inspect that same read, without reopening the staged file.
        const bytes = await readFile(destination, { signal });
        if (bytes.byteLength !== staged.size || createHash('sha256').update(bytes).digest('hex') !== parsed.digest) return false;
        inspectSegment(bytes);
      } else if (await digestFile(destination, signal) !== parsed.digest) return false;
      if (independent) await stampDeliveryTime(destination, staged);
      ownsDestination = false;
      // A verified hit keeps a frequently used segment warm. Never refresh on
      // an estimate or touch a different file that raced the marker read.
      // Change the hint only on a verified hit for this owner. Keep the track,
      // digest and original ownership untouched, including across episodes.
      if (parsed.owner === this.owner && this.priority !== parsed.priority) {
        await this.updateMarker(parsed.digest, parsed.size, parsed.markerInfo.ino, parsed.proof);
      } else if (Date.now() - parsed.modified > 60_000) {
        const handle = await open(path.join(this.directory, 'silent.json'), 'r+').catch(() => undefined);
        if (handle) {
          try {
            const live = await handle.stat();
            if (live.dev === parsed.markerInfo.dev && live.ino === parsed.markerInfo.ino) {
              const now = new Date();
              await handle.utimes(now, now);
            }
          } catch { /* Cache recency is advisory. */ }
          finally { await handle.close().catch(() => {}); }
        }
      }
      this.checkedDigest = parsed.digest;
      return true;
    } catch { return false; }
    finally {
      if (ownsDestination) await unlink(destination).catch(() => {});
    }
  }

  /** Stage an independent delivery from a session copy. Verify the new file
   * against the published receipt, never against a mutable disk marker. */
  async restoreBytes(destination: string, bytes: Uint8Array, digest: string, signal: AbortSignal) {
    this.checkedDigest = undefined;
    let created = false;
    try {
      signal.throwIfAborted();
      const file = await open(destination, 'wx', 0o600);
      created = true;
      try {
        await file.writeFile(bytes, { signal });
        const staged = await file.stat();
        if (staged.size !== bytes.byteLength || await digestFile(destination, signal) !== digest) return false;
        const live = await lstat(destination);
        if (!live.isFile() || live.nlink !== 1 || live.dev !== staged.dev || live.ino !== staged.ino) return false;
      } finally { await file.close(); }
      this.checkedDigest = digest;
      return true;
    } catch { return false; }
    finally {
      if (created && !this.checkedDigest) await unlink(destination).catch(() => {});
    }
  }

  // A cache marker alone never certifies a decode. Bind the staged bytes
  // to the published movie's complete packet table and the tool that decoded
  // it. Only the protected digest is stored, in the existing expiring marker.
  publication(tool: string, rows: string[]) {
    return createHash('sha256').update(JSON.stringify([
      'published-mp4-v1', this.owner, this.identity, this.checkedDigest, tool, rows,
    ])).digest('hex');
  }

  private async currentTrack() {
    if (!this.checkedDigest || !this.owner) return;
    const entry = await EncodedExportCheckpoint.inspect(this.directory, this.byteLimit);
    if (entry?.owner === this.owner && entry.key === this.identity && entry.digest === this.checkedDigest) return entry;
  }

  async rememberPublishedPicture(protection: PictureProtection, tool: string, rows: string[]) {
    try {
      const entry = await this.currentTrack();
      if (!entry || !protection.isEncryptionAvailable()) return;
      const proof = (await protection.encryptStringAsync(this.publication(tool, rows))).toString('base64');
      await this.updateMarker(entry.digest, entry.size, entry.markerInfo.ino, proof);
      return proof;
    } catch { /* A published movie never depends on retaining a cache proof. */ }
  }

  async matchesPublishedPicture(protection: PictureProtection, tool: string, packets: () => Promise<string[] | undefined>) {
    try {
      const entry = await this.currentTrack();
      if (!entry?.proof || !protection.isEncryptionAvailable()) return false;
      const { result, shouldReEncrypt } = await protection.decryptStringAsync(Buffer.from(entry.proof, 'base64'));
      if (shouldReEncrypt || !validDigest.test(result)) return false;
      const rows = await packets();
      return !!rows && this.publication(tool, rows) === result;
    } catch { return false; }
  }

  private marker(digest: string, size: number, proof?: string) {
    return JSON.stringify({ key: this.identity, digest, size, owner: this.owner, priority: this.priority || undefined, proof });
  }

  private async updateMarker(digest: string, size: number, inode: number, proof?: string) {
    const value = this.marker(digest, size, proof);
    if (Buffer.byteLength(value) > maximumMarkerBytes) return;
    const marker = path.join(this.directory, 'silent.json');
    const pending = marker + '.pending';
    const fd = await open(pending, 'wx', 0o600).catch(() => undefined);
    if (!fd) return;
    try {
      try { await fd.writeFile(value); }
      finally { await fd.close(); }
      const current = await lstat(marker);
      if (current.isFile() && !current.isSymbolicLink() && current.ino === inode) {
        await rename(pending, marker);
        return;
      }
    } catch { /* Hints and verification records are optional. */ }
    await unlink(pending).catch(() => {});
  }

  async retain(source: string, signal: AbortSignal, independent = false, writeLimit = this.byteLimit,
    approved?: Promise<boolean>): Promise<boolean> {
    this.checkedDigest = undefined;
    const video = path.join(this.directory, 'silent.track');
    const marker = path.join(this.directory, 'silent.json');
    // Fixed, exclusive names ensure two attempts cannot replace each other's
    // staged files. The marker is published last; a mixed pair fails digest.
    const temporary = video + '.pending';
    const pendingMarker = marker + '.pending';
    let ownsTemporary = false;
    let ownsMarker = false;
    try {
      const original = await lstat(source);
      if (!original.isFile() || original.isSymbolicLink() || original.size <= 0 ||
          original.size > Math.min(this.byteLimit, writeLimit)) return false;
      for (const pending of [temporary, pendingMarker]) {
        const old = await lstat(pending).catch(() => undefined);
        if (old?.isFile() && !old.isSymbolicLink() && Date.now() - old.mtimeMs > pendingTtlMs) await unlink(pending);
      }
      signal.throwIfAborted();
      const mode = await stageTrack(source, temporary, independent);
      ownsTemporary = true;
      const staged = await lstat(temporary);
      if (!staged.isFile() || staged.isSymbolicLink() ||
          (mode === 'link' && (staged.ino !== original.ino || staged.dev !== original.dev)) ||
          staged.size !== original.size) return false;
      // For an independent delivery bind the receipt to the probed source.
      // A damaged cache copy will fail the digest on restore, never certify itself.
      const digest = await digestFile(independent ? source : temporary, signal);
      // Copy and hash can overlap the final probe. Never replace the previous
      // verified entry with an unchecked or rejected movie.
      if (approved && !await approved) return false;
      signal.throwIfAborted();
      const fd = await open(pendingMarker, 'wx', 0o600);
      ownsMarker = true;
      try {
        await fd.writeFile(this.marker(digest, staged.size));
      } finally { await fd.close(); }
      signal.throwIfAborted();
      await rename(temporary, video);
      ownsTemporary = false;
      await rename(pendingMarker, marker);
      ownsMarker = false;
      this.checkedDigest = digest;
      return true;
    } catch {
      // Cache I/O cannot keep a formal export from proceeding.
      return false;
    } finally {
      if (ownsTemporary) await unlink(temporary).catch(() => {});
      if (ownsMarker) await unlink(pendingMarker).catch(() => {});
    }
  }

  /** Retain already-verified in-memory bytes directly without re-reading from disk. */
  async retainBytes(
    bytes: Uint8Array,
    signal: AbortSignal,
    writeLimit = this.byteLimit,
    approved?: Promise<boolean>,
    precomputedDigest?: string,
  ): Promise<boolean> {
    this.checkedDigest = undefined;
    const video = path.join(this.directory, 'silent.track');
    const marker = path.join(this.directory, 'silent.json');
    const temporary = video + '.pending';
    const pendingMarker = marker + '.pending';
    let ownsTemporary = false;
    let ownsMarker = false;
    try {
      if (bytes.byteLength <= 0 || bytes.byteLength > Math.min(this.byteLimit, writeLimit)) {
        return false;
      }
      for (const pending of [temporary, pendingMarker]) {
        const old = await lstat(pending).catch(() => undefined);
        if (old?.isFile() && !old.isSymbolicLink() && Date.now() - old.mtimeMs > pendingTtlMs) await unlink(pending);
      }
      signal.throwIfAborted();
      const digest = precomputedDigest && validDigest.test(precomputedDigest)
        ? precomputedDigest
        : createHash('sha256').update(bytes).digest('hex');
      const tempFd = await open(temporary, 'wx', 0o600);
      ownsTemporary = true;
      try {
        await tempFd.writeFile(bytes, { signal });
      } finally {
        await tempFd.close();
      }
      if (approved && !(await approved)) return false;
      signal.throwIfAborted();
      const markerFd = await open(pendingMarker, 'wx', 0o600);
      ownsMarker = true;
      try {
        await markerFd.writeFile(this.marker(digest, bytes.byteLength));
      } finally {
        await markerFd.close();
      }
      signal.throwIfAborted();
      await rename(temporary, video);
      ownsTemporary = false;
      await rename(pendingMarker, marker);
      ownsMarker = false;
      this.checkedDigest = digest;
      return true;
    } catch {
      return false;
    } finally {
      if (ownsTemporary) await unlink(temporary).catch(() => {});
      if (ownsMarker) await unlink(pendingMarker).catch(() => {});
    }
  }
}
