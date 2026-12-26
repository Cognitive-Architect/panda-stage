import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { filesystemPermissionErrorCode } from './filesystem-permission-error';

export interface ResolveProjectAssetPathOptions {
  preservePermissionErrors?: boolean;
  preserveMissingErrors?: boolean;
}

export async function resolveProjectAssetPath(
  projectRoot: string,
  relativePath: string,
  options: ResolveProjectAssetPathOptions = {},
): Promise<string | null> {
  const assetsRoot = path.resolve(projectRoot, 'assets');
  const assetPath = path.resolve(projectRoot, relativePath);
  if (!isInsideDirectory(assetsRoot, assetPath)) return null;

  try {
    const [realAssetsRoot, realAssetPath] = await Promise.all([
      realpath(assetsRoot),
      realpath(assetPath),
    ]);
    return isInsideDirectory(realAssetsRoot, realAssetPath)
      ? realAssetPath
      : null;
  } catch (error) {
    if (options.preserveMissingErrors && error instanceof Error && 'code' in error &&
        (error.code === 'ENOENT' || error.code === 'ENOTDIR')) throw error;
    if (
      options.preservePermissionErrors &&
      filesystemPermissionErrorCode(error)
    ) {
      throw error;
    }
    return null;
  }
}

/**
 * Resolve only the directory for observing a missing project's asset. The
 * resulting leaf is a watch name, never permission to read its contents.
 */
export async function resolveMissingProjectAssetWatchPath(
  projectRoot: string,
  relativePath: string,
): Promise<string | null> {
  const assetsRoot = path.resolve(projectRoot, 'assets');
  const assetPath = path.resolve(projectRoot, relativePath);
  if (!isInsideDirectory(assetsRoot, assetPath)) return null;
  try {
    const [realAssetsRoot, realParent] = await Promise.all([
      realpath(assetsRoot),
      realpath(path.dirname(assetPath)),
    ]);
    const realWatchPath = path.join(realParent, path.basename(assetPath));
    return isInsideDirectory(realAssetsRoot, realWatchPath) ? realWatchPath : null;
  } catch {
    // No existing contained parent to observe. Normal reads are unaffected.
    return null;
  }
}

export function isInsideDirectory(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return (
    relative.length > 0 &&
    relative !== '..' &&
    !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative)
  );
}
