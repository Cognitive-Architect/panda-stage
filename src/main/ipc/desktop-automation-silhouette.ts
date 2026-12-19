import { decodeRgbaPng } from '../services/sprite-sheet-atlas';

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

type SilhouetteMeasurement = {
  tipPixels: number;
  torsoPixels: number;
  outsideTorsoPixels: number | null;
  visibleAlphaFraction: number | null;
  protrusionPx?: number | null;
  farthestTipPixel?: { x: number; y: number } | null;
};

export function measureSilhouetteAlpha(width: number, height: number, tipPng: Uint8Array, torsoPng: Uint8Array, frontPng: Uint8Array,
  includeProtrusion = false): SilhouetteMeasurement {
  const tip = readAlpha(tipPng, width, height), torso = readAlpha(torsoPng, width, height), front = readAlpha(frontPng, width, height);
  const bounds = includeProtrusion ? { left: width, top: height, right: -1, bottom: -1, outsideRows: new Uint8Array(height) } : undefined;
  let tipPixels = 0, torsoPixels = 0, outsideTorsoPixels = 0, tipAlpha = 0, transmittedAlpha = 0;
  for (let offset = 3; offset < tip.length; offset += 4) {
    const alpha = tip[offset]!, body = torso[offset]!;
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
    transmittedAlpha += alpha * (255 - front[offset]!);
  }
  const protrusion = bounds ? tipPixels && torsoPixels && outsideTorsoPixels
    ? farthestOutsidePixel(tip, torso, width, bounds)
    : { protrusionPx: tipPixels && torsoPixels ? 0 : null, farthestTipPixel: null } : undefined;
  return { tipPixels, torsoPixels, outsideTorsoPixels: tipPixels && torsoPixels ? outsideTorsoPixels : null,
    visibleAlphaFraction: tipAlpha ? transmittedAlpha / (255 * tipAlpha) : null, ...protrusion };
}
