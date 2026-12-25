import { z } from 'zod';
import { AnimationCurveSchema, AnimationInterpolationSchema } from './animationKeys';
import { EffectDriverSchema, effectDriverTime } from './effectCue';
import type { Shot } from './shot';

export const MAX_LIVE_PARTICLES = 512;
const ms = z.number().int().nonnegative().max(120_000);
const unit = z.number().finite().min(0).max(1);

const distance = z.number().finite().min(0).max(4_000);
const xy = z.strictObject({ x: z.number().finite().min(-4_000).max(4_000), y: z.number().finite().min(-4_000).max(4_000) });
export const ParticleEmissionShapeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('point') }),
  z.strictObject({ kind: z.literal('line'), from: xy, to: xy }),
  z.strictObject({ kind: z.literal('rectangle'), width: distance, height: distance }),
  z.strictObject({ kind: z.literal('circle'), radius: distance }),
  z.strictObject({ kind: z.literal('fan'), radius: distance, arc: z.number().finite().min(0).max(360) }),
  z.strictObject({ kind: z.literal('path'), points: z.array(xy).min(2).max(32) }),
]);
export const ParticleAnchorSchema = z.strictObject({ layerId: z.uuid(), offset: xy.optional(),
  target: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('object') }),
    z.strictObject({ kind: z.literal('part'), partId: z.string().min(1) }),
    z.strictObject({ kind: z.literal('bone'), boneId: z.string().min(1) }),
    z.strictObject({ kind: z.literal('parameter'), parameterId: z.uuid() }),
    z.strictObject({ kind: z.literal('graphic'), identityPath: z.array(z.string().min(1)).min(1).max(32) }),
  ]),
});
const color = z.string().regex(/^#[0-9a-f]{6}$/iu);
const motion = z.number().finite().min(-4000).max(4000);
const envelope = (value: z.ZodNumber, time: z.ZodNumber) => z.array(z.strictObject({
  time, value, interpolation: AnimationInterpolationSchema.default('linear'), curve: AnimationCurveSchema.optional(),
})).min(1).max(64).refine(keys => keys.every((key, index) => index === 0 || keys[index - 1]!.time < key.time), '曲线关键点须按时间升序排列。');
export const ParticleAppearanceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('texture') }),
  z.strictObject({ kind: z.literal('sequence'), assetIds: z.array(z.uuid()).min(1).max(128),
    fps: z.number().finite().min(1).max(60), playback: z.enum(['loop', 'hold']) }),
  z.strictObject({ kind: z.literal('graphic'), animationId: z.uuid(), playback: z.enum(['loop', 'hold']) }),
  z.strictObject({ kind: z.literal('disc'), color }),
  z.strictObject({ kind: z.literal('square'), color }),
  z.strictObject({ kind: z.literal('streak'), color }),
]);
export const ParticleBlendSchema = z.enum(['source-over', 'lighter', 'screen', 'multiply']);
export type ParticleBlend = z.infer<typeof ParticleBlendSchema>;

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
  space: z.enum(['world', 'local']).optional(),
  anchor: ParticleAnchorSchema.optional(),
  driver: EffectDriverSchema.optional(),
  shape: ParticleEmissionShapeSchema.optional(),
  schedule: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('periodic'), periodMs: ms.min(1), repeats: z.number().int().min(1).max(512) }),
    z.strictObject({ kind: z.literal('specific'), timesMs: z.array(ms).min(1).max(512).refine(times => times.every((time, index) => !index || times[index - 1]! < time)) }),
  ]).optional(),
  frequencyKeys: envelope(z.number().finite().min(0).max(60), ms).optional(),
  lifeKeys: envelope(z.number().finite().min(0.05).max(3), ms).optional(),
  speedKeys: envelope(distance, ms).optional(),
  directionKeys: envelope(z.number().finite().min(-360).max(360), ms).optional(),
  gravityKeys: envelope(motion, ms).optional(),
  sizeKeys: envelope(z.number().finite().min(0).max(4), unit).optional(),
  opacityKeys: envelope(unit, unit).optional(),
  rotationKeys: envelope(z.number().finite().min(-720).max(720), unit).optional(),
  acceleration: motion.optional(), gravity: motion.optional(), drag: z.number().finite().min(0).max(20).optional(),
  spin: motion.optional(), faceVelocity: z.boolean().optional(),
  blend: ParticleBlendSchema.optional(), appearance: ParticleAppearanceSchema.optional(),
  blendKeys: z.array(z.strictObject({ time: ms, value: ParticleBlendSchema })).min(1).max(64)
    .refine(keys => keys.every((key, index) => index === 0 || keys[index - 1]!.time < key.time),
      '混合关键点须按时间升序排列。').optional(),
  colorKeys: z.array(z.strictObject({ time: unit, color, interpolation: AnimationInterpolationSchema.default('linear') }))
    .min(1).max(64).refine(keys => keys.every((key, index) => !index || keys[index - 1]!.time < key.time)).optional(),
}).superRefine((value, ctx) => {
  const frequency = Math.max(value.frequency, ...(value.frequencyKeys?.map(key => key.value) ?? []));
  const life = value.lifetimeMs * (1 + value.lifetimeVariation) * Math.max(1, ...(value.lifeKeys?.map(key => key.value) ?? []));
  const scheduledOverlap = value.schedule?.kind === 'periodic' ? Math.min(value.schedule.repeats, Math.ceil(life / value.schedule.periodMs) + 1)
    : value.schedule?.kind === 'specific' ? value.schedule.timesMs.reduce((most, time, i, all) => Math.max(most,
      all.slice(i).filter(other => other - time < life).length), 0) : undefined;
  const overlap = scheduledOverlap ?? (value.mode === 'burst' ? 1 : Math.min(1 + Math.ceil(value.durationMs * frequency / 1000),
    Math.ceil(life * frequency / 1000) + 1));
  if (overlap * value.count > MAX_LIVE_PARTICLES) {
    ctx.addIssue({ code: 'custom', path: ['count'], message: '同屏粒子不能超过 512；请降低数量、频率或寿命。' });
  }
});
export type ParticleEmitter = z.infer<typeof ParticleEmitterSchema>;
export const GEOMETRIC_PARTICLE_SIZE = 48;
export function isGeometricParticleAppearance(appearance: ParticleEmitter['appearance']) {
  return appearance?.kind === 'disc' || appearance?.kind === 'square' || appearance?.kind === 'streak';
}
export const DEFAULT_PARTICLE_EMITTER: Readonly<ParticleEmitter> = Object.freeze({
  mode: 'burst', count: 12, frequency: 4, directionDeg: -90, spreadDeg: 135, speed: 220,
  speedVariation: 0.35, startMs: 0, delayMs: 0, durationMs: 1800, lifetimeMs: 900, lifetimeVariation: 0.2,
  size: 0.25, sizeVariation: 0.3, seed: 42, end: 'drain',
});


/** The formal particle sampler reads these recording clocks even when an
 * ordinary bitmap emitter has no EffectCue. */
export function hasAudioDrivenParticleClock(shot: Pick<Shot, 'layers'>): boolean {
  return shot.layers.some(layer => layer.particleEmitter?.driver?.kind === 'audio');
}

/** A Part-local edit does not own separate emitters attached to those native
 * Parts. Body/other Part anchors are outside this exact reverse dependency. */
export function findParticleAnchoredToParts(shot: Pick<Shot, 'layers'>, layerId: string, movingPartIds: ReadonlySet<string>) {
  return shot.layers.find(layer => {
    const anchor = layer.particleEmitter?.anchor;
    return anchor?.layerId === layerId && anchor.target.kind === 'part' && movingPartIds.has(anchor.target.partId);
  });
}

/** Standalone emitters evaluate a native driver even without an EffectCue. */
export function assertUnchangedParticleDriverClocks(before: Shot, after: Shot, operationLabel: string) {
  for (const layer of before.layers) {
    const driver = layer.particleEmitter?.driver;
    if (driver && effectDriverTime(before, driver) !== effectDriverTime(after, driver))
      throw new Error(`${operationLabel}会改变未授权粒子发射器「${layer.name}」的时间驱动，需单独确认。`);
  }
}
