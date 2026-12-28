import type { AdaptivePartsCharacter } from './models/character';
import type { CharacterSemanticSlotRole } from './models/characterSkin';

/**
 * Shared semantic vocabulary used across AutoRig (V1–V5) and cross-character
 * motion retargeting (adapted from #1526 `character-semantic-slots.ts` and
 * extended with AutoRig spine/chest/hair/tail/wing slots).
 *
 * A semantic slot is a stable product concept ("left upper arm"), independent
 * of Bone IDs (character-local entities) and display names.
 */
export const CHARACTER_SEMANTIC_SLOTS = [
  'root',
  'hips',
  'spine',
  'torso',
  'chest',
  'neck',
  'head',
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
  'hair',
  'tail',
  'wing.L',
  'wing.R',
  'accessory.L',
  'accessory.R',
  'accessory',
] as const;

export type CharacterSemanticSlot = (typeof CHARACTER_SEMANTIC_SLOTS)[number];

export type CharacterSemanticBodyRegion = 'root' | 'upper' | 'lower' | 'head' | 'leftArm' | 'rightArm' | 'leftLeg' | 'rightLeg' | 'extra';

export interface CharacterSemanticPartSlot {
  readonly partId: string;
  readonly slot: CharacterSemanticSlot;
  /** Bone that drives the Part, when the rig binds one. */
  readonly boneId?: string;
  /** Bone rest length in Character units; the proportion basis for retargeting. */
  readonly boneLength?: number;
}

export interface CharacterSemanticBoneSlot {
  readonly boneId: string;
  readonly slot: CharacterSemanticSlot;
  readonly boneLength?: number;
  readonly parentBoneId: string | null;
}

export interface CharacterSemanticSlotScope {
  readonly partIds?: ReadonlySet<string>;
}

export interface CharacterSemanticSlotAmbiguity {
  readonly slot: CharacterSemanticSlot;
  readonly partIds: readonly string[];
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

type PairedSlotBase = 'upperArm' | 'lowerArm' | 'hand' | 'upperLeg' | 'lowerLeg' | 'foot' | 'wing';

/**
 * Infers a canonical semantic slot from a bilingual (Chinese/English) part or bone name.
 * Paired limb slots require a side marker (`left`/`right`/`L`/`R`/`左`/`右`);
 * left/right follow the character's own anatomical perspective.
 */
export function inferSemanticSlotFromName(rawName: string | undefined): CharacterSemanticSlot | null {
  const normalized = normalizeName(rawName);
  if (!normalized) return null;
  const side = sideOf(normalized);
  const paired = (base: PairedSlotBase): CharacterSemanticSlot | null =>
    side ? (`${base}.${side}` as CharacterSemanticSlot) : null;
  const containsAny = (...needles: string[]) => needles.some((needle) => normalized.includes(needle));

  if (containsAny('hair', 'bangs', 'ponytail', '头发', '发饰', '刘海', '马尾', '呆毛')) return 'hair';
  if (containsAny('tail', '尾巴', '尾')) return 'tail';
  if (containsAny('wing', '翅膀', '羽翼')) return paired('wing') ?? 'accessory';
  if (containsAny('head', 'skull', '头', '脑袋')) return 'head';
  if (containsAny('neck', '脖子', '颈')) return 'neck';
  if (containsAny('root', '根骨', '根部', '重心')) return 'root';
  if (containsAny('hip', 'pelvis', 'waist', '骨盆', '胯', '腰', '臀')) return 'hips';
  if (containsAny('chest', 'upper torso', '胸', '上胸')) return 'chest';
  if (containsAny('spine', '脊柱', '脊椎')) return 'spine';
  if (containsAny('torso', 'body', 'trunk', '躯干', '身体', '上身')) return 'torso';
  if (containsAny('upper arm', 'upperarm', 'bicep', 'shoulder', '大臂', '上臂', '肩')) return paired('upperArm');
  if (containsAny('lower arm', 'lowerarm', 'forearm', 'elbow', '小臂', '前臂', '肘')) return paired('lowerArm');
  if (containsAny('hand', 'wrist', 'palm', 'fist', '手掌', '手腕', '手', '腕')) return paired('hand');
  if (containsAny('upper leg', 'upperleg', 'thigh', '大腿')) return paired('upperLeg');
  if (containsAny('lower leg', 'lowerleg', 'shin', 'calf', 'knee', '小腿', '膝')) return paired('lowerLeg');
  if (containsAny('foot', 'feet', 'ankle', 'shoe', 'boot', '脚', '足', '鞋')) return paired('foot');
  // Generic "arm" / "leg" fallback when paired side is given
  if (containsAny('arm', '臂', '胳膊')) return paired('upperArm');
  if (containsAny('leg', '腿')) return paired('upperLeg');
  if (containsAny('accessory', 'prop', 'cloak', 'cape', 'skirt', 'weapon', '附件', '配件', '道具', '披风', '衣摆', '裙摆')) {
    return `accessory${sideSuffix(side)}` as CharacterSemanticSlot;
  }
  return null;
}

/** Map C02 `CharacterSemanticSlotRole` onto the richer AutoRig bone/part semantic vocabulary. */
export function semanticSlotFromC02Role(role: CharacterSemanticSlotRole | undefined): CharacterSemanticSlot | null {
  switch (role) {
    case 'head': return 'head';
    case 'body': return 'torso';
    case 'left-arm': return 'upperArm.L';
    case 'right-arm': return 'upperArm.R';
    case 'left-leg': return 'upperLeg.L';
    case 'right-leg': return 'upperLeg.R';
    case 'hair': return 'hair';
    case 'accessory': return 'accessory';
    case 'prop-hand': return 'hand.R';
    default: return CHARACTER_SEMANTIC_SLOTS.includes(role as CharacterSemanticSlot) ? role as CharacterSemanticSlot : null;
  }
}

/** Opposite side of a paired slot; a side-less slot mirrors onto itself. */
export function mirrorSemanticSlot(slot: CharacterSemanticSlot): CharacterSemanticSlot {
  if (slot.endsWith('.L')) return `${slot.slice(0, -2)}.R` as CharacterSemanticSlot;
  if (slot.endsWith('.R')) return `${slot.slice(0, -2)}.L` as CharacterSemanticSlot;
  return slot;
}

/** Human-readable Chinese label for a semantic slot. */
export function semanticSlotLabel(slot: CharacterSemanticSlot): string {
  const labels: Record<CharacterSemanticSlot, string> = {
    root: '根骨',
    hips: '骨盆',
    spine: '脊柱',
    torso: '躯干',
    chest: '胸部',
    neck: '颈部',
    head: '头部',
    'upperArm.L': '左大臂',
    'lowerArm.L': '左小臂',
    'hand.L': '左手',
    'upperArm.R': '右大臂',
    'lowerArm.R': '右小臂',
    'hand.R': '右手',
    'upperLeg.L': '左大腿',
    'lowerLeg.L': '左小腿',
    'foot.L': '左脚',
    'upperLeg.R': '右大腿',
    'lowerLeg.R': '右小腿',
    'foot.R': '右脚',
    hair: '头发',
    tail: '尾巴',
    'wing.L': '左翼',
    'wing.R': '右翼',
    'accessory.L': '左配件',
    'accessory.R': '右配件',
    accessory: '配件',
  };
  return labels[slot];
}

/** Maps a semantic slot into broad body regions for partial-body motion masking (V5.03). */
export function semanticSlotBodyRegion(slot: CharacterSemanticSlot): CharacterSemanticBodyRegion {
  if (slot === 'root' || slot === 'hips') return 'root';
  if (slot === 'head' || slot === 'neck' || slot === 'hair') return 'head';
  if (slot === 'upperArm.L' || slot === 'lowerArm.L' || slot === 'hand.L') return 'leftArm';
  if (slot === 'upperArm.R' || slot === 'lowerArm.R' || slot === 'hand.R') return 'rightArm';
  if (slot === 'upperLeg.L' || slot === 'lowerLeg.L' || slot === 'foot.L') return 'leftLeg';
  if (slot === 'upperLeg.R' || slot === 'lowerLeg.R' || slot === 'foot.R') return 'rightLeg';
  if (slot === 'spine' || slot === 'torso' || slot === 'chest') return 'upper';
  return 'extra';
}

export const BODY_MASK_PRESETS = {
  full: new Set<CharacterSemanticSlot>(CHARACTER_SEMANTIC_SLOTS),
  upperBody: new Set<CharacterSemanticSlot>([
    'spine', 'torso', 'chest', 'neck', 'head', 'hair',
    'upperArm.L', 'lowerArm.L', 'hand.L',
    'upperArm.R', 'lowerArm.R', 'hand.R',
    'wing.L', 'wing.R', 'accessory.L', 'accessory.R', 'accessory',
  ]),
  lowerBody: new Set<CharacterSemanticSlot>([
    'root', 'hips',
    'upperLeg.L', 'lowerLeg.L', 'foot.L',
    'upperLeg.R', 'lowerLeg.R', 'foot.R',
    'tail',
  ]),
  leftArm: new Set<CharacterSemanticSlot>(['upperArm.L', 'lowerArm.L', 'hand.L']),
  rightArm: new Set<CharacterSemanticSlot>(['upperArm.R', 'lowerArm.R', 'hand.R']),
  headOnly: new Set<CharacterSemanticSlot>(['neck', 'head', 'hair']),
} as const;

export type BodyMaskPreset = keyof typeof BODY_MASK_PRESETS;

/**
 * Resolve the semantic slot of every Part that has one.
 * Precedence: explicit bone.semanticSlot > bone name > C02 semanticSlotRoles > part displayName.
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
    const slot =
      bone?.semanticSlot ??
      inferSemanticSlotFromName(bone?.name) ??
      semanticSlotFromC02Role(character.semanticSlotRoles?.[part.partId]) ??
      inferSemanticSlotFromName(part.displayName);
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
    .flatMap(([slot, partIds]) => (partIds.length > 1 ? [{ slot, partIds: [...partIds].sort() }] : []))
    .sort((left, right) =>
      CHARACTER_SEMANTIC_SLOTS.indexOf(left.slot) - CHARACTER_SEMANTIC_SLOTS.indexOf(right.slot));
}

export function characterSemanticSlotIndex(
  character: AdaptivePartsCharacter,
  scope?: CharacterSemanticSlotScope,
): ReadonlyMap<CharacterSemanticSlot, CharacterSemanticPartSlot> {
  const ambiguous = new Set<CharacterSemanticSlot>(
    characterSemanticSlotAmbiguities(character, scope).map(({ slot }) => slot),
  );
  const index = new Map<CharacterSemanticSlot, CharacterSemanticPartSlot>();
  for (const entry of resolveCharacterSemanticPartSlots(character, scope).values()) {
    if (ambiguous.has(entry.slot)) continue;
    index.set(entry.slot, entry);
  }
  return index;
}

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

/**
 * Resolve the semantic slot of every Bone directly.
 * Precedence: explicit `bone.semanticSlot` > bound Part's semantic role/name > Bone's own name.
 */
export function resolveCharacterSemanticBoneSlots(
  character: AdaptivePartsCharacter,
): ReadonlyMap<string, CharacterSemanticBoneSlot> {
  const partsById = new Map(character.parts.map((part) => [part.partId, part] as const));
  const byBoneId = new Map<string, CharacterSemanticBoneSlot>();
  for (const bone of character.bones ?? []) {
    const part = bone.partId ? partsById.get(bone.partId) : undefined;
    const slot =
      bone.semanticSlot ??
      inferSemanticSlotFromName(bone.name) ??
      (part ? semanticSlotFromC02Role(character.semanticSlotRoles?.[part.partId]) : null) ??
      (part ? inferSemanticSlotFromName(part.displayName) : null);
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

/** Contact solvers require explicitly mapped, unambiguous hand leaves.
 * Do not infer a safe attachment point from a display name or general rig role. */
export function contactHandBones(rig: AdaptivePartsCharacter) {
  const bones = rig.bones ?? [];
  const parents = new Set(bones.map(row => row.parentBoneId));
  return (['hand.L', 'hand.R'] as const).flatMap(slot => {
    const matches = bones.filter(row => row.semanticSlot === slot);
    return matches.length === 1 && !parents.has(matches[0]!.id) ? matches : [];
  });
}

export function characterSemanticBoneSlotIndex(
  character: AdaptivePartsCharacter,
): ReadonlyMap<CharacterSemanticSlot, CharacterSemanticBoneSlot> {
  const index = new Map<CharacterSemanticSlot, CharacterSemanticBoneSlot>();
  for (const entry of resolveCharacterSemanticBoneSlots(character).values()) {
    if (!index.has(entry.slot)) index.set(entry.slot, entry);
  }
  return index;
}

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
