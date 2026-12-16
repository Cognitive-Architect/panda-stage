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

export const RECOVERY_DIRECTORY_NAME = 'recovery' as const;

export function recoveryCheckpointPath(recoveryFilePath: string): string {
  return path.join(path.dirname(recoveryFilePath), `.${path.basename(recoveryFilePath)}.checkpoint`);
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

export class RecoveryFileSystemService {
  constructor(
    private readonly faults: RecoveryFileSystemFaultInjector = {},
  ) {}

  recoveryDirectory(projectRoot: string): string {
    return path.join(projectRoot, RECOVERY_DIRECTORY_NAME);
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

  async readText(filePath: string): Promise<string> {
    return readFile(filePath, 'utf8');
  }

  async projectModifiedAtMs(projectRoot: string): Promise<number> {
    const fileStats = await stat(this.projectFilePath(projectRoot));
    return Math.trunc(fileStats.mtimeMs);
  }

  async removeFile(filePath: string): Promise<void> {
    await this.faults.beforeRemoveFile?.(filePath);
    await rm(filePath, { force: true });
  }

  async removeRecoveryCandidate(filePath: string): Promise<void> {
    // Never remove the companion while its visible receipt could still be used.
    await this.removeFile(filePath);
    const checkpointPath = recoveryCheckpointPath(filePath);
    try {
      await lstat(checkpointPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    await this.removeFile(checkpointPath);
  }

  /** Keep a filesystem-owned link to the synced checkpoint; never copy its bytes on this path. */
  async linkRecoveryCheckpoint(
    projectRoot: string, source: string, candidate: string, expectedDigest: string,
  ): Promise<boolean> {
    const companion = recoveryCheckpointPath(candidate);
    let linked = false;
    try {
      await this.assertUnredirectedRecoveryDirectory(projectRoot);
      const sourceStat = await lstat(source);
      if (!sourceStat.isFile()) return false;
      await link(source, companion);
      linked = true;
      const targetStat = await lstat(companion);
      if (!targetStat.isFile() || sourceStat.dev !== targetStat.dev || sourceStat.ino !== targetStat.ino) return false;
      const checkpoint = await this.openRegularCheckpoint(companion);
      try {
        // Verify the exact retained input, not just its pathname/timestamp,
        // while keeping the writer's buffer independently bounded.
        const digest = createHash('sha256');
        for await (const chunk of checkpoint.createReadStream({ autoClose: false })) digest.update(chunk);
        if (digest.digest('hex') !== expectedDigest) return false;
      } finally {
        await checkpoint.close();
      }
      await this.syncDirectory(path.dirname(companion));
      linked = false; // caller now owns the completed companion
      return true;
    } catch {
      // Missing/changed input, unsupported links and device boundaries keep
      // using the existing full self-contained atomic save.
      return false;
    } finally {
      if (linked) await rm(companion, { force: true }).catch(() => undefined);
    }
  }

  async readRecoveryCheckpoint(projectRoot: string, candidate: string, expectedDigest: string): Promise<string> {
    await this.assertUnredirectedRecoveryDirectory(projectRoot);
    const companion = recoveryCheckpointPath(candidate);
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
    const root = await realpath(projectRoot);
    const directory = await realpath(this.recoveryDirectory(projectRoot));
    const expected = path.join(root, RECOVERY_DIRECTORY_NAME);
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
  ): Promise<string> {
    const projectRootStats = await stat(projectRoot);
    if (!projectRootStats.isDirectory()) {
      throw Object.assign(new Error('Project root is not a directory.'), {
        code: 'ENOTDIR',
      });
    }
    await stat(this.projectFilePath(projectRoot));
    const directory = this.recoveryDirectory(projectRoot);
    await mkdir(directory, { recursive: true });
    const targetPath = path.join(directory, fileName);
    const temporaryPath = path.join(
      directory,
      `.${fileName}.${randomUUID()}.tmp`,
    );
    const context = { targetPath, temporaryPath };
    let handle: FileHandle | null = null;
    let temporaryFileExists = false;

    try {
      await this.faults.beforeTemporaryWrite?.(context);
      handle = await open(temporaryPath, 'wx', 0o600);
      temporaryFileExists = true;
      await handle.writeFile(serializedRecovery, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await this.faults.afterTemporarySync?.(context);
      await this.faults.beforeAtomicReplace?.(context);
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
      return targetPath;
    } finally {
      await handle?.close().catch(() => undefined);
      if (temporaryFileExists) {
        await rm(temporaryPath, { force: true }).catch(() => undefined);
      }
    }
  }
}
