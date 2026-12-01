import { characterFaceAndMouthPartIds } from '../character-part-animation';
import { characterActionSourceExtentMs } from '../character-action-source-time';
import {
  characterPartProportionRatio,
  characterSemanticSlotAmbiguities,
  characterSemanticSlotIndex,
  mirrorSemanticSlot,
  resolveCharacterSemanticPartSlots,
  type CharacterSemanticPartSlot,
  type CharacterSemanticSlot,
} from '../character-semantic-slots';
import { AnimationPropertySchema } from '../models/animationKeys';
import {
  CharacterMotionMappingSchema, LayeredCharacterActionSchema,
  type AdaptivePartsCharacter, type CharacterMotionMappingRule, type LayeredCharacterAction,
} from '../models/character';
import { ProjectSchema, type Project } from '../models/project';
import { isValidFrameTime } from '../timeline/frame-grid';
import { upsertCharacterActionEvent } from './CharacterActionEventService';
import { mapCharacterActionBoneTracks } from './characterBoneMotionTracks';

type MappingInput = {
  sourceCharacterId: string;
  sourceActionId: string;
  rules: readonly CharacterMotionMappingRule[];
};

function usableParts(character: AdaptivePartsCharacter) {
  const protectedParts = characterFaceAndMouthPartIds(character);
  return character.parts.filter(({ partId, visible }) => visible && !protectedParts.has(partId));
}

function usablePartIds(character: AdaptivePartsCharacter): Set<string> {
  return new Set(usableParts(character).map(({ partId }) => partId));
}

/**
 * Local ambiguity note (#1528 R06/A03): the target rig exposes more than one
 * Part for the same semantic slot, so the author must confirm the target Part
 * for the affected source Part instead of the service silently picking one.
 */
export const CHARACTER_MOTION_AMBIGUITY_REASON =
  '目标角色有多个部件对应同一语义部位，请为该部件手动选择目标部件。';

/**
 * Source-side variant: two source Parts infer the same slot, so no pairing may
 * pick one by track/array order; the author chooses the target explicitly.
 */
export const CHARACTER_MOTION_SOURCE_AMBIGUITY_REASON =
  '源角色有多个部件对应同一语义部位，请为该部件手动选择目标部件。';

/**
 * Target-side slot a rule asks for: a saved/generated `semanticRole` already
 * names the matched target slot, otherwise fall back to the source slot (flipped
 * when the rule mirrors the motion). The mapping service and the Inspector both
 * read the ambiguity from this single derivation.
 */
export function wantedCharacterMotionTargetSlot(
  sourceSlots: ReadonlyMap<string, CharacterSemanticPartSlot>,
  rule: Pick<CharacterMotionMappingRule, 'sourcePartId' | 'semanticRole' | 'mirror'>,
): CharacterSemanticSlot | undefined {
  if (rule.semanticRole) return rule.semanticRole;
  const slot = sourceSlots.get(rule.sourcePartId)?.slot;
  return slot ? (rule.mirror ? mirrorSemanticSlot(slot) : slot) : undefined;
}

/** Slots inferred by more than one usable Part, per rig side. */
export interface CharacterMotionMappingAmbiguities {
  readonly sourceSlots: ReadonlySet<CharacterSemanticSlot>;
  readonly targetSlots: ReadonlySet<CharacterSemanticSlot>;
}

/**
 * #1528 R06/A03: the local ambiguities a retarget must leave to the author.
 * Only usable Parts (visible, not face/mouth-protected) count, and the mapping
 * suggestion, its warnings and the Inspector all read this one derivation.
 */
export function characterMotionMappingAmbiguities(
  source: AdaptivePartsCharacter,
  target: AdaptivePartsCharacter,
): CharacterMotionMappingAmbiguities {
  const ambiguityReasons = (character: AdaptivePartsCharacter) => new Set<CharacterSemanticSlot>(
    characterSemanticSlotAmbiguities(character, { partIds: usablePartIds(character) })
      .map(({ slot }) => slot));
  return { sourceSlots: ambiguityReasons(source), targetSlots: ambiguityReasons(target) };
}

/**
 * The ambiguity a rule must let the author confirm before it can pair, or
 * `undefined` when the rule either already has a target or is unambiguous.
 */
export function characterMotionMappingRuleAmbiguityReason(
  sourceSlots: ReadonlyMap<string, CharacterSemanticPartSlot>,
  ambiguities: CharacterMotionMappingAmbiguities,
  rule: Pick<CharacterMotionMappingRule, 'sourcePartId' | 'semanticRole' | 'mirror'>,
): string | undefined {
  const sourceSlot = sourceSlots.get(rule.sourcePartId)?.slot;
  if (sourceSlot && ambiguities.sourceSlots.has(sourceSlot)) return CHARACTER_MOTION_SOURCE_AMBIGUITY_REASON;
  const wantedSlot = wantedCharacterMotionTargetSlot(sourceSlots, rule);
  return wantedSlot && ambiguities.targetSlots.has(wantedSlot)
    ? CHARACTER_MOTION_AMBIGUITY_REASON
    : undefined;
}

function normalizePartName(name: string | undefined) {
  return name?.trim().normalize('NFKC').toLocaleLowerCase();
}

/**
 * Suggest one rule per action Part. Semantic slots win over display names, so
 * two rigs that call the same limb differently still pair correctly (#1524);
 * the historical unique-display-name match stays as the fallback.
 */
export function suggestCharacterMotionMapping(source: AdaptivePartsCharacter, action: LayeredCharacterAction,
  target: AdaptivePartsCharacter, options?: { mirror?: boolean }): CharacterMotionMappingRule[] {
  const targets = usableParts(target);
  const sources = usableParts(source);
  const sourceSlots = resolveCharacterSemanticPartSlots(source);
  // An ambiguous slot on either rig refuses every automatic pairing: no Part may
  // win by Part/track array order (#1528 R06).
  const ambiguities = characterMotionMappingAmbiguities(source, target);
  const targetSlots = characterSemanticSlotIndex(target, { partIds: usablePartIds(target) });
  const mirror = options?.mirror === true;
  const ids = [...new Set(action.tracks.map(track => track.partId))];
  const selected = new Set<string>();
  return ids.map(sourcePartId => {
    const sourceSlot = sourceSlots.get(sourcePartId);
    const sourceAmbiguous = sourceSlot !== undefined && ambiguities.sourceSlots.has(sourceSlot.slot);
    const wantedSlot: CharacterSemanticSlot | undefined = sourceSlot && !sourceAmbiguous
      ? (mirror ? mirrorSemanticSlot(sourceSlot.slot) : sourceSlot.slot)
      : undefined;
    // #1530 F03: an ambiguous slot (2+ usable Parts on either rig) is not a
    // "no semantic match". It must stay unpaired for the author to confirm and
    // must never fall through to the unique-display-name fallback.
    const targetAmbiguous = wantedSlot !== undefined && ambiguities.targetSlots.has(wantedSlot);
    const ambiguous = sourceAmbiguous || targetAmbiguous;
    const slotCandidate = ambiguous || !wantedSlot ? undefined : targetSlots.get(wantedSlot);
    if (slotCandidate && !selected.has(slotCandidate.partId)) {
      selected.add(slotCandidate.partId);
      const ratio = characterPartProportionRatio(sourceSlot, slotCandidate);
      return {
        sourcePartId,
        targetPartId: slotCandidate.partId,
        mirror,
        // `translationScale` stays the author's extra multiplier; the rest
        // proportion is applied at plan time when both sides expose a Bone.
        translationScale: 1,
        semanticRole: wantedSlot,
        translationScaleMode: ratio === null ? 'explicit' as const : 'auto-proportion' as const,
        pivotOffset: { x: 0, y: 0 },
        properties: [...AnimationPropertySchema.options],
      };
    }
    // #1530 F03: ambiguity and "no semantic match" are different. An ambiguous
    // slot stays unpaired for the author to confirm and never reaches the
    // unique-display-name fallback; only a genuine miss uses that fallback.
    let targetPartId: string | undefined;
    if (!ambiguous) {
      const name = normalizePartName(sources.find(({ partId }) => partId === sourcePartId)?.displayName);
      const candidates = name ? targets.filter(part => normalizePartName(part.displayName) === name) : [];
      const candidateId = candidates.length === 1 ? candidates[0]?.partId : undefined;
      targetPartId = candidateId && !selected.has(candidateId) ? candidateId : undefined;
    }
    if (targetPartId) selected.add(targetPartId);
    return { sourcePartId, targetPartId, mirror, translationScale: 1, pivotOffset: { x: 0, y: 0 },
      ...(wantedSlot ? { semanticRole: wantedSlot } : {}),
      properties: [...AnimationPropertySchema.options] };
  });
}

/** Proportional basis of one mapped pair: the rest Bone length ratio. */
function mappedTranslationScale(
  rule: CharacterMotionMappingRule,
  sourceSlots: ReturnType<typeof resolveCharacterSemanticPartSlots>,
  targetPartSlots: ReturnType<typeof resolveCharacterSemanticPartSlots>,
): number {
  if (rule.translationScaleMode !== 'auto-proportion' || !rule.targetPartId) return rule.translationScale;
  const ratio = characterPartProportionRatio(
    sourceSlots.get(rule.sourcePartId),
    targetPartSlots.get(rule.targetPartId),
  );
  return ratio === null
    ? rule.translationScale
    : Math.min(100, Math.max(0.01, ratio * rule.translationScale));
}

/**
 * Per-Part retarget notes that must not block the whole mapping: a Part with no
 * target on the other rig, or a pair whose Bone parent chain disagrees so the
 * local rotation transfers without the same hierarchy.
 */
export function characterMotionMappingWarnings(
  source: AdaptivePartsCharacter,
  target: AdaptivePartsCharacter,
  rules: readonly CharacterMotionMappingRule[],
): { sourcePartId: string; reason: string }[] {
  const sourceSlots = resolveCharacterSemanticPartSlots(source);
  const ambiguities = characterMotionMappingAmbiguities(source, target);
  const targetSlots = characterSemanticSlotIndex(target, { partIds: usablePartIds(target) });
  const parentSlotOf = (character: AdaptivePartsCharacter, partId: string) => {
    const part = character.parts.find((entry) => entry.partId === partId);
    if (!part) return undefined;
    const bone = (character.bones ?? []).find((entry) => entry.partId === partId);
    const parentBoneId = bone?.parentBoneId ?? null;
    if (!parentBoneId) return undefined;
    const parentBone = (character.bones ?? []).find((entry) => entry.id === parentBoneId);
    return parentBone?.partId ? resolveCharacterSemanticPartSlots(character).get(parentBone.partId)?.slot : undefined;
  };
  const warnings: { sourcePartId: string; reason: string }[] = [];
  for (const rule of rules) {
    if (!rule.targetPartId) {
      warnings.push({ sourcePartId: rule.sourcePartId,
        reason: characterMotionMappingRuleAmbiguityReason(sourceSlots, ambiguities, rule)
          ?? '目标角色没有匹配的部件，该部件动作会局部跳过。' });
      continue;
    }
    const targetSlot = rule.semanticRole ? targetSlots.get(rule.semanticRole) : undefined;
    if (targetSlot && targetSlot.partId !== rule.targetPartId) {
      warnings.push({ sourcePartId: rule.sourcePartId, reason: '语义部位映射与所选目标部件不一致，请重新选择。' });
      continue;
    }
    const sourceParent = parentSlotOf(source, rule.sourcePartId);
    const targetParent = parentSlotOf(target, rule.targetPartId);
    if (sourceParent && targetParent && sourceParent !== targetParent) {
      warnings.push({ sourcePartId: rule.sourcePartId, reason: '两端父链语义不同，仅迁移局部姿态，不重排骨架。' });
    }
    if (!sourceSlots.has(rule.sourcePartId)) {
      warnings.push({ sourcePartId: rule.sourcePartId, reason: '源部件没有语义部位，按名称映射，比例需手工校准。' });
    }
  }
  return warnings;
}

/** Prepare the target occurrence and the saved mapping together so confirmation is one History entry. */
/**
 * #1539 R05: the Part half of one retarget, extracted so the Bone mapping saves a
 * mixed action through the SAME formal conversion instead of dropping or faking
 * its Part tracks. `rules` are real Part rules (one per source Part), never a
 * Bone id used as a `sourcePartId`.
 */
export function mapCharacterActionPartTracks(
  source: AdaptivePartsCharacter,
  target: AdaptivePartsCharacter,
  sourceAction: LayeredCharacterAction,
  rules: readonly CharacterMotionMappingRule[],
  clip: { readonly targetBases: readonly { readonly target: { readonly partId: string }; readonly visible: boolean }[] } | undefined,
): {
  tracks: LayeredCharacterAction['tracks'];
  headAnchorPartId: string | undefined;
  partPivotOffsets: NonNullable<LayeredCharacterAction['partPivotOffsets']>;
  missingSourcePartIds: string[];
} {
  const targetPartIds = usablePartIds(target);
  const sourcePartIds = usablePartIds(source);
  if (clip) {
    const bases = new Set(clip.targetBases.filter((basis) => basis.visible).map(({ target }) => target.partId));
    for (const id of targetPartIds) if (!bases.has(id)) targetPartIds.delete(id);
  }
  const bySource = new Map(rules.map((rule) => [rule.sourcePartId, rule]));
  // #1524: proportion-aware retarget. A rule authored as `auto-proportion`
  // derives its multiplier from the two rest Bone lengths, so a long-armed
  // Character receives the same travel distance in its own units.
  const sourceSlots = resolveCharacterSemanticPartSlots(source);
  const targetPartSlots = resolveCharacterSemanticPartSlots(target);
  const missingSourcePartIds = new Set<string>();
  const tracks: LayeredCharacterAction['tracks'] = [];
  for (const track of sourceAction.tracks) {
    const rule = bySource.get(track.partId);
    if (!rule?.targetPartId || !sourcePartIds.has(track.partId) || !targetPartIds.has(rule.targetPartId)) {
      missingSourcePartIds.add(track.partId);
      continue;
    }
    if (!rule.properties.includes(track.property)) continue;
    const translation = track.property === 'transform.offsetX' || track.property === 'transform.offsetY';
    const flip = rule.mirror && (track.property === 'transform.offsetX' || track.property === 'transform.rotationDeg');
    const translationScale = mappedTranslationScale(rule, sourceSlots, targetPartSlots);
    const multiplier = (translation ? translationScale : 1) * (flip ? -1 : 1);
    tracks.push({ ...track, partId: rule.targetPartId, keys: track.keys.map(key => ({ ...key, value: key.value * multiplier })) });
  }
  const mappedAnchor = sourceAction.headAnchorPartId ? bySource.get(sourceAction.headAnchorPartId)?.targetPartId : undefined;
  const headAnchorPartId = tracks.some(track => track.partId === mappedAnchor) ? mappedAnchor : undefined;
  const partPivotOffsets = rules.flatMap(({ targetPartId, pivotOffset }) => targetPartId && (pivotOffset.x || pivotOffset.y) &&
    tracks.some(track => track.partId === targetPartId && track.property !== 'transform.offsetX' && track.property !== 'transform.offsetY')
    ? [{ partId: targetPartId, offset: pivotOffset }] : []);
  return { tracks, headAnchorPartId, partPivotOffsets, missingSourcePartIds: [...missingSourcePartIds] };
}

export function planMappedCharacterMotion(project: Project, shotId: string, layerId: string, startMs: number, input: MappingInput,
  createId: () => string = () => crypto.randomUUID()) {
  const shot = project.shots.find(({ id }) => id === shotId);
  const layer = shot?.layers.find(({ id }) => id === layerId);
  const targetId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const target = project.characters.find(({ id }) => id === targetId);
  const source = project.characters.find(({ id }) => id === input.sourceCharacterId);
  const sourceAction = source?.actions?.find(({ id }) => id === input.sourceActionId);
  if (source?.mode !== 'adaptive-parts' || target?.mode !== 'adaptive-parts' || source.id === target.id ||
    !sourceAction || !('kind' in sourceAction) || !shot || !layer || layer.locked) throw new Error('请选择另一分件角色的可用身体动作。');
  if (!isValidFrameTime(startMs) || startMs >= shot.durationMs) throw new Error('请在镜头结束前选择一个有效帧。');
  const records = target.motionMappings ?? [];
  const previous = records.find(entry => entry.sourceCharacterId === source.id && entry.sourceActionId === sourceAction.id);
  const boneRules = previous?.boneRules?.filter(rule =>
    source.bones?.some(bone => bone.id === rule.sourceBoneId) &&
    (!rule.targetBoneId || target.bones?.some(bone => bone.id === rule.targetBoneId)));
  const checked = CharacterMotionMappingSchema.safeParse({ ...input, boneRules,
    generatedActionId: previous?.generatedActionId ?? createId() });
  if (!checked.success) throw new Error('请检查重复部件、位移比例和支点校准。');
  if (!previous && records.length >= 64) throw new Error('一个角色最多可保存 64 组动作映射。');
  const rules = checked.data.rules;
  const {
    tracks, headAnchorPartId, partPivotOffsets, missingSourcePartIds,
  } = mapCharacterActionPartTracks(
    source, target, sourceAction, rules,
    layer.animationClip?.version === 1 ? layer.animationClip : undefined,
  );
  if (!tracks.length) throw new Error('没有可应用的身体部件属性。');
  const { boneTracks } = boneRules?.length
    ? mapCharacterActionBoneTracks(source, target, sourceAction, boneRules) : { boneTracks: [] };
  const actions = target.actions ?? [];
  const reusable = actions.find(action => action.id === previous?.generatedActionId && 'kind' in action);
  const matches = reusable && 'kind' in reusable && JSON.stringify(reusable.tracks) === JSON.stringify(tracks) &&
    JSON.stringify(reusable.boneTracks ?? []) === JSON.stringify(boneTracks) &&
    reusable.headAnchorPartId === headAnchorPartId && JSON.stringify(reusable.partPivotOffsets ?? []) === JSON.stringify(partPivotOffsets);
  const actionId = matches ? reusable.id : previous ? createId() : checked.data.generatedActionId;
  const actionName = `${source.name} · ${sourceAction.name}`.slice(0, 64).trimEnd();
  let name = actionName;
  for (let suffix = 2; actions.some(entry => entry.name.toLocaleLowerCase() === name.toLocaleLowerCase()); suffix++) {
    name = `${actionName.slice(0, 58)} (${suffix})`;
  }
  if (!matches && actions.length >= 64) throw new Error('目标角色的动作已满，请先删除未使用的动作。');
  const mapped = matches ? reusable : LayeredCharacterActionSchema.parse({ id: actionId, name, kind: 'layered', tracks,
    ...(boneTracks.length ? { boneTracks } : {}),
    headAnchorPartId, partPivotOffsets: partPivotOffsets.length ? partPivotOffsets : undefined });
  const mapping = { ...checked.data, generatedActionId: actionId };
  const next = ProjectSchema.parse({ ...project, characters: project.characters.map(character => character !== target ? character : {
    ...target, actions: matches ? actions : [...actions, mapped],
    motionMappings: previous ? records.map(entry => entry === previous ? mapping : entry) : [...records, mapping],
  }) });
  const durationMs = Math.max(1, characterActionSourceExtentMs(sourceAction));
  const endMs = Math.min(shot.durationMs, startMs + durationMs);
  return { project: upsertCharacterActionEvent(next, shotId, layerId, { actionId, startMs, endMs }, createId),
    missingSourcePartIds,
    warnings: characterMotionMappingWarnings(source, target, rules),
    startMs, endMs };
}
