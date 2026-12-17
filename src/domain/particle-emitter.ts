import { createSeededRng } from './geometry/radialBurst';
import { evaluateAnimationEase } from './evaluate-animation-core';
import { MAX_LIVE_PARTICLES, type ParticleEmitter, type ParticleBlend } from './models/particleEmitter';

export interface ParticleSprite {
  id: number;
  birthMs: number;
  ageMs: number;
  lifetimeMs: number;
  x: number;
  y: number;
  scale: number;
  opacity: number;
  rotationDeg?: number;
  color?: string;
  assetId?: string;
  /** World-frozen particle transform expressed in the emitter's current local space. */
  affine?: { a: number; b: number; c: number; d: number };
}

export interface ParticleBatch {
  frameKey: string;
  sprites: readonly ParticleSprite[];
  appearance?: ParticleEmitter['appearance'];
  blend?: ParticleBlend;
  textureIds?: readonly string[];
}

export function particleEmitterStart(emitter: ParticleEmitter, sourceTimeMs = 0) {
  return sourceTimeMs + emitter.startMs + emitter.delayMs;
}

/** Blending is a discrete draw-time property. Birth motion properties are
 * sampled independently so editing them never shifts an earlier trajectory. */
export function sampleParticleBlend(emitter: ParticleEmitter, localMs: number, sourceTimeMs?: number): ParticleBlend | undefined {
  const elapsed = localMs - particleEmitterStart(emitter, sourceTimeMs);
  let blend = emitter.blend;
  for (const key of emitter.blendKeys ?? []) {
    if (key.time > elapsed) break;
    blend = key.value;
  }
  return blend;
}

type CurveKeys = NonNullable<ParticleEmitter['frequencyKeys']>;
function curveAt(keys: CurveKeys | undefined, time: number, fallback: number) {
  if (!keys?.length) return fallback;
  const right = keys.findIndex(key => key.time > time);
  if (right === 0) return keys[0]!.value;
  if (right < 0) return keys.at(-1)!.value;
  const a = keys[right - 1]!, b = keys[right]!;
  return a.value + (b.value - a.value) * evaluateAnimationEase((time - a.time) / (b.time - a.time), a.interpolation, a.curve);
}

function colorAt(keys: ParticleEmitter['colorKeys'], time: number) {
  if (!keys?.length) return undefined;
  const right = keys.findIndex(key => key.time > time);
  if (right === 0) return keys[0]!.color;
  if (right < 0) return keys.at(-1)!.color;
  const a = keys[right - 1]!, b = keys[right]!;
  if (a.interpolation === 'step') return a.color;
  const t = evaluateAnimationEase((time - a.time) / (b.time - a.time), a.interpolation);
  const ca = parseInt(a.color.slice(1), 16), cb = parseInt(b.color.slice(1), 16);
  return '#' + [16, 8, 0].map(shift => Math.round(((ca >> shift) & 255) * (1 - t) + ((cb >> shift) & 255) * t)
    .toString(16).padStart(2, '0')).join('');
}

const schedules = new WeakMap<ParticleEmitter, readonly number[]>();
function birthSchedule(emitter: ParticleEmitter) {
  const cached = schedules.get(emitter);
  if (cached) return cached;
  const times: number[] = [];
  if (emitter.schedule?.kind === 'specific') times.push(...emitter.schedule.timesMs);
  else if (emitter.schedule?.kind === 'periodic') {
    for (let i = 0; i < emitter.schedule.repeats; i++) times.push(i * emitter.schedule.periodMs);
  } else if (emitter.mode === 'burst') times.push(0);
  else if (!emitter.frequencyKeys?.length) {
    for (let i = 0; i * (1000 / emitter.frequency) < emitter.durationMs; i++) times.push(i * (1000 / emitter.frequency));
  } else {
    // Fixed integration grid and canonical key endpoints. Each birth is a crossing
    // of one unit of cumulative rate. Seeking only binary-searches the result.
    const anchors = new Set(emitter.frequencyKeys.map(key => key.time).filter(time => time > 0 && time < emitter.durationMs));
    for (let time = 0; time < emitter.durationMs; time += 1000 / 120) anchors.add(time);
    anchors.add(emitter.durationMs);
    const grid = [...anchors].sort((a, b) => a - b);
    let accumulated = 0, next = 1;
    for (let i = 1; i < grid.length; i++) {
      const a = grid[i - 1]!, b = grid[i]!;
      const start = curveAt(emitter.frequencyKeys, a, emitter.frequency);
      const end = curveAt(emitter.frequencyKeys, Math.max(a, b - 1e-7), emitter.frequency);
      const duration = (b - a) / 1000;
      const weight = (start + end) * duration / 2;
      while (weight > 0 && next <= accumulated + weight + 1e-10) {
        const area = Math.max(0, (next - accumulated) / duration);
        const discriminant = Math.max(0, start * start + 2 * (end - start) * area);
        const denominator = start + Math.sqrt(discriminant);
        const birth = Math.min(b, a + (b - a) * (denominator > 0 ? 2 * area / denominator : 0));
        if (birth < emitter.durationMs - 1e-7) times.push(birth);
        next++;
      }
      accumulated += weight;
    }
  }
  schedules.set(emitter, times);
  return times;
}

function lowerBound(values: readonly number[], target: number) {
  let low = 0, high = values.length;
  while (low < high) { const middle = (low + high) >>> 1; if (values[middle]! < target) low = middle + 1; else high = middle; }
  return low;
}

function spawnPoint(shape: ParticleEmitter['shape'], random: () => number, directionDeg: number) {
  if (!shape || shape.kind === 'point') return { x: 0, y: 0 };
  if (shape.kind === 'rectangle') return { x: (random() - 0.5) * shape.width, y: (random() - 0.5) * shape.height };
  if (shape.kind === 'line') {
    const t = random();
    return { x: shape.from.x + t * (shape.to.x - shape.from.x), y: shape.from.y + t * (shape.to.y - shape.from.y) };
  }
  if (shape.kind === 'path') {
    const lengths = shape.points.slice(1).map((b, i) => Math.hypot(b.x - shape.points[i]!.x, b.y - shape.points[i]!.y));
    let distance = random() * lengths.reduce((sum, length) => sum + length, 0);
    for (const [i, length] of lengths.entries()) {
      if (length > 0 && distance <= length) {
        const a = shape.points[i]!, b = shape.points[i + 1]!, t = distance / length;
        return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      }
      distance -= length;
    }
    return shape.points.at(-1)!;
  }
  const angle = (shape.kind === 'fan' ? directionDeg + (random() - 0.5) * shape.arc : random() * 360) * Math.PI / 180;
  const radius = Math.sqrt(random()) * shape.radius;
  return { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius };
}

/** Seek by authoring time with no simulation history, mutable particle buffers, or frame-by-frame replay. */
export function sampleParticleEmitter(emitter: ParticleEmitter, localMs: number, sourceTimeMs?: number): ParticleSprite[] {
  const start = particleEmitterStart(emitter, sourceTimeMs);
  const elapsed = localMs - start;
  const schedule = birthSchedule(emitter);
  const endAt = Math.max(emitter.durationMs, (schedule.at(-1) ?? 0) + (emitter.schedule ? 1000 / 24 : 0));
  if (elapsed < 0 || (emitter.end === 'cut' && elapsed >= endAt)) return [];
  const maxLife = emitter.lifetimeMs * (1 + emitter.lifetimeVariation) * Math.max(1, ...(emitter.lifeKeys?.map(key => key.value) ?? []));
  if (elapsed >= (schedule.at(-1) ?? 0) + maxLife) return [];
  const first = lowerBound(schedule, elapsed - maxLife);
  const last = lowerBound(schedule, elapsed + 1e-7);
  const samples: ParticleSprite[] = [];
  for (let emission = first; emission < last; emission++) {
    const birth = schedule[emission]!;
    const ageMs = elapsed - birth;
    if (ageMs < -1e-7 || ageMs >= maxLife) continue;
    const direction = curveAt(emitter.directionKeys, birth, emitter.directionDeg);
    const launchSpeed = curveAt(emitter.speedKeys, birth, emitter.speed);
    const gravity = curveAt(emitter.gravityKeys, birth, emitter.gravity ?? 0);
    for (let index = 0; index < emitter.count && samples.length < MAX_LIVE_PARTICLES; index++) {
      const id = emission * emitter.count + index;
      const random = createSeededRng(emitter.seed ^ Math.imul(id + 1, 0x9e3779b9));
      const variation = (spread: number) => 1 + (random() * 2 - 1) * spread;
      const angle = (direction + (random() - 0.5) * emitter.spreadDeg) * (Math.PI / 180);
      const speed = launchSpeed * variation(emitter.speedVariation);
      const lifetimeMs = emitter.lifetimeMs * variation(emitter.lifetimeVariation) * curveAt(emitter.lifeKeys, birth, 1);
      const sizeMultiplier = variation(emitter.sizeVariation);
      if (ageMs >= lifetimeMs) continue;
      const origin = spawnPoint(emitter.shape, random, direction);
      const age = Math.max(0, ageMs);
      const fraction = age / lifetimeMs, seconds = age / 1000;
      const drag = emitter.drag ?? 0;
      const travel = drag > 1e-6 ? -Math.expm1(-drag * seconds) / drag : seconds;
      const force = drag > 1e-6 ? (seconds - travel) / drag : seconds * seconds / 2;
      const ax = (emitter.acceleration ?? 0) * Math.cos(angle), ay = (emitter.acceleration ?? 0) * Math.sin(angle) + gravity;
      const vx = speed * Math.cos(angle), vy = speed * Math.sin(angle);
      const rotation = (emitter.faceVelocity
        ? Math.atan2(vy * Math.exp(-drag * seconds) + ay * travel, vx * Math.exp(-drag * seconds) + ax * travel) * 180 / Math.PI : 0)
        + (emitter.spin ?? 0) * seconds + curveAt(emitter.rotationKeys, fraction, 0);
      const color = colorAt(emitter.colorKeys, fraction);
      samples.push({ id, birthMs: start + birth, ageMs: age, lifetimeMs,
        x: origin.x + vx * travel + ax * force, y: origin.y + vy * travel + ay * force,
        scale: emitter.size * sizeMultiplier * curveAt(emitter.sizeKeys, fraction, 1 + fraction * 0.4),
        opacity: curveAt(emitter.opacityKeys, fraction, Math.max(0, 1 - fraction)),
        ...(rotation ? { rotationDeg: rotation } : {}), ...(color ? { color } : {}),
      });
    }
  }
  return samples;
}
