import { compositionParameterKind, compositionTargetExists, CompositionParameterSchema, CompositionParameterValueSchema,
  type CompositionParameterTarget, type CompositionParameterValue } from '../models/compositionParameters';
import type { CompositionDefinition } from '../models/composition';
import type { Layer } from '../models/layer';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { previewCharacterDefinitionReplacement, replaceCharacterDefinitionInPlace } from './CharacterSkinAndMigrationService';
import { shotApproval } from './ShotFinalService';

const effectiveCache = new WeakMap<Project, WeakMap<Layer, { content: Shot; warnings: string[] }>>();

function applyParameter(project: Project, content: Shot, target: CompositionParameterTarget, value: CompositionParameterValue): Shot {
  if (!compositionTargetExists(content, target, project) || compositionParameterKind(target) !== value.kind) throw new Error('公开参数的目标或类型已经变化。');
  if (target.kind === 'subtitle-text' && value.kind === 'subtitle-text') return { ...content,
    dialogues: content.dialogues.map(line => line.id === target.dialogueId ? { ...line, text: value.text } : line),
  };
  if (target.kind === 'subtitle-color' && value.kind === 'subtitle-color') return { ...content,
    dialogues: content.dialogues.map(line => line.id === target.dialogueId ? { ...line,
      subtitleLocalStyle: { ...line.subtitleLocalStyle, textColor: value.color },
    } : line),
  };
  if (target.kind === 'opacity' && value.kind === 'opacity') return { ...content,
    layers: content.layers.map(layer => layer.id === target.layerId ? { ...layer, opacity: value.opacity } : layer),
  };
  if (target.kind === 'relay') {
    const child = content.layers.find(row => row.id === target.layerId)!;
    const source = child.source;
    const definition = source.kind === 'composition' && project.compositions?.find(row => row.id === source.compositionId);
    if (!definition) throw new Error('找不到要转接参数的子合成。');
    const patched = { ...child, compositionOverrides: { ...child.compositionOverrides, [target.parameterId]: value } };
    const preview = effectiveCompositionContent(project, definition, patched);
    if (preview.warnings.length) throw new Error(preview.warnings.join('；'));
    return { ...content, layers: content.layers.map(row => row.id === child.id ? patched : row) };
  }
  if (target.kind === 'emitter-color' && value.kind === 'emitter-color') {
    return { ...content, layers: content.layers.map(layer => layer.id === target.layerId && layer.particleEmitter ? {
      ...layer, particleEmitter: { ...layer.particleEmitter,
        colorKeys: (layer.particleEmitter.colorKeys ?? [{ time: 0, interpolation: 'linear' as const, color: value.color }])
          .map(key => ({ ...key, color: value.color })),
      },
    } : layer) };
  }
  if (target.kind === 'audio-delay' && value.kind === 'audio-delay') {
    const clip = content.audioClips.find(row => row.id === target.clipId)!;
    const startMs = clip.startMs + value.milliseconds, endMs = clip.endMs + value.milliseconds;
    if (startMs < 0 || endMs > content.durationMs) throw new Error('声音时间偏移超出合成范围。');
    return { ...content, audioClips: content.audioClips.map(row => row.id === clip.id ? { ...row, startMs, endMs } : row) };
  }
  if (target.kind === 'audio-offset' && value.kind === 'audio-offset') {
    const clip = content.audioClips.find(item => item.id === target.clipId)!;
    const asset = project.assets.find(item => item.id === clip.assetId);
    if (asset?.kind !== 'audio' || asset.durationMs === undefined ||
      value.milliseconds + clip.endMs - clip.startMs > asset.durationMs) throw new Error('此偏移会截断声音；请选用适合现有片段时长的偏移。');
    return { ...content, audioClips: content.audioClips.map(item => item.id === clip.id ? { ...item, offsetMs: value.milliseconds } : item) };
  }
  if (target.kind === 'actor' && value.kind === 'actor') {
    const incoming = project.characters.find(item => item.id === value.characterId);
    const from = content.layers.find(item => item.id === target.layerId);
    if (!incoming || from?.source.kind !== 'character') throw new Error('选择的演员已不可用。');
    if (from.source.characterId === value.characterId) return content;
    const shotId = crypto.randomUUID();
    const result = replaceCharacterDefinitionInPlace({ ...project, shots: [...project.shots, { ...content, id: shotId }] },
      { shotId, layerId: target.layerId, targetCharacterId: value.characterId, migrateDialogues: true });
    const retargeted = result.project.shots.find(item => item.id === shotId);
    if (!retargeted || result.parkedTrackCount || retargeted.timelineEvents.length !== content.timelineEvents.length) {
      throw new Error('更换演员会搁置原有表演；请选择兼容演员，或独立编辑此副本。');
    }
    const sourceId = from.source.characterId;
    const oldActor = project.characters.find(row => row.id === sourceId);
    const aliases = oldActor && previewCharacterDefinitionReplacement(oldActor, incoming);
    const layers = retargeted.layers.map(layer => {
      const emitter = layer.particleEmitter, anchor = emitter?.anchor;
      if (!emitter || !anchor || anchor.layerId !== target.layerId || !aliases) return layer;
      const slot = anchor.target;
      if (slot.kind === 'part') {
        const destination = aliases.matchedPartIds[slot.partId];
        if (!destination) throw new Error('新演员缺少发射器挂接的部件。');
        return { ...layer, particleEmitter: { ...emitter, anchor: { ...anchor, target: { ...slot, partId: destination } } } };
      }
      if (slot.kind === 'bone') {
        const destination = aliases.matchedBoneIds[slot.boneId];
        if (!destination) throw new Error('新演员缺少发射器挂接的骨骼。');
        return { ...layer, particleEmitter: { ...emitter, anchor: { ...anchor, target: { ...slot, boneId: destination } } } };
      }
      return layer;
    });
    return { ...retargeted, id: content.id, layers };
  }
  throw new Error('不支持的公开参数类型。');
}

export function effectiveCompositionContent(project: Project, definition: CompositionDefinition, layer: Layer) {
  if (!layer.compositionOverrides) return { content: definition.content, warnings: [] as string[] };
  const byLayer = effectiveCache.get(project) ?? new WeakMap();
  if (!effectiveCache.has(project)) effectiveCache.set(project, byLayer);
  const cached = byLayer.get(layer);
  if (cached) return cached;
  let content = definition.content;
  const warnings: string[] = [];
  // Actor migration is resolved first, then the independent author overrides.
  const parameters = [...definition.parameters ?? []].sort((a, b) => Number(b.target.kind === 'actor') - Number(a.target.kind === 'actor'));
  for (const parameter of parameters) {
    const value = layer.compositionOverrides[parameter.id];
    if (!value) continue;
    try { content = applyParameter(project, content, parameter.target, value); }
    catch (error) { warnings.push(`${parameter.name}：${error instanceof Error ? error.message : String(error)}`); }
  }
  const result = { content, warnings };
  byLayer.set(layer, result);
  return result;
}

export function exposeCompositionParameter(project: Project, definitionId: string, name: string, target: CompositionParameterTarget) {
  const definition = project.compositions?.find(item => item.id === definitionId);
  if (!definition || !compositionTargetExists(definition.content, target, project)) throw new Error('公开参数的目标不存在。');
  const parameter = CompositionParameterSchema.parse({ id: crypto.randomUUID(), name, target });
  const at = new Date().toISOString();
  return { parameter, project: ProjectSchema.parse({ ...project, updatedAt: at,
    compositions: project.compositions!.map(item => item.id === definitionId
      ? { ...item, updatedAt: at, parameters: [...(item.parameters ?? []), parameter] } : item),
  }) };
}

export function setCompositionParameterOverride(project: Project, shotId: string, layerId: string, parameterId: string,
  value: CompositionParameterValue | null) {
  const containing = project.compositions?.find(item => item.content.id === shotId);
  const owner = containing?.content ?? project.shots.find(shot => shot.id === shotId);
  const layer = owner?.layers.find(item => item.id === layerId);
  const definitionId = layer?.source.kind === 'composition' ? layer.source.compositionId : undefined;
  const definition = project.compositions?.find(item => item.id === definitionId);
  const parameter = definition?.parameters?.find(item => item.id === parameterId);
  if (!owner || !layer || !definition || !parameter) throw new Error('找不到指定的合成实例或公开参数。');
  if (shotApproval(project, shotId)?.status === 'approved') throw new Error('请先解除镜头定稿。');
  const existing = layer.compositionOverrides?.[parameterId] ?? null;
  if (JSON.stringify(existing) === JSON.stringify(value)) return project;
  const overrides = { ...layer.compositionOverrides };
  if (value === null) delete overrides[parameterId];
  else {
    const validated = CompositionParameterValueSchema.parse(value);
    if (compositionParameterKind(parameter.target) !== validated.kind) throw new Error('覆盖值的类型与公开参数不一致。');
    overrides[parameterId] = validated;
  }
  const candidate: Layer = { ...layer, compositionOverrides: Object.keys(overrides).length ? overrides : undefined };
  const preview = effectiveCompositionContent(project, definition, candidate);
  if (value !== null && preview.warnings.length) throw new Error(preview.warnings.join('；'));
  const nextShot = { ...owner, layers: owner.layers.map(item => item.id === layerId ? candidate : item) };
  const at = new Date().toISOString();
  return ProjectSchema.parse({ ...project, updatedAt: at,
    shots: containing ? project.shots : project.shots.map(shot => shot.id === shotId ? nextShot : shot),
    compositions: project.compositions!.map(item => item.id === containing?.id ? { ...item, updatedAt: at, content: nextShot } : item),
  });
}

/** Translate a requested correction on the selected instance's parent clock
 * through public relays without editing any shared definition. */
export function nudgeCompositionAudio(project: Project, input: { shotId: string; layerId: string; parameterId: string; parentFrames: number }) {
  const owner = project.shots.find(row => row.id === input.shotId) ?? project.compositions?.find(row => row.content.id === input.shotId)?.content;
  const layer = owner?.layers.find(row => row.id === input.layerId);
  const lookup = (instance: Layer) => {
    const id = instance.source.kind === 'composition' ? instance.source.compositionId : undefined;
    return project.compositions?.find(row => row.id === id);
  };
  let instance = layer, parameterId = input.parameterId, signedRate = 1, inherited: number | undefined;
  const visited = new Set<string>();
  while (instance) {
    const definition = lookup(instance);
    const parameter = definition?.parameters?.find(row => row.id === parameterId);
    if (!definition || !parameter || visited.has(definition.id) || compositionParameterKind(parameter.target) !== 'audio-delay')
      throw new Error('找不到此实例的公开声音时间偏移。');
    visited.add(definition.id);
    const local = instance.compositionOverrides?.[parameterId];
    if (local?.kind === 'audio-delay' && inherited === undefined) inherited = local.milliseconds;
    const timing = instance.compositionTiming;
    signedRate *= (timing?.reverse ? -1 : 1) * (timing?.rate ?? 1);
    if (parameter.target.kind === 'audio-delay') {
      const deltaMs = Math.round(input.parentFrames * 1000 / project.fps * signedRate);
      const milliseconds = (inherited ?? 0) + deltaMs;
      return { deltaMs, milliseconds, signedRate,
        project: setCompositionParameterOverride(project, input.shotId, input.layerId, input.parameterId, { kind: 'audio-delay', milliseconds }),
      };
    }
    if (parameter.target.kind !== 'relay') break;
    const relayLayerId = parameter.target.layerId;
    parameterId = parameter.target.parameterId;
    instance = definition.content.layers.find(row => row.id === relayLayerId);
  }
  throw new Error('公开声音参数转接已失效。');
}
