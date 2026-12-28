import { resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type { Layer } from '../models/layer';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { findAssetById, findCharacterById } from './projectCollectionIndex';
import { resolveEffectiveRig } from '../selectors/layerCharacterAppearance';

type HandSide = 'left' | 'right';

const FRONT_THUMB_RE = /(thumb|拇指|前指|front[-_\s]?hand)/i;
const PALM_LIKE_RE = /(hand|palm|wrist|手掌|手腕|手|腕)/i;
const NON_HAND_LIMB_RE = /(sleeve|arm|手臂|胳膊|衣袖|袖子|袖)/i;
const LEFT_SIDE_RE = /(?:^|[\s:_\-/.])(?:left|l)(?:$|[\s:_\-/.])|左/i;
const RIGHT_SIDE_RE = /(?:^|[\s:_\-/.])(?:right|r)(?:$|[\s:_\-/.])|右/i;
const LEFT_CAMEL_RE = /(?<=[a-z])(?:Left|L)(?=$|[^a-z])/;
const RIGHT_CAMEL_RE = /(?<=[a-z])(?:Right|R)(?=$|[^a-z])/;

export function isFrontThumbPart(partName: string | undefined, sourceId: string | undefined): boolean {
  return FRONT_THUMB_RE.test(partName ?? '') || FRONT_THUMB_RE.test(sourceId ?? '');
}

export function isPalmLikePart(partName: string | undefined, sourceId: string | undefined): boolean {
  if (isFrontThumbPart(partName, sourceId)) return false;
  if (NON_HAND_LIMB_RE.test(partName ?? '') && !/(palm|wrist|手掌|手腕)/i.test(partName ?? '')) return false;
  if (NON_HAND_LIMB_RE.test(sourceId ?? '') && !/(palm|wrist|手掌|手腕)/i.test(sourceId ?? '')) return false;
  return PALM_LIKE_RE.test(partName ?? '') || PALM_LIKE_RE.test(sourceId ?? '');
}

function inferHandSide(...values: readonly (string | undefined)[]): HandSide | 'ambiguous' | undefined {
  let detected: HandSide | undefined;
  for (const value of values) {
    if (!value) continue;
    const isLeft = LEFT_SIDE_RE.test(value) || LEFT_CAMEL_RE.test(value) || /\bleft/i.test(value);
    const isRight = RIGHT_SIDE_RE.test(value) || RIGHT_CAMEL_RE.test(value) || /\bright/i.test(value);
    if (isLeft && isRight) return 'ambiguous';
    const side: HandSide | undefined = isLeft ? 'left' : isRight ? 'right' : undefined;
    if (!side) continue;
    if (detected && detected !== side) return 'ambiguous';
    detected = side;
  }
  return detected;
}

function slotHandSide(semanticSlot: string | undefined): HandSide | undefined {
  if (semanticSlot === 'hand.L') return 'left';
  if (semanticSlot === 'hand.R') return 'right';
  return undefined;
}

export interface PropOcclusionLayerInput {
  readonly id: string;
  readonly layer: Layer;
  readonly effectiveDepth?: number;
  readonly visible: boolean;
  readonly opacity: number;
  readonly control?: boolean;
  readonly parts: readonly { readonly characterPartId?: string; readonly drawOrder: number }[];
}

export interface PropOcclusionFrontOverlay {
  readonly characterLayerId: string;
  readonly characterPartIds: ReadonlySet<string>;
}

export interface CharacterPropOcclusionSplit {
  readonly hiddenPartIdsByCharacterId: ReadonlyMap<string, ReadonlySet<string>>;
  readonly frontOverlaysAfterPropId: ReadonlyMap<string, readonly PropOcclusionFrontOverlay[]>;
}

const EMPTY_CHARACTER_PROP_OCCLUSION_SPLIT: CharacterPropOcclusionSplit = Object.freeze({
  hiddenPartIdsByCharacterId: new Map<string, ReadonlySet<string>>(),
  frontOverlaysAfterPropId: new Map<string, readonly PropOcclusionFrontOverlay[]>(),
});

/**
 * Splits a character's front-thumb part(s) after a held prop layer so rendering
 * shows palm behind, prop in the middle, and thumb in front. Filters strictly
 * by the bound hand's side and/or bone branch so left-hand props never hoist a
 * right-hand thumb and non-hand attachments never trigger a thumb split.
 * Whole-hand rigs or ambiguous bindings yield an empty split (whole-hand fallback).
 */
export function resolveCharacterPropOcclusionSplits(input: {
  readonly project: Pick<Project, 'characters' | 'assets'>;
  readonly shot: Pick<Shot, 'id'>;
  readonly layers: readonly PropOcclusionLayerInput[];
  readonly timeMs: number;
}): CharacterPropOcclusionSplit {
  // Zero-allocation fast exit: a split requires at least one visible character
  // followed by a visible non-character prop with a parent binding.
  let seenVisibleCharacter = false;
  let hasCandidateProp = false;
  for (let i = 0; i < input.layers.length; i++) {
    const entry = input.layers[i]!;
    if (entry.control || !entry.visible || entry.opacity <= 0.01) continue;
    if (entry.layer.source.kind === 'character') {
      seenVisibleCharacter = true;
    } else if (seenVisibleCharacter && (entry.layer.parentLayerId || entry.layer.parentKeys?.length)) {
      hasCandidateProp = true;
      break;
    }
  }
  if (!hasCandidateProp) return EMPTY_CHARACTER_PROP_OCCLUSION_SPLIT;

  const indexById = new Map<string, number>();
  input.layers.forEach((entry, index) => indexById.set(entry.id, index));

  // Assign each (characterLayerId, thumbPartId) to at most one prop (the topmost
  // matching prop) so holding two props (one per hand) splits both thumbs cleanly
  // without ever duplicating any single thumb part.
  let propByCharThumb: Map<string, { charLayerId: string; propId: string; thumbPartId: string }> | undefined;

  for (let propIndex = 0; propIndex < input.layers.length; propIndex++) {
    const prop = input.layers[propIndex]!;
    if (prop.control || !prop.visible || prop.opacity <= 0.01) continue;
    if (prop.layer.source.kind === 'character') continue;
    if (!prop.layer.parentLayerId && !prop.layer.parentKeys?.length) continue;

    const binding = resolveLayerParentBindingAtTime(prop.layer, input.timeMs);
    if (!binding.parentLayerId) continue;
    const charIndex = indexById.get(binding.parentLayerId);
    if (charIndex === undefined || charIndex >= propIndex) continue;

    const charEntry = input.layers[charIndex]!;
    if (charEntry.control || !charEntry.visible || charEntry.opacity <= 0.01) continue;
    if (charEntry.layer.source.kind !== 'character') continue;
    if (Math.abs((charEntry.effectiveDepth ?? 0) - (prop.effectiveDepth ?? 0)) > 1e-6) continue;

    const charId = charEntry.layer.source.characterId;
    const rawChar = findCharacterById(input.project.characters, charId);
    if (rawChar?.mode !== 'adaptive-parts') continue;
    const character = resolveEffectiveRig(rawChar, charEntry.layer);
    const partDefById = new Map(character.parts.map((part) => [part.partId, part]));
    const bones = character.bones ?? [];
    const boneById = new Map(bones.map((bone) => [bone.id, bone]));
    const boneByPartId = new Map<string, (typeof bones)[number]>();
    const childBonesByParentId = new Map<string, string[]>();
    for (const bone of bones) {
      if (bone.partId) boneByPartId.set(bone.partId, bone);
      if (bone.parentBoneId) {
        const list = childBonesByParentId.get(bone.parentBoneId) ?? [];
        list.push(bone.id);
        childBonesByParentId.set(bone.parentBoneId, list);
      }
    }
    const collectSubtree = (rootBoneId: string): Set<string> => {
      const result = new Set<string>();
      const queue = [rootBoneId];
      while (queue.length > 0) {
        const current = queue.pop()!;
        if (result.has(current)) continue;
        result.add(current);
        for (const childId of childBonesByParentId.get(current) ?? []) queue.push(childId);
      }
      return result;
    };
    const ancestorBonesOf = (boneId: string | null | undefined) => {
      const chain: (typeof bones)[number][] = [];
      let current = boneId ? boneById.get(boneId) : undefined;
      const seen = new Set<string>();
      while (current && !seen.has(current.id)) {
        seen.add(current.id);
        chain.push(current);
        current = current.parentBoneId ? boneById.get(current.parentBoneId) : undefined;
      }
      return chain;
    };
    const labelsOf = (partId: string) => {
      const def = partDefById.get(partId);
      if (!def) return null;
      const assetName = def.assetId ? findAssetById(input.project.assets, def.assetId)?.name : undefined;
      const bone = boneByPartId.get(partId);
      return {
        label: bone?.name ?? assetName,
        sourceId: def.source.sourceId,
        assetName,
        bone,
      };
    };
    const sideOfPart = (partId: string): HandSide | undefined => {
      const labels = labelsOf(partId);
      if (!labels) return undefined;
      const slotSide = slotHandSide(labels.bone?.semanticSlot);
      if (slotSide) return slotSide;
      const ancestors = ancestorBonesOf(labels.bone?.parentBoneId);
      // Explicit hand-bone branch ancestry beats reused asset/source names (e.g., thumb.left art on hand.R bone).
      for (const ancestor of ancestors) {
        const ancSlot = slotHandSide(ancestor.semanticSlot);
        if (ancSlot) return ancSlot;
      }
      for (const ancestor of ancestors) {
        if (!isPalmLikePart(ancestor.name, undefined)) continue;
        const ancSide = inferHandSide(ancestor.name);
        if (ancSide === 'ambiguous') return undefined;
        if (ancSide) return ancSide;
      }
      const ownSide = inferHandSide(labels.bone?.name, labels.sourceId, labels.assetName);
      if (ownSide === 'ambiguous') return undefined;
      if (ownSide) return ownSide;
      for (const ancestor of ancestors) {
        const ancSide = inferHandSide(ancestor.name);
        if (ancSide === 'ambiguous') return undefined;
        if (ancSide) return ancSide;
      }
      return undefined;
    };

    const attachedPartId = binding.parentAttachment?.target.kind === 'character-part'
      ? binding.parentAttachment.target.partId
      : undefined;

    let referenceOrder: number | undefined;
    let targetSide: HandSide | undefined;
    let branchBoneIds: ReadonlySet<string> | null = null;

    if (attachedPartId !== undefined) {
      const attachedRenderPart = charEntry.parts.find((p) => p.characterPartId === attachedPartId);
      const attachedLabels = labelsOf(attachedPartId);
      if (!attachedRenderPart || !attachedLabels) continue;
      const chain = ancestorBonesOf(attachedLabels.bone?.id);
      const isHandAttachment =
        isPalmLikePart(attachedLabels.label, attachedLabels.sourceId) ||
        isPalmLikePart(attachedLabels.assetName, attachedLabels.sourceId) ||
        chain.some((bone) => slotHandSide(bone.semanticSlot) !== undefined || isPalmLikePart(bone.name, undefined));
      if (!isHandAttachment) continue;
      referenceOrder = attachedRenderPart.drawOrder;
      targetSide = sideOfPart(attachedPartId);
      if (attachedLabels.bone) {
        const handRoot = chain.find((bone) => slotHandSide(bone.semanticSlot) !== undefined || isPalmLikePart(bone.name, undefined))
          ?? attachedLabels.bone;
        branchBoneIds = collectSubtree(handRoot.id);
      }
    } else {
      // Non-part attachment: only split when exactly one unambiguous hand side
      // matches a palm-like part (otherwise fall back to whole-hand rendering).
      const palms: Array<{ drawOrder: number; side: HandSide | undefined; boneId?: string }> = [];
      for (const part of charEntry.parts) {
        if (!part.characterPartId) continue;
        const labels = labelsOf(part.characterPartId);
        if (!labels) continue;
        if (isPalmLikePart(labels.label, labels.sourceId) || isPalmLikePart(labels.assetName, labels.sourceId)) {
          palms.push({ drawOrder: part.drawOrder, side: sideOfPart(part.characterPartId), boneId: labels.bone?.id });
        }
      }
      if (palms.length === 0) continue;
      const distinctSides = new Set(palms.map((p) => p.side).filter((s): s is HandSide => s !== undefined));
      if (distinctSides.size > 1) continue;
      if (distinctSides.size === 0 && palms.length > 1) continue;
      if (distinctSides.size === 1 && palms.some((p) => p.side === undefined)) continue;
      targetSide = distinctSides.size === 1 ? [...distinctSides][0] : undefined;
      referenceOrder = Math.min(...palms.map((p) => p.drawOrder));
      const rootBoneId = palms.find((p) => p.boneId)?.boneId;
      if (palms.length === 1 && rootBoneId) {
        branchBoneIds = collectSubtree(rootBoneId);
      }
    }
    if (referenceOrder === undefined) continue;

    for (const part of charEntry.parts) {
      if (!part.characterPartId || part.drawOrder <= referenceOrder) continue;
      const labels = labelsOf(part.characterPartId);
      if (!labels) continue;
      if (!isFrontThumbPart(labels.label, labels.sourceId) && !isFrontThumbPart(labels.assetName, labels.sourceId)) continue;
      const thumbSide = sideOfPart(part.characterPartId);
      const inSameBranch = Boolean(branchBoneIds && labels.bone && branchBoneIds.has(labels.bone.id));
      // When both the bound palm and the candidate thumb have explicit bone branches,
      // branch membership is authoritative (prevents reused opposite-side artwork from leaking).
      if (branchBoneIds && labels.bone && !inSameBranch) continue;
      const sideMatches = targetSide !== undefined && thumbSide === targetSide;
      const branchMatches = inSameBranch && (targetSide === undefined || thumbSide === undefined || thumbSide === targetSide);
      if (!sideMatches && !branchMatches) continue;
      if (!propByCharThumb) propByCharThumb = new Map();
      propByCharThumb.set(`${charEntry.id}\u0000${part.characterPartId}`, {
        charLayerId: charEntry.id,
        propId: prop.id,
        thumbPartId: part.characterPartId,
      });
    }
  }

  if (!propByCharThumb || propByCharThumb.size === 0) return EMPTY_CHARACTER_PROP_OCCLUSION_SPLIT;

  const hiddenPartIdsByCharacterId = new Map<string, Set<string>>();
  const frontOverlaysAfterPropId = new Map<string, PropOcclusionFrontOverlay[]>();
  const byPropAndChar = new Map<string, Map<string, Set<string>>>();
  for (const { charLayerId, propId, thumbPartId } of propByCharThumb.values()) {
    let hidden = hiddenPartIdsByCharacterId.get(charLayerId);
    if (!hidden) {
      hidden = new Set<string>();
      hiddenPartIdsByCharacterId.set(charLayerId, hidden);
    }
    hidden.add(thumbPartId);

    let charMap = byPropAndChar.get(propId);
    if (!charMap) {
      charMap = new Map<string, Set<string>>();
      byPropAndChar.set(propId, charMap);
    }
    let partSet = charMap.get(charLayerId);
    if (!partSet) {
      partSet = new Set<string>();
      charMap.set(charLayerId, partSet);
    }
    partSet.add(thumbPartId);
  }
  for (const [propId, charMap] of byPropAndChar) {
    const list: PropOcclusionFrontOverlay[] = [];
    for (const [characterLayerId, characterPartIds] of charMap) {
      list.push({ characterLayerId, characterPartIds });
    }
    frontOverlaysAfterPropId.set(propId, list);
  }

  return { hiddenPartIdsByCharacterId, frontOverlaysAfterPropId };
}
