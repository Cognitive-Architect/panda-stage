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

import path from 'node:path';
import type { ImageAsset, Project } from '../../domain';
import type { AssetImportFileSystemService } from './AssetImportFileSystemService';
import type { HashService } from './HashService';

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
