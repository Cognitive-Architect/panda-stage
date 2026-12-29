import { editorialClock, editorialView } from '../selectors/editorialClock';
import { assertShotEditable } from '../models/shotFinal';
import { shotTakeOverrides } from './RehearsalChanges';
import { editShotTake } from './ShotTakeService';
import { characterBoneParentRestFrame, characterBoneTrackParentFrame, characterBoneWorldRestTransforms, resolveCharacterBoneTree } from '../character-bone-pose';
import { characterSemanticBoneSlotAmbiguities, characterSemanticBoneSlotIndex, resolveCharacterSemanticBoneSlots } from '../character-semantic-slots';
import { characterFaceAndMouthPartIds } from '../character-part-animation';
import { TransformAnimationPropertySchema } from '../models/animationKeys';
import {
  CharacterMotionMappingSchema, LayeredCharacterActionSchema,
  type AdaptivePartsCharacter, type CharacterBoneMotionMappingRule, type CharacterMotionMappingRule, type LayeredCharacterAction,
} from '../models/character';
import { ProjectSchema, type Project } from '../models/project';
import { frameTimeMs, isValidFrameTime, lastValidFrameTime } from '../timeline/frame-grid';
import { upsertCharacterActionEvent } from './CharacterActionEventService';
import { applyCharacterActionEventSourceMapping, type CharacterActionInstanceAddress } from './CharacterActionCopyService';
import { characterActionSourceExtentMs, characterActionSourceFrameIndexForTimeMs, resolveCharacterActionSourceMapping } from '../character-action-source-time';
import type { CharacterActionEvent } from '../models/timeline-event';
import { retargetCharacterBoneChannels } from './UniversalMotionService';
import { motionChannelOverlaps } from './CharacterPerformanceEvidence';

export type MotionMappingPlacementScope =
  | { kind: 'source-shot' }
  | { kind: 'occurrence'; sequenceId: string; occurrenceId: string };

type MappingInput = {
  overlapPolicy?: 'prefer-existing' | 'prefer-new' | 'mix';
  placementScope?: MotionMappingPlacementScope;
  sourceCharacterId: string;
  sourceActionId: string;
  /** An instance-private copy may only be borrowed from its exact authored occurrence. */
  sourceOccurrence?: CharacterActionInstanceAddress;
  /** A selected interval on the source action's editable frame clock, not the Shot clock. */
  sourceRange?: { startMs: number; endMs: number };
  rules: readonly CharacterMotionMappingRule[];
  boneRules?: readonly CharacterBoneMotionMappingRule[];
  /** Older Part-only callers omit the Bone side without erasing saved pairs. */
  applyBones?: boolean;
};


type MotionSourceRange = { startMs: number; endMs: number };
/** The exact source frames actually traversed by a normal forward occurrence.
 * If it holds the last pose for longer, retain that longer placement duration
 * separately. A definition-only selection still permits any of its source frames.
 */
export function describeCharacterMotionSourceWindow(action: LayeredCharacterAction, event?: CharacterActionEvent):
  { range: MotionSourceRange; occurrenceDurationFrames?: number; blockedReason?: string } {
  const extent = characterActionSourceExtentMs(action);
  const definition = { startMs: 0, endMs: lastValidFrameTime(extent) };
  if (!event) return { range: definition };
  const unavailable = (blockedReason: string) => ({ range: definition, blockedReason });
  const result = resolveCharacterActionSourceMapping(event, action);
  if (!result.supported) return unavailable(result.reason);
  const { mapping } = result;
  if (mapping.playbackRate !== 1 || mapping.reverse || mapping.loop || mapping.sourceEndBehavior === 'release') {
    return unavailable('此出场使用变速、倒放、循环或交回底层，暂不能按原样试装；请先选普通正放片段。');
  }
  if (event.directionSign === -1) return unavailable('此出场反转了运动方向，不能直接试装为正向动作。');
  if ((event.amplitudeScale ?? 1) !== 1 || (event.weight ?? 1) !== 1 || event.blendMode === 'additive' ||
    event.mask || (event.fadeInMs ?? 0) || (event.fadeOutMs ?? 0)) {
    return unavailable('此出场使用混合、遮罩或淡入淡出，不能把动作轨当作原演法试装。');
  }
  if (!isValidFrameTime(event.startMs) || !isValidFrameTime(event.endMs)) {
    return unavailable('此出场的起止不在源帧网格，不能准确借用。');
  }
  const occurrenceDurationFrames = characterActionSourceFrameIndexForTimeMs(event.endMs) -
    characterActionSourceFrameIndexForTimeMs(event.startMs);
  const sourceStartFrame = mapping.sourceStartFrameIndex;
  const elapsedEndFrame = sourceStartFrame + occurrenceDurationFrames;
  const endFrame = mapping.usesAuthoredSource ? Math.min(elapsedEndFrame, mapping.sourceEndFrameIndex) : elapsedEndFrame;
  if (endFrame <= sourceStartFrame || (mapping.usesAuthoredSource && mapping.sourceEndMs > extent)) {
    return unavailable('此出场的有效源帧范围不可用，请重新选择。');
  }
  return { range: { startMs: frameTimeMs(sourceStartFrame), endMs: frameTimeMs(endFrame) }, occurrenceDurationFrames };
}

function usableParts(character: AdaptivePartsCharacter) {
  const protectedParts = characterFaceAndMouthPartIds(character);
  return character.parts.filter(({ partId, visible }) => visible && !protectedParts.has(partId));
}

export function suggestCharacterMotionMapping(source: AdaptivePartsCharacter, action: LayeredCharacterAction,
  target: AdaptivePartsCharacter): CharacterMotionMappingRule[] {
  const targets = usableParts(target);
  const sources = usableParts(source);
  const ids = [...new Set(action.tracks.map(track => track.partId))];
  const selected = new Set<string>();
  const normalize = (name: string | undefined) => name?.trim().normalize('NFKC').toLocaleLowerCase();
  return ids.map(sourcePartId => {
    const name = normalize(sources.find(({ partId }) => partId === sourcePartId)?.displayName);
    const candidates = name ? targets.filter(part => normalize(part.displayName) === name) : [];
    const samePart = source.id === target.id && sources.some(part => part.partId === sourcePartId)
      && targets.some(part => part.partId === sourcePartId);
    const candidateId = samePart ? sourcePartId : candidates.length === 1 ? candidates[0]?.partId : undefined;
    const targetPartId = candidateId && !selected.has(candidateId) ? candidateId : undefined;
    if (targetPartId) selected.add(targetPartId);
    const pivot = samePart ? action.partPivotOffsets?.find(row => row.partId === sourcePartId)?.offset : undefined;
    return { sourcePartId, targetPartId, mirror: false, translationScale: 1, pivotOffset: pivot ?? { x: 0, y: 0 },
      properties: [...TransformAnimationPropertySchema.options,
        ...new Set(action.tracks.filter(track => track.partId === sourcePartId)
          .map(track => track.property)
          .filter(property => property === 'appearance.opacity' || property === 'appearance.visible'))] };
  });
}

export function suggestCharacterBoneMotionMapping(source: AdaptivePartsCharacter, action: LayeredCharacterAction,
  target: AdaptivePartsCharacter): CharacterBoneMotionMappingRule[] {
  const sourceSlots = resolveCharacterSemanticBoneSlots(source);
  const ambiguousSource = new Set(characterSemanticBoneSlotAmbiguities(source).map(entry => entry.slot));
  const targets = characterSemanticBoneSlotIndex(target);
  const ambiguousTarget = new Set(characterSemanticBoneSlotAmbiguities(target).map(entry => entry.slot));
  const tracks = action.boneTracks ?? [];
  const used = new Set<string>();
  return [...new Set(tracks.map(track => track.boneId))].map(sourceBoneId => {
    const slot = sourceSlots.get(sourceBoneId)?.slot;
    const match = source.id === target.id && target.bones?.some(bone => bone.id === sourceBoneId) ? sourceBoneId :
      slot && !ambiguousSource.has(slot) && !ambiguousTarget.has(slot) ? targets.get(slot)?.boneId : undefined;
    const targetBoneId = match && !used.has(match) ? match : undefined;
    if (targetBoneId) used.add(targetBoneId);
    return { sourceBoneId, targetBoneId, ...(slot ? { semanticRole: slot } : {}), mirror: false,
      translationScale: 1, translationScaleMode: 'auto-proportion',
      properties: [...new Set(tracks.filter(track => track.boneId === sourceBoneId).map(track => track.property))] };
  });
}

/** Map the native bone IDs using the same parent-space conversion as universal motions. */
export function retargetNativeActionBoneTracks(source: AdaptivePartsCharacter, action: LayeredCharacterAction, target: AdaptivePartsCharacter,
  rules: readonly CharacterBoneMotionMappingRule[], fps: number, allowExaggeration = false) {
  const sourceTree = resolveCharacterBoneTree(source);
  const targetTree = resolveCharacterBoneTree(target);
  const authored = action.boneTracks ?? [];
  const missingSourceBoneIds = new Set(authored.map(track => track.boneId));
  const boneTracks: NonNullable<LayeredCharacterAction['boneTracks']> = [];
  const warnings: string[] = [];
  const skippedSourceBoneProperties: Array<{ boneId: string; property: 'transform.offsetX' | 'transform.offsetY' }> = [];
  if (!authored.length || !sourceTree.ok || !targetTree.ok) return { boneTracks, missingSourceBoneIds: [...missingSourceBoneIds], skippedSourceBoneProperties, warnings };
  const sourceWorlds = characterBoneWorldRestTransforms(source);
  const targetWorlds = characterBoneWorldRestTransforms(target);
  for (const rule of rules) {
    const sourceBone = sourceTree.byId.get(rule.sourceBoneId);
    const targetBone = rule.targetBoneId ? targetTree.byId.get(rule.targetBoneId) : undefined;
    if (!sourceBone || !targetBone) continue;
    const allowed = authored.filter(track => track.boneId === sourceBone.id && rule.properties.includes(track.property));
    if (!allowed.length) continue;
    if (source.id === target.id && sourceBone.id === targetBone.id && !rule.mirror &&
      (rule.translationScaleMode !== 'explicit' || rule.translationScale === 1)) {
      boneTracks.push(...structuredClone(allowed));
      missingSourceBoneIds.delete(rule.sourceBoneId);
      continue;
    }
    const input = {
      channels: new Map(allowed.map(track => [track.property, track])),
      targetBone,
      refParentWorld: characterBoneTrackParentFrame(characterBoneParentRestFrame(sourceWorlds, sourceBone),
        allowed.find(track => track.offsetBasis)?.offsetBasis),
      targetParentRest: characterBoneParentRestFrame(targetWorlds, targetBone),
      proportion: rule.translationScaleMode !== 'explicit' && sourceBone.length && targetBone.length
        ? targetBone.length / sourceBone.length : rule.translationScale,
      mirror: rule.mirror, preserveNeutralOffsets: true, allowExaggeration,
    };
    let mapped = retargetCharacterBoneChannels(input);
    if (mapped.mixedTranslationProperties.length) {
      const authoredTimes = allowed.filter(track => track.property === 'transform.offsetX' || track.property === 'transform.offsetY')
        .flatMap(track => track.keys.map(key => key.timeMs));
      const endMs = Math.max(...authoredTimes);
      const frames = Math.ceil(endMs * fps / 1000);
      const samples = frames >= 1200 ? undefined
        : [...new Set([...authoredTimes, ...Array.from({ length: frames }, (_, i) => frameTimeMs(i, fps))])];
      if (!samples || samples.length > 1200) {
        const skipped = new Set<string>(mapped.mixedTranslationProperties);
        const retained = mapped.boneTracks.filter(track => !skipped.has(track.property));
        for (const track of allowed) {
          if (track.property === 'transform.offsetX' || track.property === 'transform.offsetY')
            skippedSourceBoneProperties.push({ boneId: sourceBone.id, property: track.property });
        }
        if (retained.length) missingSourceBoneIds.delete(rule.sourceBoneId);
        boneTracks.push(...retained);
        warnings.push(...mapped.warnings);
        warnings.push(`「${targetBone.name ?? targetBone.id}」的混合位移轴超过逐帧采样上限，已跳过。缩短源动作后可重试；其他属性保留。`);
        continue;
      }
      mapped = retargetCharacterBoneChannels({ ...input, translationSamples: samples });
    }
    if (mapped.boneTracks.length) missingSourceBoneIds.delete(rule.sourceBoneId);
    boneTracks.push(...mapped.boneTracks);
    warnings.push(...mapped.warnings);
  }
  return { boneTracks, missingSourceBoneIds: [...missingSourceBoneIds], skippedSourceBoneProperties, warnings };
}

/** Prepare the target occurrence and the saved mapping together so confirmation is one History entry. */
export function planMappedCharacterMotion(project: Project, shotId: string, layerId: string, startMs: number, input: MappingInput,
  createId: () => string = () => crypto.randomUUID()) {
  const original=project.shots.find(row=>row.id===shotId);
  if(!original)throw new Error('目标镜头已不存在。');
  const set=project.shotTakes?.find(row=>row.shotId===shotId);
  const references=(project.editorialSequences??[]).flatMap(sequence=>sequence.occurrences.filter(row=>row.shotId===shotId));
  const following=references.filter(row=>!row.takeId || row.takeId===set?.activeId).length;
  if(!input.placementScope && (references.length>1 || references.length!==following))
    throw new Error('目标镜头有多个或独立演法出场。请明确选择编辑源镜头或指定一次出场。');
  if(input.placementScope?.kind!=='occurrence'){
    const planned=planMappedCharacterMotionNative(project,shotId,layerId,startMs,input,createId);
    return {...planned,previewProject:planned.project,placementScope:{kind:'source-shot' as const},affectedOccurrenceCount:following};
  }
  const scope=input.placementScope;
  const sequence=project.editorialSequences?.find(row=>row.id===scope.sequenceId);
  const span=sequence && editorialClock(editorialView(project,sequence.id)).spans.find(row=>row.occurrence?.id===scope.occurrenceId);
  const picked=span?.occurrence;
  if(!sequence || !span || !picked || picked.shotId!==shotId || picked.exchange?.gap)
    throw new Error('未找到目标镜头的确切出场，不自动回退到源镜头。');
  assertShotEditable(project,shotId);
  if(original.sharedSceneLink || span.shot.sharedSceneLink || sequence.cameraCut || picked.rehearsalDraft)
    throw new Error('共享场景、机位对照或关联排练出场请先整理为独立演法。');
  if(picked.takeId && !set?.takes.some(row=>row.id===picked.takeId))
    throw new Error('所选出场演法已失效，请重新选择。');
  const liveLayer=original.layers.find(row=>row.id===layerId);
  const selectedLayer=span.shot.layers.find(row=>row.id===layerId);
  if(liveLayer?.source.kind!=='character' || selectedLayer?.source.kind!=='character' ||
    liveLayer.source.characterId!==selectedLayer.source.characterId)
    throw new Error('所选出场的角色身份与当前编辑目标不同；请先选该演法。');
  if(startMs<span.sourceInMs || startMs>=span.sourceOutMs)
    throw new Error('试装起点不在所选出场的裁切范围内。');
  // An inactive take is evaluated using its actual Shot content. Preserve
  // the source address if the donor happens to be on this same Shot.
  const working=picked.takeId && picked.takeId!==set?.activeId
    ? editShotTake(project,shotId,{kind:'switch',takeId:picked.takeId},createId) : project;
  if(input.sourceOccurrence?.shotId===shotId){
    const eventId=input.sourceOccurrence.eventId;
    const before=original.timelineEvents.find(row=>row.id===eventId);
    const chosen=working.shots.find(row=>row.id===shotId)?.timelineEvents.find(row=>row.id===eventId);
    if(JSON.stringify(before)!==JSON.stringify(chosen))throw new Error('所选演法的源出场不同，请重新核对源动作。');
  }
  const native=planMappedCharacterMotionNative(working,shotId,layerId,startMs,input,createId);
  if(native.endMs>span.sourceOutMs)throw new Error('试装动作超出所选出场的裁切范围；请缩短源片段或调整起点。');
  const proposed=native.project.shots.find(row=>row.id===shotId)!;
  // As in native editorial impact/reveal rework, add an inactive take and
  // rebind exactly one occurrence. Do not switch or rewrite the live Shot.
  const takeId=createId(), base=set??{shotId,activeId:createId(),takes:[]};
  const prior=base.takes.length?base.takes:[{id:base.activeId,name:'原版',overrides:[]}];
  const label='动作试装 · 出场 '+(span.index+1);
  let name=label;
  for(let index=2;prior.some(row=>row.name===name);index++)name=label+' '+index;
  const next=ProjectSchema.parse({...project,characters:native.project.characters,
    shotTakes:[...(project.shotTakes??[]).filter(row=>row.shotId!==shotId),
      {...base,takes:[...prior,{id:takeId,name,overrides:shotTakeOverrides(original,proposed)}]}],
    editorialSequences:project.editorialSequences!.map(row=>row.id!==sequence.id?row:{...row,
      occurrences:row.occurrences.map(item=>item.id!==picked.id?item:{...item,takeId,
        selectionReason:item.selectionReasonTakeId?undefined:item.selectionReason,selectionReasonTakeId:undefined,rehearsalDraft:undefined})})});
  const settled=editorialClock(editorialView(next,sequence.id)).spans.find(row=>row.occurrence?.id===picked.id);
  if(!settled || shotTakeOverrides(proposed,settled.shot).length)
    throw new Error('独立演法未能在指定出场复现；原镜保留。');
  return {...native,project:next,previewProject:native.project,placementScope:scope,takeId,affectedOccurrenceCount:1};
}

function planMappedCharacterMotionNative(project: Project, shotId: string, layerId: string, startMs: number, input: MappingInput,
  createId: () => string = () => crypto.randomUUID()) {
  const shot = project.shots.find(({ id }) => id === shotId);
  const layer = shot?.layers.find(({ id }) => id === layerId);
  const targetId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const target = project.characters.find(({ id }) => id === targetId);
  const source = project.characters.find(({ id }) => id === input.sourceCharacterId);
  const selectedAction = source?.actions?.find(({ id }) => id === input.sourceActionId);
  if (source?.mode !== 'adaptive-parts' || target?.mode !== 'adaptive-parts' ||
    !selectedAction || !('kind' in selectedAction) || !shot || !layer || layer.locked) throw new Error('请选择分件角色的可用身体动作和未锁定的目标。');
  const sameActor = source.id === target.id;
  const sourceAction: LayeredCharacterAction = selectedAction;
  let sourceEvent: CharacterActionEvent | undefined;
  if (sourceAction.instanceScope || input.sourceOccurrence) {
    const address = input.sourceOccurrence;
    const sourceShot = project.shots.find(row => row.id === address?.shotId);
    const sourceLayer = sourceShot?.layers.find(row => row.id === address?.layerId);
    const candidateEvent = sourceShot?.timelineEvents.find(row => row.id === address?.eventId);
    if (!address || sourceLayer?.source.kind !== 'character' || sourceLayer.source.characterId !== source.id ||
      candidateEvent?.type !== 'character-action' || candidateEvent.layerId !== sourceLayer.id || candidateEvent.actionId !== sourceAction.id ||
      (sourceAction.instanceScope && sourceAction.instanceScope.layerId !== sourceLayer.id)) {
      throw new Error('请选择停步副本所属的确切出场。');
    }
    sourceEvent = candidateEvent;
  }
  const window = describeCharacterMotionSourceWindow(sourceAction, sourceEvent);
  if (window.blockedReason) throw new Error(window.blockedReason);
  // An explicitly chosen sub-window cannot escape the selected occurrence's
  // actual source range. Default borrowing also preserves its terminal hold.
  const sourceRange = input.sourceRange ?? (sourceEvent ? window.range : undefined);
  if (sourceRange && (!isValidFrameTime(sourceRange.startMs) || !isValidFrameTime(sourceRange.endMs) ||
    sourceRange.startMs >= sourceRange.endMs || sourceRange.startMs < window.range.startMs || sourceRange.endMs > window.range.endMs)) {
    throw new Error(sourceEvent ? '所选源帧超出这次出场的有效范围。' : '请选择源动作帧范围内的起止帧。');
  }
  if (!isValidFrameTime(startMs) || startMs >= shot.durationMs) throw new Error('请在镜头结束前选择一个有效帧。');
  const records = target.motionMappings ?? [];
  const previous = records.find(entry => entry.sourceCharacterId === source.id && entry.sourceActionId === sourceAction.id);
  const savedBoneRules = input.boneRules ?? previous?.boneRules ??
    (input.applyBones === false ? undefined : suggestCharacterBoneMotionMapping(source, sourceAction, target));
  const boneRules = savedBoneRules ?? [];
  const checked = CharacterMotionMappingSchema.safeParse({ sourceCharacterId: input.sourceCharacterId,
    sourceActionId: input.sourceActionId, rules: input.rules,
    ...(savedBoneRules !== undefined && (input.boneRules !== undefined || sourceAction.boneTracks?.length || boneRules.length)
      ? { boneRules: savedBoneRules } : {}),
    generatedActionId: previous?.generatedActionId ?? createId() });
  if (!checked.success) throw new Error('请检查重复部件、位移比例和支点校准。');
  if (!sameActor && !previous && records.length >= 64) throw new Error('一个角色最多可保存 64 组动作映射。');
  const rules = checked.data.rules;
  const targetPartIds = new Set(usableParts(target).map(({ partId }) => partId));
  const sourcePartIds = new Set(usableParts(source).map(({ partId }) => partId));
  if (layer.shotMotion?.adaptiveBasis) {
    const bases = new Set(layer.shotMotion.adaptiveBasis.parts.filter(basis => basis.visible).map(({ target }) => target.partId));
    for (const id of targetPartIds) if (!bases.has(id)) targetPartIds.delete(id);
  }
  const bySource = new Map(rules.map(rule => [rule.sourcePartId, rule]));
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
    const multiplier = (translation ? rule.translationScale : 1) * (flip ? -1 : 1);
    tracks.push({ ...track, partId: rule.targetPartId, keys: track.keys.map(key => ({ ...key, value: key.value * multiplier })) });
  }
  const bones = input.applyBones === false ? { boneTracks: [], missingSourceBoneIds: [], skippedSourceBoneProperties: [], warnings: [] }
    : retargetNativeActionBoneTracks(source, sourceAction, target, checked.data.boneRules ?? [], project.fps);
  if (!tracks.length && !bones.boneTracks.length) throw new Error(bones.warnings.join('；') || '没有可应用的身体部件或骨骼属性。');
  const extent = [...tracks, ...bones.boneTracks].reduce((duration, track) =>
    Math.max(duration, track.keys.at(-1)?.timeMs ?? 0), 0);
  if (sourceRange && extent < sourceRange.endMs) {
    // A missing late-moving part must not shorten the explicitly selected interval.
    // The remaining pose already holds after its last key; materialise that hold
    // so the ordinary editable source-window contract can retain this timing.
    const track = tracks[0] ?? bones.boneTracks[0]!;
    const last = track.keys.at(-1)!;
    track.keys = [...track.keys.slice(0, -1),
      { timeMs: last.timeMs, value: last.value, interpolationToNext: 'step' },
      { timeMs: sourceRange.endMs, value: last.value, interpolationToNext: 'step' }];
  }
  const mappedAnchor = sourceAction.headAnchorPartId ? bySource.get(sourceAction.headAnchorPartId)?.targetPartId : undefined;
  const headAnchorPartId = tracks.some(track => track.partId === mappedAnchor) ? mappedAnchor : undefined;
  const partPivotOffsets = rules.flatMap(({ targetPartId, pivotOffset }) => targetPartId && (pivotOffset.x || pivotOffset.y) &&
    tracks.some(track => track.partId === targetPartId && track.property !== 'transform.offsetX' && track.property !== 'transform.offsetY')
    ? [{ partId: targetPartId, offset: pivotOffset }] : []);
  const sourcePivotRecalibrations = (sourceAction.partPivotOffsets ?? []).flatMap(({ partId, offset }) => {
    const rule = bySource.get(partId);
    if (!rule?.targetPartId || !tracks.some(track => track.partId === rule.targetPartId &&
      (track.property === 'transform.rotationDeg' || track.property === 'transform.scaleX' || track.property === 'transform.scaleY'))) return [];
    if (sameActor && partId === rule.targetPartId && offset.x === rule.pivotOffset.x && offset.y === rule.pivotOffset.y) return [];
    // Local source coordinates are not a trustworthy target contact point
    // when the artwork or rig proportions differ. Keep the selected target
    // calibration and make this explicit during confirmation.
    return [{ sourcePartId: partId, targetPartId: rule.targetPartId, sourceOffset: offset, targetOffset: rule.pivotOffset }];
  });
  const actions = target.actions ?? [];
  const reusable = sameActor ? (sourceAction.instanceScope ? undefined : sourceAction) :
    actions.find(action => action.id === previous?.generatedActionId && 'kind' in action);
  const matches = reusable && 'kind' in reusable && JSON.stringify(reusable.tracks) === JSON.stringify(tracks) &&
    JSON.stringify(reusable.boneTracks ?? []) === JSON.stringify(bones.boneTracks) &&
    reusable.headAnchorPartId === headAnchorPartId && JSON.stringify(reusable.partPivotOffsets ?? []) === JSON.stringify(partPivotOffsets);
  const actionId = matches ? reusable.id : previous ? createId() : checked.data.generatedActionId;
  const actionName = `${source.name} · ${sourceAction.name}`.slice(0, 64).trimEnd();
  let name = actionName;
  for (let suffix = 2; actions.some(entry => entry.name.toLocaleLowerCase() === name.toLocaleLowerCase()); suffix++) {
    name = `${actionName.slice(0, 58)} (${suffix})`;
  }
  if (!matches && actions.length >= 64) throw new Error('目标角色的动作已满，请先删除未使用的动作。');
  const mapped = matches ? reusable : LayeredCharacterActionSchema.parse({ id: actionId, name, kind: 'layered', tracks,
    ...(bones.boneTracks.length ? { boneTracks: bones.boneTracks } : {}),
    headAnchorPartId, partPivotOffsets: partPivotOffsets.length ? partPivotOffsets : undefined });
  const mapping = { ...checked.data, generatedActionId: actionId };
  const next = ProjectSchema.parse({ ...project, characters: project.characters.map(character => character !== target ? character : {
    ...target, actions: matches ? actions : [...actions, mapped],
    ...(!sameActor ? { motionMappings: previous ? records.map(entry => entry === previous ? mapping : entry) : [...records, mapping] } : {}),
  }) });
  const durationMs = [...tracks, ...bones.boneTracks].reduce((duration, track) =>
    Math.max(duration, track.keys.at(-1)?.timeMs ?? 0), frameTimeMs(1));
  const selectedFrames = sourceRange ? characterActionSourceFrameIndexForTimeMs(sourceRange.endMs) -
    characterActionSourceFrameIndexForTimeMs(sourceRange.startMs) : undefined;
  const placementFrames = input.sourceRange ? selectedFrames : window.occurrenceDurationFrames ?? selectedFrames;
  const endMs = placementFrames !== undefined
    ? frameTimeMs(characterActionSourceFrameIndexForTimeMs(startMs) + placementFrames)
    : Math.min(shot.durationMs, startMs + durationMs);
  if (endMs > shot.durationMs) throw new Error('所选源片段放不进当前镜头，请缩短片段或调整起点。');
  const eventId = createId();
  const overlaps = motionChannelOverlaps(target, shot, layer, mapped, startMs, endMs);
  const overlapPolicy = input.overlapPolicy ?? 'prefer-existing';
  const priorities = overlaps.map(row => row.priority);
  const priority = !priorities.length || overlapPolicy === 'mix' ? undefined : overlapPolicy === 'prefer-new'
    ? Math.max(...priorities) + 1 : Math.min(...priorities) - 1;
  if (priority !== undefined && Math.abs(priority) > 1000) {
    throw new Error('重叠属性已到混合优先级边界，请改用混合或调整重叠时段。');
  }
  const placed = upsertCharacterActionEvent(next, shotId, layerId,
    { actionId, startMs, endMs, ...(priority === undefined ? {} : { blend: { priority } }) }, () => eventId);
  const projectWithRange = sourceRange ? applyCharacterActionEventSourceMapping(placed,
    { shotId, layerId, eventId, expectedActionId: actionId },
    { sourceStartMs: sourceRange.startMs, sourceEndMs: sourceRange.endMs }) : placed;
  return { project: projectWithRange, actionId, eventId,
    ...(input.sourceOccurrence ? { sourceOccurrence: input.sourceOccurrence } : {}),
    ...(sourceRange ? { sourceRange } : {}),
    sourcePivotRecalibrations, overlaps, overlapPolicy,
    missingSourcePartIds: [...missingSourcePartIds], missingSourceBoneIds: bones.missingSourceBoneIds,
    boneRules, skippedSourceBoneProperties: bones.skippedSourceBoneProperties, boneMappingWarnings: bones.warnings, startMs, endMs };
}
