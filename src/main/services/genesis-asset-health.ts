import { stat } from 'node:fs/promises';
import type { Asset } from '../../domain/models/asset';
import { HashService } from './HashService';
import { resolveProjectAssetPath } from './project-asset-path';
import { selectedSourceVersion } from './selected-source-version';

export type GenesisAssetHealth = 'ready' | 'missing' | 'damaged' | 'unavailable';

/** Same safe project path and hash rules as the real asset readers; never
 * trust a filename, a cached thumbnail or a filename in the renderer. */
export async function inspectGenesisAsset(root: string, asset: Asset): Promise<GenesisAssetHealth> {
  return (await inspectGenesisAssetVersion(root, asset)).health;
}

type GenesisAssetVersion =
  | { health: Exclude<GenesisAssetHealth, 'ready'> }
  | { health: 'ready'; sha256?: string };

/** Continuation callers may pin the present bytes of selected legacy audio
 * without claiming a historically verified catalog version. */
export async function inspectGenesisAssetVersion(root: string, asset: Asset, pinUnregistered = false, signal?: AbortSignal): Promise<GenesisAssetVersion> {
  try {
    const source = await resolveProjectAssetPath(root, asset.relativePath);
    if (!source) return { health: 'missing' };
    const details = await stat(source, { bigint: true });
    if (!details.isFile() || details.size <= 0n) return { health: 'damaged' };
    // Explicit current-byte pins use the same selected-file identity before
    // and after the hash. Ordinary legacy health checks stay existence-only.
    const sha256 = asset.sha256 || pinUnregistered
      ? (await new HashService().hashFile(source, signal, pinUnregistered ? selectedSourceVersion(details) : undefined)).hex : undefined;
    if (asset.sha256 && sha256 !== asset.sha256) return { health: 'damaged' };
    return { health: 'ready', ...(sha256 && { sha256 }) };
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return { health: 'missing' };
    return { health: 'unavailable' };
  }
}
