import type { Character, CharacterBodyPose, CharacterSkin } from '../models/character';
import type { Project } from '../models/project';

type PosedActor = Extract<Character, { mode: 'adaptive-parts' }>;
type SkinnedActor = Exclude<Character, { mode: 'composite' }>;
export type ActorResourceKind = 'character-pose' | 'character-skin';
export type ActorResource =
  | { kind: 'character-pose'; actor: PosedActor; definition: CharacterBodyPose }
  | { kind: 'character-skin'; actor: SkinnedActor; definition: CharacterSkin };
type Binding = { characterId: string; partMap: Record<string, string>; boneMap?: Record<string, string> };

export function nativeActorResources(project: Project): ActorResource[] {
  return project.characters.flatMap<ActorResource>(actor => [
    ...(actor.mode === 'adaptive-parts' ? (actor.bodyPoses ?? []).map(definition =>
      ({ kind: 'character-pose' as const, actor, definition })) : []),
    ...(actor.mode !== 'composite' ? (actor.skins ?? []).map(definition =>
      ({ kind: 'character-skin' as const, actor, definition })) : []),
  ]);
}

export function findActorResource(project: Project, kind: ActorResourceKind, id: string) {
  const matches = nativeActorResources(project).filter(item => item.kind === kind && item.definition.id === id);
  return matches.length === 1 ? matches[0] : undefined;
}

export function actorResourceRequiredSlots(resource: ActorResource) {
  const parts = resource.kind === 'character-pose' ? resource.definition.parts.map(part => part.partId)
    : Object.keys(resource.definition.partImages ?? {});
  const bones = resource.kind === 'character-pose' ? resource.definition.bones?.map(bone => bone.boneId) ?? [] : [];
  const actor = resource.actor;
  return {
    requiredPartIds: parts, requiredBoneIds: bones,
    sourcePartNames: Object.fromEntries(actor.mode === 'adaptive-parts' ? actor.parts.filter(part => parts.includes(part.partId))
      .map(part => [part.partId, part.displayName ?? part.source.sourceId]) : []),
    sourceBoneNames: Object.fromEntries(actor.mode === 'adaptive-parts' ? (actor.bones ?? []).filter(bone => bones.includes(bone.id))
      .map(bone => [bone.id, bone.name ?? bone.id]) : []),
  };
}

function verifyIds(picked: Record<string, string>, expected: readonly string[], allowed: ReadonlySet<string>) {
  const ids = expected.map(id => picked[id]);
  return ids.length === Object.keys(picked).length && new Set(ids).size === ids.length &&
    ids.every(id => !!id && allowed.has(id));
}

export function matchingNames(source: readonly { id: string; name: string }[], target: readonly { id: string; name: string }[],
  required: string[], importedIds?: ReadonlyMap<string, string>) {
  const mapped: Record<string, string> = {};
  for (const id of required) {
    const src = source.find(row => row.id === id);
    const identity = target.find(row => row.id === (importedIds?.get(id) ?? id));
    const names = src ? target.filter(row => row.name.trim().normalize('NFKC').toLowerCase() === src.name.trim().normalize('NFKC').toLowerCase()) : [];
    const match = identity ?? (names.length === 1 ? names[0] : undefined);
    if (!match || Object.values(mapped).includes(match.id)) return null;
    mapped[id] = match.id;
  }
  return mapped;
}

export function planActorResource(resource: ActorResource, target: Character | undefined, binding: Binding | undefined) {
  if (!target || !binding || target.id !== binding.characterId || resource.actor.mode !== target.mode)
    throw new Error('请选择与来源类型一致的目标角色。');
  const { requiredPartIds, requiredBoneIds } = actorResourceRequiredSlots(resource);
  const bones = binding.boneMap ?? Object.fromEntries(requiredBoneIds.map(id => [id, id]));
  if (!verifyIds(binding.partMap, requiredPartIds, new Set(target.mode === 'adaptive-parts' ? target.parts.map(part => part.partId) : [])))
    throw new Error('请将每个来源部件对应到不同的目标部件。');
  if (!verifyIds(bones, requiredBoneIds, new Set(target.mode === 'adaptive-parts' ? target.bones?.map(bone => bone.id) : [])))
    throw new Error('请将每个来源骨骼对应到不同的目标骨骼。');
  let expressions: Record<string, string> = {};
  let mouthPoses: Record<string, string> = {};
  if (resource.kind === 'character-skin') {
    const expressionTargets = matchingNames(resource.actor.expressions ?? [], target.expressions ?? [], Object.keys(resource.definition.expressionImages ?? {}));
    const mouthTargets = matchingNames(resource.actor.mouthPoseSet?.poses ?? [], target.mouthPoseSet?.poses ?? [], Object.keys(resource.definition.poseImages ?? {}));
    if (!expressionTargets || !mouthTargets) throw new Error('皮肤引用的表情或口型在目标中没有唯一的同名项；请先对齐这些定义。');
    expressions = expressionTargets;
    mouthPoses = mouthTargets;
  }
  return { ...binding, boneMap: bones, expressions, mouthPoses };
}

export function remapActorResource(resource: ActorResource, binding: ReturnType<typeof planActorResource>,
  id: string, name: string, remapAsset: (id: string) => string) {
  if (resource.kind === 'character-pose') {
    const source = resource.definition;
    const definition: CharacterBodyPose = { ...source, id, name,
      parts: source.parts.map(part => ({ ...structuredClone(part), partId: binding.partMap[part.partId]! })),
      ...(source.bones ? { bones: source.bones.map(bone => ({ ...structuredClone(bone), boneId: binding.boneMap[bone.boneId]! })) } : {}),
    };
    return { kind: resource.kind, definition } as const;
  }
  const source = resource.definition;
  const definition: CharacterSkin = { ...source, id, name,
    ...(source.whole ? { whole: { ...structuredClone(source.whole), assetId: remapAsset(source.whole.assetId) } } : {}),
    ...(source.partImages ? { partImages: Object.fromEntries(Object.entries(source.partImages).map(([id, image]) =>
      [binding.partMap[id]!, { ...structuredClone(image), assetId: remapAsset(image.assetId) }])) } : {}),
    ...(source.expressionImages ? { expressionImages: Object.fromEntries(Object.entries(source.expressionImages)
      .map(([id, asset]) => [binding.expressions[id]!, remapAsset(asset)])) } : {}),
    ...(source.poseImages ? { poseImages: Object.fromEntries(Object.entries(source.poseImages)
      .map(([id, asset]) => [binding.mouthPoses[id]!, remapAsset(asset)])) } : {}),
    ...(source.mouthOpenAssetId ? { mouthOpenAssetId: remapAsset(source.mouthOpenAssetId) } : {}),
  };
  return { kind: resource.kind, definition } as const;
}
