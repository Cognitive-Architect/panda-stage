import type { AdaptivePartsCharacter } from './models/character';

/**
 * #1524: the small, shared vocabulary used to match body Parts across two
 * Characters whose Part names, array order and skeleton topology differ.
 *
 * A semantic slot is a stable product concept ("left upper arm"), not a Bone id
 * and not a display name. Slots are derived from the Bone that drives a Part
 * when the rig has one (the `#1447` Bone contract binds a Bone to at most one
 * Part), and from the Part display name otherwise. Matching by slot is what
 * lets a long-armed Character reuse a short-armed Character's action without
 * falling back to name guessing or array position.
 */
export const CHARACTER_SEMANTIC_SLOTS = [
  'head',
  'neck',
  'torso',
  'hips',
  'upperArm.L',
  'lowerArm.L',
  'hand.L',
  'upperArm.R',
  'lowerArm.R',
  'hand.R',
  'upperLeg.L',
  'lowerLeg.L',
  'foot.L',
  'upperLeg.R',
  'lowerLeg.R',
  'foot.R',
  'accessory.L',
  'accessory.R',
  'accessory',
] as const;

export type CharacterSemanticSlot = (typeof CHARACTER_SEMANTIC_SLOTS)[number];

export interface CharacterSemanticPartSlot {
  readonly partId: string;
  readonly slot: CharacterSemanticSlot;
  /** Bone that drives the Part, when the rig binds one. */
  readonly boneId?: string;
  /** Bone rest length in Character units; the proportion basis for retargeting. */
  readonly boneLength?: number;
}

type Side = 'L' | 'R' | null;

function normalizeName(value: string | undefined): string {
  return (value ?? '')
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replaceAll(/[\s_\-.]/gu, ' ')
    .trim();
}

function sideOf(normalized: string): Side {
  const tokens = normalized.split(' ');
  const has = (...candidates: string[]) => tokens.some((token) => candidates.includes(token));
  if (has('l', 'left') || normalized.includes('左')) return 'L';
  if (has('r', 'right') || normalized.includes('右')) return 'R';
  return null;
}

function sideSuffix(side: Side): '' | '.L' | '.R' {
  return side === 'L' ? '.L' : side === 'R' ? '.R' : '';
}

type PairedSlotBase = 'upperArm' | 'lowerArm' | 'hand' | 'upperLeg' | 'lowerLeg' | 'foot';

/**
 * Paired limb slots only exist with a side in the schema (`upperArm.L`/`.R`, …),
 * so a name without a left/right marker maps to no slot at all instead of an
 * out-of-vocabulary `upperArm`. Only `accessory` has a legitimate side-less
 * variant.
 */
function slotFromName(normalized: string): CharacterSemanticSlot | null {
  if (!normalized) return null;
  const side = sideOf(normalized);
  const paired = (base: PairedSlotBase): CharacterSemanticSlot | null =>
    side ? (`${base}.${side}` as CharacterSemanticSlot) : null;
  const containsAny = (...needles: string[]) => needles.some((needle) => normalized.includes(needle));
  if (containsAny('head', '头')) return 'head';
  if (containsAny('neck', '脖子', '颈')) return 'neck';
  if (containsAny('hip', 'pelvis', 'waist', '胯', '腰')) return 'hips';
  if (containsAny('torso', 'body', 'chest', 'spine', '躯干', '身体', '胸')) return 'torso';
  if (containsAny('upper arm', 'upperarm', 'shoulder', '大臂', '上臂', '肩')) return paired('upperArm');
  if (containsAny('lower arm', 'lowerarm', 'forearm', 'elbow', '小臂', '前臂', '肘')) return paired('lowerArm');
  if (containsAny('hand', 'wrist', 'palm', '手', '腕')) return paired('hand');
  if (containsAny('upper leg', 'upperleg', 'thigh', '大腿')) return paired('upperLeg');
  if (containsAny('lower leg', 'lowerleg', 'shin', 'calf', '小腿')) return paired('lowerLeg');
  if (containsAny('foot', 'feet', 'ankle', '脚')) return paired('foot');
  if (containsAny('accessory', 'prop', '附件', '配件')) {
    return `accessory${sideSuffix(side)}` as CharacterSemanticSlot;
  }
  return null;
}

/** Opposite side of a paired slot; a side-less slot mirrors onto itself. */
export function mirrorSemanticSlot(slot: CharacterSemanticSlot): CharacterSemanticSlot {
  if (slot.endsWith('.L')) return `${slot.slice(0, -2)}.R` as CharacterSemanticSlot;
  if (slot.endsWith('.R')) return `${slot.slice(0, -2)}.L` as CharacterSemanticSlot;
  return slot;
}

/**
 * Restrict slot inference to a subset of Parts, for example only the visible,
 * non-protected Parts a retarget may actually use.
 */
export interface CharacterSemanticSlotScope {
  readonly partIds?: ReadonlySet<string>;
}

/** A slot inferred by more than one Part; the author must confirm the pairing. */
export interface CharacterSemanticSlotAmbiguity {
  readonly slot: CharacterSemanticSlot;
  readonly partIds: readonly string[];
}

/**
 * Resolve the semantic slot of every Part that has one. Precedence is Bone name
 * first (a rig-aware Part wins over a decorative name), then the Part display
 * name.
 *
 * The result is a per-Part lookup: labels, mirroring and proportions read it by
 * `partId`, so every Part that has a slot is returned even when two Parts infer
 * the same one. Callers that need exactly one Part per slot must use
 * `characterSemanticSlotIndex`, which refuses ambiguous slots instead of
 * choosing by Part array order, and `characterSemanticSlotAmbiguities` to report
 * them.
 */
export function resolveCharacterSemanticPartSlots(
  character: AdaptivePartsCharacter,
  scope?: CharacterSemanticSlotScope,
): ReadonlyMap<string, CharacterSemanticPartSlot> {
  const bonesByPartId = new Map<string, NonNullable<AdaptivePartsCharacter['bones']>[number][]>();
  for (const bone of character.bones ?? []) {
    if (!bone.partId) continue;
    const list = bonesByPartId.get(bone.partId) ?? [];
    list.push(bone);
    bonesByPartId.set(bone.partId, list);
  }
  const byPartId = new Map<string, CharacterSemanticPartSlot>();
  for (const part of character.parts) {
    if (scope?.partIds && !scope.partIds.has(part.partId)) continue;
    const bone = bonesByPartId.get(part.partId)?.[0];
    const slot = slotFromName(normalizeName(bone?.name)) ?? slotFromName(normalizeName(part.displayName));
    if (!slot) continue;
    byPartId.set(part.partId, {
      partId: part.partId,
      slot,
      ...(bone ? { boneId: bone.id } : {}),
      ...(bone?.length !== undefined ? { boneLength: bone.length } : {}),
    });
  }
  return byPartId;
}

/**
 * Slots inferred by two or more Parts, sorted by the canonical slot order with
 * the Part ids sorted so the report does not depend on Part array order. The
 * mapping suggestion refuses to pick a Part for these slots.
 */
export function characterSemanticSlotAmbiguities(
  character: AdaptivePartsCharacter,
  scope?: CharacterSemanticSlotScope,
): CharacterSemanticSlotAmbiguity[] {
  const bySlot = new Map<CharacterSemanticSlot, string[]>();
  for (const entry of resolveCharacterSemanticPartSlots(character, scope).values()) {
    const partIds = bySlot.get(entry.slot) ?? [];
    partIds.push(entry.partId);
    bySlot.set(entry.slot, partIds);
  }
  return [...bySlot.entries()]
    .flatMap(([slot, partIds]) => partIds.length > 1 ? [{ slot, partIds: [...partIds].sort() }] : [])
    .sort((left, right) =>
      CHARACTER_SEMANTIC_SLOTS.indexOf(left.slot) - CHARACTER_SEMANTIC_SLOTS.indexOf(right.slot));
}

/**
 * Index of a Character's Parts by semantic slot. Ambiguous slots are omitted so
 * no caller silently pairs by Part array order; an author's explicit
 * `targetPartId` is still honoured (and checked for usability) against the Part
 * itself, and `characterMotionMappingWarnings` reports the ambiguity separately.
 */
export function characterSemanticSlotIndex(
  character: AdaptivePartsCharacter,
  scope?: CharacterSemanticSlotScope,
): ReadonlyMap<CharacterSemanticSlot, CharacterSemanticPartSlot> {
  const ambiguous = new Set<CharacterSemanticSlot>(
    characterSemanticSlotAmbiguities(character, scope).map(({ slot }) => slot));
  const index = new Map<CharacterSemanticSlot, CharacterSemanticPartSlot>();
  for (const entry of resolveCharacterSemanticPartSlots(character, scope).values()) {
    if (ambiguous.has(entry.slot)) continue;
    index.set(entry.slot, entry);
  }
  return index;
}

/**
 * Proportional translation/bone-length ratio of one target Part against its
 * source counterpart. A missing, zero or non-finite basis returns `null` so the
 * caller keeps its explicit authored scale instead of dividing by zero.
 */
export function characterPartProportionRatio(
  source: CharacterSemanticPartSlot | undefined,
  target: CharacterSemanticPartSlot | undefined,
): number | null {
  const sourceLength = source?.boneLength;
  const targetLength = target?.boneLength;
  if (
    sourceLength === undefined ||
    targetLength === undefined ||
    !(sourceLength > 0) ||
    !(targetLength > 0) ||
    !Number.isFinite(sourceLength) ||
    !Number.isFinite(targetLength)
  ) {
    return null;
  }
  return targetLength / sourceLength;
}

/** #1535 semantic slot of one Bone, derived from its own name. */
export interface CharacterSemanticBoneSlot {
  readonly boneId: string;
  readonly slot: CharacterSemanticSlot;
  readonly boneLength?: number;
  readonly parentBoneId: string | null;
}

/**
 * #1535 the same vocabulary applied to Bones directly, so a Bone can be matched
 * across two rigs even when it drives no Part. Bone id, array order and parent
 * index are never the matching key; a duplicated slot keeps the first Bone in
 * authored order so the result is stable.
 */
export function resolveCharacterSemanticBoneSlots(
  character: AdaptivePartsCharacter,
): ReadonlyMap<string, CharacterSemanticBoneSlot> {
  const byBoneId = new Map<string, CharacterSemanticBoneSlot>();
  for (const bone of character.bones ?? []) {
    const slot = slotFromName(normalizeName(bone.name));
    if (!slot) continue;
    byBoneId.set(bone.id, {
      boneId: bone.id,
      slot,
      parentBoneId: bone.parentBoneId,
      ...(bone.length !== undefined ? { boneLength: bone.length } : {}),
    });
  }
  return byBoneId;
}

/** One Bone per slot; a duplicated slot keeps the first authored Bone. */
export function characterSemanticBoneSlotIndex(
  character: AdaptivePartsCharacter,
): ReadonlyMap<CharacterSemanticSlot, CharacterSemanticBoneSlot> {
  const index = new Map<CharacterSemanticSlot, CharacterSemanticBoneSlot>();
  for (const entry of resolveCharacterSemanticBoneSlots(character).values()) {
    if (!index.has(entry.slot)) index.set(entry.slot, entry);
  }
  return index;
}

/** Bones that infer the same slot; the suggestion leaves these unpaired. */
export function characterSemanticBoneSlotAmbiguities(
  character: AdaptivePartsCharacter,
): CharacterSemanticSlotAmbiguity[] {
  const bySlot = new Map<CharacterSemanticSlot, string[]>();
  for (const entry of resolveCharacterSemanticBoneSlots(character).values()) {
    const boneIds = bySlot.get(entry.slot) ?? [];
    boneIds.push(entry.boneId);
    bySlot.set(entry.slot, boneIds);
  }
  return [...bySlot.entries()]
    .filter(([, boneIds]) => boneIds.length > 1)
    .map(([slot, boneIds]) => ({ slot, partIds: [...boneIds].sort() }));
}
