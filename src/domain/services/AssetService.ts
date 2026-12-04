import { z } from 'zod';
import {
  AssetKeywordsSchema,
  AudioAssetSchema,
  AudioAssetUsageSchema,
  ImageAssetSchema,
  ImageAssetUsageSchema,
  type AudioAssetUsage,
  type ImageAssetUsage,
} from '../models/asset';
import { ProjectAnimationDefinitionSchema } from '../models/animation';
import { NameSchema } from '../models/common';
import { ProjectSchema, type Project } from '../models/project';

const ImageAssetAuthorMetadataSchema = z
  .object({
    name: NameSchema,
    usage: ImageAssetUsageSchema,
    keywords: AssetKeywordsSchema,
  })
  .strict();

const AudioAssetAuthorMetadataSchema = z
  .object({
    name: NameSchema,
    usage: AudioAssetUsageSchema,
    keywords: AssetKeywordsSchema,
  })
  .strict();

const AnimationDefinitionAuthorMetadataSchema = z
  .object({
    name: NameSchema,
    usage: ImageAssetUsageSchema,
    keywords: AssetKeywordsSchema,
  })
  .strict();

export interface ImageAssetAuthorMetadata {
  readonly name: string;
  readonly usage: ImageAssetUsage;
  readonly keywords: readonly string[];
}

export interface AudioAssetAuthorMetadata {
  readonly name: string;
  readonly usage: AudioAssetUsage;
  readonly keywords: readonly string[];
}

export interface AnimationDefinitionAuthorMetadata {
  readonly name: string;
  readonly usage: ImageAssetUsage;
  readonly keywords: readonly string[];
}

function sameKeywords(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((keyword, index) => keyword === right[index])
  );
}

function normalizeKeywords(keywords: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const value of keywords) {
    const keyword = value.trim();
    if (!keyword) continue;
    const key = keyword.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(keyword);
  }
  return normalized;
}

/** Returns one validated project update for an explicitly selected image. */
export function updateImageAssetAuthorMetadata(
  rawProject: Project,
  assetId: string,
  rawMetadata: ImageAssetAuthorMetadata,
  now: () => Date = () => new Date(),
): Project {
  return updateImageAssetsAuthorMetadata(rawProject, new Map([[assetId, rawMetadata]]), now);
}

export function updateImageAssetsAuthorMetadata(
  rawProject: Project,
  updates: ReadonlyMap<string, ImageAssetAuthorMetadata>,
  now: () => Date = () => new Date(),
): Project {
  if (!updates.size) return rawProject;
  const project = ProjectSchema.parse(rawProject);
  const assetsById = new Map(project.assets.map((asset) => [asset.id, asset]));
  const changed = new Map<string, z.output<typeof ImageAssetSchema>>();
  for (const [assetId, input] of updates) {
    const asset = assetsById.get(assetId);
    if (!asset) throw new Error('The selected image is no longer in this project.');
    if (asset.kind !== 'image') throw new Error('Only image assets have an author-defined usage.');
    const metadata = ImageAssetAuthorMetadataSchema.parse({ ...input, keywords: normalizeKeywords(input.keywords) });
    if (asset.name === metadata.name && asset.usage === metadata.usage &&
      asset.keywords.length === metadata.keywords.length &&
      asset.keywords.every((keyword, index) => keyword === metadata.keywords[index])) continue;
    changed.set(assetId, ImageAssetSchema.parse({ ...asset, ...metadata }));
  }
  if (!changed.size) return rawProject;
  return ProjectSchema.parse({
    ...project,
    assets: project.assets.map((asset) => changed.get(asset.id) ?? asset),
    updatedAt: now().toISOString(),
  });
}

/** Returns one validated project update for an explicitly selected audio asset. */
export function updateAudioAssetAuthorMetadata(
  rawProject: Project,
  assetId: string,
  rawMetadata: AudioAssetAuthorMetadata,
  now: () => Date = () => new Date(),
): Project {
  const project = ProjectSchema.parse(rawProject);
  const asset = project.assets.find((candidate) => candidate.id === assetId);
  if (!asset) throw new Error('The selected audio is no longer in this project.');
  if (asset.kind !== 'audio') throw new Error('Only audio assets support audio author usage.');
  const metadata = AudioAssetAuthorMetadataSchema.parse({
    ...rawMetadata,
    keywords: normalizeKeywords(rawMetadata.keywords),
  });
  const currentUsage = asset.usage ?? 'uncategorized';
  const currentKeywords = asset.keywords ?? [];
  if (
    asset.name === metadata.name &&
    currentUsage === metadata.usage &&
    sameKeywords(currentKeywords, metadata.keywords)
  ) {
    return rawProject;
  }
  const updated = AudioAssetSchema.parse({
    ...asset,
    name: metadata.name,
    usage: metadata.usage,
    keywords: metadata.keywords,
  });
  return ProjectSchema.parse({
    ...project,
    assets: project.assets.map((candidate) => (candidate.id === assetId ? updated : candidate)),
    updatedAt: now().toISOString(),
  });
}

/** Returns one validated project update for an explicitly selected animation or Graphic definition. */
export function updateAnimationDefinitionAuthorMetadata(
  rawProject: Project,
  definitionId: string,
  rawMetadata: AnimationDefinitionAuthorMetadata,
  now: () => Date = () => new Date(),
): Project {
  const project = ProjectSchema.parse(rawProject);
  const definition = project.animations.find((candidate) => candidate.id === definitionId);
  if (!definition) throw new Error('The selected animation definition is no longer in this project.');
  const metadata = AnimationDefinitionAuthorMetadataSchema.parse({
    ...rawMetadata,
    keywords: normalizeKeywords(rawMetadata.keywords),
  });
  const currentUsage = definition.usage ?? 'uncategorized';
  const currentKeywords = definition.keywords ?? [];
  if (
    definition.name === metadata.name &&
    currentUsage === metadata.usage &&
    sameKeywords(currentKeywords, metadata.keywords)
  ) {
    return rawProject;
  }
  const updated = ProjectAnimationDefinitionSchema.parse({
    ...definition,
    name: metadata.name,
    usage: metadata.usage,
    keywords: metadata.keywords,
  });
  return ProjectSchema.parse({
    ...project,
    animations: project.animations.map((candidate) =>
      candidate.id === definitionId ? updated : candidate,
    ),
    updatedAt: now().toISOString(),
  });
}
