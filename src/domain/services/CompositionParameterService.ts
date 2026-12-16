import { CompositionParameterSchema, CompositionParameterValueSchema,
  type CompositionParameterTarget, type CompositionParameterValue } from '../models/compositionParameters';
import type { CompositionDefinition } from '../models/composition';
import type { Layer } from '../models/layer';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { replaceCharacterDefinitionInPlace } from './CharacterSkinAndMigrationService';
import { shotApproval } from './ShotFinalService';

const effectiveCache = new WeakMap<Project, WeakMap<Layer, { content: Shot; warnings: string[] }>>();

export function compositionTargetExists(content: Shot, target: CompositionParameterTarget) {
  switch (target.kind) {
    case 'subtitle-text':
    case 'subtitle-color': return content.dialogues.some(line => line.id === target.dialogueId);
    case 'audio-offset': return content.audioClips.some(clip => clip.id === target.clipId);
    case 'opacity': return content.layers.some(layer => layer.id === target.layerId);
    case 'actor': return content.layers.some(layer => layer.id === target.layerId && layer.source.kind === 'character');
  }
}

function applyParameter(project: Project, content: Shot, target: CompositionParameterTarget, value: CompositionParameterValue): Shot {
  if (!compositionTargetExists(content, target) || target.kind !== value.kind) throw new Error('公开参数的目标或类型已经变化。');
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
    return { ...retargeted, id: content.id };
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
  if (!definition || !compositionTargetExists(definition.content, target)) throw new Error('公开参数的目标不存在。');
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
  const overrides = { ...layer.compositionOverrides };
  if (value === null) delete overrides[parameterId];
  else {
    const validated = CompositionParameterValueSchema.parse(value);
    if (parameter.target.kind !== validated.kind) throw new Error('覆盖值的类型与公开参数不一致。');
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
