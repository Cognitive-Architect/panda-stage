import { effectEnabledAt, isTemporalLayerEffect } from '../layer-effect-stack';
import { exportFrameTimeMs, frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { CompositionPlaybackSchema, type CompositionPlayback } from '../models/compositionPlayback';
import { sampleCompositionSource } from '../composition-source-time';
import { multiplyAffineMatrices } from '../../shared/affine-matrix';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { layerPoseMatrix } from '../layer-parent-space';
import { resolveCharacterActionRenderTransform } from '../selectors/visualParts';
import { effectiveCompositionContent } from './CompositionParameterService';
import { LAYER_ANCHOR } from '../constants';
import { CompositionCropSchema, CompositionDefinitionSchema, type CompositionCrop } from '../models/composition';
import { MAX_FLATTENED_ADJUSTMENT_TARGETS } from '../models/layerAdjustment';
import { LayerSchema, type Layer } from '../models/layer';
import { ProjectSchema, type Project } from '../models/project';
import { CompositionContentSchema, ShotSchema, type Shot } from '../models/shot';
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
export interface CompositionSealMedia {
  dialogues: { id: string; text: string; speakerLayerId: string | undefined; audioClipId: string | undefined }[];
  audio: { id: string; name: string; linkedOnly: boolean }[];
}
export function planCompositionSeal(project: Project, shotId: string, selection: SealSelection, copyOnly = false) {
  const shot = project.shots.find(item => item.id === shotId) ?? project.compositions?.find(item => item.content.id === shotId)?.content;
  const media: CompositionSealMedia = { dialogues: [], audio: [] };
  if (!shot) return { blockers: ['找不到选区所在镜头。'], media };
  const picked = new Set(selection.layerIds);
  const explicitSounds = new Set(selection.audioClipIds ?? []);
  const sounds = new Set(explicitSounds);
  const blockers = new Set<string>();
  const forwarded = new Set<string>();
  const ordered = [...shot.layers].sort((a, b) => a.zIndex - b.zIndex);
  const indexes = ordered.flatMap((layer, index) => picked.has(layer.id) ? [index] : []);
  const clipIds = new Set([...shot.audioClips, ...(shot.retainedBeyondDuration?.audioClips ?? [])].map(clip => clip.id));
  if (!indexes.length || indexes.length !== picked.size || [...sounds].some(id => !clipIds.has(id)))
    blockers.add('请选择当前镜头上存在的图层与声音。');
  if (!copyOnly && indexes.length && indexes.at(-1)! - indexes[0]! + 1 !== indexes.length)
    blockers.add('选中图层之间还有未选图层；请调整选区以保留原叠放顺序。');
  if (!copyOnly && shotApproval(project, shotId)?.status === 'approved') blockers.add('请先解除镜头定稿。');
  if (!copyOnly && project.shotTakes?.some(item => item.shotId === shotId && item.takes.length > 1))
    blockers.add('此镜头有备用演法；请保留原镜头，先在独立副本中封装。');
  if (shot.backgroundLayerId && picked.has(shot.backgroundLayerId)) blockers.add('背景铺满规则属于外层镜头；请将背景保留在外层。');
  if (shot.camera && (shot.camera.keys?.length || shot.camera.mode !== 'static')) blockers.add('此镜头有活动机位；请先以静态机位验证可无损封装。');
  if (shot.sharedSceneLink && Object.values(shot.sharedSceneLink.memberLayerIds).some(id => picked.has(id)))
    blockers.add('请保留与共享布景直接关联的图层。');
  for (const layer of shot.layers) {
    const inside = picked.has(layer.id);
    const canForward = !inside && !!layer.parentLayerId && picked.has(layer.parentLayerId) &&
      !layer.parentKeys?.length && layer.parentAttachment?.target.kind !== 'composition-child';
    if (canForward) forwarded.add(layer.id);
    const parentIds = [canForward ? undefined : layer.parentLayerId, ...((layer.parentKeys ?? []).map(key => key.parentLayerId)),
      ...((shot.retainedBeyondDuration?.parentKeys ?? []).filter(entry => entry.layerId === layer.id).map(entry => entry.key.parentLayerId)),
      ...((layer.parkedRigParents ?? []).map(key => key.parentId))].filter((id): id is string => !!id);
    const targetIds = [...parentIds, ...(layer.maskTargets ?? []), layer.animationTimeLink?.sourceLayerId,
      layer.parkedRigActionLink?.sourceLayerId].filter((id): id is string => !!id);
    if ((!copyOnly || inside) && targetIds.some(id => picked.has(id) !== inside)) blockers.add(`“${layer.name}”存在跨选区的父子、遮罩或时间链接；请连同另一端选择。`);
    if (inside && layer.source.kind === 'character') {
      const characterId = layer.source.characterId;
      const definition = project.characters.find(actor => actor.id === characterId);
      if (definition?.mode === 'adaptive-parts' && definition.bitmapSkins?.length)
        blockers.add(`“${layer.name}”的网格蒙皮暂不能无损封装。`);
    }
    if (inside && layer.source.kind === 'video') blockers.add(`视频层“${layer.name}”暂不能无损封装。`);
    if (inside && (layer.cameraSpace === 'screen' || layer.depth ||
      layer.depthKeys?.length || (!copyOnly && layer.endEffectorLocks?.some(lock => lock.space === 'stage'))))
      blockers.add(`“${layer.name}”包含暂不能等效封装的效果或舞台空间设置。`);
    if (inside && (layer.visualEffects && layer.visualEffects.blend !== 'normal' ||
      layer.effectStack?.some(row => row.settings.kind === 'blend' && row.settings.mode !== 'normal')))
      blockers.add(`“${layer.name}”依赖外层混合背景；请先在合成内部选定背景再应用混合。`);
    const particleTarget = layer.particleEmitter?.anchor?.layerId;
    if (particleTarget && picked.has(particleTarget) !== inside) blockers.add(`“${layer.name}”的粒子挂点跨越选区。`);
    const scope = layer.adjustment?.scope;
    if (scope) {
      const affected = scope.layerIds ?? shot.layers.filter(row => row.source.kind !== 'control' && row.zIndex < layer.zIndex).map(row => row.id);
      if ([...affected, ...(scope.kind === 'mask' ? [scope.maskLayerId] : [])].some(id => picked.has(id) !== inside))
        blockers.add(`“${layer.name}”的调整作用域跨越选区；请把作用对象放在同一侧。`);
    }
  }
  if (shot.creativeIntents?.some(intent => intent.kind === 'action' && picked.has(intent.layerId))) {
    blockers.add('选中图层还有外层创作意图；请先将其明确应用或移除。');
  }
  const events = [...shot.timelineEvents, ...(shot.retainedBeyondDuration?.timelineEvents ?? [])];
  const eventLayers = new Map(events.map(event => [event.id, event.layerId]));
  const dialogues = new Set(shot.dialogues.filter(line => line.speakerLayerId && picked.has(line.speakerLayerId)).map(line => line.id));
  for (const line of shot.dialogues) {
    const ownedSounds = line.voiceSplice?.clips.map(clip => clip.id) ?? (line.audioClipId ? [line.audioClipId] : []);
    if (dialogues.has(line.id)) {
      media.dialogues.push({ id: line.id, text: line.text, speakerLayerId: line.speakerLayerId ?? undefined, audioClipId: line.audioClipId ?? undefined });
      ownedSounds.forEach(id => sounds.add(id));
    }
    if (ownedSounds.some(id => sounds.has(id)) && !dialogues.has(line.id)) {
      blockers.add('声音仍绑定在外层对白；请连同讲话图层选中，或取消选择该声音。');
    }
  }
  media.audio = [...shot.audioClips, ...(shot.retainedBeyondDuration?.audioClips ?? [])]
    .filter(clip => sounds.has(clip.id)).map(clip => ({ id: clip.id, name: clip.name, linkedOnly: !explicitSounds.has(clip.id) }));
  for (const anchor of shot.dialogueAnchors ?? []) {
    const layer = anchor.target.kind === 'event' ? eventLayers.get(anchor.target.eventId)
      : anchor.target.kind === 'motion' ? anchor.target.layerId : undefined;
    if (dialogues.has(anchor.dialogueId) !== Boolean(layer && picked.has(layer))) blockers.add('对白锚点跨越选区；请保持对白和目标运动在同一侧。');
  }
  const insideEffectCueIds = new Set<string>();
  const sourceSide = (driver: NonNullable<Shot['effectCues']>[number]['driver']) => {
    if (driver.kind === 'marker') return undefined;
    if (driver.kind === 'event') return picked.has(eventLayers.get(driver.id) ?? '');
    if (driver.kind === 'audio') return sounds.has(driver.id);
    if (driver.kind === 'dialogue') return dialogues.has(driver.id);
    return dialogues.has(shot.dialogueAnchors?.find(row => row.id === driver.id)?.dialogueId ?? '');
  };
  for (const layer of shot.layers) if (layer.particleEmitter?.driver) {
    const side = sourceSide(layer.particleEmitter.driver);
    if (side !== undefined && side !== picked.has(layer.id)) blockers.add(`“${layer.name}”的粒子时间驱动跨越选区。`);
  }
  for (const cue of shot.effectCues ?? []) {
    const sides = new Set([...cue.layerIds.map(id => picked.has(id)), ...cue.eventIds.map(id => picked.has(eventLayers.get(id) ?? '')),
      ...cue.audioClipIds.map(id => sounds.has(id)), ...(cue.dialogueIds ?? []).map(id => dialogues.has(id)),
      ...(cue.parentKeys ?? []).map(ref => picked.has(ref.layerId))]);
    const driver = sourceSide(cue.driver);
    if (driver !== undefined) sides.add(driver);
    if (sides.size > 1) blockers.add(`“${cue.name}”的效果和时间驱动必须在选区同一侧。`);
    if (sides.has(true)) insideEffectCueIds.add(cue.id);
  }
  return { shot, picked, sounds, dialogues, indexes, forwarded, insideEffectCueIds, blockers: [...blockers], media };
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
  dependencies: CompositionDependencies = {}, copyOnly = false) {
  const plan = planCompositionSeal(project, shotId, selection, copyOnly);
  if (!plan.shot || plan.blockers.length) throw new Error(plan.blockers.join('；'));
  const { shot, picked, sounds, dialogues, indexes, forwarded, insideEffectCueIds } = plan;
  const parent = project.compositions?.find(item => item.content.id === shotId);
  const width = parent?.width ?? project.width, height = parent?.height ?? project.height;
  const createId = dependencies.createId ?? (() => crypto.randomUUID());
  const inside = (id: string) => picked.has(id);
  const containsSound = (id: string) => sounds.has(id);
  const content = CompositionContentSchema.parse({ id: createId(), name: selection.name, durationMs: shot.durationMs,
    defaultSubtitleStyleId: shot.defaultSubtitleStyleId, backgroundLayerId: null,
    layers: shot.layers.filter(layer => inside(layer.id)), timelineEvents: shot.timelineEvents.filter(event => inside(event.layerId)),
    audioClips: shot.audioClips.filter(clip => containsSound(clip.id)), dialogues: shot.dialogues.filter(line => dialogues.has(line.id)),
    dialogueAnchors: shot.dialogueAnchors?.filter(anchor => dialogues.has(anchor.dialogueId)),
    ...(shot.timelineMarkers?.length ? { timelineMarkers: shot.timelineMarkers } : {}),
    ...(insideEffectCueIds.size ? { effectCues: shot.effectCues?.filter(cue => insideEffectCueIds.has(cue.id)).map(cue =>
      ({ ...cue, sourceLayerId: cue.sourceLayerId && inside(cue.sourceLayerId) ? cue.sourceLayerId : undefined,
        anchorLayerId: cue.anchorLayerId && inside(cue.anchorLayerId) ? cue.anchorLayerId : undefined })) } : {}),
    recurringRules: shot.recurringRules?.filter(rule => inside(rule.layerId)),
    retainedBeyondDuration: retainedFor(shot.retainedBeyondDuration, inside, containsSound, false),
  });
  const definition = makeComposition(project, { name: selection.name, durationMs: shot.durationMs, width, height }, dependencies, content);
  const instance = LayerSchema.parse({ id: createId(), name: definition.name, source: { kind: 'composition', compositionId: definition.id },
    anchor: LAYER_ANCHOR, x: width / 2, y: height / 2, locked: false, flipX: false, zIndex: indexes[0]!,
  });
  if (copyOnly) {
    const copied = ProjectSchema.parse({ ...project, updatedAt: definition.updatedAt, compositions: [...(project.compositions ?? []), definition] });
    return { project: copied, definition: copied.compositions!.find(item => item.id === definition.id)!, instance };
  }
  const ordered = [...shot.layers].sort((a, b) => a.zIndex - b.zIndex);
  const frame = forwarded.size ? evaluateShotAtTime(shot, 0, project) : undefined;
  const centered = { a: 1, b: 0, c: 0, d: 1, tx: -width / 2, ty: -height / 2 };
  const layers = [...ordered.slice(0, indexes[0]), instance, ...ordered.slice(indexes.at(-1)! + 1)]
    .map((layer, zIndex): Layer => {
      if (!forwarded.has(layer.id)) return layer.zIndex === zIndex ? layer : { ...layer, zIndex };
      const owner = frame?.layers.find(item => item.id === layer.parentLayerId);
      if (!owner) throw new Error('无法在封装前验证外层挂接目标。');
      const oldAttachment = layer.parentAttachment;
      if (oldAttachment?.target.kind === 'composition-child') throw new Error('暂不支持转接多级合成挂点。');
      const pose = layerPoseMatrix(resolveCharacterActionRenderTransform(owner));
      const ownerInSource = owner.parentSpace ? multiplyAffineMatrices(owner.parentSpace, pose) : pose;
      const localOwner = multiplyAffineMatrices(centered, ownerInSource);
      return { ...layer, zIndex, parentLayerId: instance.id, parentAttachment: {
        target: { kind: 'composition-child', layerId: owner.id,
          ...(oldAttachment ? { inner: oldAttachment.target, innerFallback: oldAttachment.ownerLocalFallback } : {}) },
        ownerLocalFallback: oldAttachment ? multiplyAffineMatrices(localOwner, oldAttachment.ownerLocalFallback) : localOwner,
      } };
    });
  const outer = { ...shot, layers, timelineEvents: shot.timelineEvents.filter(event => !inside(event.layerId)),
    audioClips: shot.audioClips.filter(clip => !containsSound(clip.id)), dialogues: shot.dialogues.filter(line => !dialogues.has(line.id)),
    dialogueAnchors: shot.dialogueAnchors?.filter(anchor => !dialogues.has(anchor.dialogueId)),
    effectCues: shot.effectCues?.filter(cue => !insideEffectCueIds.has(cue.id)),
    recurringRules: shot.recurringRules?.filter(rule => !inside(rule.layerId)),
    retainedBeyondDuration: retainedFor(shot.retainedBeyondDuration, id => !inside(id), id => !containsSound(id), true),
  };
  const result = ProjectSchema.parse({ ...project, updatedAt: definition.updatedAt,
    shots: parent ? project.shots : project.shots.map(item => item.id === shotId ? outer : item),
    compositions: [...(project.compositions ?? []).map(item => item.id === parent?.id ? { ...item, content: outer, updatedAt: definition.updatedAt } : item), definition],
  });
  return { project: result, definition: result.compositions!.find(item => item.id === definition.id)!, instance };
}

/**
 * Make a portable editable timing wrapper over a copied performance. The
 * underlying author clock is unchanged, so dialogue, actions and baked keys
 * remain editable and precise; the parent only exposes the selected range.
 */
export function copyCompositionPerformanceRange(project: Project, shotId: string, input: SealSelection & {
  name: string; startMs: number; endMs: number;
}, dependencies: CompositionDependencies = {}) {
  const source = project.shots.find(item => item.id === shotId);
  if (!source || !Number.isSafeInteger(input.startMs) || !Number.isSafeInteger(input.endMs) || input.startMs < 0 ||
    input.endMs <= input.startMs || input.endMs > source.durationMs) throw new Error('请选择镜头内的交付片段。');
  const exactGridIndex = (timeMs: number) => {
    const index = frameIndexForTimeMs(timeMs, project.fps);
    return frameTimeMs(index, project.fps) === timeMs ? index : undefined;
  };
  const firstFrame = exactGridIndex(input.startMs) ?? Math.ceil(input.startMs * project.fps / 1_000);
  const lastFrame = exactGridIndex(input.endMs) ?? Math.floor(input.endMs * project.fps / 1_000);
  const endFrameExclusive = Math.min(Math.ceil(source.durationMs * project.fps / 1000), lastFrame + 1);
  if (endFrameExclusive <= firstFrame) throw new Error('交付片段至少需要一个可取样的画格。');
  // The exposed interval is half-open and formal export counts frames with
  // ceil. Rounding 1 or 4 frames upward would expose an extra blank frame.
  const durationMs = Math.max(1, exportFrameTimeMs(endFrameExclusive - firstFrame, project.fps));
  const copied = sealComposition(project, shotId, { ...input, name: `${input.name} · 可改来源`.slice(0, 120) }, dependencies, true);
  const wrapper = createBlankComposition(copied.project, { name: input.name, durationMs, width: copied.definition.width,
    height: copied.definition.height }, dependencies);
  const placed = addCompositionInstance(wrapper.project, wrapper.definition.content.id, copied.definition.id, {}, dependencies);
  const completed = setCompositionTiming(placed.project, wrapper.definition.content.id, placed.layer.id, {
    startMs: 0, firstFrame, endFrameExclusive, rate: 1, reverse: false, loop: false, endBehavior: 'release', frameWindow: true,
  }, dependencies);
  return { project: completed, compositionId: wrapper.definition.id, sourceCompositionId: copied.definition.id,
    layerId: placed.layer.id, firstFrame, endFrameExclusive, durationMs };
}

function compositionInstance(project: Project, shotId: string, layerId: string) {
  const parent = project.compositions?.find(item => item.content.id === shotId);
  const shot = parent?.content ?? project.shots.find(item => item.id === shotId);
  const layer = shot?.layers.find(item => item.id === layerId);
  const definitionId = layer?.source.kind === 'composition' ? layer.source.compositionId : null;
  const definition = project.compositions?.find(item => item.id === definitionId);
  if (!shot || !layer || !definition) throw new Error('找不到选定的合成实例。');
  return { parent, shot, layer, definition };
}

export function forkCompositionInstance(project: Project, shotId: string, layerId: string, name: string, dependencies: CompositionDependencies = {}) {
  const { shot, parent, layer, definition } = compositionInstance(project, shotId, layerId);
  if (shotApproval(project, shotId)?.status === 'approved') throw new Error('请先解除镜头定稿。');
  const id = dependencies.createId ?? (() => crypto.randomUUID());
  const resolved = effectiveCompositionContent(project, definition, layer);
  if (resolved.warnings.length) throw new Error(resolved.warnings.join('；'));
  const clone = { ...makeComposition(project, { name, width: definition.width, height: definition.height, durationMs: definition.content.durationMs },
    dependencies, { ...structuredClone(resolved.content), id: id(), name }), parameters: structuredClone(definition.parameters), crop: structuredClone(definition.crop) };
  const instance = { ...layer, compositionOverrides: undefined, source: { kind: 'composition' as const, compositionId: clone.id } };
  const updated = { ...shot, layers: shot.layers.map(item => item.id === layerId ? instance : item) };
  return { instance, definition: clone, project: ProjectSchema.parse({ ...project, updatedAt: clone.updatedAt,
    shots: parent ? project.shots : project.shots.map(item => item.id === shotId ? updated : item),
    compositions: [...(project.compositions ?? []).map(item => item.id === parent?.id
      ? { ...item, content: updated, updatedAt: clone.updatedAt } : item), clone],
  }) };
}

function inheritedAdjustmentTargets(source: Shot, adjustment: Layer) {
  const scope = adjustment.adjustment?.scope;
  if (scope?.kind === 'mask' && !source.layers.some(layer => layer.id === scope.maskLayerId && layer.source.kind !== 'control'))
    return [];
  return source.layers.filter(layer => layer.zIndex < adjustment.zIndex && layer.source.kind !== 'control' &&
    (!scope?.layerIds || scope.layerIds.includes(layer.id)) && (scope?.kind !== 'mask' || scope.maskLayerId !== layer.id))
    .map(layer => layer.id);
}

function flattenAdjustmentTargets(layer: Layer, layerIds: readonly string[]) {
  if (!layer.adjustment) return layer;
  // A scope which hit nothing before flattening must not pick up newly
  // separated layers after the stable sort is renumbered.
  if (layer.adjustment.scope.kind === 'objects' && (!layerIds.length || layerIds.length > 64))
    return { ...layer, adjustment: { ...layer.adjustment, scope: { kind: 'below', layerIds: [...layerIds] } } };
  return { ...layer, adjustment: { ...layer.adjustment, scope: { ...layer.adjustment.scope, layerIds: [...layerIds] } } };
}

export function planCompositionUnwrap(project: Project, shotId: string, layerId: string) {
  const { parent, shot, layer, definition } = compositionInstance(project, shotId, layerId);
  const effective = effectiveCompositionContent(project, definition, layer);
  const source = effective.content;
  const blockers = new Set<string>(effective.warnings);
  const notices: string[] = [];
  const width = parent?.width ?? project.width, height = parent?.height ?? project.height;
  if (shotApproval(project, shotId)?.status === 'approved') blockers.add('请先解除镜头定稿。');
  if (project.shotTakes?.some(item => item.shotId === shotId && item.takes.length > 1))
    blockers.add('此镜头含备用演法；展开会影响方案中的稳定身份，请先独立复制镜头。');
  if (definition.width !== width || definition.height !== height || layer.compositionCrop || definition.crop || source.durationMs !== shot.durationMs ||
    layer.x !== width / 2 || layer.y !== height / 2 || layer.scaleX !== 1 || layer.scaleY !== 1 ||
    layer.rotationDeg !== 0 || layer.opacity !== 1 || layer.flipX || !layer.visible || layer.shotMotion || layer.compositionTiming || layer.compositionVolume !== undefined || layer.parentLayerId ||
    layer.parentKeys?.length || layer.maskTargets || layer.visualEffects || layer.effectStack?.length || layer.depth || layer.depthKeys?.length || layer.cameraSpace === 'screen') {
    blockers.add('实例有独立变形、时间范围、裁剪画幅或效果，当前不能无损展开；可保留合成。');
  }
  if (source.camera || source.backgroundLayerId) blockers.add('合成有独立机位或背景规则，当前不能无损展开。');
  const residual = layer.parentSpaceOffset;
  const hasResidual = !!residual && (residual.a !== 1 || residual.b !== 0 || residual.c !== 0 || residual.d !== 1 ||
    residual.tx !== 0 || residual.ty !== 0);
  if (hasResidual && (residual.a !== 1 || residual.b !== 0 || residual.c !== 0 || residual.d !== 1 ||
      source.layers.some(child => child.parentKeys?.length) || source.retainedBeyondDuration?.parentKeys?.length))
    blockers.add('实例解除父层后仍有非平移变换，或内部有动态父层；保留合成以免改变锚点。');
  const restoredBindings = new Set(shot.layers.filter(item => item.parentLayerId === layerId &&
    item.parentAttachment?.target.kind === 'composition-child'
    && source.layers.some(inner => item.parentAttachment?.target.kind === 'composition-child' && inner.id === item.parentAttachment.target.layerId))
    .filter(item => !item.parentKeys?.length).map(item => item.id));
  if (shot.timelineEvents.some(event => event.layerId === layerId) || shot.retainedBeyondDuration?.timelineEvents.some(event => event.layerId === layerId) ||
      shot.layers.some(item => item.id !== layerId && ((item.parentLayerId === layerId && !restoredBindings.has(item.id)) ||
        item.parentKeys?.some(key => key.parentLayerId === layerId) || item.maskTargets?.includes(layerId) ||
        item.animationTimeLink?.sourceLayerId === layerId || item.parkedRigParents?.some(key => key.parentId === layerId))) ||
      Object.values(shot.sharedSceneLink?.memberLayerIds ?? {}).includes(layerId))
    blockers.add('外层仍有事件、层级、时间链接或遮罩指向此实例；请处理这些关系后再展开。');
  const single = source.layers.length === 1 ? source.layers[0] : undefined;
  const redirectGrade = single && (single.source.kind === 'character' || single.source.kind === 'asset') ? single.id : undefined;
  const adjustmentTargets = new Map<string, readonly string[]>();
  let keepParticleOrigin = false;
  for (const outside of shot.layers) {
    if (outside.id === layerId) continue;
    const particleAnchor = outside.particleEmitter?.anchor;
    if (particleAnchor?.layerId === layerId) {
      if (particleAnchor.target.kind === 'object') keepParticleOrigin = true;
      else blockers.add(`粒子「${outside.name}」引用合成内部锚点；请保留合成或先重新绑定。`);
    }
    const scope = outside.adjustment?.scope;
    if (!scope) continue;
    if (scope.kind === 'mask' && scope.maskLayerId === layerId) {
      blockers.add(`调整层「${outside.name}」使用合成作为遮罩；请保留合成或先更换遮罩。`);
      continue;
    }
    const targetIds = inheritedAdjustmentTargets(shot, outside);
    let replacementIds: string[] = [];
    if (targetIds.includes(layerId)) {
      const renderable = outside.effectStack?.filter(effect => !isTemporalLayerEffect(effect.settings)) ?? [];
      // The evaluator can sample the closed terminal point, including when a
      // parent composition holds and rounds its last continuous sample.
      const active = outside.adjustment?.enabled && outside.visible ? renderable.filter(effect =>
        effect.enabled && (effectEnabledAt(effect, 0) ||
          effect.keys?.some(key => key.property === 'enabled' && key.value === true && key.timeMs <= shot.durationMs))) : [];
      const spatial = (effect: (typeof renderable)[number]) => effect.settings.kind !== 'grade' && effect.settings.kind !== 'silhouette';
      if (!redirectGrade && active.length) {
        blockers.add(`调整层「${outside.name}」作用于整个合成，展开后不能保留整体效果。`);
        continue;
      }
      if (active.some(spatial)) {
        blockers.add(`调整层「${outside.name}」的空间效果使用合成坐标；请保留合成，避免展开后改变方向或范围。`);
        continue;
      }
      if (renderable.some(spatial) || !redirectGrade && renderable.length)
        notices.push(`已保留调整层「${outside.name}」的设置；以后启用未生效的空间或整体效果时，请检查作用方向与范围。`);
      replacementIds = redirectGrade ? [redirectGrade] : source.layers.filter(row => row.source.kind !== 'control').map(row => row.id);
    }
    adjustmentTargets.set(outside.id, targetIds.flatMap(id => id === layerId ? replacementIds : [id]));
  }
  for (const row of source.layers) {
    if (row.adjustment) adjustmentTargets.set(row.id, inheritedAdjustmentTargets(source, row));
  }
  // Only freeze scopes whose actual eligibility changes at the new z-order.
  // An empty result for a mask is a legitimate enabled mask, not a disabled grade.
  const orderedLayers = [...shot.layers].sort((a, b) => a.zIndex - b.zIndex).flatMap(row =>
    row.id === layerId ? [...source.layers].sort((a, b) => a.zIndex - b.zIndex) : [row],
  ).map((row, zIndex) => ({ ...row, zIndex }));
  const plannedShot = { ...shot, layers: orderedLayers };
  for (const row of orderedLayers) {
    const expected = adjustmentTargets.get(row.id);
    if (!expected || !row.adjustment) continue;
    const actual = new Set(inheritedAdjustmentTargets(plannedShot, row));
    if (!row.adjustment.scope.layerIds?.includes(layerId) && expected.length === actual.size && expected.every(id => actual.has(id))) {
      adjustmentTargets.delete(row.id);
      continue;
    }
    if (expected.length > MAX_FLATTENED_ADJUSTMENT_TARGETS)
      blockers.add(`调整层「${row.name}」作用范围过大，请保留合成或分组后再展开。`);
  }
  const collides = (a: readonly { id: string }[], b: readonly { id: string }[]) => {
    const ids = new Set(a.map(item => item.id));
    return b.some(item => ids.has(item.id));
  };
  if (collides(shot.layers, source.layers) || collides(shot.timelineEvents, source.timelineEvents) ||
    collides(shot.audioClips, source.audioClips) || collides(shot.dialogues, source.dialogues) ||
    collides(shot.dialogueAnchors ?? [], source.dialogueAnchors ?? []) ||
    collides(shot.recurringRules ?? [], source.recurringRules ?? []))
    blockers.add('已有同一来源的层、事件或对白身份；现有结构不会被覆盖。');
  if (collides(shot.effectCues ?? [], source.effectCues ?? []))
    blockers.add('内外已有同一特效关联，不能在不改变其归属的情况下展开。');
  const outsideMarkers = new Map(shot.timelineMarkers?.map(row => [row.id, row]));
  if (source.timelineMarkers?.some(row => {
    const external = outsideMarkers.get(row.id);
    return external && (external.name !== row.name || external.timeMs !== row.timeMs);
  })) blockers.add('同一时间标记在内外已有不同修改，请保留合成或先统一标记。');
  return { parent, shot, layer, definition, source, restoredBindings, adjustmentTargets, notices,
    residual: hasResidual ? residual : undefined, keepParticleOrigin, blockers: [...blockers] };
}

export function unwrapCompositionInstance(project: Project, shotId: string, layerId: string, dependencies: CompositionDependencies = {}) {
  const planned = planCompositionUnwrap(project, shotId, layerId);
  if (planned.blockers.length) throw new Error(planned.blockers.join('；'));
  const { shot, parent, source, restoredBindings, adjustmentTargets, residual, keepParticleOrigin, notices } = planned;
  const at = (dependencies.now ?? (() => new Date()))().toISOString();
  const rawTail = (shot.retainedBeyondDuration || source.retainedBeyondDuration) ? {
    timelineEvents: [...shot.retainedBeyondDuration?.timelineEvents ?? [], ...source.retainedBeyondDuration?.timelineEvents ?? []],
    audioClips: [...shot.retainedBeyondDuration?.audioClips ?? [], ...source.retainedBeyondDuration?.audioClips ?? []],
    motionKeys: [...shot.retainedBeyondDuration?.motionKeys ?? [], ...source.retainedBeyondDuration?.motionKeys ?? []],
    cameraKeys: shot.retainedBeyondDuration?.cameraKeys ?? [],
    depthKeys: [...shot.retainedBeyondDuration?.depthKeys ?? [], ...source.retainedBeyondDuration?.depthKeys ?? []],
    parentKeys: [...shot.retainedBeyondDuration?.parentKeys ?? [], ...source.retainedBeyondDuration?.parentKeys ?? []],
    controllerKeys: [...shot.retainedBeyondDuration?.controllerKeys ?? [], ...source.retainedBeyondDuration?.controllerKeys ?? []],
  } : undefined;
  const inside = [...source.layers].sort((a, b) => a.zIndex - b.zIndex).map(item => {
    const rooted = residual && !item.parentLayerId ? { ...item, parentSpaceOffset: item.parentSpaceOffset
      ? multiplyAffineMatrices(residual, item.parentSpaceOffset) : residual } : item;
    const targetIds = adjustmentTargets.get(item.id);
    return targetIds ? flattenAdjustmentTargets(rooted, targetIds) : rooted;
  });
  const origin = keepParticleOrigin ? LayerSchema.parse({ id: planned.layer.id, name: planned.layer.name,
    source: { kind: 'control' }, anchor: planned.layer.anchor, x: planned.layer.x, y: planned.layer.y,
    parentSpaceOffset: residual, zIndex: planned.layer.zIndex, visible: true, locked: planned.layer.locked, flipX: false }) : undefined;
  const outerMarkerIds = new Set(shot.timelineMarkers?.map(row => row.id));
  const updated = (parent ? CompositionContentSchema : ShotSchema).parse({ ...shot,
    layers: [...shot.layers].sort((a, b) => a.zIndex - b.zIndex).flatMap(item => {
      if (item.id === layerId) return origin ? [...inside, origin] : inside;
      const targetIds = adjustmentTargets.get(item.id);
      return [targetIds ? flattenAdjustmentTargets(item, targetIds) : item];
    }).map((item, zIndex) => {
        const target = item.parentAttachment?.target;
        if (!restoredBindings.has(item.id) || target?.kind !== 'composition-child') return { ...item, zIndex };
        return { ...item, zIndex, parentLayerId: target.layerId, parentAttachment: target.inner && target.innerFallback
          ? { target: target.inner, ownerLocalFallback: target.innerFallback } : undefined };
      }),
    timelineEvents: [...shot.timelineEvents, ...source.timelineEvents], audioClips: [...shot.audioClips, ...source.audioClips],
    dialogues: [...shot.dialogues, ...source.dialogues],
    ...(shot.timelineMarkers || source.timelineMarkers ? { timelineMarkers: [...shot.timelineMarkers ?? [],
      ...(source.timelineMarkers ?? []).filter(row => !outerMarkerIds.has(row.id))] } : {}),
    ...(shot.effectCues || source.effectCues ? { effectCues: [...shot.effectCues ?? [], ...source.effectCues ?? []] } : {}),
    ...(shot.dialogueAnchors || source.dialogueAnchors ? { dialogueAnchors: [...shot.dialogueAnchors ?? [], ...source.dialogueAnchors ?? []] } : {}),
    ...(shot.recurringRules || source.recurringRules ? { recurringRules: [...shot.recurringRules ?? [], ...source.recurringRules ?? []] } : {}),
    ...(rawTail ? { retainedBeyondDuration: rawTail } : {}),
  });
  return { layerIds: inside.map(item => item.id), notices, project: ProjectSchema.parse({ ...project, updatedAt: at,
    shots: parent ? project.shots : project.shots.map(item => item.id === shotId ? updated : item),
    compositions: project.compositions?.map(item => item.id === parent?.id ? { ...item, content: updated, updatedAt: at } : item),
  }) };
}


export function setCompositionTiming(project: Project, shotId: string, layerId: string, raw: CompositionPlayback | null,
  dependencies: CompositionDependencies = {}) {
  const { shot, parent, layer, definition } = compositionInstance(project, shotId, layerId);
  if (shotApproval(project, shotId)?.status === 'approved') throw new Error('请先解除镜头定稿。');
  const requested = raw ? CompositionPlaybackSchema.parse(raw) : undefined;
  const timing = requested && (requested.startMs !== 0 || requested.firstFrame !== 0 ||
    requested.endFrameExclusive !== Math.ceil(definition.content.durationMs * project.fps / 1000) ||
    requested.rate !== 1 || requested.reverse || requested.loop || requested.endBehavior !== 'hold') ? requested : undefined;
  if (timing && (timing.startMs >= shot.durationMs ||
      !sampleCompositionSource(definition.content.durationMs, project.fps, timing.startMs, timing)))
    throw new Error('合成的入出点或起始时间超出当前画幅的时长。');
  const at = (dependencies.now ?? (() => new Date()))().toISOString();
  const updated = { ...shot, layers: shot.layers.map(item => item.id === layer.id ? { ...item, compositionTiming: timing } : item) };
  if (parent) return saveCompositionContent(project, parent.id, updated, dependencies);
  return ProjectSchema.parse({ ...project, updatedAt: at, shots: project.shots.map(item => item.id === shotId ? updated : item) });
}

export function setCompositionInstanceCrop(project: Project, shotId: string, layerId: string, raw: CompositionCrop | null,
  dependencies: CompositionDependencies = {}) {
  const { shot, parent, layer, definition } = compositionInstance(project, shotId, layerId);
  if (shotApproval(project, shotId)?.status === 'approved' || layer.locked) throw new Error('已定稿或锁定的合成实例不可裁剪。');
  const crop = raw ? CompositionCropSchema.parse(raw) : undefined;
  if (crop && (crop.x + crop.width > definition.width || crop.y + crop.height > definition.height))
    throw new Error('实例裁剪需位于合成画幅内。');
  if (JSON.stringify(crop) === JSON.stringify(layer.compositionCrop)) return project;
  const updated = { ...shot, layers: shot.layers.map(item => item.id === layerId ? { ...item, compositionCrop: crop } : item) };
  return parent ? saveCompositionContent(project, parent.id, updated, dependencies) : ProjectSchema.parse({
    ...project, updatedAt: (dependencies.now ?? (() => new Date()))().toISOString(),
    shots: project.shots.map(item => item.id === shotId ? updated : item),
  });
}

export function setCompositionVolume(project: Project, shotId: string, layerId: string, volume: number) {
  const { shot, parent, layer } = compositionInstance(project, shotId, layerId);
  if (!Number.isFinite(volume) || volume < 0 || volume > 2) throw new Error('合成声音音量必须在 0 到 2 之间。');
  if (shotApproval(project, shotId)?.status === 'approved') throw new Error('请先解除镜头定稿。');
  const at = new Date().toISOString();
  const updated = { ...shot, layers: shot.layers.map(item => item.id === layer.id ? { ...item, compositionVolume: volume === 1 ? undefined : volume } : item) };
  return parent ? saveCompositionContent(project, parent.id, updated) : ProjectSchema.parse({
    ...project, updatedAt: at, shots: project.shots.map(item => item.id === shotId ? updated : item),
  });
}


export function setCompositionCrop(project: Project, definitionId: string, crop: CompositionCrop | null, dependencies: CompositionDependencies = {}) {
  const definition = project.compositions?.find(item => item.id === definitionId);
  if (!definition) throw new Error('找不到要裁剪的合成定义。');
  const at = (dependencies.now ?? (() => new Date()))().toISOString();
  const updated = CompositionDefinitionSchema.parse({ ...definition, crop: crop ?? undefined, updatedAt: at });
  return ProjectSchema.parse({ ...project, updatedAt: at, compositions: project.compositions!.map(item => item.id === definitionId ? updated : item) });
}
