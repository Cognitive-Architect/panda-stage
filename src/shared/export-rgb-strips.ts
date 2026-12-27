export interface RgbStripPartition {
  readonly rgbaOffset: number;
  readonly rgbaByteLength: number;
  readonly rgbOffset: number;
  readonly rgbByteLength: number;
}

const TARGET_STRIP_PIXELS = 300 * 1024; // ~900 KiB RGB24 per IPC strip

/**
 * Partition an even-dimensioned frame into row-aligned RGBA/RGB24 strips whose
 * pixel counts are always multiples of 4 (required by the 4-pixel word packer).
 * Works across 720p, 1080p, 1440p, 4K and arbitrary even dimensions without
 * requiring exact divisibility by a fixed constant.
 */
export function planRgbStripPartitions(width: number, height: number): RgbStripPartition[] {
  if (width < 2 || height < 4 || (width & 1) !== 0 || (height & 1) !== 0) {
    return [];
  }
  const stripRows = Math.max(2, Math.floor(TARGET_STRIP_PIXELS / width) & ~1);
  if (height < stripRows * 2) {
    return [];
  }
  const rowRgbaBytes = width * 4;
  const rowRgbBytes = width * 3;
  const strips: RgbStripPartition[] = [];
  let row = 0;
  while (row < height) {
    const rows = Math.min(stripRows, height - row);
    strips.push({
      rgbaOffset: row * rowRgbaBytes,
      rgbaByteLength: rows * rowRgbaBytes,
      rgbOffset: row * rowRgbBytes,
      rgbByteLength: rows * rowRgbBytes,
    });
    row += rows;
  }
  return strips;
}
