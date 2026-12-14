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

export type MixedAssetAuthorUpdate =
  | {
      readonly targetKind: 'image';
      readonly id: string;
      readonly name?: string;
      readonly usage?: ImageAssetUsage;
      readonly keywords?: readonly string[];
      readonly appendKeywords?: readonly string[];
    }
  | {
      readonly targetKind: 'audio';
      readonly id: string;
      readonly name?: string;
      readonly usage?: AudioAssetUsage;
      readonly keywords?: readonly string[];
      readonly appendKeywords?: readonly string[];
    }
  | {
      readonly targetKind: 'animation';
      readonly id: string;
      readonly name?: string;
      readonly usage?: ImageAssetUsage;
      readonly keywords?: readonly string[];
      readonly appendKeywords?: readonly string[];
    };

export interface MixedAssetBatchMetadataResult {
  readonly project: Project;
  readonly updatedIds: readonly string[];
  readonly skipped: readonly { readonly id: string; readonly reason: string }[];
}

/**
 * Q21/U03: Updates author metadata across mixed image, audio, and animation
 * definition selections in ONE validated Project commit, deduplicating asset IDs
 * while enforcing type-specific usage validation.
 */
export function updateMixedAssetsAuthorMetadata(
  rawProject: Project,
  updates: readonly MixedAssetAuthorUpdate[],
  now: () => Date = () => new Date(),
): MixedAssetBatchMetadataResult {
  if (updates.length === 0) {
    return { project: rawProject, updatedIds: [], skipped: [] };
  }
  const project = ProjectSchema.parse(rawProject);
  const assetsById = new Map(project.assets.map((asset) => [asset.id, asset]));
  const animsById = new Map(project.animations.map((anim) => [anim.id, anim]));

  // Deduplicate by targetKind + real asset/definition identity (last update wins if duplicated)
  const deduped = new Map<string, MixedAssetAuthorUpdate>();
  for (const entry of updates) {
    deduped.set(`${entry.targetKind}:${entry.id}`, entry);
  }

  const nextAssetMap = new Map<string, Project['assets'][number]>();
  const nextAnimMap = new Map<string, Project['animations'][number]>();
  const updatedIds: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];

  for (const entry of deduped.values()) {
    if (entry.targetKind === 'image') {
      const existing = assetsById.get(entry.id);
      if (!existing || existing.kind !== 'image') {
        skipped.push({ id: entry.id, reason: '未找到对应的图片素材。' });
        continue;
      }
      const nextKeywords = normalizeKeywords(
        entry.keywords ?? [...existing.keywords, ...(entry.appendKeywords ?? [])],
      );
      const parsed = ImageAssetAuthorMetadataSchema.parse({
        name: entry.name ?? existing.name,
        usage: entry.usage ?? existing.usage,
        keywords: nextKeywords,
      });
      if (
        existing.name === parsed.name &&
        existing.usage === parsed.usage &&
        sameKeywords(existing.keywords, parsed.keywords)
      ) {
        continue;
      }
      nextAssetMap.set(entry.id, ImageAssetSchema.parse({ ...existing, ...parsed }));
      updatedIds.push(entry.id);
    } else if (entry.targetKind === 'audio') {
      const existing = assetsById.get(entry.id);
      if (!existing || existing.kind !== 'audio') {
        skipped.push({ id: entry.id, reason: '未找到对应的音频素材。' });
        continue;
      }
      const existingKeywords = existing.keywords ?? [];
      const existingUsage = existing.usage ?? 'uncategorized';
      const nextKeywords = normalizeKeywords(
        entry.keywords ?? [...existingKeywords, ...(entry.appendKeywords ?? [])],
      );
      const parsed = AudioAssetAuthorMetadataSchema.parse({
        name: entry.name ?? existing.name,
        usage: entry.usage ?? existingUsage,
        keywords: nextKeywords,
      });
      if (
        existing.name === parsed.name &&
        existingUsage === parsed.usage &&
        sameKeywords(existingKeywords, parsed.keywords)
      ) {
        continue;
      }
      nextAssetMap.set(entry.id, AudioAssetSchema.parse({ ...existing, ...parsed }));
      updatedIds.push(entry.id);
    } else if (entry.targetKind === 'animation') {
      const existing = animsById.get(entry.id);
      if (!existing) {
        skipped.push({ id: entry.id, reason: '未找到对应的动画定义。' });
        continue;
      }
      const existingKeywords = existing.keywords ?? [];
      const existingUsage = existing.usage ?? 'uncategorized';
      const nextKeywords = normalizeKeywords(
        entry.keywords ?? [...existingKeywords, ...(entry.appendKeywords ?? [])],
      );
      const parsed = AnimationDefinitionAuthorMetadataSchema.parse({
        name: entry.name ?? existing.name,
        usage: entry.usage ?? existingUsage,
        keywords: nextKeywords,
      });
      if (
        existing.name === parsed.name &&
        existingUsage === parsed.usage &&
        sameKeywords(existingKeywords, parsed.keywords)
      ) {
        continue;
      }
      nextAnimMap.set(entry.id, ProjectAnimationDefinitionSchema.parse({ ...existing, ...parsed }));
      updatedIds.push(entry.id);
    }
  }

  if (updatedIds.length === 0) {
    return { project: rawProject, updatedIds: [], skipped };
  }

  return {
    project: ProjectSchema.parse({
      ...project,
      assets: project.assets.map((asset) => nextAssetMap.get(asset.id) ?? asset),
      animations: project.animations.map((anim) => nextAnimMap.get(anim.id) ?? anim),
      updatedAt: now().toISOString(),
    }),
    updatedIds,
    skipped,
  };
}
