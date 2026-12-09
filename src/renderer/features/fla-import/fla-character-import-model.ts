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
