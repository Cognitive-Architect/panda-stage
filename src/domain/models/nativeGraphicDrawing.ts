import { z } from 'zod';
import { FlaVectorContourSchema } from '../fla-shape-vector';

const coordinate = z.number().finite().min(-8192).max(8192);
const extent = z.number().finite().positive().max(8192);
const color = z.string().regex(/^#[0-9a-f]{6}$/iu);
export const NativeGraphicGeometrySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('rectangle'), x: coordinate, y: coordinate, width: extent, height: extent }),
  z.strictObject({ kind: z.literal('ellipse'), x: coordinate, y: coordinate, width: extent, height: extent }),
  z.strictObject({ kind: z.literal('pen'), contours: z.array(FlaVectorContourSchema).min(1).max(32).refine(rows =>
    rows.reduce((total, row) => total + row.commands.length, 0) <= 2048 && rows.every(row => row.commands[0]?.type === 'M' &&
      row.commands.length >= 2 && row.commands.slice(1).every(command => command.type !== 'M') &&
      row.commands.every((command, index) => command.type !== 'Z' || index === row.commands.length - 1) &&
      row.commands.every(command => Object.entries(command).every(([key, value]) =>
        key === 'type' || typeof value === 'number' && Math.abs(value) <= 8192))),
  '钢笔路径须有合法起点与坐标，单次最多 2048 个命令。') }),
]);
export const NativeGraphicDrawingSchema = z.strictObject({
  geometry: NativeGraphicGeometrySchema,
  fill: color.nullable(),
  stroke: z.strictObject({ color, width: z.number().finite().positive().max(128) }).nullable(),
  opacity: z.number().finite().min(0).max(1).default(1),
}).refine(shape => shape.fill !== null || shape.stroke !== null, '请为轮廓指定填充或描边。');
export type NativeGraphicDrawing = z.infer<typeof NativeGraphicDrawingSchema>;
export type NativeGraphicGeometry = z.infer<typeof NativeGraphicGeometrySchema>;
export const NativeGraphicPaintEditsSchema = z.array(z.enum(['fill', 'stroke-enabled', 'stroke-color', 'stroke-width'])).max(4);
export type NativeGraphicPaintEdit = z.infer<typeof NativeGraphicPaintEditsSchema>[number];
