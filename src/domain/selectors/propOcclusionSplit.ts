import { resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type { Layer } from '../models/layer';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { resolveEffectiveRig } from '../selectors/layerCharacterAppearance';

const FRONT_THUMB_RE = /(thumb|拇指|前指|front[-_\s]?hand)/i;
const PALM_LIKE_RE = /(hand|palm|wrist|手掌|手腕|手|腕)/i;

export function isFrontThumbPart(partName: string | undefined, sourceId: string | undefined): boolean {
  return FRONT_THUMB_RE.test(partName ?? '') || FRONT_THUMB_RE.test(sourceId ?? '');
}

export function isPalmLikePart(partName: string | undefined, sourceId: string | undefined): boolean {
  if (isFrontThumbPart(partName, sourceId)) return false;
  return PALM_LIKE_RE.test(partName ?? '') || PALM_LIKE_RE.test(sourceId ?? '');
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

/**
 * Splits a character's front-thumb part(s) after a held prop layer so rendering
 * shows palm behind, prop in the middle, and thumb in front. Whole-hand rigs
 * without a split thumb part (or thumbs ordered at/below the palm) yield an
 * empty split and continue rendering normally.
 */
export function resolveCharacterPropOcclusionSplits(input: {
  readonly project: Pick<Project, 'characters' | 'assets'>;
  readonly shot: Pick<Shot, 'id'>;
  readonly layers: readonly PropOcclusionLayerInput[];
  readonly timeMs: number;
}): CharacterPropOcclusionSplit {
  const hiddenPartIdsByCharacterId = new Map<string, Set<string>>();
  const frontOverlaysAfterPropId = new Map<string, PropOcclusionFrontOverlay[]>();
  const indexById = new Map<string, number>();
  input.layers.forEach((entry, index) => indexById.set(entry.id, index));
  const assetNameById = new Map(input.project.assets.map((asset) => [asset.id, asset.name]));

  // Track the topmost prop each character splits for so a single thumb part is
  // never rendered twice even if a character holds multiple props simultaneously.
  const latestThumbOverlayByChar = new Map<string, { propId: string; partIds: Set<string> }>();

  for (let propIndex = 0; propIndex < input.layers.length; propIndex++) {
    const prop = input.layers[propIndex]!;
    if (prop.control || !prop.visible || prop.opacity <= 0.01) continue;
    if (prop.layer.source.kind === 'character') continue;

    const binding = resolveLayerParentBindingAtTime(prop.layer, input.timeMs);
    if (!binding.parentLayerId) continue;
    const charIndex = indexById.get(binding.parentLayerId);
    if (charIndex === undefined || charIndex >= propIndex) continue;

    const charEntry = input.layers[charIndex]!;
    if (charEntry.control || !charEntry.visible || charEntry.opacity <= 0.01) continue;
    if (charEntry.layer.source.kind !== 'character') continue;
    if (Math.abs((charEntry.effectiveDepth ?? 0) - (prop.effectiveDepth ?? 0)) > 1e-6) continue;

    const charId = charEntry.layer.source.characterId;
    const rawChar = input.project.characters.find((c) => c.id === charId);
    if (rawChar?.mode !== 'adaptive-parts') continue;
    const character = resolveEffectiveRig(rawChar, charEntry.layer);
    const partDefById = new Map(character.parts.map((part) => [part.partId, part]));
    const boneNameByPartId = new Map<string, string>();
    for (const bone of character.bones ?? []) {
      if (bone.partId && bone.name) boneNameByPartId.set(bone.partId, bone.name);
    }
    const labelsOf = (partId: string) => {
      const def = partDefById.get(partId);
      if (!def) return null;
      const assetName = def.assetId ? assetNameById.get(def.assetId) : undefined;
      return {
        label: boneNameByPartId.get(partId) ?? assetName,
        sourceId: def.source.sourceId,
        assetName,
      };
    };

    const attachedPartId = binding.parentAttachment?.target.kind === 'character-part' ? binding.parentAttachment.target.partId : undefined;
    const attachedOrder = attachedPartId
      ? charEntry.parts.find((p) => p.characterPartId === attachedPartId)?.drawOrder
      : undefined;
    let referenceOrder = attachedOrder;
    if (referenceOrder === undefined) {
      for (const part of charEntry.parts) {
        if (!part.characterPartId) continue;
        const labels = labelsOf(part.characterPartId);
        if (!labels) continue;
        if (isPalmLikePart(labels.label, labels.sourceId) || isPalmLikePart(labels.assetName, labels.sourceId)) {
          referenceOrder = referenceOrder === undefined ? part.drawOrder : Math.min(referenceOrder, part.drawOrder);
        }
      }
    }
    if (referenceOrder === undefined) continue;

    const thumbPartIds = new Set<string>();
    for (const part of charEntry.parts) {
      if (!part.characterPartId || part.drawOrder <= referenceOrder) continue;
      const labels = labelsOf(part.characterPartId);
      if (!labels) continue;
      if (isFrontThumbPart(labels.label, labels.sourceId) || isFrontThumbPart(labels.assetName, labels.sourceId)) {
        thumbPartIds.add(part.characterPartId);
      }
    }
    if (thumbPartIds.size === 0) continue;

    latestThumbOverlayByChar.set(charEntry.id, { propId: prop.id, partIds: thumbPartIds });
  }

  for (const [charLayerId, { propId, partIds }] of latestThumbOverlayByChar) {
    hiddenPartIdsByCharacterId.set(charLayerId, partIds);
    const list = frontOverlaysAfterPropId.get(propId) ?? [];
    list.push({ characterLayerId: charLayerId, characterPartIds: partIds });
    frontOverlaysAfterPropId.set(propId, list);
  }

  return { hiddenPartIdsByCharacterId, frontOverlaysAfterPropId };
}
