/**
 * Narrow C02 bridge from Panda-owned inspection PNG payloads to the snapshot
 * compositor. It intentionally returns only image identity, dimensions, and
 * encoded bytes; parser/runtime objects and filesystem capabilities stay out.
 */

import type { FlaBitmapMedia as DecodedFlaBitmapMedia, FlaInspectionIR } from '../../shared/fla-import-api';
import { FlaParserOperationError } from './fla-parser-operation-error';
import { finishFlaProfile, startFlaProfile } from '../../shared/fla-performance-profile';
import type {
  FlaStaticSnapshotBitmapMedia,
  FlaStaticSnapshotBitmapMediaLookup,
  FlaStaticSnapshotBitmapMediaLookupResult,
} from './fla-static-snapshot-svg-builder';

type FlaBitmapMedia = FlaInspectionIR['media'][number];

type IndexedBitmapMedia = FlaStaticSnapshotBitmapMedia;

function normalizeReference(value: string): string | null {
  const normalized = value.trim().replaceAll('\\', '/').normalize('NFKC').toLocaleLowerCase('en-US');
  if (!normalized || normalized.includes('\0')) return null;
  return normalized;
}

function referenceBasename(value: string): string {
  return value.slice(value.lastIndexOf('/') + 1);
}

function addCandidate(
  index: Map<string, Map<string, IndexedBitmapMedia>>,
  alias: string,
  media: IndexedBitmapMedia,
): void {
  const key = normalizeReference(alias);
  if (!key) return;
  let candidates = index.get(key);
  if (!candidates) {
    candidates = new Map();
    index.set(key, candidates);
  }
  candidates.set(media.id, media);
}

function resolveCandidates(
  candidates: Map<string, IndexedBitmapMedia> | undefined,
): FlaStaticSnapshotBitmapMediaLookupResult {
  if (!candidates || candidates.size === 0) return { ok: false, reason: 'missing' };
  if (candidates.size !== 1) return { ok: false, reason: 'ambiguous' };
  const media = candidates.values().next().value as IndexedBitmapMedia | undefined;
  if (!media) return { ok: false, reason: 'missing' };
  return {
    ok: true,
    media: {
      id: media.id,
      width: media.width,
      height: media.height,
      pngBytes: media.pngBytes,
    },
  };
}

/**
 * Resolve an XFL library-item reference against the current inspection
 * session's already-decoded Panda-owned PNG media. Exact normalized aliases
 * take priority; basename fallback is accepted only when it is unambiguous.
 */
export function createFlaStaticSnapshotBitmapMediaLookup(
  mediaItems: readonly FlaBitmapMedia[],
): FlaStaticSnapshotBitmapMediaLookup {
  const exact = new Map<string, Map<string, IndexedBitmapMedia>>();
  const byBasename = new Map<string, Map<string, IndexedBitmapMedia>>();

  for (const item of mediaItems) {
    const aliases = [item.name, item.sourceReference, item.bitmapDataReference ?? '']
      .filter((value): value is string => Boolean(value));
    const indexed: IndexedBitmapMedia = {
      id: item.id,
      width: item.width,
      height: item.height,
      ...(item.payload ? { pngBytes: item.payload.bytes } : {}),
    };
    for (const alias of aliases) {
      addCandidate(exact, alias, indexed);
      addCandidate(byBasename, referenceBasename(alias.replaceAll('\\', '/')), indexed);
    }
  }

  return (sourceLibraryItemName) => {
    const key = normalizeReference(sourceLibraryItemName);
    if (!key) return { ok: false, reason: 'missing' };
    const exactCandidates = exact.get(key);
    if (exactCandidates?.size) return resolveCandidates(exactCandidates);
    return resolveCandidates(byBasename.get(referenceBasename(key)));
  };
}

/**
 * A selected-frame loader uses the complete inspection metadata to resolve
 * aliases before asking the existing session owner to hydrate those exact IDs.
 * The owner retains the bounded per-session bytes; this adapter keeps only
 * references for the current composition/range. A partially loaded catalog
 * must never accidentally resolve an ambiguous basename.
 */
export function createFlaSelectedBitmapMediaLoader(source: {
  readonly media?: FlaInspectionIR['media'];
  readonly hydrateMedia?: (mediaId: string) => Promise<DecodedFlaBitmapMedia>;
  readonly loadMedia?: () => Promise<FlaInspectionIR['media']>;
}, shouldContinue: () => boolean = () => true) {
  const metadata = createFlaStaticSnapshotBitmapMediaLookup(source.media ?? []);
  const hydrated = new Map<string, IndexedBitmapMedia>();
  const unavailable = new Set<string>();
  let legacyLookup: FlaStaticSnapshotBitmapMediaLookup | undefined;
  const lookup: FlaStaticSnapshotBitmapMediaLookup = reference => {
    if (legacyLookup) return legacyLookup(reference);
    const result = metadata(reference);
    if (!result.ok) return result;
    if (unavailable.has(result.media.id)) return { ok: false, reason: 'missing' };
    return { ok: true, media: hydrated.get(result.media.id) ?? result.media };
  };
  const prepare = async (references: ReadonlySet<string>): Promise<FlaStaticSnapshotBitmapMediaLookup> => {
    if (!source.hydrateMedia && source.loadMedia) {
      legacyLookup ??= createFlaStaticSnapshotBitmapMediaLookup(await source.loadMedia());
      return lookup;
    }
    if (source.hydrateMedia) {
      const startedAt = startFlaProfile();
      let requestedBitmapCount = 0;
      let selectedPayloadByteLength = 0;
      for (const reference of references) {
        if (!shouldContinue()) throw new Error('Selected FLA preview was cancelled.');
        const result = lookup(reference);
        if (!result.ok || result.media.pngBytes) continue;
        let decoded: DecodedFlaBitmapMedia;
        try {
          decoded = await source.hydrateMedia(result.media.id);
        } catch (error) {
          if (!shouldContinue()) throw new Error('Selected FLA preview was cancelled.', { cause: error });
          // Preserve raster-compatibility behavior: only a typed pixel
          // decode failure becomes unavailable to the compositor. It may
          // disclose and skip a missing fill, but a missing bitmap
          // instance still fails. All other parser failures are fatal.
          if (!(error instanceof FlaParserOperationError) || error.code !== 'MEDIA_DECODE_FAILED') throw error;
          unavailable.add(result.media.id);
          continue;
        }
        if (!shouldContinue()) throw new Error('Selected FLA preview was cancelled.');
        if (decoded.id !== result.media.id) throw new Error('FLA selected bitmap identity did not match the inspection');
        hydrated.set(decoded.id, { id: decoded.id, width: decoded.width, height: decoded.height, pngBytes: decoded.payload.bytes });
        requestedBitmapCount++;
        selectedPayloadByteLength += decoded.payload.bytes.byteLength;
      }
      finishFlaProfile('fla.preview.selected-bitmap-media', startedAt, {
        referenceCount: references.size, requestedBitmapCount, selectedPayloadByteLength,
      });
    }
    return lookup;
  };
  return { lookup, prepare };
}
