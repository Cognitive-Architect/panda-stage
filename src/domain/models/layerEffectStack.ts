import type { AffineMatrix2D } from '../../shared/affine-matrix';
import type { CoverageMaskClip } from '../selectors/coverageMaskGeometry';
import { z } from 'zod';
import { AnimationCurveSchema, AnimationInterpolationSchema } from './animationKeys';

const n = (min: number, max: number) => z.number().finite().min(min).max(max);
const radius = n(0, 32);
const distance = n(-128, 128);
const angle = n(-360, 360);
const color = z.string().regex(/^#[\da-f]{6}$/iu);
export const StackBlendSchema = z.enum(['normal', 'multiply', 'screen', 'overlay', 'add']);
const localPoint = z.strictObject({ x: n(0, 1), y: n(0, 1) });
export const PathGlowSettingsSchema = z.strictObject({
  kind: z.literal('path-glow'), points: z.array(localPoint).min(2).max(64)
    .refine(points => points.some((point, i) => i > 0 && (point.x !== points[i - 1]!.x || point.y !== points[i - 1]!.y)), '路径须有长度。'),
  progress: n(0, 1), strength: n(0, 1), width: n(1, 32), radius, color,
});
export const PathGlowPhasesSchema = z.strictObject({
  startMs: z.number().int().nonnegative().safe(), fullMs: z.number().int().positive().safe(),
  fadeMs: z.number().int().positive().safe(), endMs: z.number().int().positive().safe(),
}).refine(input => input.startMs < input.fullMs && input.fullMs <= input.fadeMs && input.fadeMs < input.endMs,
  '起光、推进完成、收光、消失须按时间排列。');
export type PathGlowPhases = z.infer<typeof PathGlowPhasesSchema>;

export const LayerEffectSettingsSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('glow'), radius, color }),
  PathGlowSettingsSchema,
  z.strictObject({ kind: z.literal('outline'), radius, color }),
  z.strictObject({ kind: z.literal('blur'), radius }),
  z.strictObject({ kind: z.literal('feather'), radius }),
  z.strictObject({ kind: z.literal('silhouette'), color }),
  z.strictObject({ kind: z.literal('shadow'), radius, color, x: distance, y: distance, strength: n(0, 1) }),
  z.strictObject({ kind: z.literal('directional-blur'), radius, angle }),
  z.strictObject({ kind: z.literal('grade'), hue: angle, saturation: n(0, 4), brightness: n(0, 4), contrast: n(0, 4) }),
  z.strictObject({ kind: z.literal('ripple'), amplitude: radius, period: n(2, 240), phase: angle }),
  z.strictObject({ kind: z.literal('jitter'), amplitude: radius, seed: z.number().int().min(0).max(65535), phase: angle }),
  z.strictObject({ kind: z.literal('distort'), x: distance, y: distance, phase: angle }),
  z.strictObject({ kind: z.literal('blend'), mode: StackBlendSchema, strength: n(0, 1) }),
  ...(['afterimage', 'trail', 'motion-blur'] as const).map(kind => z.strictObject({
    kind: z.literal(kind), count: z.number().int().min(1).max(12), offsetMs: n(1, 2_000),
    intervalMs: n(1, 1_000), strength: n(0, 1), decay: n(0, 1), tint: z.boolean(), color,
  })),
]);
export const LayerEffectKeySchema = z.strictObject({
  property: z.string().min(1).max(40),
  timeMs: z.number().int().nonnegative().safe(),
  value: z.union([z.number().finite(), color, StackBlendSchema, z.boolean()]),
  interpolation: AnimationInterpolationSchema.default('linear'),
  curve: AnimationCurveSchema.optional(),
});
export const LayerEffectEntrySchema = z.strictObject({
  id: z.uuid(), enabled: z.boolean(), settings: LayerEffectSettingsSchema, keys: z.array(LayerEffectKeySchema).max(256).optional(),
  // Authored phase-anchor identities; the keys remain the sole render/evaluation input.
  pathGlowPhases: PathGlowPhasesSchema.optional(),
}).superRefine(({ settings, keys, pathGlowPhases }, ctx) => {
  if (pathGlowPhases && settings.kind !== 'path-glow') {
    ctx.addIssue({ code: 'custom', message: '四阶段时间仅属于局部路径光效。', path: ['pathGlowPhases'] });
  }
  const seen = new Set<string>();
  for (const [index, key] of (keys ?? []).entries()) {
    const id = `${key.property}:${key.timeMs}`;
    const valid = key.property === 'enabled' ? typeof key.value === 'boolean' :
      key.property !== 'kind' && key.property in settings &&
      LayerEffectSettingsSchema.safeParse({ ...settings, [key.property]: key.value }).success;
    if (!valid || seen.has(id)) {
      ctx.addIssue({ code: 'custom', message: '关键帧必须属于效果自身的参数，且同一参数同一时刻只能有一个键。', path: ['keys', index] });
    }
    seen.add(id);
  }
});
export const LayerEffectStackSchema = z.array(LayerEffectEntrySchema).max(16)
  .refine(entries => new Set(entries.map(entry => entry.id)).size === entries.length)
  .refine(entries => entries.reduce((total, entry) => total + ('count' in entry.settings ? entry.settings.count : 0), 0) <= 24,
    '同一图层的历史采样总数不能超过 24。');
export type LayerEffectSettings = z.infer<typeof LayerEffectSettingsSchema>;
export type LayerEffectEntry = z.infer<typeof LayerEffectEntrySchema>;
export type LayerEffectKey = z.infer<typeof LayerEffectKeySchema>;
export type EvaluatedLayerEffect = { id: string; settings: LayerEffectSettings; coverage?: { clip: CoverageMaskClip; local: AffineMatrix2D } };

export const orderedEffectDefaults: Record<LayerEffectSettings['kind'], LayerEffectSettings> = {
  'path-glow': { kind: 'path-glow', points: [{ x: .2, y: .2 }, { x: .5, y: .5 }, { x: .8, y: .7 }], progress: 0, strength: 0, width: 3, radius: 8, color: '#ffdc65' },
  glow: { kind: 'glow', radius: 6, color: '#ffe172' }, outline: { kind: 'outline', radius: 3, color: '#202020' },
  blur: { kind: 'blur', radius: 4 }, feather: { kind: 'feather', radius: 4 }, silhouette: { kind: 'silhouette', color: '#49345c' },
  shadow: { kind: 'shadow', x: 8, y: 8, radius: 8, color: '#18151e', strength: 0.6 },
  'directional-blur': { kind: 'directional-blur', radius: 8, angle: 20 },
  grade: { kind: 'grade', hue: 0, saturation: 1.3, brightness: 1, contrast: 1.1 },
  ripple: { kind: 'ripple', amplitude: 6, period: 32, phase: 0 }, jitter: { kind: 'jitter', amplitude: 6, seed: 42, phase: 0 },
  distort: { kind: 'distort', x: 8, y: 4, phase: 0 }, blend: { kind: 'blend', mode: 'overlay', strength: 0.65 },
  afterimage: { kind: 'afterimage', count: 4, offsetMs: 83, intervalMs: 83, strength: 0.6, decay: 0.68, tint: true, color: '#96b9ff' },
  trail: { kind: 'trail', count: 8, offsetMs: 42, intervalMs: 42, strength: 0.44, decay: 0.78, tint: false, color: '#b5e9ff' },
  'motion-blur': { kind: 'motion-blur', count: 5, offsetMs: 8, intervalMs: 8, strength: 0.27, decay: 0.82, tint: false, color: '#ffffff' },
};
