import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { Asset } from '../../domain/models/asset';
import type { Project } from '../../domain/models/project';
import { assertLibraryImageTransfer } from '../../domain/services/PartSourceEvidenceService';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { HashService } from './HashService';
import { resolveProjectAssetPath } from './project-asset-path';
import { selectedSourceVersion } from './selected-source-version';

export const reviewedLibraryProjectDigest = (project: Project) =>
  createHash('sha256').update(stableReceiptJson(project)).digest('hex');

const hashes = new HashService();
async function hashPackagedAsset(projectRoot: string, asset: Asset, failure: () => Error) {
  const file = await resolveProjectAssetPath(projectRoot, asset.relativePath);
  if (!file || file !== path.resolve(projectRoot, asset.relativePath)) throw failure();
  const info = await lstat(file, { bigint: true });
  if (!info.isFile()) throw failure();
  return (await hashes.hashFile(file, undefined, selectedSourceVersion(info))).hex;
}

/** A catalog hash is metadata; publication is governed by the version in the package. */
export async function checkPackagedImageTransfer(projectRoot: string, source: Project, packaged: Project, sealed: boolean) {
  const restrictedIds = new Set((source.partSourceEvidence ?? [])
    .filter(note => note.projectId === source.id && note.declaration.use === 'external-distribution' &&
      note.declaration.decision === 'restricted')
    .map(note => note.assetId));
  if (!restrictedIds.size) return;
  const relevant = [];
  for (const asset of packaged.assets) {
    if (asset.kind !== 'image' || !restrictedIds.has(asset.id)) continue;
    const failure = () => new Error(`无法核对包内画稿“${asset.name}”的转交许可；未登记版本。`);
    const sha256 = sealed && asset.sha256 ? asset.sha256 : await hashPackagedAsset(projectRoot, asset, failure);
    relevant.push({ ...asset, sha256 });
  }
  assertLibraryImageTransfer(source, relevant);
}

export async function sealReviewedLibraryMedia(projectRoot: string, project: Project) {
  const failure = () => new Error('待认可角色包的依赖已变化或不可读取。');
  const assets = [];
  for (const asset of project.assets) {
    const hex = await hashPackagedAsset(projectRoot, asset, failure);
    if (asset.sha256 && asset.sha256 !== hex) throw failure();
    assets.push({ ...asset, sha256: hex });
  }
  return { ...project, assets };
}
