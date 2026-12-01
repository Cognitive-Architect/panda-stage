import { invertAffineMatrix, multiplyAffineMatrices, type AffineMatrix2D } from '../../shared/affine-matrix';
import {
  characterActionEffectiveChannels,
  type CharacterActionMixSegment,
} from '../character-action-mix';
import {
  characterFaceAndMouthPartIds, composeAnimatedCharacterPartTransform, createCharacterPartAnimationClip,
  resolveCharacterActionForLayer, resolveCharacterActionPartBasis, resolveLayeredCharacterActionPartSource,
  resolveLayeredCharacterPartTransforms,
} from '../character-part-animation';
import { evaluateShotAtTime, type EvaluatedLayer } from '../evaluate-shot-at-time';
import type { EvaluatedAnimationValue } from '../evaluate-animation-core';
import { solveRigidArm, type ArmPoint } from '../geometry/rigidArmIk';
import { layerPivotStageVector } from '../layer-animation';
import {
  sameAnimationTarget,
  type AnimationProperty,
  type CharacterPartTargetRef,
} from '../models/animationCore';
import {
  CharacterArmChainSchema, DEFAULT_ARM_CHAIN_ID, DEFAULT_ARM_CHAIN_NAME, resolveCharacterArmChain,
  resolveCharacterArmChains, type CharacterArmChain, type CharacterArmChainEntry, type CharacterArmChainKind,
  type CharacterArmChainSource,
} from '../models/character';
import { ProjectSchema, type Project } from '../models/project';
import type { CharacterActionEvent } from '../models/timeline-event';
import { isValidFrameTime } from '../timeline/frame-grid';
import { CharacterMotionService, type CharacterMotionValues } from './CharacterMotionService';
import {
  isCharacterActionInstanceCopyForLayer,
  type CharacterActionInstanceEdit,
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
  const evaluated = displayed?.id === layer.id ? displayed : evaluateShotAtTime(shot, address.timeMs, project).layers.find(({ id }) => id === layer.id)!;
  const horizontal = layerPivotStageVector({ x: 1, y: 0 }, evaluated.rotationDeg, evaluated.scaleX, evaluated.scaleY, evaluated.flipX);
  const vertical = layerPivotStageVector({ x: 0, y: 1 }, evaluated.rotationDeg, evaluated.scaleX, evaluated.scaleY, evaluated.flipX);
  const localToStage = { a: horizontal.x, b: horizontal.y, c: vertical.x, d: vertical.y, tx: evaluated.x, ty: evaluated.y };
  return { character, evaluated, localToStage, clip: createCharacterPartAnimationClip(project, shot.id, layer.id), layer, shot };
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
  for (const basis of clip.targetBases) {
    const { partId } = basis.target;
    if (!basis.visible || excluded.has(partId) || boneBound.has(partId) ||
      !character.parts.some(part => part.partId === partId && part.visible)) continue;
    const local = layered?.get(partId) ?? composeAnimatedCharacterPartTransform(basis, clip.fixedCharacterCenter, values);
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

function motionInput(
  address: CharacterArmIkAddress,
  partId: string,
  actionEdit?: CharacterActionInstanceEdit | null,
) {
  return {
    ...address,
    partId,
    autoKey: true,
    // `null` is meaningful: it forbids the historical automatic instance-copy
    // routing so a free chain channel writes the ordinary Layer Clip (#1530 F04).
    ...(actionEdit === undefined ? {} : { actionEdit }),
  };
}

const NEUTRAL_PART_MOTION: CharacterMotionValues = {
  'transform.offsetX': 0, 'transform.offsetY': 0, 'transform.rotationDeg': 0,
  'transform.scaleX': 1, 'transform.scaleY': 1,
};

/** The effective transform values of one Part: base Clip pose plus the mixed action overlay. */
function resolvePartMotionValues(
  target: CharacterPartTargetRef,
  baseValues: readonly EvaluatedAnimationValue[],
  actionValues: readonly EvaluatedAnimationValue[],
): CharacterMotionValues {
  const values = { ...NEUTRAL_PART_MOTION };
  for (const entry of [...baseValues, ...actionValues]) {
    if (sameAnimationTarget(entry.target, target)) values[entry.property] = entry.value;
  }
  return values;
}

function calibrate(instance: ReturnType<typeof resolveArmInstance>, chain: CharacterArmChain) {
  const { character, clip, evaluated } = instance;
  const protectedIds = characterFaceAndMouthPartIds(character);
  const boneBound = boneBoundPartIds(character);
  const baseValues = evaluated.animationValues ?? [];
  const layered = evaluated.layeredCharacterAction;
  // #1530 F02: the formal display resolves the mixed values and the pivot
  // ownership of the segment that really drives each Part. Reusing that exact
  // resolution keeps the IK current tip, its solve calibration and its offset
  // write-back on the same basis as the rendered Part.
  const source = layered
    ? resolveLayeredCharacterActionPartSource(clip, character, baseValues, layered)
    : undefined;
  const actionValues = source?.actionValues ?? [];
  const pivotOwner = { partPivotOffsets: source?.pivotOffsets };
  const segments = chain.segments.map(segment => {
    const basis = clip.targetBases.find(({ target, visible }) => visible && target.partId === segment.partId);
    if (!basis || protectedIds.has(segment.partId)) throw new Error('骨链包含缺失、隐藏或由脸嘴系统控制的部件。');
    if (boneBound.has(segment.partId)) {
      throw new Error('骨链部件已绑定骨骼；骨架 IK 暂不支持骨骼绑定部件，请改用骨骼摆姿势或先解除骨骼绑定。');
    }
    const calibratedBasis = resolveCharacterActionPartBasis(basis, pivotOwner, protectedIds);
    const values = resolvePartMotionValues(calibratedBasis.target, baseValues, actionValues);
    const restMatrix = composeAnimatedCharacterPartTransform(calibratedBasis, clip.fixedCharacterCenter, []);
    const current = (Object.keys(values) as AnimationProperty[]).map(property => ({ target: calibratedBasis.target, property, value: values[property] }));
    const currentMatrix = composeAnimatedCharacterPartTransform(calibratedBasis, clip.fixedCharacterCenter, current);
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
  assertChainNotOwnedBySharedAction(address, instance, entry.chain);
  const { currentTip } = calibrate(instance, entry.chain);
  return transformPoint(instance.localToStage, currentTip);
}

/**
 * The exact overlay segments the formal evaluator mixed for this instant. A
 * single full-weight, unmasked override segment is evaluated without a
 * `contributions` list, so that one segment is rebuilt from its active event.
 */
function activeOverlaySegments(
  instance: ReturnType<typeof resolveArmInstance>,
  address: CharacterArmIkAddress,
): CharacterActionMixSegment[] {
  const layered = instance.evaluated.layeredCharacterAction;
  if (!layered) return [];
  if (layered.contributions?.length) return [...layered.contributions];
  const event = instance.shot.timelineEvents.find((candidate): candidate is CharacterActionEvent =>
    candidate.type === 'character-action' &&
    candidate.layerId === instance.layer.id &&
    candidate.startMs <= address.timeMs &&
    address.timeMs < candidate.endMs &&
    resolveCharacterActionForLayer(instance.character, candidate.actionId, instance.layer.id)?.id
      === layered.action.id);
  if (!event) return [];
  return [{
    eventId: event.id,
    eventStartMs: event.startMs,
    priority: event.priority ?? 0,
    weight: 1,
    blendMode: 'override',
    action: layered.action,
    localTimeMs: layered.localTimeMs,
  }];
}

/**
 * #1530 F02: the effective channels of the chain at this instant, derived from
 * the same contributions the formal evaluator mixed. A zero-weight,
 * faded-to-zero, masked-out or protected Part writes nothing and must not
 * block the chain, and a high-priority unrelated segment must not hide the
 * lower-priority action that really owns it.
 */
function effectiveChainChannels(
  address: CharacterArmIkAddress,
  instance: ReturnType<typeof resolveArmInstance>,
  partIds: ReadonlySet<string>,
): ReturnType<typeof characterActionEffectiveChannels> {
  const segments = activeOverlaySegments(instance, address);
  if (!segments.length) return [];
  return characterActionEffectiveChannels({
    segments,
    character: instance.character,
    protectedPartIds: characterFaceAndMouthPartIds(instance.character),
  }).filter(({ partId }) => partIds.has(partId));
}

/**
 * Historical read/edit guard: a shared or baked definition that really owns a
 * chain channel keeps the IK blocked (the chain is read-only through it). This
 * applies to the tip read as well as the write, exactly as before #1530.
 */
function assertChainNotOwnedBySharedAction(
  address: CharacterArmIkAddress,
  instance: ReturnType<typeof resolveArmInstance>,
  chain: CharacterArmChain,
): void {
  if (instance.evaluated.characterAction) throw new Error('当前动作段控制该骨链，请在段外摆姿势。');
  const chainPartIds = new Set(chain.segments.map(({ partId }) => partId));
  for (const channel of effectiveChainChannels(address, instance, chainPartIds)) {
    const owner = channel.segments.at(-1)!;
    if (!isCharacterActionInstanceCopyForLayer(owner.action, instance.layer.id)) {
      throw new Error('当前动作段控制该骨链，请在段外摆姿势。');
    }
  }
}

/**
 * #1530 F02: resolve each written property, not the whole Part. A
 * rotation-only mask must never receive the IK's free offset keys.
 * Preserve the historical ability of a single unambiguously owned Part to
 * author additional properties in its private copy when there is no property
 * mask. With an explicit property mask, only effective owned channels target
 * that copy; free channels belong to the Layer Clip.
 */
function resolveChainChannelWriteTarget(
  instance: ReturnType<typeof resolveArmInstance>,
  channels: ReturnType<typeof effectiveChainChannels>,
  property: AnimationProperty,
): CharacterActionInstanceEdit | null {
  const channel = channels.find(candidate => candidate.property === property);
  if (!channel) {
    const partWriters = [...new Set(channels.flatMap(({ segments }) => segments))];
    const owner = partWriters.length === 1 ? partWriters[0] : undefined;
    if (!owner || owner.mask?.properties?.length ||
        !isCharacterActionInstanceCopyForLayer(owner.action, instance.layer.id) ||
        owner.weight !== 1 || owner.blendMode !== 'override') return null;
    return { actionId: owner.action.id, eventId: owner.eventId };
  }
  const owner = channel.segments.at(-1)!;
  if (!isCharacterActionInstanceCopyForLayer(owner.action, instance.layer.id)) {
    throw new Error('当前动作段控制该骨链，请在段外摆姿势。');
  }
  if (channel.segments.length > 1 || owner.weight !== 1 || owner.blendMode !== 'override') {
    // A stacked or partial-weight channel keeps blending the lower pose, so a
    // single source-key write cannot guarantee the planned display value.
    throw new Error('当前骨链的通道由混合动作共同写入，无法保证写回结果；请在段外摆姿势。');
  }
  return { actionId: owner.action.id, eventId: owner.eventId };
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
  // A chain Part really owned by a shared/baked definition keeps the historical block.
  assertChainNotOwnedBySharedAction(address, instance, entry.chain);
  const inverse = invertAffineMatrix(instance.localToStage);
  if (!inverse) throw new Error('角色变换不可逆。');
  const { segments, rest, limits } = calibrate(instance, entry.chain);
  const localSeed = seed ?? segments.map(({ values }, index) => values['transform.rotationDeg'] -
    (segments[index - 1]?.values['transform.rotationDeg'] ?? 0));
  const solved = solveRigidArm(rest, transformPoint(inverse, stagePoint), limits, localSeed);
  const service = new CharacterMotionService();
  let next = project;
  segments.forEach(({ segment, basis, values }, index) => {
    const rotation = solved.rotationsDeg[index]!;
    const target = basis.target;
    const rotated = composeAnimatedCharacterPartTransform(basis, instance.clip.fixedCharacterCenter, [
      { target, property: 'transform.rotationDeg', value: rotation },
      { target, property: 'transform.scaleX', value: values['transform.scaleX'] },
      { target, property: 'transform.scaleY', value: values['transform.scaleY'] },
    ]);
    const originalJoint = transformPoint(rotated, segment.joint);
    const plannedJoint = solved.joints[index]!;
    // Group the three writes by their actual channel owner. The returned
    // Project remains one atomic IK plan even if it edits both a private
    // action and its base Clip; a rejected channel publishes no partial plan.
    const channels = effectiveChainChannels(address, instance, new Set([segment.partId]));
    const changes = {
      'transform.rotationDeg': rotation,
      'transform.offsetX': plannedJoint.x - originalJoint.x,
      'transform.offsetY': plannedJoint.y - originalJoint.y,
    };
    const writes = new Map<string | null, {
      actionEdit: CharacterActionInstanceEdit | null;
      changes: Partial<CharacterMotionValues>;
    }>();
    for (const [property, value] of Object.entries(changes) as [AnimationProperty, number][]) {
      const actionEdit = resolveChainChannelWriteTarget(instance, channels, property);
      const key = actionEdit?.eventId ?? null;
      let write = writes.get(key);
      if (!write) {
        write = { actionEdit, changes: {} };
        writes.set(key, write);
      }
      write.changes[property] = value;
    }
    for (const write of writes.values()) {
      next = service.apply(next, motionInput(address, segment.partId, write.actionEdit), write.changes);
    }
  });
  return { project: next, tip: transformPoint(instance.localToStage, solved.joints.at(-1)!), jointAnglesDeg: solved.jointAnglesDeg };
}
