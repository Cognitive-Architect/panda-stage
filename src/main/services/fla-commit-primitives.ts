/**
 * Shared primitives for the FLA resource commit lifecycle (C01-C, #1622).
 *
 * The snapshot, frame-sequence, raster-asset and Graphic commits each settle
 * PNG files into the Project through the same steps: index the file names that
 * are already taken, reuse an existing image Asset by content hash, and after
 * the Project save re-verify that every referenced file exists and still hashes
 * to the recorded digest. Those steps were copied into every service. They live
 * here now, so a change to dedup preference or post-save verification is made
 * once.
 *
 * What deliberately stays in the services: their request schemas, confirmation
 * credentials, output preparation, transaction granularity, revision receipts,
 * journals and rollback ownership. This module never opens a transaction and
 * never writes a file.
 */

import { link, mkdir, open, readFile, rename, rm, stat, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { linkSync, renameSync } from 'node:fs';
import type { z } from 'zod';
import { ProjectSchema, reconcileFlaGraphicLayerOverrides, reconcileSharedSceneLocalOverrides, type ImageAsset, type Project } from '../../domain';
import { followEffectCues } from '../../domain/services/EffectCueService';
import { preserveShotTakes } from '../../domain/services/ShotTakeService';
import { guardFinalShots } from '../../domain/services/ShotFinalService';
import { FLA_IMPORT_LIMITS } from '../../shared/fla-import-api';
import { validatePngEncodedImage } from './PngThumbnailValidator';
import type { AssetImportFileSystemService } from './AssetImportFileSystemService';
import type { HashService } from './HashService';
import { AtomicWriteCommitRejectedError } from './ProjectFileSystemService';
import { ProjectServiceError } from './ProjectService';
import { isInsideDirectory, resolveProjectAssetPath } from './project-asset-path';
import { matchesSelectedSourceSync, selectedSourceVersion } from './selected-source-version';
import { queryWindowsFileAvailability } from './windows-volume';

/** A destination-bearing native FLA placement owns the same formal
 * relationships as an ordinary editor shot change. The transaction remains
 * in the calling commit service; inactive Takes and shared scene overrides
 * are rebased, and finalized Shots remain protected. */
export function reconcileExplicitFlaShotEdit(previous: Project, next: Project): Project {
  const followed = followEffectCues(previous, next);
  const canonical = { ...followed, shots: followed.shots.map(shot => {
    const prior = previous.shots.find(item => item.id === shot.id);
    return prior && JSON.stringify(prior) === JSON.stringify(shot) ? prior : shot;
  }) };
  const result = preserveShotTakes(previous, reconcileSharedSceneLocalOverrides(
    previous, reconcileFlaGraphicLayerOverrides(previous, canonical)));
  guardFinalShots(previous, result);
  return ProjectSchema.parse(result);
}

/**
 * Lowercased base names of every Asset file already referenced by the Project.
 * `allocateAssetTargetName` consumes this to avoid colliding with an existing
 * file on a case-insensitive filesystem.
 */
export function collectFlaAssetFileNameIndex(project: Project): Set<string> {
  return new Set(project.assets.map((asset) => path.basename(asset.relativePath).toLowerCase()));
}

/**
 * First image Asset in project order whose content hash matches.
 *
 * Snapshot and frame-sequence imports prefer the earliest match. The raster
 * asset commit prefers the latest, which is why it keeps its own backwards
 * index instead of calling this.
 */
export function findFirstFlaImageAssetBySha256(
  project: Project,
  sha256: string,
): ImageAsset | undefined {
  return project.assets.find(
    (asset) => asset.kind === 'image' && asset.sha256 === sha256,
  ) as ImageAsset | undefined;
}

export interface FlaSavedImageAssetExpectation {
  readonly assetId: string;
  readonly sha256: string;
  /**
   * When set, the saved Asset must still point at this relative path. Graphic
   * commits only assert identity and content, so they leave it undefined.
   */
  readonly relativePath?: string;
}

export type FlaSavedImageAssetCheck = 'ok' | 'missing' | 'hash-mismatch';

export interface FlaSavedImageAssetCheckDeps {
  readonly fileSystem: Pick<AssetImportFileSystemService, 'fileExists'>;
  readonly hashService: Pick<HashService, 'hashFile'>;
}

/**
 * Re-verify one committed PNG after the Project save: the saved Project must
 * reference the expected image Asset, the file must exist, and its bytes must
 * still hash to the recorded digest. Returns the failure kind so each caller
 * can keep its own diagnostic wording.
 */
export async function checkSavedFlaImageAsset(
  projectRoot: string,
  savedProject: Project,
  expectation: FlaSavedImageAssetExpectation,
  deps: FlaSavedImageAssetCheckDeps,
): Promise<FlaSavedImageAssetCheck> {
  const savedAsset = savedProject.assets.find((asset) => asset.id === expectation.assetId);
  if (
    !savedAsset ||
    savedAsset.kind !== 'image' ||
    savedAsset.sha256 !== expectation.sha256 ||
    (expectation.relativePath !== undefined && savedAsset.relativePath !== expectation.relativePath)
  ) {
    return 'missing';
  }
  const absolutePath = path.resolve(projectRoot, savedAsset.relativePath);
  if (!(await deps.fileSystem.fileExists(absolutePath))) return 'missing';
  const fileHash = await deps.hashService.hashFile(absolutePath);
  return fileHash.hex === expectation.sha256 ? 'ok' : 'hash-mismatch';
}

/** Evidence for an existing placement, not a new import. Reuse the selected
 * source version contract to bind a single hash to its exact managed file.
 * Final publication rechecks metadata/native parent identity for all pins. */
export interface FlaSavedImagePin {
  readonly requestedPath: string;
  readonly canonicalPath: string;
  readonly version: string;
}

export async function pinSavedFlaImageAsset(
  projectRoot: string, savedProject: Project, expectation: FlaSavedImageAssetExpectation,
  hashes: Pick<HashService, 'hashFile'>,
): Promise<FlaSavedImagePin | null> {
  const asset = savedProject.assets.find(row => row.id === expectation.assetId);
  if (asset?.kind !== 'image' || asset.sha256 !== expectation.sha256 ||
      (expectation.relativePath !== undefined && asset.relativePath !== expectation.relativePath)) return null;
  try {
    const requestedPath = path.resolve(projectRoot, asset.relativePath);
    if (!isInsideDirectory(path.resolve(projectRoot, 'assets'), requestedPath) ||
        await queryWindowsFileAvailability(requestedPath) !== 'local') return null;
    const [canonicalRoot, canonicalPath] = await Promise.all([
      realpath(projectRoot), resolveProjectAssetPath(projectRoot, asset.relativePath),
    ]);
    if (!canonicalPath || !isInsideDirectory(canonicalRoot, canonicalPath)) return null;
    const details = await lstat(requestedPath, { bigint: true });
    if (!details.isFile() || details.isSymbolicLink()) return null;
    const version = selectedSourceVersion(details);
    const pin = { requestedPath, canonicalPath, version };
    if (!matchesSelectedSourceSync(requestedPath, version, canonicalPath) ||
        await queryWindowsFileAvailability(canonicalPath) !== 'local') return null;
    const digest = await hashes.hashFile(canonicalPath, undefined, version);
    return digest.hex === expectation.sha256 ? pin : null;
  } catch {
    return null;
  }
}

/** Probe lexical managed paths without opening media or recalling placeholders.
 * The caller then checks its project/session and all metadata synchronously. */
export async function savedFlaImagePinsAreLocal(pins: readonly FlaSavedImagePin[]): Promise<boolean> {
  try {
    const availability = await Promise.all(pins.map(pin => queryWindowsFileAvailability(pin.requestedPath)));
    return availability.every(value => value === 'local');
  } catch {
    return false;
  }
}

export function savedFlaImagePinsStillCurrent(pins: readonly FlaSavedImagePin[]): boolean {
  return pins.every(({ requestedPath, canonicalPath, version }) =>
    matchesSelectedSourceSync(requestedPath, version, canonicalPath));
}

/** Extract a candidate `projectRoot` string from an unparsed IPC request for error receipts. */
export function extractRequestProjectRoot(
  rawRequest: unknown,
  fallback = 'unknown',
): string {
  if (
    typeof rawRequest === 'object' &&
    rawRequest !== null &&
    'projectRoot' in rawRequest &&
    typeof rawRequest.projectRoot === 'string' &&
    rawRequest.projectRoot.trim().length > 0
  ) {
    return rawRequest.projectRoot.trim().slice(0, 32_767);
  }
  return fallback;
}

/** Whether an error from `ProjectService.transact` / atomic save is a stale-revision conflict. */
export function isStaleProjectRevisionError(error: unknown): boolean {
  const candidate =
    error instanceof AtomicWriteCommitRejectedError ? error.cause : error;
  return (
    candidate instanceof ProjectServiceError &&
    candidate.code === 'PROJECT_SAVE_STALE_REVISION'
  );
}

/** Guard against concurrent commits on the same FLA inspection session. */
export async function runExclusiveFlaSessionCommit<TResult>(
  activeSessions: Set<string>,
  sessionId: string,
  onBusy: () => TResult,
  run: () => Promise<TResult>,
): Promise<TResult> {
  if (activeSessions.has(sessionId)) {
    return onBusy();
  }
  activeSessions.add(sessionId);
  try {
    return await run();
  } finally {
    activeSessions.delete(sessionId);
  }
}

export interface FlaOwnedCommitFile {
  readonly temporaryFileName: string;
  readonly targetFileName: string;
  /** Defaults to `true`; set `false` when the target was not yet finalized. */
  readonly targetCreated?: boolean;
}

/**
 * Clean up only the files owned by a failed/aborted commit (both finalized
 * target and staged temporary names). Returns any relative paths whose removal
 * failed so callers can surface `cleanupResidualPaths`.
 */
export async function cleanupFlaCommitFiles(
  fileSystem: Pick<AssetImportFileSystemService, 'removeFlaCommitFile'>,
  projectRoot: string,
  ownedFiles: readonly FlaOwnedCommitFile[],
): Promise<string[]> {
  const residualPaths: string[] = [];
  for (const file of ownedFiles) {
    const targets: Array<[string, 'target' | 'temporary']> = [
      ...(file.targetCreated === false ? [] : [[file.targetFileName, 'target'] as [string, 'target']]),
      [file.temporaryFileName, 'temporary'],
    ];
    for (const [fileName, kind] of targets) {
      try {
        await fileSystem.removeFlaCommitFile(projectRoot, fileName, kind);
      } catch {
        residualPaths.push(`assets/${fileName}`);
      }
    }
  }
  return residualPaths;
}

/** Strip a trailing `.fla` / `.xfl` extension for human-readable Asset/Animation names. */
export function stripFlaExtension(basename: string, fallback = 'FLA 动画'): string {
  return basename.replace(/\.(?:fla|xfl)$/iu, '').trim() || fallback;
}

// The catalog appends a cover frame to generated scene labels. The saved
// still or interval has its own position, independent of that cover.
export function flaTargetName(target: { kind: string; userLabel: string }): string {
  if (target.kind !== 'scene') return target.userLabel;
  return /^(主场景|第 \d+ 场) · 第 \d+ 帧$/u.exec(target.userLabel)?.[1] ?? target.userLabel;
}

/** Allocate a unique animation definition name within a Project. */
export function allocateUniqueAnimationName(
  project: Project,
  rawBaseName: string,
  options: { fallback?: string; maxLength?: number; baseSliceLength?: number; throwOnExhausted?: boolean } = {},
): string {
  const maxLength = options.maxLength ?? 120;
  const baseSliceLength = options.baseSliceLength ?? maxLength;
  const baseName = rawBaseName.trim().slice(0, baseSliceLength) || (options.fallback ?? 'FLA 动画');
  const existing = new Set(project.animations.map((animation) => animation.name.toLocaleLowerCase()));
  if (!existing.has(baseName.toLocaleLowerCase())) return baseName;
  for (let suffix = 2; suffix <= 10_000; suffix += 1) {
    const tag = ` (${suffix})`;
    const candidate = `${baseName.slice(0, Math.max(1, maxLength - tag.length))}${tag}`;
    if (!existing.has(candidate.toLocaleLowerCase())) return candidate;
  }
  if (options.throwOnExhausted) {
    throw new Error('Unable to allocate a unique FLA Graphic Definition name.');
  }
  return baseName;
}

/** Validate PNG bytes against the shared FLA import dimension/pixel/byte budgets. */
export function validateBoundedFlaPng(bytes: Uint8Array) {
  return validatePngEncodedImage(Buffer.from(bytes), {
    maxWidth: FLA_IMPORT_LIMITS.maxImageWidth,
    maxHeight: FLA_IMPORT_LIMITS.maxImageHeight,
    maxPixels: FLA_IMPORT_LIMITS.maxImagePixels,
    maxEncodedBytes: FLA_IMPORT_LIMITS.maxSingleEntryBytes,
  });
}

export interface DurableJsonWriteOptions<T> {
  readonly targetPath: string;
  readonly temporaryPath: string;
  readonly maxBytes: number;
  readonly label: string;
  readonly flag?: 'w' | 'wx';
  readonly replaceExisting?: boolean;
  readonly beforeWrite?: (value: T) => void | Promise<void>;
  readonly afterSync?: (value: T) => void | Promise<void>;
  /** Last synchronous witness check, immediately before publishing in this turn. */
  readonly beforePublish?: (value: T) => void;
}

/**
 * Atomic, fsynced, size-bounded JSON write shared by FLA recovery journals.
 */
export async function writeDurableJsonFile<T>(
  value: T,
  options: DurableJsonWriteOptions<T>,
): Promise<void> {
  const serialized = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') > options.maxBytes) {
    throw new Error(`${options.label} exceeds its bounded size.`);
  }
  await mkdir(path.dirname(options.targetPath), { recursive: true });
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  let temporaryExists = false;
  try {
    await options.beforeWrite?.(value);
    handle = await open(options.temporaryPath, options.flag ?? 'wx', 0o600);
    temporaryExists = true;
    await handle.writeFile(serialized, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await options.afterSync?.(value);
    if (options.beforePublish) {
      options.beforePublish(value);
      if (options.replaceExisting === false) linkSync(options.temporaryPath, options.targetPath);
      else { renameSync(options.temporaryPath, options.targetPath); temporaryExists = false; }
    } else if (options.replaceExisting === false) {
      // Publish a fully synced file without replacing an independently claimed target.
      await link(options.temporaryPath, options.targetPath);
    } else {
      await rename(options.temporaryPath, options.targetPath);
      temporaryExists = false;
    }
  } finally {
    await handle?.close().catch(() => undefined);
    if (temporaryExists) {
      await rm(options.temporaryPath, { force: true }).catch(() => undefined);
    }
  }
}

/**
 * Size-bounded JSON read with `ENOENT => null` and schema validation, shared
 * by FLA recovery journals.
 */
export async function readBoundedJsonFile<T>(
  filePath: string,
  maxBytes: number,
  schema: z.ZodType<T>,
  label: string,
  readBytes: (filePath: string) => Promise<Buffer> = readFile,
): Promise<T | null> {
  let bytes: Buffer;
  try {
    const fileStats = await stat(filePath);
    if (!fileStats.isFile() || fileStats.size > maxBytes) {
      throw new Error(`${label} is invalid or too large.`);
    }
    bytes = await readBytes(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return schema.parse(JSON.parse(bytes.toString('utf8')));
}
