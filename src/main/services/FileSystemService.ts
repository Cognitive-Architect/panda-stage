import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  access,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  EXPORT_PREPARATION_WINDOWS_FORMAL_OUTPUT_MAX_PATH_CHARACTERS,
  type ExportOutputTargetIdentity,
} from '../../shared/export-preparation-types';
import { formatFrameFileName } from '../../shared/export-types';

const FRAME_NAME_PATTERN = /^frame_(\d{6,})\.png$/u;
const execFileAsync = promisify(execFile);
const FORMAL_OUTPUT_STAGING_STEM =
  `.panda-stage-export-${'0'.repeat(36)}-${'0'.repeat(36)}`;
// Query the resolved folder every time, including just before publication.
// GetVolumePathName finds nested volume mounts. DRIVE_FIXED is 3. Keep the
// Storage cmdlet for hosts where Add-Type or native inspection is unavailable.
const WINDOWS_VOLUME_INFO_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$folder = $env:PANDA_STAGE_EXPORT_VOLUME_PATH
try {
  Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class PandaVolume {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  public static extern bool GetVolumePathName(string folder, StringBuilder root, uint size);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  public static extern uint GetDriveType(string root);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  public static extern bool GetVolumeInformation(string root, IntPtr name, uint length,
    IntPtr serial, IntPtr component, IntPtr flags, StringBuilder fs, uint size);
}
'@
  $root = [Text.StringBuilder]::new(32768)
  if (![PandaVolume]::GetVolumePathName($folder, $root, $root.Capacity)) { throw 'Missing volume' }
  $mount = $root.ToString()
  $type = [PandaVolume]::GetDriveType($mount)
  if ($type -le 1) { throw 'Unknown drive' }
  if ($type -ne 3) { [Console]::Out.Write('Other|Unknown'); exit 0 }
  $fs = [Text.StringBuilder]::new(256)
  $nullPtr = [IntPtr]::Zero
  if (![PandaVolume]::GetVolumeInformation($mount, $nullPtr, 0, $nullPtr, $nullPtr, $nullPtr, $fs, $fs.Capacity)) {
    throw 'Missing volume information'
  }
  if (!$fs.Length) { throw 'Unknown file system' }
  [Console]::Out.Write('Fixed|' + $fs.ToString())
} catch {
  $volumes = @(Get-Volume -FilePath $folder -ErrorAction Stop)
  if ($volumes.Count -ne 1) { exit 21 }
  [Console]::Out.Write($volumes[0].DriveType.ToString() + '|' + $volumes[0].FileSystem)
}
`;

export interface FileSystemServiceOptions {
  inspectWindowsVolume?: (directoryPath: string) => Promise<{
    driveType: string;
    fileSystem: string;
  }>;
}

export interface FormalOutputPathSuggestion {
  path: string;
  ordinal: number;
}

export const CLEANUP_MAX_RETRIES = 3 as const;
export const CLEANUP_RETRY_DELAY_MS = 75 as const;

/** The prior output is still available, but its original path could not be restored. */
export class ExportReplacementRecoveryError extends AggregateError {
  constructor(readonly recoveryPath: string, error: unknown, restoreError: unknown) {
    super([error, restoreError], '输出位置已变化，旧文件已保留，未覆盖新出现的目标。', { cause: restoreError });
    this.name = 'ExportReplacementRecoveryError';
  }
}

export class FormalOutputPathTooLongError extends Error {
  readonly code = 'FORMAL_OUTPUT_PATH_TOO_LONG';

  constructor() {
    super(
      'The formal output or same-directory staging path exceeds the Windows ' +
        EXPORT_PREPARATION_WINDOWS_FORMAL_OUTPUT_MAX_PATH_CHARACTERS +
        '-character limit.',
    );
    this.name = 'FormalOutputPathTooLongError';
  }
}

export function isWithinWindowsFormalExportPathLimit(
  outputPath: string,
): boolean {
  const resolvedOutputPath = path.win32.resolve(outputPath);
  const outputDirectory = path.win32.dirname(resolvedOutputPath);
  const longestStagingPath = path.win32.join(
    outputDirectory,
    `${FORMAL_OUTPUT_STAGING_STEM}${path.win32.extname(resolvedOutputPath)}`,
  );
  return (
    resolvedOutputPath.length <=
      EXPORT_PREPARATION_WINDOWS_FORMAL_OUTPUT_MAX_PATH_CHARACTERS &&
    longestStagingPath.length <=
      EXPORT_PREPARATION_WINDOWS_FORMAL_OUTPUT_MAX_PATH_CHARACTERS
  );
}

export function isWithinWindowsFormalSequencePathLimit(
  outputPath: string, spriteSheet: boolean, filePrefix = 'frame',
): boolean {
  const target = path.win32.resolve(outputPath);
  const staging = path.win32.join(path.win32.dirname(target), spriteSheet ? '.panda-atlas-000000' : '.panda-png-000000');
  const artifact = spriteSheet ? 'sprite-sheet-1999999.json' : `${filePrefix}_1999999.png`;
  return [target, staging].every(directory =>
    path.win32.join(directory, artifact).length <= EXPORT_PREPARATION_WINDOWS_FORMAL_OUTPUT_MAX_PATH_CHARACTERS);
}

export interface FrameFileSystem {
  createJobDirectory(jobId: string): Promise<string>;
  writeFrame(
    jobDirectory: string,
    fileName: string,
    pngBytes: Uint8Array,
  ): Promise<void>;
  writeFrozenAudio(
    jobDirectory: string,
    fileName: string,
    bytes: Uint8Array,
  ): Promise<string>;
  listFrameFiles(jobDirectory: string): Promise<string[]>;
  cleanupJobDirectory(jobDirectory: string): Promise<void>;
  assertReadableProjectDirectory(projectDirectory: string): Promise<string>;
  prepareFinalOutput(outputPath: string, overwrite: boolean): Promise<string>;
  prepareFormalOutput(outputPath: string, allowExisting?: boolean): Promise<string>;
  commitFormalOutputReplacement?(stagingPath: string, outputPath: string, expected: ExportOutputTargetIdentity): Promise<string | undefined>;
  createFinalOutputStagingPath(jobId: string, outputPath: string): string;
  commitFinalOutput(
    stagingPath: string,
    outputPath: string,
    overwrite: boolean,
  ): Promise<void>;
  commitFormalOutputNoReplace(
    stagingPath: string,
    outputPath: string,
  ): Promise<void>;
  assertFormalOutputLocation(outputPath: string): Promise<void>;
  cleanupFinalOutputStaging(stagingPath: string): Promise<void>;
}

export class FileSystemService implements FrameFileSystem {
  readonly rootDirectory: string;

  constructor(
    rootDirectory = path.join(
      os.tmpdir(),
      'panda-stage',
      'frame-jobs',
    ),
    private readonly options: FileSystemServiceOptions = {},
  ) {
    this.rootDirectory = path.resolve(rootDirectory);
  }

  async suggestFormalOutputPath(defaultPath: string): Promise<string> {
    const suggestion = await this.suggestFormalOutputPathWithOrdinal(defaultPath);
    return suggestion.path;
  }

  async suggestFormalOutputPathWithOrdinal(
    defaultPath: string,
    firstOrdinal = 1,
  ): Promise<FormalOutputPathSuggestion> {
    const resolvedPath = path.resolve(defaultPath);
    if (!['.mp4', '.webm', '.gif'].includes(path.extname(resolvedPath).toLocaleLowerCase())) {
      return { path: resolvedPath, ordinal: 1 };
    }
    const { dir, name, ext } = path.parse(resolvedPath);
    const startOrdinal = Math.max(1, Math.floor(firstOrdinal));
    for (let index = startOrdinal; index <= 999; index += 1) {
      const candidate =
        index === 1
          ? resolvedPath
          : path.join(dir, `${name} (${index})${ext}`);
      if (
        process.platform === 'win32' &&
        !isWithinWindowsFormalExportPathLimit(candidate)
      ) {
        return { path: resolvedPath, ordinal: 1 };
      }
      if (!(await pathExists(candidate))) {
        return { path: candidate, ordinal: index };
      }
    }
    return { path: resolvedPath, ordinal: 1 };
  }

  async createJobDirectory(jobId: string): Promise<string> {
    const jobDirectory = this.resolveJobDirectory(jobId);
    await mkdir(this.rootDirectory, { recursive: true });
    await mkdir(jobDirectory, { recursive: false });
    return jobDirectory;
  }

  async writeFrame(
    jobDirectory: string,
    fileName: string,
    pngBytes: Uint8Array,
  ): Promise<void> {
    const safeDirectory = this.assertWithinRoot(jobDirectory);
    if (frameIndexFromFileName(fileName) === null) {
      throw new Error(`Invalid frame file name: ${fileName}`);
    }
    const framePath = this.assertWithinRoot(path.join(safeDirectory, fileName));
    await writeFile(framePath, pngBytes, { flag: 'wx' });
  }

  async writeFrozenAudio(
    jobDirectory: string,
    fileName: string,
    bytes: Uint8Array,
  ): Promise<string> {
    const safeDirectory = this.assertWithinRoot(jobDirectory);
    if (!/^audio-[0-9a-f-]{36}\.(?:mp3|wav)$/iu.test(fileName)) {
      throw new Error('Invalid frozen audio file name.');
    }
    const audioPath = this.assertWithinRoot(path.join(safeDirectory, fileName));
    await writeFile(audioPath, bytes, { flag: 'wx' });
    return audioPath;
  }

  async listFrameFiles(jobDirectory: string): Promise<string[]> {
    const safeDirectory = this.assertWithinRoot(jobDirectory);
    const entries = await readdir(safeDirectory, { withFileTypes: true });
    return entries
      .flatMap((entry) => {
        if (!entry.isFile()) return [];
        const frameIndex = frameIndexFromFileName(entry.name);
        return frameIndex === null
          ? []
          : [{ fileName: entry.name, frameIndex }];
      })
      .sort((left, right) => left.frameIndex - right.frameIndex)
      .map(({ fileName }) => fileName);
  }

  async cleanupJobDirectory(jobDirectory: string): Promise<void> {
    const safeDirectory = this.assertWithinRoot(jobDirectory);
    if (safeDirectory === this.rootDirectory) {
      throw new Error('Refusing to remove the frame-job root directory.');
    }
    try {
      await rm(safeDirectory, {
        recursive: true,
        force: true,
        maxRetries: CLEANUP_MAX_RETRIES,
        retryDelay: CLEANUP_RETRY_DELAY_MS,
      });
    } catch (error) {
      throw new Error(
        `无法清理导出临时目录 ${safeDirectory}；已重试 ${CLEANUP_MAX_RETRIES} 次，请关闭占用该目录的程序后重试。`,
        { cause: error },
      );
    }
  }

  async assertReadableProjectDirectory(
    projectDirectory: string,
  ): Promise<string> {
    const resolvedDirectory = path.resolve(projectDirectory);
    try {
      const projectStats = await stat(resolvedDirectory);
      if (!projectStats.isDirectory()) {
        throw new Error('not a directory');
      }
      await access(resolvedDirectory, constants.R_OK);
      return resolvedDirectory;
    } catch (error) {
      throw new Error(`项目目录不存在或无法读取：${resolvedDirectory}。`, {
        cause: error,
      });
    }
  }

  async prepareFinalOutput(
    outputPath: string,
    overwrite: boolean,
  ): Promise<string> {
    const resolvedOutputPath = path.resolve(outputPath);
    const outputDirectory = path.dirname(resolvedOutputPath);
    try {
      const directoryStats = await stat(outputDirectory);
      if (!directoryStats.isDirectory()) throw new Error('not a directory');
      await access(outputDirectory, constants.W_OK);
      const outputStats = await stat(resolvedOutputPath).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        },
      );
      if (outputStats && !outputStats.isFile()) {
        throw new Error('output target is not a file');
      }
      if (outputStats && !overwrite) {
        throw new Error('output target already exists');
      }
      return resolvedOutputPath;
    } catch (error) {
      const reason =
        error instanceof Error && error.message === 'output target already exists'
          ? '正式输出已存在且未允许覆盖'
          : '正式输出目录不存在、不可写或目标不是文件';
      throw new Error(`${reason}：${resolvedOutputPath}。`, { cause: error });
    }
  }

  async prepareFormalOutput(outputPath: string, allowExisting = false): Promise<string> {
    const resolvedOutputPath = await this.prepareFinalOutput(outputPath, allowExisting);
    await this.assertFormalOutputLocation(resolvedOutputPath);
    return resolvedOutputPath;
  }

  async assertFormalOutputLocation(outputPath: string): Promise<void> {
    const resolvedOutputPath = path.resolve(outputPath);
    if (
      process.platform === 'win32' &&
      !isWithinWindowsFormalExportPathLimit(resolvedOutputPath)
    ) {
      throw new FormalOutputPathTooLongError();
    }
    const outputDirectory = await realpath(path.dirname(resolvedOutputPath));
    if (
      !this.options.inspectWindowsVolume &&
      process.platform !== 'win32'
    ) {
      throw new Error(
        'Formal MP4 export supports only local NTFS folders on Windows.',
      );
    }

    const inspectVolume =
      this.options.inspectWindowsVolume ?? inspectWindowsVolumeWithPowerShell;
    let volume: { driveType: string; fileSystem: string };
    try {
      volume = await inspectVolume(outputDirectory);
    } catch (error) {
      throw new Error(
        'The output volume could not be verified as local NTFS.',
        { cause: error },
      );
    }
    if (
      volume.driveType !== 'Fixed' ||
      volume.fileSystem.toLocaleUpperCase('en-US') !== 'NTFS'
    ) {
      throw new Error(
        'Formal MP4 export supports only local NTFS folders on Windows.',
      );
    }
  }

  createFinalOutputStagingPath(jobId: string, outputPath: string): string {
    if (!/^[0-9a-f-]{36}$/iu.test(jobId)) {
      throw new Error(`Invalid export Job ID: ${jobId}`);
    }
    const resolvedOutputPath = path.resolve(outputPath);
    const outputDirectory = path.dirname(resolvedOutputPath);
    const rawExtension = path.extname(resolvedOutputPath).toLowerCase();
    const extension = rawExtension === '.webm' || rawExtension === '.gif' ? rawExtension : '.mp4';
    return path.join(
      outputDirectory,
      `.panda-stage-export-${jobId}-${randomUUID()}${extension}`,
    );
  }

  async commitFinalOutput(
    stagingPath: string,
    outputPath: string,
    overwrite: boolean,
  ): Promise<void> {
    const resolvedStagingPath = path.resolve(stagingPath);
    const resolvedOutputPath = path.resolve(outputPath);
    if (path.dirname(resolvedStagingPath) !== path.dirname(resolvedOutputPath)) {
      throw new Error('最终输出暂存文件必须与正式输出位于同一目录。');
    }
    if (!overwrite) {
      const outputExists = await stat(resolvedOutputPath).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        },
      );
      if (outputExists) {
        throw new Error(`正式输出在提交前已存在：${resolvedOutputPath}。`);
      }
    }
    try {
      await rename(resolvedStagingPath, resolvedOutputPath);
    } catch (error) {
      throw new Error(
        `已通过探测，但无法将本 Job 暂存文件提交为正式输出：${resolvedOutputPath}。`,
        { cause: error },
      );
    }
  }

  async commitFormalOutputNoReplace(
    stagingPath: string,
    outputPath: string,
  ): Promise<void> {
    const resolvedStagingPath = path.resolve(stagingPath);
    const resolvedOutputPath = path.resolve(outputPath);
    if (path.dirname(resolvedStagingPath) !== path.dirname(resolvedOutputPath)) {
      throw new Error(
        'Formal MP4 staging and target must be in the same directory.',
      );
    }
    await this.assertFormalOutputLocation(resolvedOutputPath);
    try {
      await link(resolvedStagingPath, resolvedOutputPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'EPERM' && await pathExists(resolvedOutputPath)) {
        throw new Error(
          `The formal MP4 target was created before commit; choose a new filename: ${resolvedOutputPath}`,
          { cause: error },
        );
      }
      throw new Error(
        `The formal MP4 could not be committed without replacement: ${resolvedOutputPath}`,
        { cause: error },
      );
    }

    try {
      await this.cleanupFinalOutputStaging(resolvedStagingPath);
    } catch (error) {
      throw new Error(
        `The MP4 was committed, but its temporary link could not be removed: ${resolvedStagingPath}`,
        { cause: error },
      );
    }
  }

  /**
   * Preserve the prior file in a private sibling until exclusive publication.
   * A racing arrival is never overwritten; blocked restoration leaves a recovery path.
   */
  async commitFormalOutputReplacement(stagingPath: string, outputPath: string,
    expected: ExportOutputTargetIdentity): Promise<string | undefined> {
    const target = path.resolve(outputPath);
    if (target !== expected.canonicalPath || path.dirname(path.resolve(stagingPath)) !== path.dirname(target)) {
      throw new Error('OUTPUT_TARGET_CHANGED');
    }
    await this.assertFormalOutputLocation(target);
    const recoveryDir = await mkdtemp(path.join(path.dirname(target), '.panda-old-'));
    const backup = path.join(recoveryDir, path.basename(target));
    if (process.platform === 'win32' && backup.length > EXPORT_PREPARATION_WINDOWS_FORMAL_OUTPUT_MAX_PATH_CHARACTERS) {
      await rm(recoveryDir, { recursive: true, force: true });
      throw new FormalOutputPathTooLongError();
    }
    let moved = false;
    const matches = (details: Awaited<ReturnType<typeof readReplacementIdentity>>, checkChangeTime: boolean) =>
      details.isFile() && details.dev.toString(16) === expected.volumeId && details.ino.toString(16) === expected.fileId &&
      details.size.toString() === expected.sizeBytes && details.mtimeNs.toString() === expected.modifiedTimeNs &&
      (!checkChangeTime || details.ctimeNs.toString() === expected.changedTimeNs);
    try {
      if (!matches(await readReplacementIdentity(target), true)) throw new Error('OUTPUT_TARGET_CHANGED');
      await rename(target, backup);
      moved = true;
      // Moving may itself change ctime; still verify inode, size and last write.
      if (!matches(await readReplacementIdentity(backup), false)) throw new Error('OUTPUT_TARGET_CHANGED');
      await link(stagingPath, target);
    } catch (error) {
      if (moved) {
        try { await link(backup, target); }
        catch (restoreError) {
          if ((await lstat(backup).catch(() => null))?.isFile()) {
            throw new ExportReplacementRecoveryError(backup, error, restoreError);
          }
          throw new AggregateError([error, restoreError], '输出位置已变化，无法确认旧文件是否仍可恢复。', { cause: restoreError });
        }
      }
      await rm(recoveryDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    try {
      await this.cleanupFinalOutputStaging(stagingPath);
      await rm(recoveryDir, { recursive: true, force: true });
    } catch {
      return `新作品已交付；旧文件或暂存项仍可在以下位置核对：${recoveryDir}、${stagingPath}`;
    }
    return undefined;
  }

  async cleanupFinalOutputStaging(stagingPath: string): Promise<void> {
    const resolvedStagingPath = path.resolve(stagingPath);
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= CLEANUP_MAX_RETRIES; attempt += 1) {
      try {
        await rm(resolvedStagingPath, { force: true });
        return;
      } catch (error) {
        lastError = error;
        if (attempt < CLEANUP_MAX_RETRIES) {
          await delay(CLEANUP_RETRY_DELAY_MS);
        }
      }
    }
    throw new Error(
      `无法清理最终输出暂存文件 ${resolvedStagingPath}；已重试 ${CLEANUP_MAX_RETRIES} 次。`,
      { cause: lastError },
    );
  }

  private resolveJobDirectory(jobId: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) {
      throw new Error(`Invalid export Job ID: ${jobId}`);
    }
    return this.assertWithinRoot(path.join(this.rootDirectory, jobId));
  }

  private assertWithinRoot(targetPath: string): string {
    const resolvedTarget = path.resolve(targetPath);
    const rootPrefix = `${this.rootDirectory}${path.sep}`;
    if (
      resolvedTarget !== this.rootDirectory &&
      !resolvedTarget.startsWith(rootPrefix)
    ) {
      throw new Error(`Path escapes the frame-job root: ${resolvedTarget}`);
    }
    return resolvedTarget;
  }
}

function frameIndexFromFileName(fileName: string): number | null {
  const match = FRAME_NAME_PATTERN.exec(fileName);
  if (!match || match[0] !== fileName) return null;
  const frameIndex = Number(match[1]);
  if (
    !Number.isSafeInteger(frameIndex) ||
    formatFrameFileName(frameIndex) !== fileName
  ) {
    return null;
  }
  return frameIndex;
}

async function inspectWindowsVolumeWithPowerShell(
  directoryPath: string,
): Promise<{ driveType: string; fileSystem: string }> {
  const { stdout } = await execFileAsync(
    path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      WINDOWS_VOLUME_INFO_SCRIPT,
    ],
    {
      env: {
        ...process.env,
        PANDA_STAGE_EXPORT_VOLUME_PATH: directoryPath,
      },
      windowsHide: true,
      timeout: 5_000,
      maxBuffer: 1_024,
    },
  );
  const [driveType, fileSystem, extra] = stdout.trim().split('|');
  if (!driveType || !fileSystem || extra !== undefined) {
    throw new Error('Windows returned incomplete volume details.');
  }
  return { driveType, fileSystem };
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function readReplacementIdentity(target: string) { return lstat(target, { bigint: true }); }
