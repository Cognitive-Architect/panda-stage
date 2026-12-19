import { applyPresetEvents } from './applyPresetEvents';
import type { VisibilityEvent } from '../models/timeline-event';
import { resolveVideoReferenceFrame } from '../../shared/fla-video-clock';
import { evaluatedLayerWorldMatrix } from '../layer-parent-space';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { EnsembleReferenceInputSchema, type EnsembleReference, type EnsembleReferenceInput } from '../models/ensembleReference';
import type { Project, Shot } from '../models';
import { LayerService } from '../services/LayerService';
import { LayerMotionService } from '../services/LayerMotionService';
import { frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';

export function planEnsembleReference(project: Project, raw: EnsembleReferenceInput, slots: ReadonlyMap<string, string>, actors: ReadonlySet<string>) {
  const input = EnsembleReferenceInputSchema.parse(raw);
  const video = project.assets.find(asset => asset.id === input.assetId);
  if (video?.kind !== 'video' || video.sha256 !== input.expectedSha256) throw Error('参考片已变更或缺少可信版本，请重新选片。');
  if (input.lastFrame < input.firstFrame || input.lastFrame - input.firstFrame >= 144) throw Error('请选择最多 144 个原帧的参考片段。');
  const times = Array.from({ length: input.lastFrame - input.firstFrame + 1 }, (_, index) =>
    resolveVideoReferenceFrame(video.videoTiming, { sampleIndex: input.firstFrame + index }));
  if (times.some(frame => !frame)) throw Error('原片索引超出实际可回看的范围。');
  const inRange = (frame: number) => frame >= input.firstFrame && frame <= input.lastFrame;
  const identified = new Set(input.subjects.map(subject => subject.layerId));
  if (identified.size !== input.subjects.length || input.subjects.length !== slots.size ||
    input.subjects.some(subject => !slots.has(subject.layerId) || !inRange(subject.regionFrame) || subject.marks.some(mark => !inRange(mark.frame))) ||
    input.primaryLayerId && !actors.has(input.primaryLayerId)) throw Error('请为每个选定演员及道具分别圈定同一片段内的区域。');
  for (const frame of input.handoffFrames) {
    if (!inRange(frame) || input.subjects.filter(subject => actors.has(subject.layerId) &&
      subject.marks.some(mark => mark.frame === frame && mark.kind === 'point')).length < 2 ||
      !input.subjects.some(subject => !actors.has(subject.layerId) && subject.marks.some(mark => mark.frame === frame && mark.kind === 'point'))) {
      throw Error('交接帧需在双方及道具上各标一个可见握点。');
    }
  }
  const reference: EnsembleReference = {
    projectId: project.id,
    source: { selection: { kind: 'video', assetId: video.id, startMs: times[0]!.sourceTimeMs, sampleIndex: input.firstFrame },
      sourceHashes: [video.sha256], firstFrame: input.firstFrame, lastFrame: input.lastFrame },
    ...(input.primaryLayerId ? { primarySlot: slots.get(input.primaryLayerId)! } : {}),
    frameTimesMs: times.map(frame => frame!.sourceTimeMs),
    subjects: input.subjects.map(({ layerId, ...subject }) => ({ ...subject, slot: slots.get(layerId)! })),
    handoffFrames: input.handoffFrames,
  };
  return reference;
}

export function applyEnsemblePartnerTargets(project: Project, shot: Shot, reference: EnsembleReference, startMs: number,
  fps: number, tempo: number, spacing: number, primaryLayerId: string | undefined, roleNames: ReadonlyMap<string, string>) {
  const primary = reference.subjects.find(subject => subject.slot === reference.primarySlot);
  if (!primary || !primaryLayerId) return { project, targets: [], warnings: [] };
  const primaryMarks = new Map(primary.marks.map(mark => [mark.frame, mark]));
  const sampled = new Map<number, ReturnType<typeof evaluatedLayerWorldMatrix> | undefined>();
  const primaryAt = (timeMs: number) => {
    if (!sampled.has(timeMs)) {
      const pose = evaluateShotAtTime(shot, timeMs, project).layers.find(row => row.id === primaryLayerId);
      sampled.set(timeMs, pose && evaluatedLayerWorldMatrix(pose));
    }
    return sampled.get(timeMs);
  };
  const layerService = new LayerService(), motion = new LayerMotionService();
  let next = project;
  const targets: { slot: string; layerId: string; startMs: number; endMs: number; frames: number[] }[] = [];
  const warnings: string[] = [];
  for (const subject of reference.subjects) {
    if (subject.slot === primary.slot || !roleNames.has(subject.slot)) continue;
    const samples = [...subject.marks].sort((a, b) => a.frame - b.frame).flatMap(mark => {
      const primaryMark = primaryMarks.get(mark.frame);
      const timeMs = frameTimeMs(frameIndexForTimeMs(startMs + (reference.frameTimesMs[mark.frame - reference.source.firstFrame]! -
        reference.frameTimesMs[0]!) / tempo, fps), fps);
      if (mark.kind !== 'point' || primaryMark?.kind !== 'point' || timeMs >= shot.durationMs) return [];
      const origin = primaryAt(timeMs);
      if (!origin) return [];
      return [{ frame: mark.frame, timeMs, x: origin.tx + (mark.point.x - primaryMark.point.x) * project.width * spacing,
        y: origin.ty + (mark.point.y - primaryMark.point.y) * project.height * spacing }];
    });
    const name = roleNames.get(subject.slot)!;
    const clockCounts = new Map<number, number>();
    for (const sample of samples) clockCounts.set(sample.timeMs, (clockCounts.get(sample.timeMs) ?? 0) + 1);
    const uniqueSamples = samples.filter(sample => clockCounts.get(sample.timeMs) === 1);
    if (!uniqueSamples.length) {
      warnings.push(`${name}：没有可独立落键的同帧参考，未代填缺测位置。`); continue;
    }
    // A separate native control track per consecutive observed run prevents
    // fabricating travel through an occluded/missing original frame.
    const runs: (typeof samples)[] = [];
    for (const sample of uniqueSamples) {
      const run = runs.at(-1);
      if (run && run.at(-1)!.frame + 1 === sample.frame) run.push(sample);
      else runs.push([sample]);
    }
    if (runs.length > 12) warnings.push(`${name}：仅生成前 12 段互不相连的控制轨；其余原帧标记仍保留。`);
    for (const [index, run] of runs.slice(0, 12).entries()) {
      const from = run[0]!.timeMs, through = run.at(-1)!.timeMs;
      const stop = frameTimeMs(frameIndexForTimeMs(through, fps) + 1, fps);
      try {
        const created = layerService.createControl(next, shot.id);
        const layerId = created.layer.id;
        let draft = layerService.renameContentLayers(created.project, shot.id, new Map([[layerId,
          `参考目标 · ${name}${runs.length > 1 ? ` ${index + 1}` : ''}`.slice(0, 120)]]));
        const visibility = (timeMs: number, visible: boolean): VisibilityEvent =>
          ({ type: 'visibility', id: crypto.randomUUID(), layerId, startMs: timeMs, endMs: timeMs, visible });
        const states = from > 0 ? [visibility(0, false), visibility(from, true)] : [];
        if (stop < shot.durationMs) states.push(visibility(stop, false));
        draft = applyPresetEvents(draft, shot.id, states);
        for (const sample of run) draft = motion.applyTransform(draft, { shotId: shot.id, layerId, timeMs: sample.timeMs, autoKey: true },
          { x: sample.x, y: sample.y });
        next = draft;
        targets.push({ slot: subject.slot, layerId, startMs: from, endMs: Math.min(shot.durationMs, stop), frames: run.map(sample => sample.frame) });
      } catch (error) {
        warnings.push(`${name}：原帧 ${run[0]!.frame + 1} 的参考轨未写入：${error instanceof Error ? error.message : '无法建立控制层'}`);
      }
    }
    const gaps = reference.frameTimesMs.length - uniqueSamples.length;
    if (gaps) warnings.push(`${name}：${gaps} 帧缺测、遮挡或目标时钟同帧，未连成推测轨迹。`);
  }
  return { project: next, targets, warnings };
}
