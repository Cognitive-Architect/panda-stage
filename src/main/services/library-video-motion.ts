import type { VideoMotionFrame } from '../../shared/fla-library-api';
import type { RgbaImage } from './sprite-sheet-atlas';

type Shift = NonNullable<VideoMotionFrame['background']>;
const still = { x: 0, y: 0, scale: 1 };

function difference(a: Uint8Array, i: number, b: Uint8Array, j: number) {
  const u = a[i + 3]! / 255, v = b[j + 3]! / 255;
  return Math.max(Math.abs(u - v) * 255, Math.abs(a[i]! * u - b[j]! * v),
    Math.abs(a[i + 1]! * u - b[j + 1]! * v), Math.abs(a[i + 2]! * u - b[j + 2]! * v));
}

// Compare the same sparse grid for every hypothesis. A local moving patch
// cannot explain the background unless it improves several outer quadrants.
function register(previous: Uint8Array, { data, width, height }: RgbaImage) {
  const cx = (width - 1) / 2, cy = (height - 1) / 2;
  function score(transform: Shift) {
    let cost = 0, supported = 0, n = 0;
    const step = transform.scale === 1 && (transform.x || transform.y) ? 3 : 2;
    for (let y = 2; y < height - 2; y += step) for (let x = 2; x < width - 2; x += step) {
      const u = Math.round((x - cx) * transform.scale + cx + transform.x);
      const v = Math.round((y - cy) * transform.scale + cy + transform.y);
      if (u < 0 || u >= width || v < 0 || v >= height) continue;
      const i = 4 * (x + y * width);
      const d = difference(previous, i, data, 4 * (u + v * width));
      cost += Math.min(64, Math.max(0, d - 15));
      n++;
      if ((Math.abs(x - cx) > cx * 0.53 || Math.abs(y - cy) > cy * 0.53) &&
          d + 22 < difference(previous, i, data, i)) {
        supported |= 1 << ((x < cx ? 0 : 1) + (y < cy ? 0 : 2));
      }
    }
    return { cost: n ? cost / n : Infinity, supported };
  }
  const base = score(still).cost;
  let best = still, low = base;
  const consider = (transform: Shift) => {
    const { cost, supported } = score(transform);
    if (cost < low && [7, 11, 13, 14, 15].includes(supported)) {
      low = cost;
      best = transform;
    }
  };
  if (base > 1) {
    for (let y = -6; y <= 6; y++) for (let x = -6; x <= 6; x++)
      if (x || y) consider({ x, y, scale: 1 });
    for (let k = -14; k <= 14; k++) if (k) consider({ x: 0, y: 0, scale: 1 + k / 100 });
  }
  return low < base * 0.68 ? best : still;
}

export function observeVideoFrame(previous: Uint8Array | undefined, image: RgbaImage,
  startMs: number, endMs: number): VideoMotionFrame {
  const { width, height, data } = image;
  const count = width * height;
  let green = 0, alpha = 0, changed = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3]! < 255) alpha++;
    else if (data[i + 1]! >= 96 && data[i + 1]! - Math.max(data[i]!, data[i + 2]!) >= 32) green++;
    if (previous && difference(previous, i, data, i) >= 40) changed++;
  }
  const frame: VideoMotionFrame = { startMs, endMs, green: green / count, alpha: alpha / count };
  if (!previous) return frame;
  frame.changed = changed / count;
  if (frame.changed < 0.003) return { ...frame, cut: false, background: still };

  const transform = register(previous, image);
  const cx = (width - 1) / 2, cy = (height - 1) / 2;
  const moving: { x: number; y: number; prior: number }[] = [];
  let sx = 0, sy = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const u = Math.round((x - cx) * transform.scale + cx + transform.x);
    const v = Math.round((y - cy) * transform.scale + cy + transform.y);
    if (u < 0 || u >= width || v < 0 || v >= height) continue;
    const prior = 4 * (x + width * y);
    if (difference(previous, prior, data, 4 * (u + width * v)) < 40) continue;
    moving.push({ x: u, y: v, prior }); sx += u + 0.5; sy += v + 0.5;
  }
  if (moving.length > count * 0.45) return { ...frame, cut: true };
  if (transform === still && moving.length > count * 0.28) return frame;
  frame.cut = false;
  frame.background = { x: transform.x / width, y: transform.y / height, scale: transform.scale };
  if (moving.length < Math.max(4, count * 0.004)) return frame;
  const centerX = sx / moving.length / width, centerY = sy / moving.length / height;
  const spread = moving.reduce((sum, p) => sum +
    ((p.x + 0.5) / width - centerX) ** 2 + ((p.y + 0.5) / height - centerY) ** 2, 0) / moving.length;
  if (spread > 0.07) return frame;
  // Estimate a direction only if moving pixels from the previous frame
  // reappear nearby. In-place colour changes have no reliable direction.
  const stride = Math.ceil(moving.length / 128);
  let dx = 0, dy = 0, low = Infinity;
  for (let b = -8; b <= 8; b++) for (let a = -8; a <= 8; a++) {
    let total = 0, n = 0;
    for (let k = 0; k < moving.length; k += stride) {
      const { x, y, prior } = moving[k]!;
      const u = x + a, v = y + b;
      total += u >= 0 && u < width && v >= 0 && v < height
        ? Math.min(60, Math.max(0, difference(previous, prior, data, 4 * (u + v * width)) - 12)) : 60;
      n++;
    }
    const cost = total / n + Math.hypot(a, b) * 0.75;
    if (cost < low) { low = cost; dx = a; dy = b; }
  }
  if (low < 32 && (dx || dy)) frame.subject = {
    x: centerX, y: centerY, dx: dx / width, dy: dy / height,
  };
  return frame;
}
