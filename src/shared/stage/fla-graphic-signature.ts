import type { EvaluatedFlaGraphicVisual } from '../../domain';

const flaGraphicRawSignatureCache = new WeakMap<EvaluatedFlaGraphicVisual, string | null>();

/**
 * Deterministic structural drawing signature for an evaluated FLA Graphic visual.
 * - Includes `hasStructure` (`structureFrame !== null`), `mode`, geometry, instanceColor,
 *   resource digests/IDs, and evaluated layers.
 * - Returns `null` if `visual` is absent.
 * - Returns `undefined` if any numeric value inside `visual` is non-finite (NaN / Infinity),
 *   matching `buildDirectFrameSignature`'s strict numeric finiteness contract.
 * - Memoized by object identity when no external content-digest `images` map is passed.
 */
export function buildFlaGraphicSignature(
  visual: EvaluatedFlaGraphicVisual | undefined,
  images?: Readonly<Record<string, string>>,
): string | null | undefined {
  if (!visual) return null;
  if (!images) {
    const cached = flaGraphicRawSignatureCache.get(visual);
    if (cached !== undefined) return cached === null ? undefined : cached;
  }
  const resourceKeys = images
    ? visual.resourceAssetIds.map((id) => images[id] ?? id)
    : visual.resourceAssetIds;
  const frameKey = images
    ? images[visual.frameAssetId] ?? visual.frameAssetId
    : visual.frameAssetId;
  let finite = true;
  const serialized = JSON.stringify(
    [
      frameKey,
      visual.frameOrdinal,
      visual.structureFrame !== null,
      'mode' in visual ? (visual as { mode?: unknown }).mode ?? null : null,
      visual.canvas,
      visual.anchor,
      visual.frameViewport,
      visual.frameOffset,
      visual.instanceColor ?? null,
      resourceKeys,
      visual.layers ?? null,
    ],
    (_key, value: unknown) => {
      if (typeof value === 'number' && !Number.isFinite(value)) finite = false;
      return value;
    },
  );
  const result = finite ? serialized : undefined;
  if (!images) {
    flaGraphicRawSignatureCache.set(visual, result ?? null);
  }
  return result;
}
