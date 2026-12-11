import { stat } from 'node:fs/promises';
import type { Asset } from '../../domain/models/asset';
import { HashService } from './HashService';
import { resolveProjectAssetPath } from './project-asset-path';

export type GenesisAssetHealth = 'ready' | 'missing' | 'damaged' | 'unavailable';

/** Same safe project path and hash rules as the real asset readers; never
 * trust a filename, a cached thumbnail or a filename in the renderer. */
export async function inspectGenesisAsset(root: string, asset: Asset): Promise<GenesisAssetHealth> {
  try {
    const source = await resolveProjectAssetPath(root, asset.relativePath);
    if (!source) return 'missing';
    const details = await stat(source);
    if (!details.isFile() || details.size <= 0) return 'damaged';
    if (asset.sha256 && (await new HashService().hashFile(source)).hex !== asset.sha256) return 'damaged';
    return 'ready';
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return 'missing';
    return 'unavailable';
  }
}
