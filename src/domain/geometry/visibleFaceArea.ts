export const FACE_GRID_SIZE = 48;

/** Shared by workbench alpha hits and native action silhouettes. */
export function visibleFaceArea(contains: (column: number, row: number) => boolean) {
  // Largest square in normalised face coordinates, using one row of storage.
  // A fixed grid bounds the work even for very large FLA drawings.
  const size = FACE_GRID_SIZE;
  const side = new Uint8Array(size + 1);
  let best = 0, dx = 0, dy = 0;
  for (let y = 1; y <= size; y++) {
    let diagonal = 0;
    for (let x = 1; x <= size; x++) {
      const above = side[x]!;
      const length = contains(x - 1, y - 1)
        ? 1 + Math.min(above, side[x - 1]!, diagonal) : 0;
      diagonal = above;
      side[x] = length;
      const cx = x - (size + length) / 2, cy = y - (size + length) / 2;
      if (length > best || (length === best && cx * cx + cy * cy < dx * dx + dy * dy)) {
        best = length;
        dx = cx;
        dy = cy;
      }
    }
  }
  return { size, best, dx, dy };
}
