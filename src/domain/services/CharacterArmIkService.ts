import { invertAffineMatrix, multiplyAffineMatrices, type AffineMatrix2D } from '../../shared/affine-matrix';
import {
  characterFaceAndMouthPartIds, composeAnimatedCharacterPartTransform, createCharacterPartAnimationClip,
  resolveCharacterActionPartBasis, resolveLayeredCharacterPartTransforms,
} from '../character-part-animation';
import { characterBoneProtectedPartIds } from '../character-bone-pose';
import { withCharacterPartInstanceBasisAdjustments } from '../character-part-instance';
import { evaluateAnimationTrackAtTime } from '../evaluate-animation-core';
import { evaluateShotAtTime, type EvaluatedLayer } from '../evaluate-shot-at-time';
import { solveRigidArm, type ArmPoint } from '../geometry/rigidArmIk';
import { layerPivotStageVector } from '../layer-animation';
import {
  CharacterArmChainSchema, DEFAULT_ARM_CHAIN_ID, DEFAULT_ARM_CHAIN_NAME, resolveCharacterArmChain,
  resolveCharacterArmChains, type CharacterArmChain, type CharacterArmChainEntry, type CharacterArmChainKind,
  type CharacterArmChainSource,
} from '../models/character';
import { ProjectSchema, type Project } from '../models/project';
import { isValidFrameTime } from '../timeline/frame-grid';
import { CHARACTER_MOTION_PROPERTIES, CharacterMotionService, type CharacterMotionValues } from './CharacterMotionService';
import {
  resolveCharacterActionInstanceEditForInput,
  refreshCharacterActionPlayheadEdit,
  writeCharacterActionInstanceValues,
  type ResolvedCharacterActionInstanceEdit,
} from './CharacterActionCopyService';

export interface CharacterArmIkAddress {
  shotId: string;
  layerId: string;
  timeMs: number;
}

/** Optional name/kind used when a save creates a new named chain. */
export interface CharacterArmChainUpdateMeta {
  name?: string;
  kind?: CharacterArmChainKind;
}

function transformPoint(matrix: AffineMatrix2D, point: ArmPoint): ArmPoint {
  return { x: matrix.a * point.x + matrix.c * point.y + matrix.tx, y: matrix.b * point.x + matrix.d * point.y + matrix.ty };
}

/** #1455: Bone-bound Parts are posed by the Bone Tree, not by the rigid arm solver. */
function boneBoundPartIds(character: CharacterArmChainSource): Set<string> {
  return new Set((character.bones ?? []).flatMap((bone) => bone.partId ? [bone.partId] : []));
}

function resolveArmInstance(project: Project, address: CharacterArmIkAddress, displayed?: EvaluatedLayer) {
  const shot = project.shots.find(({ id }) => id === address.shotId);
  const layer = shot?.layers.find(({ id }) => id === address.layerId);
  const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = project.characters.find(({ id }) => id === characterId);
  if (!shot || !layer || layer.locked || character?.mode !== 'adaptive-parts') throw new Error('请选择可编辑的分件角色。');
  if (!isValidFrameTime(address.timeMs) || address.timeMs > shot.durationMs) throw new Error('请选择镜头内的有效帧。');
  const evaluated = displayed?.id === layer.id ? displayed : evaluateShotAtTime(shot, address.timeMs, project, { observeActionMix: true }).layers.find(({ id }) => id === layer.id)!;
  const horizontal = layerPivotStageVector({ x: 1, y: 0 }, evaluated.rotationDeg, evaluated.scaleX, evaluated.scaleY, evaluated.flipX);
  const vertical = layerPivotStageVector({ x: 0, y: 1 }, evaluated.rotationDeg, evaluated.scaleX, evaluated.scaleY, evaluated.flipX);
  const localToStage = { a: horizontal.x, b: horizontal.y, c: vertical.x, d: vertical.y, tx: evaluated.x, ty: evaluated.y };
  const clip = withCharacterPartInstanceBasisAdjustments(createCharacterPartAnimationClip(project, shot.id, layer.id),
    layer, characterBoneProtectedPartIds(character));
  return { character, evaluated, localToStage, clip, layer };
}

interface CharacterArmAssemblyPart {
  pivot: ArmPoint;
  toStage: (point: ArmPoint) => ArmPoint;
  toPart: (point: ArmPoint) => ArmPoint;
}

/** Store attachment points in the source Part's coordinates, even when its instance is posed. */
export function resolveCharacterArmAssemblyParts(
  project: Project, address: CharacterArmIkAddress, displayed: EvaluatedLayer,
): ReadonlyMap<string, CharacterArmAssemblyPart> {
  const { character, evaluated, localToStage, clip } = resolveArmInstance(project, address, displayed);
  const parts = new Map<string, CharacterArmAssemblyPart>();
  if (evaluated.characterAction || !evaluated.visible) return parts;
  const excluded = characterFaceAndMouthPartIds(character);
  if (evaluated.headGroupTransform) character.headMotionBinding?.partIds.forEach(id => excluded.add(id));
  const boneBound = boneBoundPartIds(character);
  const values = evaluated.animationValues ?? [];
  const layered = evaluated.layeredCharacterAction
    ? resolveLayeredCharacterPartTransforms(clip, character, values, evaluated.layeredCharacterAction)
    : undefined;
  for (const basis of clip.adaptiveBasis.parts) {
    const { partId } = basis.target;
    if (!basis.visible || excluded.has(partId) || boneBound.has(partId) ||
      !character.parts.some(part => part.partId === partId && part.visible)) continue;
    const local = layered?.get(partId) ?? composeAnimatedCharacterPartTransform(basis, clip.adaptiveBasis.fixedCharacterCenter, values);
    const toStage = multiplyAffineMatrices(localToStage, local);
    const toPart = invertAffineMatrix(toStage);
    if (toPart) parts.set(partId, {
      pivot: { x: basis.pivot.x, y: basis.pivot.y },
      toStage: point => transformPoint(toStage, point),
      toPart: point => transformPoint(toPart, point),
    });
  }
  return parts;
}

const IK_PROPERTIES = ['transform.rotationDeg', 'transform.offsetX', 'transform.offsetY'] as const;
type IkProperty = (typeof IK_PROPERTIES)[number];

function channelWriteTarget(project: Project, address: CharacterArmIkAddress,
  instance: ReturnType<typeof resolveArmInstance>, partId: string, property: IkProperty): ResolvedCharacterActionInstanceEdit | null {
  const layered = instance.evaluated.layeredCharacterAction;
  const channels = layered?.channelMix?.filter(({ target }) => target.kind === 'character-part' && target.partId === partId) ?? [];
  const channel = channels.find(entry => entry.property === property);
  let contributor = channel?.contributors[0];
  if (!contributor) {
    // Preserve the old unmasked single-copy authoring surface. In a mixed or
    // masked pose an unowned channel always belongs to the base Clip.
    const segment = layered?.mix?.length === 1 ? layered.mix[0] : undefined;
    if (!segment || segment.mask || segment.action.instanceScope?.layerId !== instance.layer.id ||
      !segment.action.tracks.some(track => track.property.startsWith('transform.'))) return null;
    contributor = { actionId: segment.action.id, eventId: segment.eventId, blendMode: segment.blendMode, weight: segment.weight };
  }
  const segment = layered?.mix?.find(entry => entry.eventId === contributor.eventId);
  if (segment?.action.instanceScope?.layerId !== instance.layer.id) {
    throw new Error('当前动作段控制该骨链，请在段外摆姿势。');
  }
  const edit = resolveCharacterActionInstanceEditForInput(project, { ...address, eventId: contributor.eventId });
  if ((channel?.contributors.length ?? 0) > 1 || contributor.weight !== 1 || contributor.blendMode !== 'override' ||
      (segment.amplitudeScale ?? 1) !== 1 || segment.directionSign === -1 || !edit || edit.holding || edit.sourceMappingError) {
    throw new Error('当前骨链通道无法安全反求，请在段外摆姿势。');
  }
  return edit;
}

function calibrate(instance: ReturnType<typeof resolveArmInstance>, chain: CharacterArmChain) {
  const { character, clip, evaluated } = instance;
  const layered = evaluated.layeredCharacterAction;
  const protectedIds = characterFaceAndMouthPartIds(character);
  const boneBound = boneBoundPartIds(character);
  if (evaluated.characterAction) throw new Error('当前动作段控制该骨链，请在段外摆姿势。');
  const anchor = layered?.mixedHeadAnchorPartId === undefined ? layered?.action.headAnchorPartId : layered.mixedHeadAnchorPartId;
  const base = evaluated.animationValues ?? [];
  const transforms = layered ? resolveLayeredCharacterPartTransforms(clip, character, base, layered) : undefined;
  const segments = chain.segments.map(segment => {
    const partId = segment.partId;
    const basis = clip.adaptiveBasis.parts.find(({ target, visible }) => visible && target.partId === partId);
    if (!basis || protectedIds.has(partId) || (anchor && anchor !== partId && character.headMotionBinding?.partIds.includes(partId))) {
      throw new Error('骨链包含缺失、隐藏或由脸嘴系统控制的部件。');
    }
    if (boneBound.has(partId)) {
      throw new Error('骨链部件已绑定骨骼；骨架 IK 暂不支持骨骼绑定部件，请改用骨骼摆姿势或先解除骨骼绑定。');
    }
    const action = layered?.mixedPartActions ? layered.mixedPartActions.get(partId) : layered?.action;
    const calibratedBasis = resolveCharacterActionPartBasis(basis, action, protectedIds);
    const values = Object.fromEntries(CHARACTER_MOTION_PROPERTIES.map(property => {
      const part = (entry: (typeof base)[number]) => entry.target.kind === 'character-part' && entry.target.partId === partId && entry.property === property;
      const track = layered && !layered.mixedPartValues
        ? layered.action.tracks.find(entry => entry.partId === partId && entry.property === property) : undefined;
      return [property, track && layered ? evaluateAnimationTrackAtTime(track, layered.localTimeMs) :
        layered?.mixedPartValues?.find(part)?.value ?? base.find(part)?.value ??
        (property === 'transform.scaleX' || property === 'transform.scaleY' ? 1 : 0)];
    })) as CharacterMotionValues;
    const restMatrix = composeAnimatedCharacterPartTransform(calibratedBasis, clip.adaptiveBasis.fixedCharacterCenter, []);
    const currentMatrix = transforms?.get(partId) ?? composeAnimatedCharacterPartTransform(calibratedBasis, clip.adaptiveBasis.fixedCharacterCenter, base);
    return { segment, basis: calibratedBasis, values, restMatrix, currentMatrix };
  });
  const last = segments.at(-1)!;
  const joints = [...segments.map(({ segment, restMatrix }) => transformPoint(restMatrix, segment.joint)), transformPoint(last.restMatrix, chain.tip)];
  const root = transformPoint(segments[0]!.currentMatrix, segments[0]!.segment.joint);
  const rest = [root];
  segments.forEach(({ values }, index) => {
    const previous = rest[index]!;
    const from = joints[index]!;
    const to = joints[index + 1]!;
    rest.push({ x: previous.x + (to.x - from.x) * values['transform.scaleX'],
      y: previous.y + (to.y - from.y) * values['transform.scaleY'] });
  });
  const limits = segments.map(({ segment }) => ({ minDeg: segment.minDeg, maxDeg: segment.maxDeg }));
  return { segments, rest, limits, currentTip: transformPoint(last.currentMatrix, chain.tip) };
}

function requireChain(character: CharacterArmChainSource, chainId?: string) {
  const entry = resolveCharacterArmChain(character, chainId);
  if (!entry) throw new Error(chainId ? '未找到所选骨链。' : '请先设置骨链。');
  return entry;
}

/** Rejects one Part being claimed by two named chains; shared ancestors belong to a later stage. */
function assertChainPartsDoNotOverlap(entries: readonly CharacterArmChainEntry[]): void {
  const owners = new Map<string, CharacterArmChainEntry>();
  for (const entry of entries) {
    for (const { partId } of entry.chain.segments) {
      const owner = owners.get(partId);
      if (owner && owner.id !== entry.id) {
        throw new Error(`部件已属于骨链「${owner.name}」，同一部件不能同时绑定到多条骨链。`);
      }
      owners.set(partId, entry);
    }
  }
}

type ProjectCharacter = Project['characters'][number];

function replaceCharacter(project: Project, character: ProjectCharacter, next: ProjectCharacter): Project {
  return ProjectSchema.parse({ ...project, characters: project.characters.map(entry => entry === character ? next : entry) });
}

export function saveCharacterArmChain(
  project: Project,
  address: CharacterArmIkAddress,
  draft: CharacterArmChain,
  chainId?: string,
  meta?: CharacterArmChainUpdateMeta,
): Project {
  const instance = resolveArmInstance(project, address);
  const chain = CharacterArmChainSchema.parse(draft);
  const { rest, limits, currentTip } = calibrate(instance, chain);
  solveRigidArm(rest, currentTip, limits);
  const { character } = instance;
  const existing = resolveCharacterArmChains(character);
  const target = resolveCharacterArmChain(character, chainId);
  // With a chainId this is an upsert: saving a newly created named chain persists it here.
  const targetId = target?.id ?? chainId ?? DEFAULT_ARM_CHAIN_ID;
  const name = (meta?.name ?? target?.name ?? (targetId === DEFAULT_ARM_CHAIN_ID ? DEFAULT_ARM_CHAIN_NAME : '')).trim()
    || (targetId === DEFAULT_ARM_CHAIN_ID ? DEFAULT_ARM_CHAIN_NAME : '新骨链');
  const kind = meta?.kind ?? target?.kind;
  if (existing.some(entry => entry.id !== targetId && entry.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    throw new Error('骨链名称已存在。');
  }
  const saved: CharacterArmChainEntry = { id: targetId, name, ...(kind ? { kind } : {}), chain };
  const entries = target ? existing.map(entry => entry.id === targetId ? saved : entry) : [...existing, saved];
  assertChainPartsDoNotOverlap(entries);
  const isDefault = targetId === DEFAULT_ARM_CHAIN_ID;
  return replaceCharacter(project, character, {
    ...character,
    armChains: entries,
    // Keep the legacy field in sync for readers that never learned about named chains.
    ...(isDefault ? { armChain: chain } : {}),
  });
}

export function deleteCharacterArmChain(project: Project, address: CharacterArmIkAddress, chainId: string): Project {
  const { character } = resolveArmInstance(project, address);
  const existing = resolveCharacterArmChains(character);
  if (!existing.some(entry => entry.id === chainId)) return project;
  const entries = existing.filter(entry => entry.id !== chainId);
  return replaceCharacter(project, character, {
    ...character,
    ...(entries.length ? { armChains: entries } : { armChains: undefined }),
    ...(chainId === DEFAULT_ARM_CHAIN_ID ? { armChain: undefined } : {}),
  });
}

export function renameCharacterArmChain(project: Project, address: CharacterArmIkAddress, chainId: string, nameInput: string): Project {
  const { character } = resolveArmInstance(project, address);
  const existing = resolveCharacterArmChains(character);
  const target = existing.find(entry => entry.id === chainId);
  if (!target) throw new Error('未找到要重命名的骨链。');
  const name = nameInput.trim();
  if (!name || name.length > 200) throw new Error('请输入 1 到 200 个字符的骨链名称。');
  if (existing.some(entry => entry.id !== chainId && entry.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    throw new Error('骨链名称已存在。');
  }
  if (target.name === name && character.armChains) return project;
  return replaceCharacter(project, character, {
    ...character,
    armChains: existing.map(entry => entry.id === chainId ? { ...entry, name } : entry),
  });
}

export function characterArmTipOnStage(project: Project, address: CharacterArmIkAddress, chainId?: string): ArmPoint {
  const instance = resolveArmInstance(project, address);
  const entry = requireChain(instance.character, chainId);
  for (const { partId } of entry.chain.segments) {
    for (const property of IK_PROPERTIES) channelWriteTarget(project, address, instance, partId, property);
  }
  const { currentTip } = calibrate(instance, entry.chain);
  return transformPoint(instance.localToStage, currentTip);
}

/** For a sole unit override, interpolation is affine in the edited key's
 * value. Invert it at the actual playback sample, not the nearest key frame. */
function writeInBetweenIkValue(project: Project, target: ResolvedCharacterActionInstanceEdit, characterId: string,
  partId: string, property: IkProperty, value: number) {
  const unsupported = () => new Error('这一帧位于动作源关键帧之间，无法安全反求骨链。请移到可编辑源帧再试。');
  const write = (raw: number) => writeCharacterActionInstanceValues(project, target, partId, { [property]: raw });
  const sample = (candidate: Project) => {
    const action = candidate.characters.find(row => row.id === characterId)?.actions?.find(row => row.id === target.actionId);
    const track = action && 'kind' in action && action.tracks.find(row => row.partId === partId && row.property === property);
    if (!track) throw unsupported();
    return evaluateAnimationTrackAtTime(track, target.sourceTimeMs);
  };
  const first = write(value), current = sample(first);
  if (Math.abs(current - value) <= 1e-6) return first;
  const slope = sample(write(value + 1)) - current;
  if (!Number.isFinite(slope) || Math.abs(slope) <= 1e-6) throw unsupported();
  const result = write(value + (value - current) / slope);
  if (Math.abs(sample(result) - value) > 1e-5) throw unsupported();
  return result;
}

export function planCharacterArmIk(
  project: Project,
  address: CharacterArmIkAddress,
  stagePoint: ArmPoint,
  seed?: readonly number[],
  chainId?: string,
) {
  const instance = resolveArmInstance(project, address);
  const entry = requireChain(instance.character, chainId);
  const targets = entry.chain.segments.map(({ partId }) =>
    IK_PROPERTIES.map(property => channelWriteTarget(project, address, instance, partId, property)));
  const inverse = invertAffineMatrix(instance.localToStage);
  if (!inverse) throw new Error('角色变换不可逆。');
  const { segments, rest, limits } = calibrate(instance, entry.chain);
  const localSeed = seed ?? segments.map(({ values }, index) => values['transform.rotationDeg'] -
    (segments[index - 1]?.values['transform.rotationDeg'] ?? 0));
  const namedArm = entry.kind === 'left-arm' || entry.kind === 'right-arm';
  const solved = solveRigidArm(rest, transformPoint(inverse, stagePoint), limits, localSeed, namedArm ? 'keep-wrist' : undefined);
  const service = new CharacterMotionService();
  let next = project, inverted = false;
  segments.forEach(({ segment, basis, values }, index) => {
    const rotation = solved.rotationsDeg[index]!;
    const target = basis.target;
    const rotated = composeAnimatedCharacterPartTransform(basis, instance.clip.adaptiveBasis.fixedCharacterCenter, [
      { target, property: 'transform.rotationDeg', value: rotation },
      { target, property: 'transform.scaleX', value: values['transform.scaleX'] },
      { target, property: 'transform.scaleY', value: values['transform.scaleY'] },
    ]);
    const originalJoint = transformPoint(rotated, segment.joint);
    const plannedJoint = solved.joints[index]!;
    const planned = [rotation, plannedJoint.x - originalJoint.x, plannedJoint.y - originalJoint.y];
    for (const [i, property] of IK_PROPERTIES.entries()) {
      const edit = targets[index]![i];
      if (edit && Math.abs(edit.sourceTimeMs - edit.sourceFrameTimeMs) > 1e-8) {
        // Earlier writes in this same transaction may have changed the tracks.
        // Refresh only the original event/action on our own staged snapshot.
        const current = refreshCharacterActionPlayheadEdit(next, address, { ...edit, eventId: edit.event.id });
        if (!current) throw new Error('动作段编辑目标已失效，请重新选择后再操作。');
        next = writeInBetweenIkValue(next, current, instance.character.id, segment.partId, property, planned[i]!);
        inverted = true;
      } else next = service.apply(next, { ...address, partId: segment.partId, autoKey: true, actionEdit: edit ?? null },
        { [property]: planned[i]! });
    }
  });
  const tip = transformPoint(instance.localToStage, solved.joints.at(-1)!);
  if (inverted) {
    const actual = characterArmTipOnStage(next, address, chainId);
    if (Math.hypot(actual.x - tip.x, actual.y - tip.y) > 0.01)
      throw new Error('当前源帧的实际腕点与解算不一致，已取消写入。请移到相邻源关键帧再试。');
  }
  return { project: next, tip, jointAnglesDeg: solved.jointAnglesDeg };
}
