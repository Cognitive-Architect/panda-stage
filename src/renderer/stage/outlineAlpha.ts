/** Exact square dilation shared by interactive painting and Konva. The second
 * pass can replace the original alpha because it reads neighbours only from
 * the horizontal pass. The subject is composited on top of this mask. */
export function applyOutlineAlpha(data: Pick<ImageData, 'width' | 'height' | 'data'>, radius: number): void {
  const { width, height } = data;
  const horizontal = new Uint8ClampedArray(width * height);
  const deque = new Int32Array(Math.max(width, height));
  const pixels = data.data;

  for (let y = 0; y < height; y++) {
    let front = 0;
    let back = 0;
    let next = 0;
    const rowBase = y * width;
    for (let x = 0; x < width; x++) {
      while (front < back && deque[front]! < x - radius) front++;
      const limit = Math.min(width - 1, x + radius);
      while (next <= limit) {
        const nextVal = pixels[(rowBase + next) * 4 + 3]!;
        while (front < back && pixels[(rowBase + deque[back - 1]!) * 4 + 3]! <= nextVal) back--;
        deque[back++] = next++;
      }
      horizontal[rowBase + x] = pixels[(rowBase + deque[front]!) * 4 + 3]!;
    }
  }

  for (let x = 0; x < width; x++) {
    let front = 0;
    let back = 0;
    let next = 0;
    for (let y = 0; y < height; y++) {
      while (front < back && deque[front]! < y - radius) front++;
      const limit = Math.min(height - 1, y + radius);
      while (next <= limit) {
        const nextVal = horizontal[next * width + x]!;
        while (front < back && horizontal[deque[back - 1]! * width + x]! <= nextVal) back--;
        deque[back++] = next++;
      }
      const offset = (y * width + x) * 4 + 3;
      const original = pixels[offset]!;
      const peak = horizontal[deque[front]! * width + x]!;
      // Normalize by the part of the pixel not already covered by the subject.
      pixels[offset] = original < 255 ? 255 * (peak - original) / (255 - original) : 0;
    }
  }
}
