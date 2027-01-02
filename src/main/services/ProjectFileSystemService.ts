import { localImageJournalVersion } from './windows-volume';
import { constants, lstatSync, mkdirSync, type BigIntStats } from 'node:fs';
import { pinOwnedDirectory, OwnedDirectoryChangedError, type OwnedFileIdentity, type OwnedTreeLedger } from './owned-directory';
import { copyScopedSelectedSource, selectedSourceVersion, verifyScopedSelectedSourceDigest } from './selected-source-version';
import { randomUUID } from 'node:crypto';
import {
  copyFile,
  link,
  lstat,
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

function projectVersion(file: BigIntStats, expectedInode?: bigint): string | undefined {
  if (!file.isFile() || (expectedInode !== undefined && (!file.ino || file.ino !== expectedInode))) return;
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join('/');
}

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
    private readonly privateScope?: { write: () => void; cleanup: () => void; trackFile?: (file: string, identity: OwnedFileIdentity) => void; assertFile?: (file: string) => void;
      finalizeDocument?: (file: string, content: string) => void; forgetFile?: (file: string) => void },
  ) {}

  projectFilePath(projectRoot: string): string {
    return path.join(projectRoot, PROJECT_FILE_NAME);
  }

  async createProjectTree(projectRoot: string, writeGuard?: () => void, onOwned?: (check: () => void) => void, ledger?: OwnedTreeLedger): Promise<void> {
    writeGuard?.();
    try {
      if (writeGuard) mkdirSync(projectRoot, { recursive: false });
      else await mkdir(projectRoot, { recursive: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new ProjectRootAlreadyExistsError(projectRoot, { cause: error });
      }
      throw error;
    }

    let assertOwned: (() => void) | undefined;
    try {
      if (writeGuard) {
        const rootCheck = pinOwnedDirectory(projectRoot);
        ledger?.trackDirectory(projectRoot, rootCheck);
        const childChecks = [rootCheck];
        assertOwned = () => { for (const check of childChecks) check(); };
        onOwned?.(assertOwned);
        for (const directory of PROJECT_DIRECTORIES) {
          assertOwned(); writeGuard();
          const child = path.join(projectRoot, directory);
          mkdirSync(child, { recursive: false });
          const check = pinOwnedDirectory(child);
          ledger?.trackDirectory(child, check);
          childChecks.push(check);
        }
      } else await Promise.all(
        PROJECT_DIRECTORIES.map((directory) =>
          mkdir(path.join(projectRoot, directory), { recursive: false }),
        ),
      );
    } catch (error) {
      if (ledger) {
        if (!await ledger.cleanupWithin(projectRoot)) throw new OwnedDirectoryChangedError('新工程预约目录有未核实内容，保留供核对。');
        throw error;
      }
      if (writeGuard && (error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new OwnedDirectoryChangedError('目标工程预约目录出现未知内容，保留现场供核对。');
      if (writeGuard) {
        if (!assertOwned) throw new OwnedDirectoryChangedError();
        assertOwned(); // Unknown or unverified directory must survive cleanup.
      }
      await rm(projectRoot, { recursive: true, force: true }).catch(() => undefined);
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

  /** Only reuse a cached snapshot for the exact file we installed. */
  async projectFileVersion(projectRoot: string, expectedInode?: bigint): Promise<string | undefined> {
    try {
      return projectVersion(await lstat(this.projectFilePath(projectRoot), { bigint: true }), expectedInode);
    } catch { return undefined; } // Fall through to the normal read and its error handling.
  }

  /** Fixed local NTFS only. Unsupported media and unavailable helpers need byte comparison. */
  projectJournal(projectRoot: string, file = this.projectFilePath(projectRoot)): Promise<string | undefined> {
    return localImageJournalVersion(file).catch(() => undefined);
  }

  /** Synchronous, like the other guards immediately before atomic replacement. */
  matchesProjectVersion(projectRoot: string, version: string): boolean {
    try { return projectVersion(lstatSync(this.projectFilePath(projectRoot), { bigint: true })) === version; }
    catch { return false; }
  }

  async readProjectFile(projectRoot: string): Promise<string> {
    this.privateScope?.write();
    await this.assertProjectRoot(projectRoot);
    try {
      this.privateScope?.write(); this.privateScope?.assertFile?.(this.projectFilePath(projectRoot));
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
    allowMissingAsset?: (relativePath: string) => boolean, writeGuard?: () => void,
    publication?: { beforeAsset?: () => void; ledger: OwnedTreeLedger; sourceLedger?: OwnedTreeLedger; expected: ReadonlyMap<string, string> }): Promise<void> {
    const copied = new Set<string>();
    const ownedDirectories = new Map<string, () => void>();
    if (writeGuard) {
      writeGuard();
      for (const directory of [targetRoot, ...PROJECT_DIRECTORIES.map(child => path.join(targetRoot, child))])
        ownedDirectories.set(directory, pinOwnedDirectory(directory));
    }
    const prepareTargetDirectory = (directory: string) => {
      const relative = path.relative(targetRoot, directory);
      if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))
        throw new OwnedDirectoryChangedError();
      let current = targetRoot;
      for (const child of relative.split(path.sep).filter(Boolean)) {
        current = path.join(current, child);
        const check = ownedDirectories.get(current);
        if (check) { check(); continue; }
        writeGuard?.();
        try { mkdirSync(current, { recursive: false }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new OwnedDirectoryChangedError('目标素材目录出现未知内容，保留现场供核对。'); throw error; }
        const pinned = pinOwnedDirectory(current);
        ownedDirectories.set(current, pinned); publication?.ledger.trackDirectory(current, pinned);
      }
      return () => { for (const [name, guard] of ownedDirectories) if (directory === name || directory.startsWith(name + path.sep)) guard(); };
    };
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
      if (writeGuard) {
        const assertTargetParent = prepareTargetDirectory(path.dirname(target));
        writeGuard(); assertTargetParent();
        publication?.beforeAsset?.();
        try {
          if (publication && !publication.sourceLedger) {
            // Upgrade always copies; a source may still be edited by the original software.
            const version = await copyScopedSelectedSource(source, target, writeGuard,
              () => { writeGuard(); assertTargetParent(); }, {
                expectedSha256: publication.expected.get(relativePath),
                onOwnedFile: (file, identity) => publication.ledger.trackFile(file, identity),
                onUnverifiedFile: file => publication.ledger.forgetFile(file),
              });
            publication.ledger.finalizeFile(target, version);
          } else if (publication?.sourceLedger) {
            const expectedSha256 = publication.expected.get(relativePath);
            if (!expectedSha256) throw new Error('Imported asset has no exact source digest.');
            const assertSource = (file: string) => { writeGuard(); publication.sourceLedger!.assertFile(file); };
            assertSource(source);
            const guard = () => { writeGuard(); assertTargetParent(); };
            const sourceProof = await verifyScopedSelectedSourceDigest(source, assertSource, expectedSha256);
            if (!sourceProof.matches) throw new Error('Episode asset changed before publication.');
            sourceProof.assertCurrentSync();
            if (await publication.sourceLedger.transferFile(source, target, publication.ledger, guard)) {
              // Verify the installed bytes after transfer. Never clean up a changed target.
              try {
                const proof = await verifyScopedSelectedSourceDigest(target, () => { guard(); publication.ledger.assertFile(target); }, expectedSha256);
                if (!proof.matches) throw new Error('Installed episode asset differs from its imported version.');
                proof.assertCurrentSync();
                publication.ledger.finalizeFile(target, selectedSourceVersion(lstatSync(target, { bigint: true })));
              } catch (error) { publication.ledger.forgetFile(target); throw error; }
            } else {
              const version = await copyScopedSelectedSource(source, target, assertSource, guard, {
                expectedSha256, onOwnedFile: (file, identity) => publication.ledger.trackFile(file, identity),
                onUnverifiedFile: file => publication.ledger.forgetFile(file),
              });
              publication.ledger.finalizeFile(target, version);
            }
          } else await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST')
            throw new OwnedDirectoryChangedError('目标素材文件已有未知内容，保留现场供核对。');
          throw error;
        }
        assertTargetParent();
      } else {
        await mkdir(path.dirname(target), { recursive: true });
        // FICLONE (not FORCE) falls back to a normal independent copy on
        // unsupported volumes. Never hard-link editable episodes or packages.
        await copyFile(source, target, constants.COPYFILE_FICLONE);
      }
      copied.add(target);
    }
  }

  async writeProjectFileAtomically(
    projectRoot: string,
    serializedProject: string,
    commitGuard?: (journal?: string) => void,
    onInstalledVersion?: (version: string, journal?: string) => void,
    writeGuard?: () => void,
    cleanupGuard?: () => void,
    ledger?: OwnedTreeLedger,
    useJournal = false,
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
    let identity: OwnedFileIdentity | undefined;
    const trackFile = (file: string) => { if (identity) { ledger?.trackFile(file, identity); this.privateScope?.trackFile?.(file, identity); } };
    const finalizeDocument = (file: string) => { ledger?.finalizeDocument(file, serializedProject); this.privateScope?.finalizeDocument?.(file, serializedProject); };
    const forgetFile = (file: string) => { ledger?.forgetFile(file); this.privateScope?.forgetFile?.(file); };

    try {
      await this.faults.beforeTemporaryWrite?.(context);
      this.privateScope?.write(); writeGuard?.();
      handle = await open(temporaryPath, 'wx', 0o600);
      temporaryFileExists = true;
      if (ledger || this.privateScope?.trackFile) { identity = await handle.stat({ bigint: true }); trackFile(temporaryPath); }
      this.privateScope?.write(); writeGuard?.();
      await handle.writeFile(serializedProject, 'utf8');
      this.privateScope?.write(); writeGuard?.();
      await handle.sync();
      const written = onInstalledVersion ? await handle.stat({ bigint: true }).catch(() => undefined) : undefined;
      await handle.close();
      handle = null;
      finalizeDocument(temporaryPath);
      // Seal the private synced inode before it becomes visible as project.json.
      const writtenJournal = useJournal && written ? await this.projectJournal(projectRoot, temporaryPath) : undefined;
      await this.faults.afterTemporarySync?.(context);
      await this.faults.beforeAtomicReplace?.(context);
      try {
        const journal = useJournal ? await this.projectJournal(projectRoot) : undefined;
        this.privateScope?.write(); commitGuard?.(journal);
      } catch (error) {
        throw new AtomicWriteCommitRejectedError({ cause: error });
      }
      if (writeGuard) {
        // Guarded new projects are reservations, never replacements. Link
        // the fully synced image exclusively; cleanup of its private temp
        // name happens below, even after the final document is installed.
        try {
          ledger?.assertFile(temporaryPath);
          await link(temporaryPath, targetPath);
          trackFile(targetPath);
          finalizeDocument(targetPath);
        }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new OwnedDirectoryChangedError('目标工程文档已有未知内容，保留现场供核对。');
          throw error;
        }
      } else {
        this.privateScope?.assertFile?.(temporaryPath);
        this.privateScope?.assertFile?.(targetPath);
        await rename(temporaryPath, targetPath);
        trackFile(targetPath);
        temporaryFileExists = false;
        forgetFile(temporaryPath);
        finalizeDocument(targetPath);
      }
      if (written && onInstalledVersion) {
        const journal = useJournal ? await this.projectJournal(projectRoot) : undefined;
        const version = await this.projectFileVersion(projectRoot, written.ino);
        if (version) {
          // A writer can win between rename and the first journal query even
          // when it restores timestamps. Only an unchanged journal from our
          // private synced inode can identify the installed bytes. Rename may
          // itself advance USN; then the next save uses its exact byte witness.
          onInstalledVersion(version, journal && journal === writtenJournal ? journal : undefined);
        }
      }
    } finally {
      await handle?.close().catch(() => undefined);
      if (temporaryFileExists) {
        try { this.privateScope?.cleanup(); cleanupGuard?.(); ledger?.assertFile(temporaryPath); this.privateScope?.assertFile?.(temporaryPath); await rm(temporaryPath, { force: true }); forgetFile(temporaryPath); }
        catch { ledger?.markCleanupPending(); /* Preserve unknown replacement. */ }
      }
    }
  }
}
