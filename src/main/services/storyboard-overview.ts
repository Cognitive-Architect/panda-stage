import { type RgbaImage, decodeRgbaPng, encodeRgbaPng, scaleRgbaImage } from './sprite-sheet-atlas';

/** Contact sheet only. Preserve aspect and keep original PNGs available for diagnosis.
 * Main has no DOM/OffscreenCanvas; use the same in-memory codec as the sprite atlas. */
export async function storyboardOverview(
  cells: readonly { shotNumber: number; frameIndex: number; read: () => Promise<Uint8Array | RgbaImage | undefined>; retain?: (tile: RgbaImage) => void }[],
) {
  const columns = Math.min(3, cells.length), rows = Math.ceil(cells.length / columns);
  const width = columns * 384, height = rows * 252;
  const data = new Uint8Array(width * height * 4);
  const pixels = new Uint32Array(data.buffer);
  pixels.fill(0xff1d1816);
  // Tiny bitmap labels independent of installed fonts: shot ordinal : exact frame, or X.
  const glyphs = ['75557','26227','71747','71717','55711','74717','74757','71111','75757','75717','02020','55255'];
  for (const [i, cell] of cells.entries()) {
    const x = i % columns * 384, y = Math.floor(i / columns) * 252;
    const bytes = await cell.read();
    if (bytes) {
      const image = bytes instanceof Uint8Array ? decodeRgbaPng(bytes, 4096 * 2160) : bytes;
      const tile = scaleRgbaImage(image, Math.min(1, 384 / image.width, 216 / image.height));
      if (bytes instanceof Uint8Array) cell.retain?.(tile);
      const left = x + Math.floor((384 - tile.width) / 2), top = y + 36 + Math.floor((216 - tile.height) / 2);
      for (let r = 0; r < tile.height; r++) {
        data.set(tile.data.subarray(r * tile.width * 4, (r + 1) * tile.width * 4), 4 * ((top + r) * width + left));
      }
    }
    const label = String(cell.shotNumber) + ':' + String(cell.frameIndex) + (bytes ? '' : 'X');
    for (const [offset, char] of [...label].entries()) {
      const glyph = glyphs[char === ':' ? 10 : char === 'X' ? 11 : Number(char)]!;
      for (let r = 0; r < 15; r++) for (let c = 0; c < 9; c++) {
        if (Number(glyph[Math.floor(r / 3)]) & (4 >> Math.floor(c / 3))) {
          pixels[(y + 10 + r) * width + x + 8 + offset * 12 + c] = bytes ? 0xffffffff : 0xff66bcff;
        }
      }
    }
  }
  return Buffer.from(encodeRgbaPng({ width, height, data })).toString('base64');
}
