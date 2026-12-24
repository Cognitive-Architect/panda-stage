import { z } from 'zod';
import { isValidFrameTime } from '../timeline/frame-grid';

const coordinate = z.number().finite().min(-100_000).max(100_000);
const point = z.strictObject({ x: coordinate, y: coordinate });
export const ProceduralBakeKeySchema = z.strictObject({
  timeMs: z.number().int().nonnegative(),
  x: coordinate, y: coordinate, amount: z.number().finite().min(-1).max(1),
});
export const ProceduralBakeRangeSchema = z.strictObject({
  startMs: z.number().int().nonnegative(), endMs: z.number().int().positive(),
  keys: z.array(ProceduralBakeKeySchema).min(2).max(1200),
}).refine(range => range.endMs > range.startMs && range.keys[0]?.timeMs === range.startMs &&
  range.keys.at(-1)?.timeMs === range.endMs && range.keys.every((key, i) => i === 0 || key.timeMs > range.keys[i - 1]!.timeMs),
  '烘焙增加的关键帧须按时间排序并覆盖精确区间。');
export type ProceduralBakeKey = z.infer<typeof ProceduralBakeKeySchema>;
const range = {
  id: z.uuid(),
  enabled: z.boolean().default(true),
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().positive(),
  strength: z.number().finite().min(0).max(1).default(1),
  bakedRanges: z.array(ProceduralBakeRangeSchema).max(12).optional(),
};
export const LayerProceduralControllerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...range, kind: z.literal('path'), speed: z.enum(['constant', 'ease-in-out']).default('constant'),
    curve: z.strictObject({ p0: point, p1: point, p2: point, p3: point }),
    repeat: z.strictObject({ periodFrames: z.number().int().min(2).max(240), phaseFrames: z.number().int().nonnegative() })
      .refine(row => row.phaseFrames < row.periodFrames, '错峰帧须小于周期。').optional() }),
  z.strictObject({ ...range, kind: z.literal('contact'), anchor: point }),
  z.strictObject({ ...range, kind: z.literal('spring'), displacement: point,
    cycles: z.number().finite().min(0.5).max(5), decay: z.number().finite().min(0).max(12) }),
  z.strictObject({ ...range, kind: z.literal('squash'), squeeze: z.number().finite().min(-0.6).max(0.8), pivot: point }),
]).refine(controller => controller.endMs > controller.startMs, '结束时间须晚于起点。')
  .refine(controller => controller.kind !== 'path' || !controller.repeat ||
    (controller.curve.p0.x === controller.curve.p3.x && controller.curve.p0.y === controller.curve.p3.y &&
      isValidFrameTime(controller.startMs) && isValidFrameTime(controller.endMs) &&
      (controller.bakedRanges ?? []).every(row => row.startMs >= controller.startMs && row.endMs <= controller.endMs)),
    '持续重复需要闭合路径、正式帧网格及控制器内烘焙区间。')
  .refine(controller => (controller.bakedRanges ?? []).every((row, index, list) =>
    index === 0 || row.startMs > list[index - 1]!.endMs), '烘焙区间须按时间排序且不能重叠。');

export const LayerProceduralControllersSchema = z.array(LayerProceduralControllerSchema).max(12)
  .refine(controllers => new Set(controllers.map(row => row.id)).size === controllers.length, '控制器身份不可重复。');
export type LayerProceduralController = z.infer<typeof LayerProceduralControllerSchema>;
