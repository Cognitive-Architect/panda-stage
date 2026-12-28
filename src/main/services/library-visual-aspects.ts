import type { LibraryAspect } from '../../shared/fla-library-api';

const side = 16, pixels = side * side;

// All measurements reuse the unnormalized planar RGB of the small local encoder.
function describe(rgb: Float32Array) {
  const colors = new Float32Array(64), texture = new Float32Array(8);
  const outline = new Float32Array(pixels * 2);
  const bin = (n: number) => Math.min(3, Math.floor(n * 4));
  let energy = 0;
  for (let i = 0; i < pixels; i++) {
    const color = bin(rgb[i]!) * 16 + bin(rgb[i + pixels]!) * 4 + bin(rgb[i + pixels * 2]!);
    colors[color]!++;
    // Compare local horizontal and vertical contrasts, regardless of which side is darker.
    let dx = 0, dy = 0;
    for (let j = i; j < pixels * 3; j += pixels) {
      if (i % side) dx = Math.max(dx, Math.abs(rgb[j]! - rgb[j - 1]!));
      if (i >= side) dy = Math.max(dy, Math.abs(rgb[j]! - rgb[j - side]!));
    }
    outline[i] = dx;
    outline[i + pixels] = dy;
    energy += dx * dx + dy * dy;
    texture[Math.min(7, Math.floor(Math.max(dx, dy) * 8))]!++;
  }
  return { colors, texture, outline, energy };
}

function intersection(a: Float32Array, b: Float32Array) {
  let overlap = 0;
  for (let i = 0; i < a.length; i++) overlap += Math.min(a[i]!, b[i]!);
  return overlap / pixels;
}

export function aspectSimilarity(aspect: LibraryAspect, base: number, a: Float32Array, b: Float32Array): number {
  if (aspect === 'composition') {
    let difference = 0;
    for (let i = 0; i < a.length; i++) difference += (a[i]! - b[i]!) ** 2;
    return 1 - Math.sqrt(difference / a.length);
  }
  // A selected identity detail is a visual hypothesis, not a face
  // recognition or actor assignment. Use spatial luminance differences
  // instead of palette similarity, which would conflate different people
  // wearing the same colors.
  if (aspect === 'identity') {
    let difference = 0;
    for (let i = 0; i < pixels; i++) {
      const delta = .2126 * (a[i]! - b[i]!) + .7152 * (a[i + pixels]! - b[i + pixels]!) +
        .0722 * (a[i + pixels * 2]! - b[i + pixels * 2]!);
      difference += delta * delta;
    }
    return 1 - Math.sqrt(difference / pixels);
  }
  const left = describe(a), right = describe(b);
  if (aspect === 'pose') {
    // A flat patch has no pose evidence.
    if (!left.energy || !right.energy) return base;
    let dot = 0;
    for (let i = 0; i < left.outline.length; i++) dot += left.outline[i]! * right.outline[i]!;
    return dot / Math.sqrt(left.energy * right.energy);
  }
  const color = intersection(left.colors, right.colors);
  if (aspect === 'color') return color;
  // Mood remains subjective. Compare only concrete visual cues (texture,
  // palette and spatial composition), never assert the actor's emotion.
  if (aspect === 'mood') {
    const spatial = aspectSimilarity('composition', base, a, b);
    return (intersection(left.texture, right.texture) + color + spatial) / 3;
  }
  if (aspect === 'outfit') return (base + color) / 2;
  if (aspect === 'style') return (base + color + intersection(left.texture, right.texture)) / 3;
  return base;
}
