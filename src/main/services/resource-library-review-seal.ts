import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { Project } from '../../domain/models/project';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { HashService } from './HashService';
import { resolveProjectAssetPath } from './project-asset-path';
import { selectedSourceVersion } from './selected-source-version';

export const reviewedLibraryProjectDigest = (project: Project) =>
  createHash('sha256').update(stableReceiptJson(project)).digest('hex');

const hashes = new HashService();
export async function sealReviewedLibraryMedia(projectRoot: string, project: Project) {
  const failure = () => new Error('待认可角色包的依赖已变化或不可读取。');
  const assets = [];
  for (const asset of project.assets) {
    const file = await resolveProjectAssetPath(projectRoot, asset.relativePath);
    if (!file || file !== path.resolve(projectRoot, asset.relativePath)) throw failure();
    const info = await lstat(file, { bigint: true });
    if (!info.isFile()) throw failure();
    const { hex } = await hashes.hashFile(file, undefined, selectedSourceVersion(info));
    if (asset.sha256 && asset.sha256 !== hex) throw failure();
    assets.push({ ...asset, sha256: hex });
  }
  return { ...project, assets };
}
