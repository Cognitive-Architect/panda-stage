import { rehearsalAuditRanges } from '../../domain/services/rehearsalObservationAudit';
import type { RehearsalObservationAudit, RehearsalPictureEvidence } from '../../shared/rehearsal-observation-audit';
import { observationRegionFits, type ExportObservationRegion } from '../../shared/desktop-frame-observation';
import { decodeRgbaPng } from '../services/sprite-sheet-atlas';

type PictureRule = NonNullable<RehearsalObservationAudit['pictureComparison']>;
export type PicturePair = { frame: number; timeMs: number; a: Uint8Array; b: Uint8Array };
const MAX_DECODED_PIXELS = 4_194_304;
const MAX_PAIR_PIXELS = 24 * 960 * 540;

function hasExpectedPngDimensions(bytes: Uint8Array, width: number, height: number) {
  if (bytes.length < 24) return false;
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, 24);
  return header.toString('ascii', 12, 16) === 'IHDR' &&
    header.readUInt32BE(16) === width && header.readUInt32BE(20) === height;
}

export async function captureRehearsalPixelPairs(rule: PictureRule, dimensions: { width: number; height: number },
  frames: readonly number[], read: (frame: number) => Promise<PicturePair | undefined>,
  interrupted: () => boolean): Promise<{ region: ExportObservationRegion; rows: Map<number, RehearsalPictureEvidence['changes'][number] | null> }> {
  const { width, height } = dimensions;
  const region = rule.region ?? { x: 0, y: 0, width, height };
  const rows = new Map<number, RehearsalPictureEvidence['changes'][number] | null>();
  if (!observationRegionFits(region, width, height) || width * height > MAX_DECODED_PIXELS) return { region, rows };
  let remaining = MAX_PAIR_PIXELS;
  const cost = width * height;
  for (const frame of frames) {
    if (interrupted() || remaining < cost) break;
    const pair = await read(frame);
    if (!pair || pair.frame !== frame || interrupted() ||
      !hasExpectedPngDimensions(pair.a, width, height) || !hasExpectedPngDimensions(pair.b, width, height)) continue;
    remaining -= cost;
    try {
      const left = decodeRgbaPng(pair.a), right = decodeRgbaPng(pair.b);
      if (left.width !== width || left.height !== height || right.width !== width || right.height !== height) continue;
      let changedPixels = 0, x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
      for (let y = region.y; y < region.y + region.height; y++) for (let x = region.x; x < region.x + region.width; x++) {
        const i = (y * width + x) * 4;
        const alpha = left.data[i + 3], otherAlpha = right.data[i + 3];
        if (alpha === otherAlpha && (!alpha ||
          left.data[i] === right.data[i] && left.data[i + 1] === right.data[i + 1] && left.data[i + 2] === right.data[i + 2])) continue;
        changedPixels++;
        x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
      }
      rows.set(frame, changedPixels ? { frame, timeMs: pair.timeMs, changedPixels,
        bounds: { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 } } : null);
    } catch {
      // Missing/invalid retained PNGs cannot be counted as a checked image.
    }
  }
  return { region, rows };
}

export function summarizeRehearsalPixelPairs(rule: PictureRule, frames: readonly number[],
  results: Awaited<ReturnType<typeof captureRehearsalPixelPairs>>, bothRetained: (frame: number) => boolean): RehearsalPictureEvidence {
  const checked = new Set(frames.filter(frame => results.rows.has(frame) && bothRetained(frame)));
  const unexamined = frames.filter(frame => !checked.has(frame));
  const changes = frames.flatMap(frame => {
    const change = results.rows.get(frame);
    return checked.has(frame) && change ? [change] : [];
  });
  return { ...rule, region: results.region, compared: rehearsalAuditRanges([...checked]),
    unexamined: rehearsalAuditRanges(unexamined), changes,
    firstChangeCertainInRange: !!changes[0] && !unexamined.some(frame => frame < changes[0]!.frame) };
}
