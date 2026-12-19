import { decodeRgbaPng } from '../services/sprite-sheet-atlas';

function readAlpha(bytes: Uint8Array, width: number, height: number) {
  if (bytes.length < 24) throw new Error('Incomplete silhouette PNG.');
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, 24);
  if (header.toString('ascii', 12, 16) !== 'IHDR' || header.readUInt32BE(16) !== width || header.readUInt32BE(20) !== height) {
    throw new Error('The silhouette PNG does not match the expected composition grid.');
  }
  return decodeRgbaPng(bytes).data;
}

export function measureSilhouetteAlpha(width: number, height: number, tipPng: Uint8Array, torsoPng: Uint8Array, frontPng: Uint8Array) {
  const tip = readAlpha(tipPng, width, height), torso = readAlpha(torsoPng, width, height), front = readAlpha(frontPng, width, height);
  let tipPixels = 0, torsoPixels = 0, outsideTorsoPixels = 0, tipAlpha = 0, transmittedAlpha = 0;
  for (let offset = 3; offset < tip.length; offset += 4) {
    const alpha = tip[offset]!, body = torso[offset]!;
    if (body) torsoPixels++;
    if (!alpha) continue;
    tipPixels++;
    if (!body) outsideTorsoPixels++;
    tipAlpha += alpha;
    // Source-over alpha transmittance is independent of the art colors.
    transmittedAlpha += alpha * (255 - front[offset]!);
  }
  return { tipPixels, torsoPixels, outsideTorsoPixels: torsoPixels ? outsideTorsoPixels : null,
    visibleAlphaFraction: tipAlpha ? transmittedAlpha / (255 * tipAlpha) : null };
}
