import type { FlaRenderableTargetCatalogEntry } from '../../../shared/fla-static-snapshot-api';

export function getCharacterImportEntries(
  entries: readonly FlaRenderableTargetCatalogEntry[],
): FlaRenderableTargetCatalogEntry[] {
  return entries.filter((entry) => entry.target.kind === 'scene' || (
    entry.target.kind === 'graphic-symbol' &&
    entry.catalogRole === 'scene-referenced-graphic' &&
    (entry.target.selectedFrameIndex ?? 0) === 0 &&
    entry.previewSupported && !entry.isBlank
  ));
}

/** Include authored Graphic pose/state entries for multi-pose picking from one FLA. */
export function getMultiPoseImportEntries(
  entries: readonly FlaRenderableTargetCatalogEntry[],
): FlaRenderableTargetCatalogEntry[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = `${entry.target.renderTargetId}:${entry.target.selectedFrameIndex ?? 0}`;
    if (seen.has(key)) return false;
    const eligible = entry.target.kind === 'scene' || (
      entry.target.kind === 'graphic-symbol' &&
      entry.previewSupported &&
      !entry.isBlank
    );
    if (!eligible) return false;
    seen.add(key);
    return true;
  });
}

export function getUniqueCharacterImportCandidate(
  entries: readonly FlaRenderableTargetCatalogEntry[],
): FlaRenderableTargetCatalogEntry | null {
  const candidates = getCharacterImportEntries(entries).filter(
    (entry) => entry.previewSupported && !entry.isBlank,
  );
  return candidates.length === 1 ? candidates[0] ?? null : null;
}

export function getSelectableCharacterImportCandidateCount(
  entries: readonly FlaRenderableTargetCatalogEntry[],
): number {
  return getCharacterImportEntries(entries).filter(
    (entry) => entry.previewSupported && !entry.isBlank,
  ).length;
}
