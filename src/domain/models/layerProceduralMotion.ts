import { z } from 'zod';

const range = {
  id: z.uuid(),
  enabled: z.boolean().default(true),
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().positive(),
  strength: z.number().finite().min(0).max(1).default(1),
};
const coordinate = z.number().finite().min(-100_000).max(100_000);
const point = z.strictObject({ x: coordinate, y: coordinate });
export const LayerProceduralControllerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...range, kind: z.literal('path'), speed: z.enum(['constant', 'ease-in-out']).default('constant'),
    curve: z.strictObject({ p0: point, p1: point, p2: point, p3: point }) }),
  z.strictObject({ ...range, kind: z.literal('contact'), anchor: point }),
  z.strictObject({ ...range, kind: z.literal('spring'), displacement: point,
    cycles: z.number().finite().min(0.5).max(5), decay: z.number().finite().min(0).max(12) }),
  z.strictObject({ ...range, kind: z.literal('squash'), squeeze: z.number().finite().min(-0.6).max(0.8), pivot: point }),
]).refine(controller => controller.endMs > controller.startMs, '结束时间须晚于起点。');

export const LayerProceduralControllersSchema = z.array(LayerProceduralControllerSchema).max(12)
  .refine(controllers => new Set(controllers.map(row => row.id)).size === controllers.length, '控制器身份不可重复。');
export type LayerProceduralController = z.infer<typeof LayerProceduralControllerSchema>;
