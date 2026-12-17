import type { CompositionDefinition } from '../models/composition';
import type { Layer } from '../models/layer';
import type { Shot } from '../models/shot';
import { compositionClockBounds, sampleCompositionSource, type CompositionClockDirection } from '../composition-source-time';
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
  let continuous = false;
  let direction: CompositionClockDirection = 1;
  const samples = steps.map(({ layer, definition, content, parentDurationMs }) => {
    const sample = time >= 0 && (time < parentDurationMs || (time === parentDurationMs && direction < 0)) ? sampleCompositionSource(content.durationMs, project.fps, time, layer.compositionTiming,
      !continuous && layer.compositionTiming ? 'frame-sample' : 'continuous', direction) : undefined;
    if (sample) direction = sample.direction;
    continuous ||= Boolean(layer.compositionTiming);
    const entry = { layerId: layer.id, definitionId: definition.id, contentId: content.id, parentTimeMs: Number.isFinite(time) ? time : null,
      sourceTimeMs: sample?.sourceTimeMs ?? null, frameIndex: sample?.frameIndex ?? null, pass: sample?.pass ?? null, holding: sample?.holding ?? false };
    time = sample?.clockTimeMs ?? NaN;
    return entry;
  });
  return { shotId, path: [...path], visible: Number.isFinite(time), samples };
}

export function locateCompositionSourceFrame(project: Project, shotId: string, path: readonly string[],
  frameIndex: number, passes: readonly number[]) {
  const steps = compositionPath(project, shotId, path);
  if (steps.length !== passes.length || !Number.isInteger(frameIndex) || frameIndex < 0)
    throw new Error('请为路径上的每次出现指定轮次和有效帧号。');
  // Carry the whole terminal frame window back through the affine clocks.
  // A legal frame may only be partially visible, with its midpoint outside
  // the parent Shot or an ancestor's trim.
  let from = frameIndex * 1000 / project.fps;
  let to = (frameIndex + 1) * 1000 / project.fps;
  const unavailable = () => new Error('所选帧或轮次没有出现在这条合成路径中。未更改任何内容。');
  for (let i = steps.length - 1; i >= 0; i--) {
    const { layer, content, parentDurationMs } = steps[i]!;
    const timing = layer.compositionTiming, pass = passes[i]!;
    const range = compositionClockBounds(content.durationMs, project.fps, timing);
    if (!range || !Number.isInteger(pass) || pass < 0 || (!timing?.loop && pass !== 0) ||
        (timing?.passes !== undefined && pass >= timing.passes)) throw unavailable();
    from = Math.max(from, range.start);
    to = Math.min(to, range.end);
    if (to <= from) throw unavailable();
    const rate = timing?.rate ?? 1;
    const passStart = (timing?.startMs ?? 0) + pass * range.span / rate;
    const invert = (time: number) => passStart + (timing?.reverse ? range.end - time : time - range.start) / rate;
    const a = invert(from), b = invert(to);
    from = Math.max(0, Math.min(a, b));
    to = Math.min(parentDurationMs, Math.max(a, b));
    if (to <= from) throw unavailable();
  }
  const result = observeCompositionPath(project, shotId, from + (to - from) / 2, path);
  if (result.samples.at(-1)?.frameIndex !== frameIndex || result.samples.some((row, i) => row.pass !== passes[i] || row.holding))
    throw unavailable();
  return result;
}
