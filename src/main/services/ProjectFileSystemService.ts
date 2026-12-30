import { randomUUID } from 'node:crypto';
import {
  copyFile,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import path from 'node:path';
import { resolveProjectAssetPath } from './project-asset-path';

export const PROJECT_FILE_NAME = 'project.json' as const;
export const PROJECT_DIRECTORIES = [
  'assets',
  'cache',
  'exports',
  'recovery',
] as const;

export interface AtomicWriteContext {
  targetPath: string;
  temporaryPath: string;
}

export class AtomicWriteCommitRejectedError extends Error {
  constructor(options: ErrorOptions) {
    super('Atomic project replacement was rejected by its commit guard.', options);
    this.name = 'AtomicWriteCommitRejectedError';
  }
}

export interface ProjectFileSystemFaultInjector {
  beforeTemporaryWrite?(context: AtomicWriteContext): void | Promise<void>;
  afterTemporarySync?(context: AtomicWriteContext): void | Promise<void>;
  beforeAtomicReplace?(context: AtomicWriteContext): void | Promise<void>;
}

export class ProjectRootAlreadyExistsError extends Error {
  constructor(readonly projectRoot: string, options?: ErrorOptions) {
    super(`Project directory already exists: ${projectRoot}`, options);
    this.name = 'ProjectRootAlreadyExistsError';
  }
}

export class ProjectFileNotFoundError extends Error {
  constructor(readonly projectRoot: string, options?: ErrorOptions) {
    super(`Project file does not exist: ${path.join(projectRoot, PROJECT_FILE_NAME)}`, options);
    this.name = 'ProjectFileNotFoundError';
  }
}

export class ProjectFileSystemService {
  constructor(
    private readonly faults: ProjectFileSystemFaultInjector = {},
  ) {}

  projectFilePath(projectRoot: string): string {
    return path.join(projectRoot, PROJECT_FILE_NAME);
  }

  async createProjectTree(projectRoot: string, writeGuard?: () => void): Promise<void> {
    writeGuard?.();
    try {
      await mkdir(projectRoot, { recursive: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new ProjectRootAlreadyExistsError(projectRoot, { cause: error });
      }
      throw error;
    }

    try {
      if (writeGuard) {
        for (const directory of PROJECT_DIRECTORIES) {
          writeGuard();
          await mkdir(path.join(projectRoot, directory), { recursive: false });
        }
      } else await Promise.all(
        PROJECT_DIRECTORIES.map((directory) =>
          mkdir(path.join(projectRoot, directory), { recursive: false }),
        ),
      );
    } catch (error) {
      await rm(projectRoot, { recursive: true, force: true }).catch(
        () => undefined,
      );
      throw error;
    }
  }

  async assertProjectRoot(projectRoot: string): Promise<void> {
    const rootStats = await stat(projectRoot);
    if (!rootStats.isDirectory()) {
      throw Object.assign(new Error('Project root is not a directory.'), {
        code: 'ENOTDIR',
      });
    }
  }

  /** Only enable snapshot reuse if this is still the file we atomically installed. */
  async projectFileVersion(projectRoot: string, expectedInode?: bigint): Promise<string | undefined> {
    try {
      const file = await stat(this.projectFilePath(projectRoot), { bigint: true });
      if (!file.isFile() || !file.ino || (expectedInode !== undefined && file.ino !== expectedInode)) return;
      return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join('/');
    } catch { return undefined; } // Fall through to the normal read and its error handling.
  }

  async readProjectFile(projectRoot: string): Promise<string> {
    await this.assertProjectRoot(projectRoot);
    try {
      return await readFile(this.projectFilePath(projectRoot), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new ProjectFileNotFoundError(projectRoot, { cause: error });
      }
      throw error;
    }
  }

  async removeNewProjectRoot(projectRoot: string): Promise<void> {
    await rm(projectRoot, { recursive: true, force: true });
  }

  async copyProjectAssets(sourceRoot: string, targetRoot: string, paths: readonly string[], requireAll = false,
    allowMissingAsset?: (relativePath: string) => boolean, writeGuard?: () => void): Promise<void> {
    const copied = new Set<string>();
    for (const relativePath of paths) {
      writeGuard?.();
      // A persisted reference can be missing or unsafe in a legacy project.
      let source: string | null;
      try {
        source = relativePath.includes(':') ? null : await resolveProjectAssetPath(sourceRoot, relativePath, {
          preservePermissionErrors: true, preserveMissingErrors: Boolean(allowMissingAsset),
        });
      } catch (error) {
        // Only an absent optional catalog entry can be skipped. Do not
        // downgrade permissions, malformed paths or non-files to absence.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !allowMissingAsset) throw error;
        if (allowMissingAsset(relativePath)) continue;
        throw new Error(`Cannot copy required Project asset: ${relativePath}`, { cause: error });
      }
      if (!source || !(await stat(source)).isFile()) {
        if (requireAll) throw new Error(`Cannot copy required Project asset: ${relativePath}`);
        continue;
      }
      const target = path.resolve(targetRoot, relativePath);
      if (copied.has(target)) continue;
      writeGuard?.();
      await mkdir(path.dirname(target), { recursive: true });
      writeGuard?.();
      await copyFile(source, target);
      copied.add(target);
    }
  }

  async writeProjectFileAtomically(
    projectRoot: string,
    serializedProject: string,
    commitGuard?: () => void,
    onInstalledVersion?: (version: string) => void,
    writeGuard?: () => void,
  ): Promise<void> {
    await this.assertProjectRoot(projectRoot);
    const targetPath = this.projectFilePath(projectRoot);
    const temporaryPath = path.join(
      projectRoot,
      `.${PROJECT_FILE_NAME}.${randomUUID()}.tmp`,
    );
    const context = { targetPath, temporaryPath };
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    let temporaryFileExists = false;

    try {
      await this.faults.beforeTemporaryWrite?.(context);
      writeGuard?.();
      handle = await open(temporaryPath, 'wx', 0o600);
      temporaryFileExists = true;
      writeGuard?.();
      await handle.writeFile(serializedProject, 'utf8');
      writeGuard?.();
      await handle.sync();
      const written = onInstalledVersion ? await handle.stat({ bigint: true }).catch(() => undefined) : undefined;
      await handle.close();
      handle = null;
      await this.faults.afterTemporarySync?.(context);
      await this.faults.beforeAtomicReplace?.(context);
      try {
        commitGuard?.();
      } catch (error) {
        throw new AtomicWriteCommitRejectedError({ cause: error });
      }
      await rename(temporaryPath, targetPath);
      temporaryFileExists = false;
      if (written && onInstalledVersion) {
        const version = await this.projectFileVersion(projectRoot, written.ino);
        if (version) onInstalledVersion(version);
      }
    } finally {
      await handle?.close().catch(() => undefined);
      if (temporaryFileExists) {
        await rm(temporaryPath, { force: true }).catch(() => undefined);
      }
    }
  }
}
