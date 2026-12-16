import { z } from 'zod';

export const MAX_LIVE_PARTICLES = 512;
const ms = z.number().int().nonnegative().max(120_000);
const unit = z.number().finite().min(0).max(1);

export const ParticleEmitterSchema = z.strictObject({
  mode: z.enum(['burst', 'continuous']),
  count: z.number().int().min(1).max(256),
  frequency: z.number().finite().min(0.1).max(60),
  directionDeg: z.number().finite().min(-360).max(360),
  spreadDeg: z.number().finite().min(0).max(360),
  speed: z.number().finite().min(0).max(4_000),
  speedVariation: unit,
  startMs: z.number().int().nonnegative().safe(),
  delayMs: ms,
  durationMs: ms.min(1),
  lifetimeMs: ms.min(1),
  lifetimeVariation: unit.max(0.95),
  size: z.number().finite().min(0.01).max(8),
  sizeVariation: unit.max(0.95),
  seed: z.number().int().min(0).max(0xffff_ffff),
  end: z.enum(['drain', 'cut']),
}).superRefine((value, ctx) => {
  const overlap = value.mode === 'burst' ? 1 : Math.min(Math.ceil(value.durationMs * value.frequency / 1000),
    Math.ceil(value.lifetimeMs * (1 + value.lifetimeVariation) * value.frequency / 1000) + 1);
  if (overlap * value.count > MAX_LIVE_PARTICLES) {
    ctx.addIssue({ code: 'custom', path: ['count'], message: '同屏粒子不能超过 512；请降低数量、频率或寿命。' });
  }
});
export type ParticleEmitter = z.infer<typeof ParticleEmitterSchema>;
export const DEFAULT_PARTICLE_EMITTER: Readonly<ParticleEmitter> = Object.freeze({
  mode: 'burst', count: 12, frequency: 4, directionDeg: -90, spreadDeg: 135, speed: 220,
  speedVariation: 0.35, startMs: 0, delayMs: 0, durationMs: 1800, lifetimeMs: 900, lifetimeVariation: 0.2,
  size: 0.25, sizeVariation: 0.3, seed: 42, end: 'drain',
});
