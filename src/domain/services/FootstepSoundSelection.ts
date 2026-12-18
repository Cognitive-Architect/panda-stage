import type { AudioAsset, Project } from '../models';

export const footstepSoundDimensions = ['material', 'force', 'distance'] as const;
type Dimension = typeof footstepSoundDimensions[number];
export type FootstepSoundChoice = Partial<Record<Dimension, string>>;
const aliases: Record<Dimension, readonly string[]> = {
  material: ['material', '材质'], force: ['force', '力度'], distance: ['distance', '距离'],
};

/** Use the existing Library keywords and source-range rules; a missing recording is not synthesized. */
export function footstepSoundCatalog(project: Project, sourceThroughMs: number) {
  return project.assets.flatMap(asset => {
    if (asset.kind !== 'audio' || asset.metadata?.status === 'error' ||
      (asset.durationMs ?? 0) < sourceThroughMs || !asset.sha256 ||
      (asset.mimeType !== 'audio/wav' && asset.mimeType !== 'audio/mpeg')) return [];
    const tags = Object.fromEntries(footstepSoundDimensions.map(key => [
      key,
      (asset.keywords ?? []).flatMap(keyword => {
        const divider = keyword.search(/[:：]/u);
        if (divider < 0 || !aliases[key].includes(keyword.slice(0, divider).trim().toLowerCase())) return [];
        const value = keyword.slice(divider + 1).trim();
        return value ? [value] : [];
      }),
    ])) as Record<Dimension, string[]>;
    return [{ asset, tags }];
  });
}

export function findFootstepSounds(catalog: ReturnType<typeof footstepSoundCatalog>, choice: FootstepSoundChoice): AudioAsset[] {
  return catalog.filter(({ tags }) => footstepSoundDimensions.every(key => !choice[key] || tags[key].includes(choice[key]!)))
    .map(({ asset }) => asset);
}
