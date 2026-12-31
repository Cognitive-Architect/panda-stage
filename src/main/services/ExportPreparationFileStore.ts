import { mkdir, open, rm, writeFile } from 'node:fs/promises';
import { lstatSync, renameSync, rmSync, unlinkSync, type BigIntStats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  EXPORT_PREPARATION_MAX_SINGLE_ASSET_BYTES,
  EXPORT_WORKBENCH_RESOURCE_BOUNDS,
  type ExportPreparationMediaManifestEntry,
} from '../../shared/export-preparation-types';
import { pinOwnedDirectory } from './owned-directory';
import { canonicalPortableProjectRoot } from './portable-project-seal';
import { resolveProjectAssetPath } from './project-asset-path';
import { selectedSourceVersion } from './selected-source-version';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const EXTENSION_BY_MIME_TYPE: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/svg+xml': '.svg',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
};

function frozenFileLimit(mimeType: string): number {
  return mimeType.startsWith('image/') ? EXPORT_PREPARATION_MAX_SINGLE_ASSET_BYTES
    : EXPORT_WORKBENCH_RESOURCE_BOUNDS.maximumStagedAudioVideoAssetBytes;
}

export interface ExportPreparationFileStore {
  create(snapshotId: string): Promise<void>;
  writeAsset(
    snapshotId: string,
    contentHandleId: string,
    mimeType: string,
    bytes: Uint8Array,
  ): Promise<string>;
  readAsset?(
    snapshotId: string,
    contentHandleId: string,
    mimeType: string,
  ): Promise<Uint8Array<ArrayBuffer>>;
  delete(snapshotId: string): Promise<void>;
  dispose(): Promise<void>;
  getOwnedPath?(snapshotId: string): string | null;
  disposeSync?(): ExportPreparationCleanupFailure[] | void;
}

export interface ExportPreparationCleanupFailure {
  snapshotId: string;
  ownedPath: string;
  error: string;
}

export function frozenAssetPath(directory: string, contentHandleId: string, mimeType: string): string {
  if (!UUID_PATTERN.test(contentHandleId)) throw new Error('Invalid export preparation content handle.');
  const extension = EXTENSION_BY_MIME_TYPE[mimeType];
  if (typeof extension !== 'string') throw new Error('Unsupported export preparation media type.');
  return path.join(directory, 'media', contentHandleId + extension);
}

export async function readFrozenAssetFile(target: string, mimeType: string, expectedSize?: number): Promise<Uint8Array<ArrayBuffer>> {
  const handle = await open(target, 'r');
  try {
    const details = await handle.stat();
    if (!details.isFile() || details.size <= 0 || details.size > frozenFileLimit(mimeType) ||
        (expectedSize !== undefined && details.size !== expectedSize)) {
      throw new Error('Export preparation asset exceeds its file budget.');
    }
    const bytes = new Uint8Array(details.size);
    let read = 0;
    while (read < bytes.length) {
      const next = await handle.read(bytes, read, bytes.length - read, read);
      if (next.bytesRead === 0) throw new Error('Frozen media ended during read.');
      read += next.bytesRead;
    }
    if ((await handle.stat()).size !== bytes.length) throw new Error('Frozen media size changed during read.');
    return bytes;
  } finally {
    await handle.close();
  }
}

/** A fresh copy replaces only the job's damaged leaf. Never write through a link
 * or rebind a deferred audio/video read to the editable project. */
export async function restoreFrozenAssetFile(directory: string, projectRoot: string, entry: ExportPreparationMediaManifestEntry) {
  // TEMP can contain a Windows 8.3 ancestor. Resolve only verified directory
  // aliases, then pin and write through that same canonical path.
  const requested = frozenAssetPath(directory, entry.contentHandleId, entry.mimeType);
  const folder = await canonicalPortableProjectRoot(path.dirname(requested));
  const target = path.join(folder, path.basename(requested));
  const assertCurrent = pinOwnedDirectory(folder);
  const targetVersion = () => {
    const info = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (!info) return;
    if (!info.isFile() || info.nlink !== 1n) throw new Error('FROZEN_MEDIA_UNAVAILABLE');
    return selectedSourceVersion(info);
  };
  const damaged = targetVersion();
  const source = await resolveProjectAssetPath(projectRoot, entry.sourceRelativePath);
  if (!source) return;
  const bytes = await readFrozenAssetFile(source, entry.mimeType, entry.byteLength);
  if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) return;
  assertCurrent();
  const temporary = path.join(folder, randomUUID() + '.tmp');
  const file = await open(temporary, 'wx', 0o600);
  let owned: BigIntStats | undefined;
  const isOurs = () => {
    assertCurrent();
    const now = lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
    return owned?.ino && now?.isFile() && now.nlink === 1n && now.ino === owned.ino &&
      now.dev === owned.dev && now.birthtimeNs === owned.birthtimeNs;
  };
  try {
    try {
      owned = await file.stat({ bigint: true });
      await file.writeFile(bytes);
      await file.sync();
    } finally { await file.close(); }
    if (!isOurs() || damaged !== targetVersion()) return;
    renameSync(temporary, target);
    owned = undefined;
    return bytes;
  } finally {
    if (owned && isOurs()) unlinkSync(temporary);
  }
}

export class NodeExportPreparationFileStore
  implements ExportPreparationFileStore
{
  readonly rootDirectory: string;
  private readonly ownedSnapshotIds = new Set<string>();
  // Only the dedicated short observation store enables this tier. A null
  // value reserves a disk-backed location; disk fallback is not a second copy.
  private readonly residentImages = new Map<string, Map<string, Uint8Array<ArrayBuffer> | null>>();
  private residentBytes = 0;

  constructor(
    rootDirectory = path.join(
      os.tmpdir(),
      'panda-stage',
      'export-preparations',
    ),
    private readonly residentImageBudgetBytes = 0,
  ) {
    this.rootDirectory = path.resolve(rootDirectory);
  }

  async create(snapshotId: string): Promise<void> {
    const directory = this.resolveSnapshotDirectory(snapshotId);
    await mkdir(this.rootDirectory, { recursive: true });
    await mkdir(directory, { recursive: false });
    this.ownedSnapshotIds.add(snapshotId);
  }

  async writeAsset(
    snapshotId: string,
    contentHandleId: string,
    mimeType: string,
    bytes: Uint8Array,
  ): Promise<string> {
    const directory = this.requireOwnedSnapshot(snapshotId);
    if (!UUID_PATTERN.test(contentHandleId)) {
      throw new Error('Invalid export preparation content handle.');
    }
    if (
      bytes.byteLength <= 0 ||
      bytes.byteLength > frozenFileLimit(mimeType)
    ) {
      throw new Error('Export preparation asset exceeds its file budget.');
    }
    const extension = EXTENSION_BY_MIME_TYPE[mimeType];
    if (!extension) throw new Error('Unsupported export preparation media type.');
    const relativePath = path.join('media', contentHandleId + extension);
    const target = path.resolve(directory, relativePath);
    if (!target.startsWith(directory + path.sep)) {
      throw new Error('Export preparation path escapes its owned directory.');
    }
    let resident: Map<string, Uint8Array<ArrayBuffer> | null> | undefined;
    if (mimeType.startsWith('image/') && this.residentImageBudgetBytes > 0) {
      resident = this.residentImages.get(snapshotId);
      if (!resident) {
        resident = new Map();
        this.residentImages.set(snapshotId, resident);
      }
      if (resident.has(target)) throw new Error('Frozen image already exists.');
      if (this.residentBytes + bytes.byteLength <= this.residentImageBudgetBytes) {
        // The store owns its bytes. Each acquisition still receives an
        // independent copy validated against its formal frozen manifest.
        resident.set(target, Uint8Array.from(bytes));
        this.residentBytes += bytes.byteLength;
        return relativePath.replaceAll(path.sep, '/');
      }
      resident.set(target, null);
    }
    try {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, bytes, { flag: 'wx' });
    } catch (error) {
      resident?.delete(target);
      throw error;
    }
    return relativePath.replaceAll(path.sep, '/');
  }

  /** Transfer only a complete, disk-backed selection. No in-memory bytes
   * may be left behind when the short-lived preflight service disposes. */
  detachSnapshot(snapshotId: string): void {
    this.requireOwnedSnapshot(snapshotId);
    if (this.residentImages.has(snapshotId)) throw new Error('Cannot transfer resident media.');
    this.releaseSnapshot(snapshotId);
  }

  async readAsset(
    snapshotId: string,
    contentHandleId: string,
    mimeType: string,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const target = frozenAssetPath(this.requireOwnedSnapshot(snapshotId), contentHandleId, mimeType);
    const resident = this.residentImages.get(snapshotId)?.get(target);
    return resident ? Uint8Array.from(resident) : readFrozenAssetFile(target, mimeType);
  }

  async delete(snapshotId: string): Promise<void> {
    const directory = this.resolveSnapshotDirectory(snapshotId);
    if (!this.ownedSnapshotIds.has(snapshotId)) return;
    try {
      await rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 75,
      });
    } catch (error) {
      throw new Error(
        `Owned export snapshot ${snapshotId} at ${directory} could not be deleted: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    this.releaseSnapshot(snapshotId);
  }

  getOwnedPath(snapshotId: string): string | null {
    return this.ownedSnapshotIds.has(snapshotId)
      ? this.resolveSnapshotDirectory(snapshotId)
      : null;
  }

  async dispose(): Promise<void> {
    const failures: ExportPreparationCleanupFailure[] = [];
    for (const snapshotId of [...this.ownedSnapshotIds]) {
      try {
        await this.delete(snapshotId);
      } catch (error) {
        failures.push({
          snapshotId,
          ownedPath: this.resolveSnapshotDirectory(snapshotId),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map((failure) => new Error(
          `${failure.snapshotId} at ${failure.ownedPath}: ${failure.error}`,
        )),
        `One or more owned export preparation snapshots could not be cleaned: ${failures.map((failure) => `${failure.snapshotId} at ${failure.ownedPath}`).join('; ')}`,
      );
    }
  }

  disposeSync(): ExportPreparationCleanupFailure[] {
    const failures: ExportPreparationCleanupFailure[] = [];
    for (const snapshotId of [...this.ownedSnapshotIds]) {
      const ownedPath = this.resolveSnapshotDirectory(snapshotId);
      try {
        rmSync(ownedPath, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 75,
        });
        this.releaseSnapshot(snapshotId);
      } catch (error) {
        failures.push({
          snapshotId,
          ownedPath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return failures;
  }

  private releaseSnapshot(snapshotId: string): void {
    this.ownedSnapshotIds.delete(snapshotId);
    for (const bytes of this.residentImages.get(snapshotId)?.values() ?? []) {
      this.residentBytes -= bytes?.byteLength ?? 0;
    }
    this.residentImages.delete(snapshotId);
  }

  private requireOwnedSnapshot(snapshotId: string): string {
    if (!this.ownedSnapshotIds.has(snapshotId)) {
      throw new Error('Export preparation snapshot is not owned.');
    }
    return this.resolveSnapshotDirectory(snapshotId);
  }

  private resolveSnapshotDirectory(snapshotId: string): string {
    if (!UUID_PATTERN.test(snapshotId)) {
      throw new Error('Invalid export preparation snapshot ID.');
    }
    const directory = path.resolve(this.rootDirectory, snapshotId);
    if (!directory.startsWith(this.rootDirectory + path.sep)) {
      throw new Error('Export preparation path escapes its root.');
    }
    return directory;
  }
}
