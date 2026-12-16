import type { CompositionDefinition } from '../models/composition';
import type { Layer } from '../models/layer';
import type { Shot } from '../models/shot';
import { parentTimeForCompositionSample, sampleCompositionSource } from '../composition-source-time';
import type { Project } from '../models/project';
import { effectiveCompositionContent } from './CompositionParameterService';

function compositionPath(project: Project, shotId: string, path: readonly string[]) {
  const root = project.shots.find(candidate => candidate.id === shotId) ??
    project.compositions?.find(item => item.content.id === shotId)?.content;
  if (!root || !path.length) throw new Error('合成出现路径或外层镜头已失效。');
  let shot: Shot = root;
  const steps: Array<{ layer: Layer; definition: CompositionDefinition; content: Shot; parentDurationMs: number }> = [];
  for (const id of path) {
    const layer = shot.layers.find(item => item.id === id);
    const definitionId = layer?.source.kind === 'composition' ? layer.source.compositionId : null;
    const definition = project.compositions?.find(item => item.id === definitionId);
    if (!layer || !definition) throw new Error('合成出现路径已失效；请从当前实例重新定位。');
    const content = effectiveCompositionContent(project, definition, layer).content;
    steps.push({ layer, definition, content, parentDurationMs: shot.durationMs });
    shot = content;
  }
  return steps;
}

export function observeCompositionPath(project: Project, shotId: string, timeMs: number, path: readonly string[]) {
  const steps = compositionPath(project, shotId, path);
  let time = timeMs;
  const samples = steps.map(({ layer, definition, content, parentDurationMs }) => {
    const sample = time >= 0 && time < parentDurationMs ? sampleCompositionSource(content.durationMs, project.fps, time, layer.compositionTiming) : undefined;
    const entry = { layerId: layer.id, definitionId: definition.id, contentId: content.id, parentTimeMs: Number.isFinite(time) ? time : null,
      sourceTimeMs: sample?.sourceTimeMs ?? null, frameIndex: sample?.frameIndex ?? null, pass: sample?.pass ?? null, holding: sample?.holding ?? false };
    time = sample?.sourceTimeMs ?? NaN;
    return entry;
  });
  return { shotId, path: [...path], visible: Number.isFinite(time), samples };
}

export function locateCompositionSourceFrame(project: Project, shotId: string, path: readonly string[],
  frameIndex: number, passes: readonly number[]) {
  const steps = compositionPath(project, shotId, path);
  if (steps.length !== passes.length || !Number.isInteger(frameIndex) || frameIndex < 0)
    throw new Error('请为路径上的每次出现指定轮次和有效帧号。');
  // Invert the center of the requested terminal frame so no half-open seam can round into the wrong pass.
  let time = (frameIndex + 0.5) * 1000 / project.fps;
  const terminal = steps.at(-1)!;
  if (frameIndex * 1000 / project.fps < terminal.content.durationMs) time = Math.min(time, terminal.content.durationMs - 0.0000001);
  for (let i = steps.length - 1; i >= 0; i--) {
    const { layer, content, parentDurationMs } = steps[i]!;
    const parent = parentTimeForCompositionSample(content.durationMs, project.fps, time, passes[i]!, layer.compositionTiming);
    if (parent === undefined || parent < 0 || parent >= parentDurationMs)
      throw new Error('所选帧或轮次没有出现在这条合成路径中。未更改任何内容。');
    time = parent;
  }
  return observeCompositionPath(project, shotId, time, path);
}
