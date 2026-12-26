import type { ExportObservationRegion, FocusVisibility } from '../../shared/desktop-frame-observation';
import { decodeRgbaPng } from '../services/sprite-sheet-atlas';
import { frameIndexForTimeMs, frameTimeMs } from '../../domain/timeline/frame-grid';
import type { SilhouetteCaptureGrid } from '../../domain/services/FlatSilhouetteObservation';

function readAlpha(bytes: Uint8Array, width: number, height: number) {
  if (bytes.length < 24) throw new Error('Incomplete silhouette PNG.');
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, 24);
  if (header.toString('ascii', 12, 16) !== 'IHDR' || header.readUInt32BE(16) !== width || header.readUInt32BE(20) !== height) {
    throw new Error('The silhouette PNG does not match the expected composition grid.');
  }
  return decodeRgbaPng(bytes).data;
}

type Bounds = { left: number; top: number; right: number; bottom: number; outsideRows: Uint8Array };

function growBounds(bounds: Bounds, x: number, y: number) {
  if (x < bounds.left) bounds.left = x;
  if (y < bounds.top) bounds.top = y;
  if (x > bounds.right) bounds.right = x;
  if (y > bounds.bottom) bounds.bottom = y;
}

/** Exact squared Euclidean distance on pixel centers. The column sweeps give
 * each position its nearest vertical torso pixel; a lower envelope of
 * parabolas then considers all columns in linear time in the occupied grid.
 * Algorithm reference: https://www.theoryofcomputing.org/articles/v008a019/ */
function farthestOutsidePixel(tip: Uint8Array, torso: Uint8Array, stride: number, bounds: Bounds) {
  const { left, top, right, bottom, outsideRows } = bounds;
  const width = right - left + 1, height = bottom - top + 1;
  const vertical = new Int32Array(width * height);
  const starts = new Float64Array(width);
  const sites = new Int32Array(width);
  const alphaAt = (x: number, y: number) => 4 * ((top + y) * stride + left + x) + 3;
  for (let x = 0; x < width; x++) {
    let nearest = -1;
    for (let y = 0; y < height; y++) {
      if (torso[alphaAt(x, y)]) nearest = y;
      vertical[y * width + x] = nearest < 0 ? -1 : (y - nearest) ** 2;
    }
    nearest = -1;
    for (let y = height - 1; y >= 0; y--) {
      if (torso[alphaAt(x, y)]) nearest = y;
      if (nearest < 0) continue;
      const p = y * width + x, d = (y - nearest) ** 2;
      if (vertical[p]! < 0 || d < vertical[p]!) vertical[p] = d;
    }
  }
  let squared = 0, farthestTipPixel: { x: number; y: number } | null = null;
  for (let y = 0; y < height; y++) {
    if (!outsideRows[top + y]) continue;
    const row = y * width;
    let last = -1;
    for (let x = 0; x < width; x++) {
      const weight = vertical[row + x]!;
      if (weight < 0) continue;
      let start = -Infinity;
      while (last >= 0) {
        const p = sites[last]!;
        start = (weight + x * x - vertical[row + p]! - p * p) / (2 * (x - p));
        if (start > starts[last]!) break;
        last--;
      }
      sites[++last] = x;
      starts[last] = last ? start : -Infinity;
    }
    let owner = 0;
    for (let x = 0; x < width; x++) {
      const offset = alphaAt(x, y);
      if (!tip[offset] || torso[offset]) continue;
      while (owner < last && starts[owner + 1]! < x) owner++;
      const p = sites[owner]!;
      const d = (x - p) ** 2 + vertical[row + p]!;
      if (d > squared) { squared = d; farthestTipPixel = { x: left + x, y: top + y }; }
    }
  }
  return { protrusionPx: Math.sqrt(squared), farthestTipPixel };
}

function contributions(targetAlpha: number, clippedAlpha: number, transmittedAlpha: number): FocusVisibility {
  return {
    targetAlpha,
    maskLossFraction: targetAlpha ? (targetAlpha - clippedAlpha) / targetAlpha : null,
    foregroundLossFraction: targetAlpha ? (255 * clippedAlpha - transmittedAlpha) / (255 * targetAlpha) : null,
    visibleFraction: targetAlpha ? transmittedAlpha / (255 * targetAlpha) : null,
  };
}

type SilhouetteMeasurement = {
  focusVisibility?: FocusVisibility;
  tipPixels: number;
  torsoPixels: number;
  outsideTorsoPixels: number | null;
  visibleAlphaFraction: number | null;
  visibilityBreakdown?: { scope: 'in-stage-alpha-only'; stageClipping: 'unknown'; fullContourVisibleFraction: null;
    maskLossFraction: number | null; foregroundLossFraction: number | null; visibleFraction: number | null } |
    { scope: 'full-contour-alpha'; stageClipping: 'measured'; fullContourVisibleFraction: number | null;
      outOfStageLossFraction: number; selfClipLossFraction: number | null; selfOcclusionLossFraction: number | null;
      maskLossFraction: number | null; foregroundLossFraction: number | null; visibleFraction: number | null;
      fullContourAlpha: number; inStageContourAlpha: number };
  protrusionPx?: number | null;
  farthestTipPixel?: { x: number; y: number } | null;
};

export function measureSilhouetteAlpha(width: number, height: number, tipPng: Uint8Array, torsoPng: Uint8Array | undefined, frontPng: Uint8Array | undefined,
  includeProtrusion = false, clippedTipPng?: Uint8Array,
  complete?: { offset: SilhouetteCaptureGrid; png?: Uint8Array; contributionKnown: boolean; wholeCharacter?: boolean },
  focus?: ExportObservationRegion): SilhouetteMeasurement {
  const tip = readAlpha(tipPng, width, height), torso = torsoPng && readAlpha(torsoPng, width, height);
  const front = frontPng && readAlpha(frontPng, width, height);
  const clippedTip = clippedTipPng && readAlpha(clippedTipPng, width, height);
  const bounds = includeProtrusion ? { left: width, top: height, right: -1, bottom: -1, outsideRows: new Uint8Array(height) } : undefined;
  let tipPixels = 0, torsoPixels = 0, outsideTorsoPixels = 0, tipAlpha = 0, clippedAlpha = 0, transmittedAlpha = 0;
  let focusAlpha = 0, focusClipped = 0, focusTransmitted = 0;
  for (let offset = 3; offset < tip.length; offset += 4) {
    const alpha = tip[offset]!, body = torso?.[offset] ?? 0;
    if (bounds && (body || alpha)) {
      const pixel = (offset - 3) / 4, y = Math.floor(pixel / width);
      growBounds(bounds, pixel % width, y);
      if (alpha && !body) bounds.outsideRows[y] = 1;
    }
    if (body) torsoPixels++;
    if (!alpha) continue;
    tipPixels++;
    if (!body) outsideTorsoPixels++;
    tipAlpha += alpha;
    // Source-over alpha transmittance is independent of the art colors.
    const visibleTipAlpha = clippedTip ? Math.min(alpha, clippedTip[offset]!) : alpha;
    clippedAlpha += visibleTipAlpha;
    const transmitted = visibleTipAlpha * (255 - (front?.[offset] ?? 0));
    transmittedAlpha += transmitted;
    if (focus) {
      const pixel = (offset - 3) / 4, x = pixel % width, y = Math.floor(pixel / width);
      if (x >= focus.x && x < focus.x + focus.width && y >= focus.y && y < focus.y + focus.height) {
        focusAlpha += alpha;
        focusClipped += visibleTipAlpha;
        focusTransmitted += transmitted;
      }
    }
  }
  const protrusion = bounds ? torso && tipPixels && torsoPixels && outsideTorsoPixels
    ? farthestOutsidePixel(tip, torso, width, bounds)
    : { protrusionPx: tipPixels && torsoPixels ? 0 : null, farthestTipPixel: null } : undefined;
  const { maskLossFraction, foregroundLossFraction, visibleFraction } = contributions(tipAlpha, clippedAlpha, transmittedAlpha);
  let breakdown: SilhouetteMeasurement['visibilityBreakdown'] = {
    scope: 'in-stage-alpha-only', stageClipping: 'unknown', fullContourVisibleFraction: null,
    maskLossFraction, foregroundLossFraction, visibleFraction,
  };
  if (complete) {
    try {
      const { x: dx, y: dy, stageSize } = complete.offset;
      const { width: fullWidth, height: fullHeight } = stageSize ?? { width, height };
      const relocated = complete.png ? readAlpha(complete.png, fullWidth, fullHeight) :
        !stageSize && dx === 0 && dy === 0 ? tip : undefined;
      if (!relocated || !Number.isSafeInteger(dx) || !Number.isSafeInteger(dy)) throw Error('No aligned complete contour.');
      let fullAlpha = tipAlpha;
      if (relocated !== tip) {
        fullAlpha = 0;
        for (let i = 3; i < relocated.length; i += 4) fullAlpha += relocated[i]!;
      }
      // Proof is on the actual native pixels at the *same* stage coordinates.
      // A pan may reveal previously clipped pixels, but it must reproduce every
      // original in-stage pixel exactly. No cross-raster alpha multiplication.
      if (relocated !== tip) for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const index = 4 * (y * width + x) + 3;
        const tx = x + dx, ty = y + dy;
        if (tip[index] !== (tx >= 0 && ty >= 0 && tx < fullWidth && ty < fullHeight
          ? relocated[4 * (ty * fullWidth + tx) + 3] : 0)) throw Error('Complete contour grid changed.');
      }
      if (fullAlpha > 0 && fullAlpha >= tipAlpha) {
        const contribution = complete.contributionKnown ? transmittedAlpha / (255 * fullAlpha) : null;
        breakdown = { scope: 'full-contour-alpha', stageClipping: 'measured', fullContourVisibleFraction: contribution,
          fullContourAlpha: fullAlpha, inStageContourAlpha: tipAlpha,
          outOfStageLossFraction: (fullAlpha - tipAlpha) / fullAlpha,
          // Flat PNGs have no internal compositing crop or self-occlusion.
          // Neither whole-character output nor part isolation separates
          // internal losses from the artist's own composition.
          selfClipLossFraction: complete.contributionKnown && !complete.wholeCharacter ? 0 : null,
          selfOcclusionLossFraction: complete.contributionKnown && !complete.wholeCharacter ? 0 : null,
          maskLossFraction: complete.contributionKnown ? (tipAlpha - clippedAlpha) / fullAlpha : null,
          foregroundLossFraction: complete.contributionKnown ? (255 * clippedAlpha - transmittedAlpha) / (255 * fullAlpha) : null,
          visibleFraction: contribution };
      }
    } catch { /* A failed full-grid proof cannot invalidate the in-stage contour. */ }
  }
  return { tipPixels, torsoPixels, outsideTorsoPixels: tipPixels && torsoPixels ? outsideTorsoPixels : null,
    visibleAlphaFraction: visibleFraction, visibilityBreakdown: breakdown, ...protrusion,
    ...(focus && { focusVisibility: contributions(focusAlpha, focusClipped, focusTransmitted) }) };
}

type SampleEvidence = { shotTimeMs: number; status: string; outsideTorsoPixels?: number | null; visibleAlphaFraction?: number | null };

/** Only consecutive measured native frames share an interval. A point sample
 * off that grid is still evidence, but cannot bridge any unobserved frame. */
export function summarizeSilhouetteCoverage(samples: readonly SampleEvidence[], fps: number) {
  const intervals = (matches: (sample: SampleEvidence) => boolean) => {
    const result: { startMs: number; endMs: number; durationMs: number; samples: number }[] = [];
    let previousFrame: number | undefined;
    for (const sample of [...samples].sort((left, right) => left.shotTimeMs - right.shotTimeMs)) {
      if (sample.status !== 'measured' || !matches(sample)) {
        previousFrame = undefined;
        continue;
      }
      const index = frameIndexForTimeMs(sample.shotTimeMs, fps);
      const frame = frameTimeMs(index, fps) === sample.shotTimeMs ? index : undefined;
      const last = result.at(-1);
      if (last && frame !== undefined && previousFrame === frame - 1) {
        last.endMs = sample.shotTimeMs;
        last.durationMs = last.endMs - last.startMs;
        last.samples++;
      } else result.push({ startMs: sample.shotTimeMs, endMs: sample.shotTimeMs, durationMs: 0, samples: 1 });
      previousFrame = frame;
    }
    return result;
  };
  return { requestedSamples: samples.length,
    unknownTimesMs: samples.filter(sample => sample.status !== 'measured').map(sample => sample.shotTimeMs),
    measuredIntervals: intervals(() => true),
    protrudingIntervals: intervals(sample => (sample.outsideTorsoPixels ?? 0) > 0),
    fullyOccludedIntervals: intervals(sample => sample.visibleAlphaFraction === 0) };
}
