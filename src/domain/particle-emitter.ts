import { createSeededRng } from './geometry/radialBurst';
import { MAX_LIVE_PARTICLES, type ParticleEmitter } from './models/particleEmitter';

export interface ParticleSprite {
  id: number;
  ageMs: number;
  lifetimeMs: number;
  x: number;
  y: number;
  scale: number;
  opacity: number;
}

export interface ParticleBatch {
  frameKey: string;
  sprites: readonly ParticleSprite[];
}

/** Seek by absolute authoring time. No playback state, cumulative integration, or historical particle allocation. */
export function sampleParticleEmitter(emitter: ParticleEmitter, localMs: number): ParticleSprite[] {
  const elapsed = localMs - emitter.startMs - emitter.delayMs;
  if (elapsed < 0 || (emitter.end === 'cut' && elapsed >= emitter.durationMs)) return [];
  const maxLife = emitter.lifetimeMs * (1 + emitter.lifetimeVariation);
  if (elapsed >= (emitter.mode === 'burst' ? maxLife : emitter.durationMs + maxLife)) return [];
  const period = 1000 / emitter.frequency;
  const first = emitter.mode === 'burst' ? 0 : Math.max(0, Math.floor((elapsed - maxLife) / period));
  const last = emitter.mode === 'burst' ? 0 : Math.min(Math.ceil(emitter.durationMs / period) - 1, Math.floor(elapsed / period));
  const samples: ParticleSprite[] = [];
  for (let emission = first; emission <= last; emission++) {
    const ageMs = elapsed - (emitter.mode === 'burst' ? 0 : emission * period);
    if (ageMs < 0 || ageMs >= maxLife) continue;
    for (let index = 0; index < emitter.count && samples.length < MAX_LIVE_PARTICLES; index++) {
      const id = emission * emitter.count + index;
      const random = createSeededRng(emitter.seed ^ Math.imul(id + 1, 0x9e3779b9));
      const variation = (spread: number) => 1 + (random() * 2 - 1) * spread;
      const angle = (emitter.directionDeg + (random() - 0.5) * emitter.spreadDeg) * (Math.PI / 180);
      const speed = emitter.speed * variation(emitter.speedVariation);
      const lifetimeMs = emitter.lifetimeMs * variation(emitter.lifetimeVariation);
      const sizeMultiplier = variation(emitter.sizeVariation);
      if (ageMs >= lifetimeMs) continue;
      const fraction = ageMs / lifetimeMs;
      const distance = speed * ageMs / 1000;
      samples.push({ id, ageMs, lifetimeMs, x: Math.cos(angle) * distance, y: Math.sin(angle) * distance,
        scale: emitter.size * sizeMultiplier * (1 + fraction * 0.4), opacity: Math.max(0, 1 - fraction) });
    }
  }
  return samples;
}
