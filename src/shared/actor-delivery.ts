import { z } from 'zod';
import { ProjectSchema, type Project } from '../domain/models/project';
import { resolveDialogueSpeakerLayer } from '../domain/selectors/dialogue-speaker';
import { effectEnabledAt, isTemporalLayerEffect } from '../domain/layer-effect-stack';
import { resolveLayerParentBindingAtTime } from '../domain/layer-parent-space';
import { exportFrameTimeMs, frameIndexForTimeMs } from '../domain/timeline/frame-grid';
import { ExportObservationRegionSchema, observationRegionFits } from './desktop-frame-observation';
import type { ExportOutputConfiguration } from './export-output-profile';

const Range = z.strictObject({ startMs: z.number().int().nonnegative(), endMs: z.number().int().positive() })
  .refine(row => row.endMs > row.startMs, 'Choose a positive source interval.');
const Selection = z.strictObject({ shotId: z.uuid(), layerId: z.uuid(), subtitle: z.boolean(), audio: z.boolean(),
  attachedImages: z.boolean().optional(), crop: ExportObservationRegionSchema.optional() });
export const ActorDeliverySegmentSchema = Selection.extend({ range: Range, gifLoop: z.boolean().optional() });
export const ActorDeliveryBatchSchema = Selection.extend({ ranges: z.tuple([Range, Range]),
  formats: z.array(z.enum(['webm', 'gif'])).min(1).max(2).refine(rows => new Set(rows).size === rows.length).optional(),
  gifLoop: z.boolean().optional(), gifQuality: z.enum(['compact', 'standard', 'high']).optional() })
  .refine(({ ranges: [a, b] }) => a.endMs < b.startMs || b.endMs < a.startMs, 'Choose two disjoint source intervals.');
export type ActorDeliverySegment = z.infer<typeof ActorDeliverySegmentSchema>;
export type ActorDeliveryBatch = z.infer<typeof ActorDeliveryBatchSchema>;

export function actorSegment(batch: ActorDeliveryBatch, index: 0 | 1, format: 'webm' | 'gif' = 'webm'): ActorDeliverySegment {
  const { ranges, shotId, layerId, subtitle, audio, crop, attachedImages, gifLoop } = ActorDeliveryBatchSchema.parse(batch);
  return { shotId, layerId, subtitle, audio: format === 'webm' && audio, range: ranges[index],
    ...(crop && { crop }), ...(attachedImages && { attachedImages }), ...(format === 'gif' && { gifLoop: gifLoop ?? true }) };
}

/** Read-only projection of the exact on-stage actor instance. Keep the native
 * authoring clock and full transform graph; hide other draw layers, not their
 * constraints. The original project is never changed. */
export function projectActorDelivery(project: Project, raw: ActorDeliverySegment) {
  const selection = ActorDeliverySegmentSchema.parse(raw);
  const shot = project.shots.find(row => row.id === selection.shotId);
  const layer = shot?.layers.find(row => row.id === selection.layerId);
  if (!shot || !layer || layer.source.kind !== 'character' || layer.id === shot.backgroundLayerId || !layer.visible ||
      selection.range.endMs > shot.durationMs) throw new Error('请选择有效的角色实例和所属镜头内的区间。');
  if (shot.sharedSceneLink || layer.maskTargets?.length || shot.layers.some(row => row.maskTargets?.includes(layer.id) || row.visible && row.adjustment?.enabled)) {
    throw new Error('该镜头含共享布景或跨层遮罩/调色，当前独立角色交付不能证明原有画面关系；保留原工程。');
  }
  const { startMs, endMs } = selection.range;
  const firstFrame = frameIndexForTimeMs(startMs, project.fps), endFrame = frameIndexForTimeMs(endMs, project.fps);
  if (exportFrameTimeMs(firstFrame, project.fps) !== startMs ||
      exportFrameTimeMs(endFrame, project.fps) !== endMs && endMs !== shot.durationMs)
    throw new Error('请输入镜头的正式帧边界，保证重新放回原时钟时首尾帧一致。');
  const exactDuration = (endFrame - firstFrame) * 1000 / project.fps;
  const sampleDurationMs = exportFrameTimeMs(endFrame, project.fps) === endMs && Math.ceil(exactDuration) === endMs - startMs
    ? exactDuration : undefined;
  // Source dialogue removal must not change a selected actor attached to
  // another actor's animated face, or a nested composition child. Check the
  // *active transitive* chain at every binding boundary in this output range.
  // Whole-layer affine parenting stays supported when no part is attached.
  // Temporal effects may ask for authoring frames earlier than this clip.
  // Use their existing enable/identity semantics, expanding only when an
  // enabled historical effect actually occurs in the selected interval.
  const history = layer.effectStack?.some(row => isTemporalLayerEffect(row.settings) &&
    [startMs, ...(row.keys ?? []).filter(key => key.property === 'enabled' && key.timeMs > startMs && key.timeMs < endMs)
      .map(key => key.timeMs)].some(time => effectEnabledAt(row, time))) ?? false;
  const dependencyStart = history ? Math.min(startMs, layer.startTimeMs ?? 0) : startMs;
  const byId = new Map(shot.layers.map(row => [row.id, row]));
  const boundaries = new Set([dependencyStart, ...shot.layers.flatMap(row => (row.parentKeys ?? [])
    .map(key => key.timeMs).filter(time => time > dependencyStart && time < endMs))]);
  for (const timeMs of boundaries) {
    let child = layer;
    const visited = new Set<string>();
    while (!visited.has(child.id)) {
      visited.add(child.id);
      const binding = resolveLayerParentBindingAtTime(child, timeMs);
      const parent = binding.parentLayerId && byId.get(binding.parentLayerId);
      if (!parent) break;
      if (binding.parentAttachment && (parent.source.kind === 'character' || parent.source.kind === 'composition'))
        throw new Error('该片段的角色附着于其他角色/合成的动态部件，独立交付无法保证原握点；请选不依赖此附着的区间。');
      child = parent;
    }
  }
  const crop = selection.crop;
  if (crop && (!observationRegionFits(crop, project.width, project.height) || crop.width % 2 || crop.height % 2)) {
    throw new Error('裁切区域须在舞台内，且输出宽高为偶数。');
  }
  // Include only direct image children that stay with this instance over
  // the entire selection, never another actor's half of a handoff.
  const propIds = new Set<string>();
  if (selection.attachedImages) {
    for (const row of shot.layers) {
      if (row.source.kind !== 'asset' || row.id === shot.backgroundLayerId || row.particleEmitter) continue;
      const parents = [startMs, ...(row.parentKeys ?? []).map(key => key.timeMs)
        .filter(t => t > startMs && t < endMs)].map(t => resolveLayerParentBindingAtTime(row, t).parentLayerId);
      if (!parents.includes(layer.id)) continue;
      if (parents.some(id => id !== layer.id) || row.maskTargets?.length ||
          shot.layers.some(other => other.maskTargets?.includes(row.id)) ||
          row.effectStack?.some(effect => isTemporalLayerEffect(effect.settings))) {
        throw new Error('随身图片含换手、遮罩或历史效果，请缩短区间或取消随身图片。');
      }
      propIds.add(row.id);
    }
  }
  const lines = shot.dialogues.filter(line => resolveDialogueSpeakerLayer(shot, line)?.id === layer.id);
  const ids = new Set(lines.map(line => line.id));
  // Keep voice clips even for the silent output: original lip performance
  // is evaluated from the bound recording rather than the output audio toggle.
  const clips = new Set(lines.flatMap(line => [line.audioClipId, ...line.voiceSplice?.clips.map(clip => clip.id) ?? []]));
  const projectedShot = { ...shot, camera: undefined, backgroundLayerId: null, reviewMarks: undefined,
    dialogueAnchors: undefined, creativeIntents: undefined, retainedBeyondDuration: undefined,
    layers: shot.layers.map(row => row.id === layer.id || propIds.has(row.id) ? row : { ...row, visible: false }),
    dialogues: lines.map(line => selection.subtitle ? line : { ...line, subtitleHidden: true }),
    audioClips: shot.audioClips.filter(clip => clip.role === 'dialogue' && clips.has(clip.id)),
    timelineEvents: shot.timelineEvents.filter(event =>
      (event.type !== 'visibility' || event.layerId === layer.id || propIds.has(event.layerId)) && (event.type !== 'mouth-pose' || !event.dialogueId || ids.has(event.dialogueId))),
  };
  const view = ProjectSchema.parse({ ...project, shots: [projectedShot], shotTakes: undefined, shotFinals: undefined,
    shotSplitReceipts: undefined, editorialSequences: undefined, activeEditorialSequenceId: undefined,
    genesisScriptSources: undefined, libraryInstallations: undefined });
  return { project: view, propIds, shotId: shot.id, layerName: layer.name, selection,
    scope: { kind: 'range' as const, ...selection.range, ...(sampleDurationMs !== undefined && { sampleDurationMs }) }, firstFrame, dialogueCount: lines.filter(line =>
      line.startMs < selection.range.endMs && line.endMs > selection.range.startMs).length,
    placement: crop ?? { x: 0, y: 0, width: project.width, height: project.height } };
}

export function actorOutput(output: ExportOutputConfiguration, project: Project, selection: ActorDeliverySegment): ExportOutputConfiguration {
  const { crop } = selection;
  return { ...output, width: crop?.width ?? project.width, height: crop?.height ?? project.height,
    fps: project.fps, fit: 'fit', cropPosition: undefined, background: undefined, transparent: true, audio: selection.audio };
}
