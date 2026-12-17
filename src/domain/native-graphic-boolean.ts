import paper from 'paper/dist/paper-core';
import { FlaEditableShapeRegionSchema, commandsToSvgPathD, computeFlaShapeRegionBounds,
  parseSvgPathCommands, type FlaEditableShapeRegion, type FlaVectorContour } from './fla-shape-vector';
import { z } from 'zod';

export const NativeGraphicBooleanOperationSchema = z.enum(['union', 'difference', 'intersect', 'exclude']);
export type NativeGraphicBooleanOperation = z.infer<typeof NativeGraphicBooleanOperationSchema>;
const MAX_INPUT_COMMANDS = 2_048;
const MAX_OUTPUT_COMMANDS = 8_192;

function closedContours(path: string): FlaVectorContour[] {
  const contours: FlaVectorContour[] = [];
  let commands: FlaVectorContour['commands'] = [];
  for (const command of parseSvgPathCommands(path)) {
    if (command.type === 'M' && commands.length) {
      contours.push({ closed: commands.at(-1)?.type === 'Z', commands });
      commands = [];
    }
    commands.push(command);
  }
  if (commands.length) contours.push({ closed: commands.at(-1)?.type === 'Z', commands });
  return contours.filter(row => row.closed && row.commands.length > 2);
}

export function computeNativeGraphicBoolean(
  a: readonly FlaEditableShapeRegion[], b: readonly FlaEditableShapeRegion[], operation: NativeGraphicBooleanOperation,
): FlaEditableShapeRegion[] {
  const count = [...a, ...b].reduce((sum, region) => sum + region.contours.reduce((n, contour) => n + contour.commands.length, 0), 0);
  if (!a.length || !b.length || count > MAX_INPUT_COMMANDS || a.length + b.length > 32) {
    throw new Error('请选择两个有原生填充轮廓且合计不超过 2048 个命令的图形。');
  }
  const regions = [...a, ...b];
  if (regions.some(region => region.fill.kind !== 'solid' || region.fill.opacity === 0 ||
    region.contours.some(contour => !contour.closed || contour.commands.at(-1)?.type !== 'Z'))) {
    throw new Error('布尔运算需要闭合的实色填充轮廓；请先闭合路径，或移除不支持的渐变／外部填充。');
  }
  const scope = new paper.PaperScope();
  scope.setup(new scope.Size(1, 1));
  try {
    const make = (region: FlaEditableShapeRegion) => {
      const item = new scope.CompoundPath({ pathData: region.contours.map(row => commandsToSvgPathD(row.commands)).join(' '), insert: false });
      item.fillRule = region.fill.fillRule;
      return item as paper.PathItem;
    };
    const union = (items: readonly FlaEditableShapeRegion[]) => items.slice(1).reduce((result, region) =>
      result.unite(make(region), { insert: false }), make(items[0]!));
    const filled = (item: paper.PathItem, template: FlaEditableShapeRegion, ref: string) => {
      if (item.isEmpty() || !item.pathData || ((item instanceof scope.Path || item instanceof scope.CompoundPath) && Math.abs(item.area) < 1e-7)) return [];
      const contours = closedContours(item.pathData);
      if (!contours.length) return [];
      const stroke = template.strokes[0];
      const region = FlaEditableShapeRegionSchema.parse({ ...template, regionRef: ref,
        fill: { ...template.fill, fillRule: 'nonzero' }, contours,
        strokes: stroke ? contours.map(row => ({ ...stroke, commands: row.commands, closed: row.closed })) : [],
      });
      return [{ ...region, bounds: computeFlaShapeRegionBounds(region) }];
    };
    const left = union(a), right = union(b);
    let output: FlaEditableShapeRegion[];
    if (operation === 'union') {
      // Preserve left paint on overlap and right paint only on the newly covered area.
      output = [...a, ...b.flatMap((region, index) => filled(make(region).subtract(left, { insert: false }), region, `boolean-right-${index}`))];
    } else if (operation === 'intersect') {
      output = a.flatMap(region => filled(make(region).intersect(right, { insert: false }), region, region.regionRef));
    } else {
      output = a.flatMap(region => filled(make(region).subtract(right, { insert: false }), region, region.regionRef));
      if (operation === 'exclude') output.push(...b.flatMap((region, index) =>
        filled(make(region).subtract(left, { insert: false }), region, `boolean-right-${index}`)));
    }
    if (output.reduce((sum, region) => sum + region.contours.reduce((n, row) => n + row.commands.length, 0), 0) > MAX_OUTPUT_COMMANDS) {
      throw new Error('运算产生的轮廓太复杂，原图未改；请简化源图形后重试。');
    }
    return output;
  } finally {
    scope.project.remove();
  }
}
