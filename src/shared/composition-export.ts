import { z } from 'zod';
import { compositionClockBounds } from '../domain/composition-source-time';
import { LayerSchema } from '../domain/models/layer';
import { ProjectSchema, type Project } from '../domain/models/project';
import { projectCompositionShot, type Shot } from '../domain/models/shot';
import type { ExportScope } from './export-preparation-types';

export const CompositionExportSelectionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('definition'), compositionId: z.uuid() }),
  z.strictObject({ kind: z.literal('instance'), shotId: z.uuid(), layerId: z.uuid() }),
]);
export type CompositionExportSelection = z.infer<typeof CompositionExportSelectionSchema>;
export const CompositionExportStageSizeSchema = z.strictObject({
  width: z.number().int().positive().max(8192), height: z.number().int().positive().max(8192),
});

export function projectCompositionExport(project: Project, choice: CompositionExportSelection) {
  let shot: Shot;
  let scope: ExportScope;
  let stageSize: z.infer<typeof CompositionExportStageSizeSchema> | undefined;
  if (choice.kind === 'definition') {
    const definition = project.compositions?.find(item => item.id === choice.compositionId);
    if (!definition) throw new Error('找不到要输出的合成定义。');
    const crop = definition.crop ?? { x: 0, y: 0, width: definition.width, height: definition.height };
    if (crop.width * crop.height > 32 * 1024 * 1024) throw new Error('合成画幅超出导出像素上限，请缩小裁剪范围。');
    stageSize = { width: crop.width, height: crop.height };
    const layer = LayerSchema.parse({
      id: definition.id, name: definition.name, source: { kind: 'composition', compositionId: definition.id },
      x: definition.width / 2 - crop.x, y: definition.height / 2 - crop.y,
      zIndex: 0, anchor: 'center', locked: false, flipX: false,
    });
    shot = projectCompositionShot({ id: definition.id, name: definition.name, durationMs: definition.content.durationMs,
      layers: [layer], dialogues: [], audioClips: [], timelineEvents: [], backgroundLayerId: null,
      defaultSubtitleStyleId: definition.content.defaultSubtitleStyleId }, definition.id, definition.id);
    scope = { kind: 'shot', shotId: shot.id };
  } else {
    const parent = project.shots.find(row => row.id === choice.shotId);
    const layer = parent?.layers.find(row => row.id === choice.layerId);
    const source = layer?.source;
    const definition = source?.kind === 'composition' && project.compositions?.find(row => row.id === source.compositionId);
    if (!parent || !layer || !layer.visible || !definition) throw new Error('找不到要输出的可见合成实例。');
    const timing = layer.compositionTiming;
    const bounds = compositionClockBounds(definition.content.durationMs, project.fps, timing);
    if (!bounds) throw new Error('合成的实例入点或出点已失效。');
    const startMs = timing?.startMs ?? 0;
    const plays = timing?.loop ? timing.passes ?? Infinity : 1;
    const sampleDurationMs = Math.min(parent.durationMs - startMs, bounds.span * plays / (timing?.rate ?? 1));
    const endMs = startMs + Math.ceil(sampleDurationMs);
    if (endMs <= startMs) throw new Error('实例在所属镜头内没有可输出的时间。');
    const masks = new Set(parent.layers.filter(candidate => candidate.maskTargets?.includes(layer.id)).map(candidate => candidate.id));
    const included = (id: string) => id === layer.id || masks.has(id);
    // Keep authored parent transforms and camera data, but only paint this instance and its masks.
    shot = { ...parent, backgroundLayerId: null, sharedSceneLink: undefined, dialogues: [], dialogueAnchors: undefined,
      audioClips: [], layers: parent.layers.map(candidate => included(candidate.id) ? candidate : { ...candidate, visible: false }),
      timelineEvents: parent.timelineEvents.filter(event =>
        (event.type !== 'visibility' || included(event.layerId)) && (event.type !== 'mouth-pose' || !event.dialogueId)),
      creativeIntents: undefined, retainedBeyondDuration: undefined,
    };
    scope = { kind: 'range', startMs, endMs, sampleDurationMs };
  }
  const snapshot = ProjectSchema.parse({ ...project, shots: [shot], shotFinals: undefined, shotTakes: undefined,
    libraryInstallations: undefined, genesisScriptSources: undefined, editorialSequences: undefined, activeEditorialSequenceId: undefined });
  return { project: snapshot, scope, shotId: shot.id, stageSize };
}
