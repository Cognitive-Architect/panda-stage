import { realpathSync, type BigIntStats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  link,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  type FileHandle,
} from 'node:fs/promises';
import path from 'node:path';
import { PROJECT_FILE_NAME } from './ProjectFileSystemService';
import { MAX_RECOVERY_DELTA_BYTES, RecoveryShotDeltaSchema } from './recovery-shot-delta';

export const RECOVERY_DIRECTORY_NAME = 'recovery' as const;

export function recoveryCheckpointPath(recoveryFilePath: string, nonce?: string): string {
  const token = nonce === undefined ? '' : `.${nonce}`;
  return path.join(path.dirname(recoveryFilePath), `.${path.basename(recoveryFilePath)}${token}.checkpoint`);
}

export function recoveryCheckpointDigest(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface RecoveryWriteContext {
  targetPath: string;
  temporaryPath: string;
}

export interface RecoveryFileSystemFaultInjector {
  beforeTemporaryWrite?(
    context: RecoveryWriteContext,
  ): void | Promise<void>;
  afterTemporarySync?(context: RecoveryWriteContext): void | Promise<void>;
  beforeAtomicReplace?(context: RecoveryWriteContext): void | Promise<void>;
  beforeRemoveFile?(filePath: string): void | Promise<void>;
}

export interface RecoveryFileSystemMetrics {
  readonly checkpointHashCount: number;
  readonly checkpointHashedBytes: number;
  readonly checkpointProofReuseCount: number;
  readonly manifestReadCount: number;
  readonly writtenBytes: number;
}

interface VerifiedCheckpointProof {
  readonly sha256: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly birthtimeNs: bigint;
  readonly mode: bigint;
}

interface VerifiedManifestCompanion {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly companionPath: string;
}

function pathKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export class RecoveryFileSystemService {
  // Only retain an exact manifest-owned companion if cleanup must retry after
  // the visible manifest was already deleted in this process.
  private readonly pendingCheckpointRemovals = new Map<string, string>();
  // Process-local proof for checkpoints written or verified in this process.
  // Never persisted across restarts; any stat/nlink/ownership mismatch falls back to SHA-256.
  private readonly verifiedCheckpoints = new Map<string, VerifiedCheckpointProof>();
  private readonly manifestCompanions = new Map<string, VerifiedManifestCompanion>();
  private checkpointHashCount = 0;
  private checkpointHashedBytes = 0;
  private checkpointProofReuseCount = 0;
  private manifestReadCount = 0;
  private writtenBytes = 0;

  constructor(
    private readonly faults: RecoveryFileSystemFaultInjector = {},
    private readonly trialDirectory?: string,
  ) {}

  getMetrics(): RecoveryFileSystemMetrics {
    return {
      checkpointHashCount: this.checkpointHashCount,
      checkpointHashedBytes: this.checkpointHashedBytes,
      checkpointProofReuseCount: this.checkpointProofReuseCount,
      manifestReadCount: this.manifestReadCount,
      writtenBytes: this.writtenBytes,
    };
  }

  private readonly trialPaths = new Map<string, string>();

  private readonly pinnedOwners = new Map<string, { trial?: string; count: number }>();

  private trialAddress(key: string, version?: string) {
    if (!version || !this.trialDirectory) return undefined;
    return path.join(this.trialDirectory, recoveryCheckpointDigest(JSON.stringify([key, version])));
  }

  /** Keep the editor's physical recovery address stable across speculative opens
   * and a failed switch. The saved-version object retains this closure on rollback. */
  editorOwner(root: string) {
    const key = pathKey(root);
    const trial = this.trialPaths.get(key);
    return () => {
      const owner = this.pinnedOwners.get(key) ?? { trial, count: 0 };
      if (owner.trial !== trial) throw Error('恢复归属已变化，请另存副本。');
      if (trial) this.trialPaths.set(key, trial);
      else this.trialPaths.delete(key);
      owner.count++;
      this.pinnedOwners.set(key, owner);
      return () => { if (!--owner.count) this.pinnedOwners.delete(key); };
    };
  }

  matchesTrial(projectRoot: string, version?: string) {
    if (!this.trialDirectory) return true;
    const key = pathKey(realpathSync.native(projectRoot));
    return this.trialPaths.get(key) === this.trialAddress(key, version);
  }

  trackTrial(projectRoot: string, version?: string): void {
    // Autosave pins the physical root, whereas the editor may have opened a
    // junction or other alias. Both must resolve to the same private history.
    const key = pathKey(realpathSync.native(projectRoot));
    if (this.pinnedOwners.has(key) && !this.matchesTrial(projectRoot, version))
      throw Error('正式稿与当前试改起点不一致，请保留原会话并另存。');
    if (!version) { this.trialPaths.delete(key); return; }
    if (!this.trialDirectory) throw new Error('应用恢复区不可用。');
    this.trialPaths.set(key, this.trialAddress(key, version)!);
  }

  private trialPath(projectRoot: string): string | undefined {
    if (!this.trialPaths.size) return undefined;
    try { return this.trialPaths.get(pathKey(realpathSync.native(projectRoot))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return this.trialPaths.get(pathKey(projectRoot));
    }
  }

  recoveryDirectory(projectRoot: string): string {
    return this.trialPath(projectRoot) ?? path.join(projectRoot, RECOVERY_DIRECTORY_NAME);
  }

  projectFilePath(projectRoot: string): string {
    return path.join(projectRoot, PROJECT_FILE_NAME);
  }

  async listRecoveryFiles(projectRoot: string): Promise<string[]> {
    try {
      return await readdir(this.recoveryDirectory(projectRoot));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  async recoveryFileExists(projectRoot: string, fileName: string): Promise<boolean> {
    try {
      await lstat(path.join(this.recoveryDirectory(projectRoot), fileName));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  async readText(filePath: string): Promise<string> {
    return readFile(filePath, 'utf8');
  }

  async projectModifiedAtMs(projectRoot: string): Promise<number> {
    const fileStats = await stat(this.projectFilePath(projectRoot));
    return Math.trunc(fileStats.mtimeMs);
  }

  async removeFile(filePath: string): Promise<void> {
    await this.faults.beforeRemoveFile?.(filePath);
    const key = pathKey(filePath);
    this.verifiedCheckpoints.delete(key);
    this.manifestCompanions.delete(key);
    await rm(filePath, { force: true });
  }

  async removeRecoveryCandidate(filePath: string): Promise<string | undefined> {
    const pending = this.pendingCheckpointRemovals.get(filePath);
    if (pending) {
      // A new manifest at this path can belong to another process. A retry
      // after removing the original only owns the private companion.
      await this.removeFile(pending);
      this.pendingCheckpointRemovals.delete(filePath);
      return path.basename(pending);
    }
    const companion = await this.ownedCheckpointForRemoval(filePath);
    // Never remove a companion before its exact visible manifest. Never guess
    // ownership from a basename: a different process may still be publishing.
    await this.removeFile(filePath);
    if (!companion) return;
    this.pendingCheckpointRemovals.set(filePath, companion);
    await this.removeFile(companion);
    this.pendingCheckpointRemovals.delete(filePath);
    return path.basename(companion);
  }

  /** Logical bytes of this candidate and its exactly owned companion, not
   * physical free-space estimates (the checkpoint can be hard-linked). */
  async recoveryArtifactBytes(projectRoot: string, filePath: string): Promise<number | undefined> {
    return (await this.recoveryArtifactInfo(projectRoot, filePath))?.bytes;
  }

  async recoveryArtifactInfo(projectRoot: string, filePath: string) {
    try {
      await this.assertUnredirectedRecoveryDirectory(projectRoot);
      const entry = await lstat(filePath);
      if (!entry.isFile()) return undefined;
      const companion = await this.ownedCheckpointForRemoval(filePath);
      if (!companion) return { bytes: entry.size, shared: entry.nlink > 1, companionName: undefined };
      const checkpoint = await lstat(companion);
      return checkpoint.isFile() ? {
        bytes: entry.size + checkpoint.size, companionName: path.basename(companion),
        shared: entry.nlink > 1 || checkpoint.nlink > 1,
      } : undefined;
    } catch { return undefined; }
  }

  async hasCurrentManifest(filePath: string): Promise<boolean> {
    const cached = this.manifestCompanions.get(pathKey(filePath));
    if (!cached) return false;
    const current = await lstat(filePath, { bigint: true }).catch(() => undefined);
    return !!current && current.isFile() && current.ino === cached.ino && current.dev === cached.dev &&
      current.size === cached.size && current.mtimeNs === cached.mtimeNs && current.ctimeNs === cached.ctimeNs;
  }

  private async ownedCheckpointForRemoval(filePath: string): Promise<string | undefined> {
    const key = pathKey(filePath);
    const cached = this.manifestCompanions.get(key);
    if (cached) {
      try {
        const current = await lstat(filePath, { bigint: true });
        if (
          current.isFile() &&
          current.ino !== 0n &&
          current.dev === cached.dev &&
          current.ino === cached.ino &&
          current.size === cached.size &&
          current.mtimeNs === cached.mtimeNs &&
          current.ctimeNs === cached.ctimeNs
        ) {
          return cached.companionPath;
        }
      } catch {
        // Fall through to full inspection below.
      }
      this.manifestCompanions.delete(key);
    }
    // Ordinary full recovery cleanup should not re-read a large Project.
    const names = await readdir(path.dirname(filePath)).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    });
    const prefix = `.${path.basename(filePath)}.`;
    if (!names.some(name => name.startsWith(prefix) && name.endsWith('.checkpoint'))) return;
    try {
      const entry = await lstat(filePath);
      if (!entry.isFile() || entry.size > MAX_RECOVERY_DELTA_BYTES) return;
      this.manifestReadCount += 1;
      const result = RecoveryShotDeltaSchema.safeParse(JSON.parse(await this.readText(filePath)));
      return result.success ? recoveryCheckpointPath(filePath, result.data.checkpointNonce) : undefined;
    } catch {
      // A pre-publication companion or an interrupted prior cleanup is not
      // evidence to unlink private data another process could still need.
      return undefined;
    }
  }

  /** Keep a filesystem-owned link to the synced checkpoint; never copy its bytes on this path. */
  async linkRecoveryCheckpoint(
    projectRoot: string, source: string, candidate: string, nonce: string, expectedDigest: string,
  ): Promise<boolean> {
    const companion = recoveryCheckpointPath(candidate, nonce);
    const sourceKey = pathKey(source);
    const companionKey = pathKey(companion);
    let linked = false;
    try {
      await this.assertUnredirectedRecoveryDirectory(projectRoot);
      const sourceStat = await lstat(source, { bigint: true });
      if (!sourceStat.isFile()) return false;
      const proof = this.verifiedCheckpoints.get(sourceKey);
      const proofHolds = Boolean(
        proof &&
        proof.sha256 === expectedDigest &&
        sourceStat.ino !== 0n &&
        sourceStat.nlink === 1n &&
        sourceStat.dev === proof.dev &&
        sourceStat.ino === proof.ino &&
        sourceStat.size === proof.size &&
        sourceStat.mtimeNs === proof.mtimeNs &&
        sourceStat.ctimeNs === proof.ctimeNs &&
        sourceStat.birthtimeNs === proof.birthtimeNs &&
        sourceStat.mode === proof.mode,
      );
      await link(source, companion);
      linked = true;
      const targetStat = await lstat(companion, { bigint: true });
      if (!targetStat.isFile() || sourceStat.dev !== targetStat.dev || sourceStat.ino !== targetStat.ino) return false;
      const postLinkProofHolds =
        proofHolds &&
        targetStat.nlink === 2n &&
        targetStat.size === proof!.size &&
        targetStat.mtimeNs === proof!.mtimeNs &&
        targetStat.birthtimeNs === proof!.birthtimeNs &&
        targetStat.mode === proof!.mode;
      if (postLinkProofHolds) {
        this.checkpointProofReuseCount += 1;
        this.verifiedCheckpoints.set(companionKey, {
          sha256: expectedDigest,
          dev: targetStat.dev,
          ino: targetStat.ino,
          size: targetStat.size,
          mtimeNs: targetStat.mtimeNs,
          ctimeNs: targetStat.ctimeNs,
          birthtimeNs: targetStat.birthtimeNs,
          mode: targetStat.mode,
        });
      } else {
        this.verifiedCheckpoints.delete(sourceKey);
        const checkpoint = await this.openRegularCheckpoint(companion);
        try {
          // Verify the exact retained input, not just its pathname/timestamp,
          // while keeping the writer's buffer independently bounded.
          const digest = createHash('sha256');
          let bytesHashed = 0;
          for await (const chunk of checkpoint.createReadStream({ autoClose: false })) {
            const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
            bytesHashed += buf.byteLength;
            digest.update(buf);
          }
          this.checkpointHashCount += 1;
          this.checkpointHashedBytes += bytesHashed;
          if (digest.digest('hex') !== expectedDigest) return false;
          // Record a proof only when no external writable hard-link alias exists.
          if (sourceStat.nlink === 1n && targetStat.ino !== 0n && targetStat.nlink === 2n) {
            const verifiedStat = await checkpoint.stat({ bigint: true });
            if (
              verifiedStat.isFile() &&
              verifiedStat.dev === targetStat.dev &&
              verifiedStat.ino === targetStat.ino &&
              verifiedStat.nlink === 2n &&
              verifiedStat.size === targetStat.size &&
              verifiedStat.mtimeNs === targetStat.mtimeNs &&
              verifiedStat.ctimeNs === targetStat.ctimeNs &&
              verifiedStat.birthtimeNs === targetStat.birthtimeNs &&
              verifiedStat.mode === targetStat.mode
            ) {
              this.verifiedCheckpoints.set(companionKey, {
                sha256: expectedDigest,
                dev: verifiedStat.dev,
                ino: verifiedStat.ino,
                size: verifiedStat.size,
                mtimeNs: verifiedStat.mtimeNs,
                ctimeNs: verifiedStat.ctimeNs,
                birthtimeNs: verifiedStat.birthtimeNs,
                mode: verifiedStat.mode,
              });
            }
          }
        } finally {
          await checkpoint.close();
        }
      }
      await this.syncDirectory(path.dirname(companion));
      linked = false; // caller now owns the completed companion
      return true;
    } catch {
      // Missing/changed input, unsupported links and device boundaries keep
      // using the existing full self-contained atomic save.
      return false;
    } finally {
      if (linked) {
        this.verifiedCheckpoints.delete(companionKey);
        await rm(companion, { force: true }).catch(() => undefined);
      }
    }
  }

  /** Unlinking our previous hard-link sibling drops nlink 2->1 and updates ctimeNs.
   * Refresh ctimeNs only when every immutable field still matches and nlink === 1. */
  async refreshCheckpointProofAfterUnlink(companionPath: string, expectedDigest: string): Promise<void> {
    const key = pathKey(companionPath);
    const proof = this.verifiedCheckpoints.get(key);
    if (!proof || proof.sha256 !== expectedDigest) return;
    try {
      const current = await lstat(companionPath, { bigint: true });
      if (
        current.isFile() &&
        current.ino !== 0n &&
        current.nlink === 1n &&
        current.dev === proof.dev &&
        current.ino === proof.ino &&
        current.size === proof.size &&
        current.mtimeNs === proof.mtimeNs &&
        current.birthtimeNs === proof.birthtimeNs &&
        current.mode === proof.mode
      ) {
        this.verifiedCheckpoints.set(key, { ...proof, ctimeNs: current.ctimeNs });
        return;
      }
    } catch {
      // Drop proof on stat error so the next tick falls back to SHA-256.
    }
    this.verifiedCheckpoints.delete(key);
  }

  async readRecoveryCheckpoint(
    projectRoot: string, candidate: string, nonce: string | undefined, expectedDigest: string,
  ): Promise<string> {
    await this.assertUnredirectedRecoveryDirectory(projectRoot);
    const companion = recoveryCheckpointPath(candidate, nonce);
    const checkpoint = await this.openRegularCheckpoint(companion);
    try {
      const bytes = await checkpoint.readFile();
      if (recoveryCheckpointDigest(bytes) !== expectedDigest) throw new Error('Recovery checkpoint identity changed.');
      return bytes.toString('utf8');
    } finally {
      await checkpoint.close();
    }
  }

  private async openRegularCheckpoint(checkpoint: string): Promise<FileHandle> {
    const expected = await lstat(checkpoint);
    if (!expected.isFile()) throw new Error('Recovery checkpoint is not a regular file.');
    const handle = await open(checkpoint, 'r');
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino) {
        throw new Error('Recovery checkpoint changed before it was opened.');
      }
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  private async assertUnredirectedRecoveryDirectory(projectRoot: string): Promise<void> {
    const [root, directory] = await Promise.all([realpath(projectRoot), realpath(this.recoveryDirectory(projectRoot))]);
    const trial = this.trialPath(projectRoot);
    const expected = trial ? path.join(await realpath(this.trialDirectory!), path.basename(trial))
      : path.join(root, RECOVERY_DIRECTORY_NAME);
    const comparable = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
    if (comparable(directory) !== comparable(expected)) throw new Error('Recovery directory is redirected.');
  }

  private async syncDirectory(directory: string): Promise<void> {
    if (process.platform === 'win32') return; // Node cannot fsync a Windows directory handle.
    const handle = await open(directory, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  async writeRecoveryAtomically(
    projectRoot: string,
    fileName: string,
    serializedRecovery: string,
    exclusiveTarget = false,
    proofOptions?: {
      readonly checkpointSha256?: string;
      readonly companionNonce?: string;
    },
  ): Promise<string> {
    const [projectRootStats] = await Promise.all([stat(projectRoot), stat(this.projectFilePath(projectRoot))]);
    if (!projectRootStats.isDirectory()) {
      throw Object.assign(new Error('Project root is not a directory.'), {
        code: 'ENOTDIR',
      });
    }
    const directory = this.recoveryDirectory(projectRoot);
    await mkdir(directory, { recursive: true });
    if (this.trialPath(projectRoot)) await this.assertUnredirectedRecoveryDirectory(projectRoot);
    const targetPath = path.join(directory, fileName);
    const temporaryPath = path.join(
      directory,
      `.${fileName}.${randomUUID()}.tmp`,
    );
    const context = { targetPath, temporaryPath };
    let handle: FileHandle | null = null;
    let temporaryFileExists = false;
    let synced: BigIntStats | undefined;
    let published = false;

    try {
      await this.faults.beforeTemporaryWrite?.(context);
      handle = await open(temporaryPath, 'wx', 0o600);
      temporaryFileExists = true;
      await handle.writeFile(serializedRecovery, 'utf8');
      this.writtenBytes += Buffer.byteLength(serializedRecovery);
      await handle.sync();
      if (proofOptions?.checkpointSha256) {
        // Shift mtime slightly into the past before sealing the proof so even a
        // same-tick in-place overwrite on NTFS/POSIX produces a distinct mtimeNs.
        try {
          const syncedStat = await handle.stat();
          const back = new Date(syncedStat.mtimeMs - 2_000);
          await handle.utimes(back, back);
          synced = await handle.stat({ bigint: true });
        } catch {
          synced = undefined;
        }
      }
      if (proofOptions?.companionNonce) synced = await handle.stat({ bigint: true });
      await handle.close();
      handle = null;
      await this.faults.afterTemporarySync?.(context);
      await this.faults.beforeAtomicReplace?.(context);
      const matchesSynced = (state: BigIntStats) => synced && state.isFile() && state.dev === synced.dev &&
        state.ino === synced.ino && state.size === synced.size && state.mtimeNs === synced.mtimeNs &&
        state.birthtimeNs === synced.birthtimeNs && state.mode === synced.mode;
      if (synced) {
        const before = await lstat(temporaryPath, { bigint: true });
        if (!matchesSynced(before) || before.nlink !== 1n || before.ctimeNs !== synced.ctimeNs) {
          temporaryFileExists = false; // The path no longer belongs to this transaction.
          throw new Error('Recovery temporary file changed before publication.');
        }
      }
      if (exclusiveTarget) {
        // An incremental receipt must not replace a racing writer's artifact.
        await link(temporaryPath, targetPath);
        // The complete receipt already exists; compaction can clean the
        // temporary hardlink even if the directory sync isn't available.
        await this.syncDirectory(directory).catch(() => undefined);
      } else {
        await rename(temporaryPath, targetPath);
        temporaryFileExists = false;
      }
      published = true;
      if (proofOptions?.checkpointSha256 && synced) {
        try {
          const installed = await lstat(targetPath, { bigint: true });
          if (matchesSynced(installed) && installed.ino !== 0n && installed.nlink === 1n) {
            this.verifiedCheckpoints.set(pathKey(targetPath), {
              sha256: proofOptions.checkpointSha256,
              dev: installed.dev,
              ino: installed.ino,
              size: installed.size,
              mtimeNs: installed.mtimeNs,
              ctimeNs: installed.ctimeNs,
              birthtimeNs: installed.birthtimeNs,
              mode: installed.mode,
            });
          }
        } catch {
          // Missing stat leaves proof unrecorded and safely falls back to SHA-256.
        }
      }
      return targetPath;
    } finally {
      await handle?.close().catch(() => undefined);
      if (temporaryFileExists) {
        await rm(temporaryPath, { force: true }).catch(() => undefined);
      }
      if (published && exclusiveTarget && proofOptions?.companionNonce && synced) {
        try {
          const manifestStat = await lstat(targetPath, { bigint: true });
          if (manifestStat.isFile() && manifestStat.ino !== 0n && manifestStat.dev === synced.dev && manifestStat.ino === synced.ino && manifestStat.size === synced.size && manifestStat.mtimeNs === synced.mtimeNs) {
            this.manifestCompanions.set(pathKey(targetPath), {
              dev: manifestStat.dev,
              ino: manifestStat.ino,
              size: manifestStat.size,
              mtimeNs: manifestStat.mtimeNs,
              ctimeNs: manifestStat.ctimeNs,
              companionPath: recoveryCheckpointPath(targetPath, proofOptions.companionNonce),
            });
          }
        } catch {
          // If manifest wasn't installed or can't be stat'd, fall back to normal inspection.
        }
      }
    }
  }
}
