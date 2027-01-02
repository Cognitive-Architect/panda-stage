// Shared with the adopted fla-viewer sandbox decoder (see its bundled notice).
// Adobe 03 05 stores A,R,G,B and biases intermediate alpha up by one.
export function writeFlaArgb(source: Uint8Array, rgba: Uint8ClampedArray): void {
  for (let i = 0; i + 3 < Math.min(source.length, rgba.length); i += 4) {
    const stored = source[i]!;
    const alpha = stored > 0 && stored < 255 ? stored - 1 : stored;
    for (let channel = 0; channel < 3; channel++) {
      const color = source[i + 1 + channel]!;
      rgba[i + channel] = alpha > 0 && alpha < 255 ? Math.floor(color * 256 / alpha) : color;
    }
    rgba[i + 3] = alpha;
  }
}

// Adobe 03 03 stores a literal RGBA palette at 28 and padded index rows.
// Preserve the legacy black substitute for malformed indices in the sandbox.
export function writeFlaIndexed(bytes: Uint8Array, indices: Uint8Array, stride: number,
  width: number, height: number, rgba: Uint8ClampedArray): boolean {
  const count = bytes[25] || 256;
  const hasAlpha = bytes[24] === 1;
  let valid = true;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = indices[y * stride + x];
      if (index === undefined) return false;
      const dst = (y * width + x) * 4;
      const offset = 28 + index * 4;
      if (index >= count || offset + 4 > bytes.length) {
        rgba[dst + 3] = 255;
        valid = false;
        continue;
      }
      rgba[dst] = bytes[offset]!;
      rgba[dst + 1] = bytes[offset + 1]!;
      rgba[dst + 2] = bytes[offset + 2]!;
      rgba[dst + 3] = hasAlpha ? bytes[offset + 3]! : 255;
    }
  }
  return valid;
}
