/** A finite 2D affine matrix in the same layout used by XFL and Konva. */
export interface AffineMatrix2D {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly tx: number;
  readonly ty: number;
}

export interface AffineMatrixScale {
  readonly scaleX: number;
  readonly scaleY: number;
}

/** Returns the absolute local axis scales using the same matrix decomposition as Konva. */
export function getAffineMatrixScale(
  matrix: AffineMatrix2D,
): AffineMatrixScale {
  const scaleX = Math.hypot(matrix.a, matrix.b);
  const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
  const scaleY = scaleX > 1e-12
    ? determinant / scaleX
    : Math.hypot(matrix.c, matrix.d);
  return { scaleX: Math.abs(scaleX), scaleY: Math.abs(scaleY) };
}

export type AffineMatrixResult =
  | { readonly ok: true; readonly value: AffineMatrix2D }
  | { readonly ok: false; readonly message: string };

export function multiplyAffineMatrices(
  parent: AffineMatrix2D,
  local: AffineMatrix2D,
): AffineMatrix2D {
  return {
    a: parent.a * local.a + parent.c * local.b,
    b: parent.b * local.a + parent.d * local.b,
    c: parent.a * local.c + parent.c * local.d,
    d: parent.b * local.c + parent.d * local.d,
    tx: parent.a * local.tx + parent.c * local.ty + parent.tx,
    ty: parent.b * local.tx + parent.d * local.ty + parent.ty,
  };
}

export function invertAffineMatrix(
  matrix: AffineMatrix2D,
): AffineMatrix2D | null {
  const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) {
    return null;
  }
  const a = matrix.d / determinant;
  const b = -matrix.b / determinant;
  const c = -matrix.c / determinant;
  const d = matrix.a / determinant;
  const inverse = {
    a,
    b,
    c,
    d,
    tx: -(a * matrix.tx + c * matrix.ty),
    ty: -(b * matrix.tx + d * matrix.ty),
  };
  return [inverse.a, inverse.b, inverse.c, inverse.d, inverse.tx, inverse.ty]
    .every(Number.isFinite)
    ? inverse
    : null;
}

/** Convert an absolute leaf transform to the requested parent's local space. */
export function localizeAbsoluteLeafMatrix(
  parentWorld: AffineMatrix2D,
  sourceAbsolute: AffineMatrix2D,
): AffineMatrixResult {
  const parentInverse = invertAffineMatrix(parentWorld);
  if (!parentInverse) {
    return {
      ok: false,
      message: 'Cannot localize an absolute XFL child matrix under a singular parent group',
    };
  }
  const value = multiplyAffineMatrices(parentInverse, sourceAbsolute);
  if (![value.a, value.b, value.c, value.d, value.tx, value.ty].every(Number.isFinite)) {
    return { ok: false, message: 'Localized XFL child matrix is not finite' };
  }
  return { ok: true, value };
}

export function projectAffinePoint(
  matrix: AffineMatrix2D,
  point: { readonly x: number; readonly y: number },
): { x: number; y: number } {
  return {
    x: matrix.a * point.x + matrix.c * point.y + matrix.tx,
    y: matrix.b * point.x + matrix.d * point.y + matrix.ty,
  };
}


/** Separating-axis test for an affine local rectangle and an axis-aligned
 * viewport. A margin can preserve a caller's conservative edge tolerance.
 * Degenerate/nonfinite input is unknown, and edge contact is not positive-area
 * intersection. No assertion about the rectangle's actual alpha is implied. */
export function affineRectViewportRelation(
  matrix: AffineMatrix2D,
  rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  viewportWidth: number, viewportHeight: number, margin = 0,
): 'outside' | 'touching' | 'overlap' | 'unknown' {
  const { a, b, c, d } = matrix;
  const { x, y, width, height } = rect;
  const determinant = a * d - b * c;
  if (![a, b, c, d, matrix.tx, matrix.ty, x, y, width, height, viewportWidth, viewportHeight, margin, determinant].every(Number.isFinite) ||
    width <= 0 || height <= 0 || viewportWidth <= 0 || viewportHeight <= 0 || margin < 0 ||
    Math.abs(determinant) < 1e-12) return 'unknown';
  const center = projectAffinePoint(matrix, { x: x + width / 2, y: y + height / 2 });
  const deltaX = center.x - viewportWidth / 2, deltaY = center.y - viewportHeight / 2;
  let touching = false;
  for (const [nx, ny] of [[1, 0], [0, 1], [-b, a], [-d, c]] as const) {
    const imageRadius = (width * Math.abs(a * nx + b * ny) + height * Math.abs(c * nx + d * ny)) / 2;
    const frameRadius = (viewportWidth / 2 + margin) * Math.abs(nx) + (viewportHeight / 2 + margin) * Math.abs(ny);
    const distance = Math.abs(deltaX * nx + deltaY * ny), radius = imageRadius + frameRadius;
    if (!Number.isFinite(distance) || !Number.isFinite(radius)) return 'unknown';
    if (distance > radius) return 'outside';
    if (distance === radius) touching = true;
  }
  return touching ? 'touching' : 'overlap';
}
