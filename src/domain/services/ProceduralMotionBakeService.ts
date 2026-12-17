import { sampleUnbakedProceduralController } from '../layer-procedural-motion';
import { frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { ProceduralBakeKeySchema, ProceduralBakeRangeSchema, type ProceduralBakeKey } from '../models/layerProceduralMotion';
import type { Project } from '../models/project';
import { LayerService } from './LayerService';
import { bakeControllerRangeToKeyframes, restoreCharacterControllerRange } from './CharacterControllerService';

function sourceLayer(project: Project, shotId: string, layerId: string) {
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === layerId);
  if (!shot || !layer || layer.locked) throw new Error('目标镜头或图层不可编辑。');
  return { shot, layer };
}

export function bakeLayerMotionRange(project: Project, input: {
  shotId: string; layerId: string; startMs: number; endMs: number; proceduralIds: readonly string[]; characterControllerIds?: readonly string[];
}) {
  const { shot, layer } = sourceLayer(project, input.shotId, input.layerId);
  if (!Number.isSafeInteger(input.startMs) || !Number.isSafeInteger(input.endMs) ||
      input.startMs < 0 || input.endMs <= input.startMs || input.endMs > shot.durationMs ||
      (input.proceduralIds.length === 0 && !input.characterControllerIds?.length)) throw new Error('请选择镜头内的有效区间与要烘焙的控制器。');
  const selected = new Set(input.proceduralIds);
  const authored = layer.proceduralMotion ?? [];
  if ([...selected].some(id => !authored.some(row => row.id === id && row.enabled))) throw new Error('请选择现有且已启用的动作控制器。');
  let keyCount = 0;
  const ranges: { controllerId: string; startMs: number; endMs: number; keyCount: number }[] = [];
  const controllers = authored.map(controller => {
    if (!selected.has(controller.id)) return controller;
    const startMs = Math.max(input.startMs, controller.startMs), endMs = Math.min(input.endMs, controller.endMs);
    if (endMs <= startMs) return controller;
    const bakes = controller.bakedRanges ?? [];
    if (bakes.some(range => range.startMs <= endMs && startMs <= range.endMs &&
      (range.startMs !== startMs || range.endMs !== endMs))) throw new Error('与已有烘焙片段部分重叠。请先还原那段，或用相同起止点重新生成。');
    const from = frameIndexForTimeMs(startMs), to = frameIndexForTimeMs(endMs);
    if (to - from > 1197) throw new Error('单段最多烘焙 1200 个关键帧，请缩短选区。');
    const times = new Set([startMs, endMs]);
    for (const edge of authored.flatMap(row => [row.startMs, row.endMs]))
      if (edge > startMs && edge < endMs) times.add(edge);
    for (let i = from; i <= to; i++) {
      const t = frameTimeMs(i);
      if (t > startMs && t < endMs) times.add(t);
    }
    if (times.size > 1200) throw new Error('采样包含过多关键帧，请缩短选区。');
    const keys = [...times].sort((a, b) => a - b).map(timeMs => sampleUnbakedProceduralController(controller, timeMs));
    const next = ProceduralBakeRangeSchema.parse({ startMs, endMs, keys });
    keyCount += keys.length;
    ranges.push({ controllerId: controller.id, startMs, endMs, keyCount: keys.length });
    return { ...controller, bakedRanges: [...bakes.filter(row => row.startMs !== startMs), next].sort((a, b) => a.startMs - b.startMs) };
  });
  const service = new LayerService();
  let next = ranges.length ? service.setProceduralMotion(project, input.shotId, input.layerId, controllers) : project;
  for (const controllerId of new Set(input.characterControllerIds ?? [])) {
    const baked = bakeControllerRangeToKeyframes(next, input.shotId, input.layerId, controllerId, input.startMs, input.endMs);
    next = baked.project;
    keyCount += baked.bakedKeyCount;
    ranges.push({ controllerId, startMs: baked.rangeStartMs, endMs: baked.rangeEndMs, keyCount: baked.bakedKeyCount });
  }
  if (next === project) throw new Error('所选区间内没有可烘焙的控制器。');
  return { project: next, keyCount, ranges };
}

export function editLayerMotionBake(project: Project, input: {
  shotId: string; layerId: string; controllerId: string; startMs: number; key?: ProceduralBakeKey; legacyExpressionIds?: readonly string[];
}) {
  const { layer } = sourceLayer(project, input.shotId, input.layerId);
  const target = layer.proceduralMotion?.find(row => row.id === input.controllerId);
  const range = target?.bakedRanges?.find(row => row.startMs === input.startMs);
  if (!range && !input.key && layer.controllerUnboundRanges?.some(row =>
    row.controllerId === input.controllerId && row.startMs === input.startMs))
    return restoreCharacterControllerRange(project, input.shotId, input.layerId, input.controllerId, input.startMs, undefined, input.legacyExpressionIds);
  if (!target || !range) throw new Error('找不到指定的烘焙片段。');
  const key = input.key && ProceduralBakeKeySchema.parse(input.key);
  if (key && !range.keys.some(row => row.timeMs === key.timeMs)) throw new Error('只能更新此烘焙片段中已存在的关键帧。');
  const bakedRanges = target.bakedRanges!.flatMap(row => row !== range ? [row]
    : key ? [{ ...row, keys: row.keys.map(sample => sample.timeMs === key.timeMs ? key : sample) }] : []);
  return new LayerService().setProceduralMotion(project, input.shotId, input.layerId, layer.proceduralMotion!.map(row =>
    row !== target ? row : { ...row, bakedRanges: bakedRanges.length ? bakedRanges : undefined }));
}
