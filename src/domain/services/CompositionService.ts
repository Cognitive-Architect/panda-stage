import { LAYER_ANCHOR } from '../constants';
import { CompositionDefinitionSchema } from '../models/composition';
import { LayerSchema } from '../models/layer';
import { ProjectSchema, type Project } from '../models/project';
import { ShotSchema, type Shot } from '../models/shot';
import type { ShotRetainedBeyondDuration } from '../models/timelineIntelligence';
import { shotApproval } from './ShotFinalService';

export interface CompositionDependencies {
  createId?: () => string;
  now?: () => Date;
}

function makeComposition(project: Project, input: { name: string; durationMs: number; width?: number; height?: number },
  dependencies: CompositionDependencies, content?: Shot) {
  const id = dependencies.createId ?? (() => crypto.randomUUID());
  const at = (dependencies.now ?? (() => new Date()))().toISOString();
  return CompositionDefinitionSchema.parse({ id: id(), name: input.name, width: input.width ?? project.width,
    height: input.height ?? project.height, createdAt: at, updatedAt: at,
    content: content ?? { id: id(), name: input.name, durationMs: input.durationMs, layers: [], audioClips: [],
      dialogues: [], timelineEvents: [], backgroundLayerId: null, defaultSubtitleStyleId: project.subtitleStyles[0]!.id },
  });
}

export function createBlankComposition(project: Project, input: { name: string; durationMs: number; width?: number; height?: number },
  dependencies: CompositionDependencies = {}) {
  const definition = makeComposition(project, input, dependencies);
  return { definition, project: ProjectSchema.parse({ ...project,
    compositions: [...(project.compositions ?? []), definition], updatedAt: definition.updatedAt,
  }) };
}

export function addCompositionInstance(project: Project, shotId: string, compositionId: string,
  input: { x?: number; y?: number; name?: string } = {}, dependencies: CompositionDependencies = {}) {
  const root = project.shots.find(shot => shot.id === shotId);
  const context = project.compositions?.find(item => item.content.id === shotId);
  const shot = root ?? context?.content;
  const definition = project.compositions?.find(item => item.id === compositionId);
  if (!shot || !definition) throw new Error('找不到目标镜头或合成。');
  if (root && shotApproval(project, shotId)?.status === 'approved') throw new Error('请先解除镜头定稿。');
  const layer = LayerSchema.parse({ id: (dependencies.createId ?? (() => crypto.randomUUID()))(),
    name: input.name ?? definition.name, source: { kind: 'composition', compositionId }, anchor: LAYER_ANCHOR,
    x: input.x ?? (context?.width ?? project.width) / 2, y: input.y ?? (context?.height ?? project.height) / 2,
    zIndex: shot.layers.reduce((max, item) => Math.max(max, item.zIndex), -1) + 1,
    locked: false, flipX: false,
  });
  const edited = { ...shot, layers: [...shot.layers, layer] };
  return { layer, project: context ? saveCompositionContent(project, context.id, edited, dependencies) : ProjectSchema.parse({
    ...project, shots: project.shots.map(item => item.id === shotId ? edited : item),
    updatedAt: (dependencies.now ?? (() => new Date()))().toISOString(),
  }) };
}

export function saveCompositionContent(project: Project, definitionId: string, content: Shot, dependencies: CompositionDependencies = {}) {
  const definition = project.compositions?.find(item => item.id === definitionId);
  if (!definition || definition.content.id !== content.id) throw new Error('合成的编辑目标已变化。');
  const at = (dependencies.now ?? (() => new Date()))().toISOString();
  return ProjectSchema.parse({ ...project, updatedAt: at,
    compositions: project.compositions!.map(item => item.id === definitionId ? { ...item, content, updatedAt: at } : item),
  });
}

type SealSelection = { layerIds: readonly string[]; audioClipIds?: readonly string[] };
export function planCompositionSeal(project: Project, shotId: string, selection: SealSelection) {
  const shot = project.shots.find(item => item.id === shotId) ?? project.compositions?.find(item => item.content.id === shotId)?.content;
  if (!shot) return { blockers: ['找不到选区所在镜头。'] };
  const picked = new Set(selection.layerIds);
  const sounds = new Set(selection.audioClipIds ?? []);
  const blockers = new Set<string>();
  const ordered = [...shot.layers].sort((a, b) => a.zIndex - b.zIndex);
  const indexes = ordered.flatMap((layer, index) => picked.has(layer.id) ? [index] : []);
  const clipIds = new Set([...shot.audioClips, ...(shot.retainedBeyondDuration?.audioClips ?? [])].map(clip => clip.id));
  if (!indexes.length || indexes.length !== picked.size || [...sounds].some(id => !clipIds.has(id)))
    blockers.add('请选择当前镜头上存在的图层与声音。');
  if (indexes.length && indexes.at(-1)! - indexes[0]! + 1 !== indexes.length)
    blockers.add('选中图层之间还有未选图层；请调整选区以保留原叠放顺序。');
  if (shotApproval(project, shotId)?.status === 'approved') blockers.add('请先解除镜头定稿。');
  if (project.shotTakes?.some(item => item.shotId === shotId && item.takes.length > 1))
    blockers.add('此镜头有备用演法；请保留原镜头，先在独立副本中封装。');
  if (shot.backgroundLayerId && picked.has(shot.backgroundLayerId)) blockers.add('背景铺满规则属于外层镜头；请将背景保留在外层。');
  if (shot.camera && (shot.camera.keys?.length || shot.camera.mode !== 'static')) blockers.add('此镜头有活动机位；请先以静态机位验证可无损封装。');
  if (shot.sharedSceneLink && Object.values(shot.sharedSceneLink.memberLayerIds).some(id => picked.has(id)))
    blockers.add('请保留与共享布景直接关联的图层。');
  for (const layer of shot.layers) {
    const inside = picked.has(layer.id);
    const parentIds = [layer.parentLayerId, ...((layer.parentKeys ?? []).map(key => key.parentLayerId)),
      ...((shot.retainedBeyondDuration?.parentKeys ?? []).filter(entry => entry.layerId === layer.id).map(entry => entry.key.parentLayerId)),
      ...((layer.parkedRigParents ?? []).map(key => key.parentId))].filter((id): id is string => !!id);
    const targetIds = [...parentIds, ...(layer.maskTargets ?? []), layer.animationTimeLink?.sourceLayerId,
      layer.parkedRigActionLink?.sourceLayerId].filter((id): id is string => !!id);
    if (targetIds.some(id => picked.has(id) !== inside)) blockers.add(`“${layer.name}”存在跨选区的父子、遮罩或时间链接；请连同另一端选择。`);
    if (inside && layer.source.kind === 'character') {
      const characterId = layer.source.characterId;
      const definition = project.characters.find(actor => actor.id === characterId);
      if (definition?.mode === 'adaptive-parts' && definition.bitmapSkins?.length)
        blockers.add(`“${layer.name}”的网格蒙皮暂不能无损封装。`);
    }
    if (inside && layer.source.kind === 'video') blockers.add(`视频层“${layer.name}”暂不能无损封装。`);
    if (inside && (layer.maskTargets || layer.visualEffects || layer.cameraSpace === 'screen' || layer.depth ||
      layer.depthKeys?.length || layer.endEffectorLocks?.some(lock => lock.space === 'stage')))
      blockers.add(`“${layer.name}”包含暂不能等效封装的遮罩、效果或舞台空间设置。`);
  }
  const events = [...shot.timelineEvents, ...(shot.retainedBeyondDuration?.timelineEvents ?? [])];
  const eventLayers = new Map(events.map(event => [event.id, event.layerId]));
  const dialogues = new Set(shot.dialogues.filter(line => line.speakerLayerId && picked.has(line.speakerLayerId)).map(line => line.id));
  for (const line of shot.dialogues) {
    if (line.audioClipId && dialogues.has(line.id)) sounds.add(line.audioClipId);
    if (line.audioClipId && sounds.has(line.audioClipId) && !dialogues.has(line.id)) {
      blockers.add('声音仍绑定在外层对白；请连同讲话图层选中，或取消选择该声音。');
    }
  }
  for (const anchor of shot.dialogueAnchors ?? []) {
    const layer = anchor.target.kind === 'event' ? eventLayers.get(anchor.target.eventId)
      : anchor.target.kind === 'motion' ? anchor.target.layerId : undefined;
    if (dialogues.has(anchor.dialogueId) !== Boolean(layer && picked.has(layer))) blockers.add('对白锚点跨越选区；请保持对白和目标运动在同一侧。');
  }
  return { shot, picked, sounds, dialogues, indexes, blockers: [...blockers] };
}

function retainedFor(value: ShotRetainedBeyondDuration | undefined, inside: (layerId: string) => boolean,
  audio: (clipId: string) => boolean, retainCamera: boolean): ShotRetainedBeyondDuration | undefined {
  return value && { ...value,
    timelineEvents: value.timelineEvents.filter(event => inside(event.layerId)), audioClips: value.audioClips.filter(clip => audio(clip.id)),
    motionKeys: value.motionKeys.filter(entry => inside(entry.layerId)), cameraKeys: retainCamera ? value.cameraKeys : [],
    depthKeys: value.depthKeys?.filter(entry => inside(entry.layerId)), parentKeys: value.parentKeys?.filter(entry => inside(entry.layerId)),
    controllerKeys: value.controllerKeys?.filter(entry => inside(entry.layerId)),
  };
}

export function sealComposition(project: Project, shotId: string, selection: SealSelection & { name: string },
  dependencies: CompositionDependencies = {}) {
  const plan = planCompositionSeal(project, shotId, selection);
  if (!plan.shot || plan.blockers.length) throw new Error(plan.blockers.join('；'));
  const { shot, picked, sounds, dialogues, indexes } = plan;
  const parent = project.compositions?.find(item => item.content.id === shotId);
  const width = parent?.width ?? project.width, height = parent?.height ?? project.height;
  const createId = dependencies.createId ?? (() => crypto.randomUUID());
  const inside = (id: string) => picked.has(id);
  const containsSound = (id: string) => sounds.has(id);
  const content = ShotSchema.parse({ id: createId(), name: selection.name, durationMs: shot.durationMs,
    defaultSubtitleStyleId: shot.defaultSubtitleStyleId, backgroundLayerId: null,
    layers: shot.layers.filter(layer => inside(layer.id)), timelineEvents: shot.timelineEvents.filter(event => inside(event.layerId)),
    audioClips: shot.audioClips.filter(clip => containsSound(clip.id)), dialogues: shot.dialogues.filter(line => dialogues.has(line.id)),
    dialogueAnchors: shot.dialogueAnchors?.filter(anchor => dialogues.has(anchor.dialogueId)),
    recurringRules: shot.recurringRules?.filter(rule => inside(rule.layerId)),
    retainedBeyondDuration: retainedFor(shot.retainedBeyondDuration, inside, containsSound, false),
  });
  const definition = makeComposition(project, { name: selection.name, durationMs: shot.durationMs, width, height }, dependencies, content);
  const instance = LayerSchema.parse({ id: createId(), name: definition.name, source: { kind: 'composition', compositionId: definition.id },
    anchor: LAYER_ANCHOR, x: width / 2, y: height / 2, locked: false, flipX: false, zIndex: indexes[0]!,
  });
  const ordered = [...shot.layers].sort((a, b) => a.zIndex - b.zIndex);
  const layers = [...ordered.slice(0, indexes[0]), instance, ...ordered.slice(indexes.at(-1)! + 1)]
    .map((layer, zIndex) => layer.zIndex === zIndex ? layer : { ...layer, zIndex });
  const outer = { ...shot, layers, timelineEvents: shot.timelineEvents.filter(event => !inside(event.layerId)),
    audioClips: shot.audioClips.filter(clip => !containsSound(clip.id)), dialogues: shot.dialogues.filter(line => !dialogues.has(line.id)),
    dialogueAnchors: shot.dialogueAnchors?.filter(anchor => !dialogues.has(anchor.dialogueId)),
    recurringRules: shot.recurringRules?.filter(rule => !inside(rule.layerId)),
    retainedBeyondDuration: retainedFor(shot.retainedBeyondDuration, id => !inside(id), id => !containsSound(id), true),
  };
  const result = ProjectSchema.parse({ ...project, updatedAt: definition.updatedAt,
    shots: parent ? project.shots : project.shots.map(item => item.id === shotId ? outer : item),
    compositions: [...(project.compositions ?? []).map(item => item.id === parent?.id ? { ...item, content: outer, updatedAt: definition.updatedAt } : item), definition],
  });
  return { project: result, definition: result.compositions!.find(item => item.id === definition.id)!, instance };
}
