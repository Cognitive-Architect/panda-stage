export type I420ColorMatrix = 'bt601' | 'bt709';

/**
 * Deterministic studio-range RGBA -> planar I420 converter (#2729) matching
 * ITU-R BT.601 / BT.709 (libyuv ARGBToI420 / ARGBToH420 integer coefficients:
 * `[16..235]` Y, 2x2 box-averaged `[16..240]` UV).
 */
export function convertRgbaToI420(
  rgba: Uint8Array,
  width: number,
  height: number,
  target?: Uint8Array<ArrayBuffer>,
  matrix: I420ColorMatrix = 'bt601',
): Uint8Array<ArrayBuffer> {
  if ((width & 1) !== 0 || (height & 1) !== 0 || width < 2 || height < 2) {
    throw new Error(`I420 requires even dimensions >= 2x2 (got ${width}x${height}).`);
  }
  const ySize = width * height;
  const uvWidth = width >> 1;
  const uvHeight = height >> 1;
  const uvSize = uvWidth * uvHeight;
  const totalSize = ySize + uvSize * 2;
  const out = target && target.byteLength === totalSize ? target : new Uint8Array(totalSize);
  const uOffset = ySize;
  const vOffset = ySize + uvSize;
  const rowStride = width * 4;

  const yr = matrix === 'bt709' ? 47 : 66;
  const yg = matrix === 'bt709' ? 157 : 129;
  const yb = matrix === 'bt709' ? 16 : 25;
  const ur = matrix === 'bt709' ? -26 : -38;
  const ug = matrix === 'bt709' ? -86 : -74;
  const ub = 112;
  const vr = 112;
  const vg = matrix === 'bt709' ? -102 : -94;
  const vb = matrix === 'bt709' ? -10 : -18;

  for (let row = 0; row < height; row += 2) {
    const srcRow0 = row * rowStride;
    const srcRow1 = srcRow0 + rowStride;
    const yRow0 = row * width;
    const yRow1 = yRow0 + width;
    const uvRow = (row >> 1) * uvWidth;

    for (let col = 0; col < width; col += 2) {
      const p00 = srcRow0 + col * 4;
      const p01 = p00 + 4;
      const p10 = srcRow1 + col * 4;
      const p11 = p10 + 4;

      const r00 = rgba[p00]!, g00 = rgba[p00 + 1]!, b00 = rgba[p00 + 2]!;
      const r01 = rgba[p01]!, g01 = rgba[p01 + 1]!, b01 = rgba[p01 + 2]!;
      const r10 = rgba[p10]!, g10 = rgba[p10 + 1]!, b10 = rgba[p10 + 2]!;
      const r11 = rgba[p11]!, g11 = rgba[p11 + 1]!, b11 = rgba[p11 + 2]!;

      out[yRow0 + col] = ((yr * r00 + yg * g00 + yb * b00 + 128) >> 8) + 16;
      out[yRow0 + col + 1] = ((yr * r01 + yg * g01 + yb * b01 + 128) >> 8) + 16;
      out[yRow1 + col] = ((yr * r10 + yg * g10 + yb * b10 + 128) >> 8) + 16;
      out[yRow1 + col + 1] = ((yr * r11 + yg * g11 + yb * b11 + 128) >> 8) + 16;

      const rAvg = (r00 + r01 + r10 + r11 + 2) >> 2;
      const gAvg = (g00 + g01 + g10 + g11 + 2) >> 2;
      const bAvg = (b00 + b01 + b10 + b11 + 2) >> 2;

      const uvIdx = uvRow + (col >> 1);
      out[uOffset + uvIdx] = ((ur * rAvg + ug * gAvg + ub * bAvg + 128) >> 8) + 128;
      out[vOffset + uvIdx] = ((vr * rAvg + vg * gAvg + vb * bAvg + 128) >> 8) + 128;
    }
  }
  return out;
}
