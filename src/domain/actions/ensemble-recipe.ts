import { attachComicInstance } from './comic-instance';
import { planEnsembleExchangeRun } from './ensemble-exchange';
import { applyEnsemblePartnerTargets } from './ensemble-reference';
import { CHARACTER_ACTION_SOURCE_MAX_RATE, CHARACTER_ACTION_SOURCE_MIN_RATE, LAYER_ANCHOR } from '../constants';
import { applyCharacterActionEventSourceMapping } from '../services/CharacterActionCopyService';
import { applyUniversalMotionRetarget } from '../services/UniversalMotionService';
import { listAllUniversalMotions } from '../universal-motion-library';
import { LayerSchema } from '../models/layer';
import { actionRecipeBindingOptions, applyActionRecipe } from './action-recipe';
import { ACTION_PRESET_BY_ID } from './ActionPreset';
import { applyPresetEvents } from './applyPresetEvents';
import { createPresetEvents } from './createPresetEvents';
import { comicOccurrenceTime, EnsembleRecipeRunSchema, type EnsembleRecipe, type EnsembleRecipeRun, type EnsembleRecipeRunInput, type EnsembleRecipeStep } from '../models/actionRecipe';
import type { EffectDriver } from '../models/effectCue';
import type { Project } from '../models/project';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../layer-parent-space';
import { applyCameraMotionPreset } from '../camera-motion-presets';
import { planCharacterBodyPoseSnapshot } from '../services/CharacterBodyPoseService';
import { TimelineEventBatchService } from '../services/TimelineEventBatchService';
import { setShotCameraKey, setShotCameraMode } from '../shot-camera';
import { AudioClipService } from '../services/AudioClipService';
import { upsertCharacterActionEvent } from '../services/CharacterActionEventService';
import { rehearseComicPerfCue } from '../services/ComicPerfCueService';
import { DialogueService } from '../services/DialogueService';
import { bindEffectCue, generateLinkedBurst, setEffectMarker } from '../services/EffectCueService';
import { LayerService } from '../services/LayerService';
import { upsertMouthCueEventAtTime } from '../services/MouthCueEventService';
import { frameIndexForTimeMs, frameTimeMs, resolveTimelineFrameTime } from '../timeline/frame-grid';
import { validatePresetApplication } from '../validators';

type Receipt = { stepId: string; slot: string; kind: EnsembleRecipeStep['kind']; timeMs: number; status: 'applied' | 'skipped';
  eventIds?: string[]; audioClipIds?: string[]; layerIds?: string[]; dialogueIds?: string[]; boundDialogueId?: string; controllerRefs?: { layerId: string; id: string }[]; gazeRefs?: { layerId: string; id: string }[]; reason?: string };
const shots = (p: Project, id: string) => p.shots.find(row => row.id === id)!;

function orderSteps(steps: readonly EnsembleRecipeStep[], timeFor: (step: EnsembleRecipeStep) => number) {
  const remaining = [...steps].sort((a, b) => timeFor(a) - timeFor(b));
  const seen = new Set<string>();
  const result: EnsembleRecipeStep[] = [];
  while (remaining.length) {
    const next = remaining.findIndex(step => (step.requires ?? []).every(id => seen.has(id)));
    if (next < 0) return { ordered: result, cyclic: remaining };
    const item = remaining.splice(next, 1)[0]!;
    seen.add(item.id);
    result.push(item);
  }
  return { ordered: result, cyclic: [] };
}

function seedText(text: string) {
  let state = 2166136261;
  for (const letter of text) state = Math.imul(state ^ letter.charCodeAt(0), 16777619);
  return state >>> 0;
}

function ensembleClock(ensemble: EnsembleRecipe, startMs: number, tempo: number, fps: number) {
  const clock = (offset: number) => frameTimeMs(frameIndexForTimeMs(Math.max(0, startMs + offset / tempo), fps), fps);
  const markerTime = new Map(ensemble.markers.map(row => [row.id, row.offsetMs]));
  const offsetFor = (step: EnsembleRecipeStep) => (step.syncId ? markerTime.get(step.syncId) ?? 0 : 0) + step.offsetMs;
  const timeFor = (step: EnsembleRecipeStep) => clock(offsetFor(step));
  const endFor = (step: EnsembleRecipeStep) => {
    const start = timeFor(step);
    if (!('durationMs' in step)) return start;
    const frame = frameIndexForTimeMs(start, fps);
    return frameTimeMs(Math.max(frame + 1, frameIndexForTimeMs(start + step.durationMs / tempo, fps)), fps);
  };
  return { clock, offsetFor, timeFor, endFor };
}

export function ensembleRecipeTimeRange(ensemble: EnsembleRecipe, startMs: number, fps: number,
  stepBindings: EnsembleRecipeRun['stepBindings'], tempo = 1) {
  const clock = ensembleClock(ensemble, startMs, tempo, fps);
  const steps = ensemble.steps.filter(step => stepBindings?.[step.id] !== null);
  return {
    earliestMs: Math.min(startMs, ...steps.map(step => startMs + clock.offsetFor(step) / tempo)),
    endMs: Math.max(clock.clock(0) + 1, ...ensemble.markers.map(row => clock.clock(row.offsetMs)),
      ...steps.map(clock.endFor)),
  };
}

export function applyEnsembleRecipe(project: Project, raw: EnsembleRecipeRunInput) {
  const run = EnsembleRecipeRunSchema.parse(raw);
  const recipe = project.actionRecipes?.find(row => row.id === run.recipeId);
  if (recipe?.ensemble?.exchange) {
    const ensemble = recipe.ensemble;
    if (!run.exchange) throw new Error('此配方需选择完整争抢或只借停顿与切镜。');
    const result = planEnsembleExchangeRun(project, run, ensemble, () => {
      const { exchange: ignored, ...generic } = ensemble;
      void ignored;
      return applyNativeEnsembleRecipe({
        ...project, actionRecipes: project.actionRecipes?.map(row => row.id === recipe.id ? { ...row, ensemble: generic } : row),
      }, run);
    });
    return { project: { ...result.project, actionRecipes: project.actionRecipes }, applied: 1,
      slots: ensemble.roles.map(role => ({ ...role, layerId: run.slotBindings[role.id] ?? undefined,
        layerName: project.shots.find(row => row.id === run.shotId)?.layers.find(layer => layer.id === run.slotBindings[role.id])?.name })),
      steps: [], warnings: [], referenceTargets: undefined, comicInstanceId: undefined, exchangeReceipt: result.receipt };
  }
  if (run.exchange) throw new Error('此配方没有争抢节拍，不能把一般素材当成接触演法。');
  return { ...applyNativeEnsembleRecipe(project, run), exchangeReceipt: undefined };
}

function applyNativeEnsembleRecipe(project: Project, raw: EnsembleRecipeRun) {
  const options = EnsembleRecipeRunSchema.parse(raw);
  const { shotId, tempo, strength, spacing } = options;
  const shot = shots(project, shotId);
  const recipe = project.actionRecipes?.find(row => row.id === options.recipeId);
  if (!shot || !recipe?.ensemble) throw new Error('请选择镜头内的多人配方和起点。');
  const ensemble = recipe.ensemble;
  const targetTrigger = ensemble.comic && options.comicTrigger;
  const targetClock = targetTrigger && comicOccurrenceTime(shot, targetTrigger);
  if (ensemble.comic && (shotId === ensemble.comic.sourceShotId || !targetTrigger || targetClock === undefined ||
      targetTrigger.kind !== ensemble.comic.occurrence.kind || tempo !== 1 ||
      ('edge' in targetTrigger && 'edge' in ensemble.comic.occurrence && targetTrigger.edge !== ensemble.comic.occurrence.edge)))
    throw new Error('包袱实例需绑定另一镜的确切同类触发对象和边界；源镜不改。');
  const startMs = ensemble.comic ? Number(targetClock) - ensemble.comic.triggerOffsetMs : options.startMs;
  if (startMs < 0 || startMs >= shot.durationMs) throw new Error('目标触发的包袱时间超出镜头。');
  const slots = ensemble.roles.map(role => {
    if (ensemble.reference?.primarySlot && role.id !== ensemble.reference.primarySlot && role.kind === 'actor') return { ...role, layerId: undefined, layerName: undefined };
    const layer = shot.layers.find(row => row.id === options.slotBindings[role.id] && row.id !== shot.backgroundLayerId && !row.locked);
    const resolved = layer && (role.kind === 'actor' ? layer.source.kind === 'character' : layer.source.kind !== 'character' && layer.source.kind !== 'control')
      ? layer : undefined;
    return { ...role, layerId: resolved?.id, layerName: resolved?.name };
  });
  const occupied = slots.flatMap(row => row.layerId ? [row.layerId] : []);
  if (new Set(occupied).size !== occupied.length) throw new Error('同一图层只能占一个角色槽；相同角色定义可使用不同图层实例。');
  const assigned = new Map(slots.map(row => [row.id, row]));
  if (ensemble.comic && targetTrigger?.kind === 'event') {
    const event = shot.timelineEvents.find(row => row.id === targetTrigger.id);
    if (!event || event.type !== ensemble.comic.triggerEventType || event.layerId !== assigned.get(ensemble.comic.triggerRoleSlot ?? '')?.layerId)
      throw new Error('目标动作触发与原语义角色或原生事件类型不兼容。');
  }
  if (ensemble.comic && targetTrigger?.kind === 'cue' && shot.effectCues?.find(row => row.id === targetTrigger.id)?.driver.kind !== ensemble.comic.triggerCueDriverKind)
    throw new Error('目标联动触发的原生驱动类型不兼容。');
  const { clock, offsetFor, timeFor, endFor } = ensembleClock(ensemble, startMs, tempo, project.fps);
  const { ordered, cyclic } = orderSteps(ensemble.steps, timeFor);
  let draft = project;
  const markers = new Map<string, { id: string; label: string }>();
  for (const marker of ensemble.markers) {
    const timeMs = clock(marker.offsetMs);
    if (timeMs > shot.durationMs) continue;
    const added = setEffectMarker(draft, shotId, { name: `${recipe.name} · ${marker.label}`.slice(0, 120), timeMs });
    draft = added.project;
    markers.set(marker.id, { id: added.marker.id, label: marker.label });
  }
  const receipts = new Map<string, Receipt>();
  const retargetWarnings: string[] = [];
  const cameraKeysByStep = new Map<string, number[]>();
  const cueByStep = new Map<string, string>();
  const parentKeysByStep = new Map<string, Array<{ layerId: string; timeMs: number }>>();
  const originSlot = slots.find(row => row.kind === 'actor' && row.layerId);
  const originLayerId = originSlot?.layerId;
  const originating = evaluateShotAtTime(shot, startMs, project).layers.find(row => row.id === originLayerId);
  const origin = originating ? evaluatedLayerWorldMatrix(originating) : { tx: project.width / 2, ty: project.height / 2 };
  const layers = new LayerService();
  const audio = new AudioClipService();
  const dialogue = new DialogueService();

  for (const step of ordered) {
    const timeMs = timeFor(step), slot = assigned.get(step.slot);
    const base = { stepId: step.id, slot: step.slot, kind: step.kind, timeMs };
    const skip = (reason: string) => receipts.set(step.id, { ...base, status: 'skipped', reason });
    if (!slot?.layerId && step.kind !== 'camera-key' && !(step.kind === 'sound' && step.slot === 'sound' && !slot && (ensemble.comic || ensemble.roles.length < 2))) { skip(`${slot?.label ?? step.slot} 缺少兼容图层。`); continue; }
    if (ensemble.comic && slot?.knowledge && options.comicKnowledge?.[step.slot] !== slot.knowledge) {
      skip('目标角色知情语义未明确匹配；保留该槽待另选反应。'); continue;
    }
    if (step.requires?.some(id => receipts.get(id)?.status !== 'applied')) { skip('显式前置步骤未完成。'); continue; }
    if (options.stepBindings?.[step.id] === null) { skip('本次明确跳过。'); continue; }
    const endMs = endFor(step);
    const explicit = options.stepBindings?.[step.id];
    if (ensemble.comic && ['action', 'expression', 'sound', 'effect', 'comic-visual'].includes(step.kind) &&
        !explicit) {
      skip('请明确选择目标角色的获准演法或授权素材；不按名称继承。'); continue;
    }
    const overlaps = (from: number, to: number) => from <= endMs && to >= timeMs;
    const existing = slot?.layerId && shot.timelineEvents.some(event => event.layerId === slot.layerId &&
      overlaps(event.startMs, event.endMs) && (step.kind === 'action' && event.type === 'character-action' ||
        step.kind === 'expression' && event.type === 'expression' || step.kind === 'preset' ||
        step.kind === 'mouth' && (event.type === 'mouth-cue' || event.type === 'mouth-pose')));
    if (ensemble.comic && existing) { skip('目标区间已有独立表演，未覆盖。'); continue; }
    if (endMs > shot.durationMs || startMs + offsetFor(step) / tempo < 0)
      { skip('此步会超出镜头时间窗。'); continue; }
    // Independent camera keys are shot-owned; no actor is needed.
    if (step.kind === 'camera-key') {
      const before = shots(draft, shotId);
      try {
        if (before.camera && before.camera.mode !== 'manual' && before.camera.mode !== 'static')
          throw new Error('目标机位正在自动跟拍，请先选用独立手动机位。');
        if (resolveTimelineFrameTime(timeMs, before.durationMs) !== timeMs)
          throw new Error('目标时刻无法保持原生机位键帧格。');
        if (before.camera?.mode === 'static' && before.camera.keys.length) throw new Error('目标含未启用的手动机位，请先确认其用途。');
        if (before.camera?.keys.some(key => key.timeMs === timeMs))
          throw new Error('目标帧已有独立机位键，未覆盖。');
        draft = setShotCameraKey(draft, shotId, timeMs, { ...step.key,
          centerX: step.key.centerX * project.width / step.sourceWidth,
          centerY: step.key.centerY * project.height / step.sourceHeight });
        receipts.set(step.id, { ...base, status: 'applied' });
      } catch (error) { skip(error instanceof Error ? error.message : '无法写入独立机位键。'); }
      continue;
    }
    if (step.kind === 'sound' && step.slot === 'sound' && !slot && (ensemble.comic || ensemble.roles.length < 2)) {
      try {
        const before = shots(draft, shotId);
        const next = audio.create(draft, { shotId, assetId: ensemble.comic ? explicit! : step.assetId, role: step.role ?? 'sfx', startMs: timeMs, endMs,
          offsetMs: ensemble.comic && explicit !== step.assetId ? undefined : step.sourceOffsetMs, volume: Math.min(2, (step.volume ?? 1) * strength) });
        receipts.set(step.id, { ...base, status: 'applied', audioClipIds: shots(next, shotId).audioClips
          .filter(row => !before.audioClips.some(old => old.id === row.id)).map(row => row.id) });
        draft = next;
      } catch (error) { skip(error instanceof Error ? error.message : '无法写入独立声音。'); }
      continue;
    }
    if (!slot?.layerId) continue;
    const target = { shotId, layerId: slot.layerId, startMs: timeMs };
    const before = shots(draft, shotId);
    let next = draft;
    let alreadyLinked = false;
    try {
      switch (step.kind) {
        case 'pause': {
          const spacer = new TimelineEventBatchService();
          const request = { shotId, atMs: timeMs, durationMs: endMs - timeMs,
            layerIds: [slot.layerId], includeDialogueLane: false };
          const checked = spacer.planInsertGap(draft, request);
          if (checked.unsupported.length || checked.skipped.length || checked.needsShotExtension || !checked.changedCount)
            throw new Error([...checked.unsupported.map(row => row.reason), ...checked.skipped.map(row => row.reason)].join('；') || '该演员此处没有可安全延后的独立内容，请选择实际动作前的停顿点。');
          const movingIds = new Set(checked.eventIds);
          if (before.effectCues?.some(cue => cue.eventIds.some(id => movingIds.has(id)) ||
              cue.driver.kind === 'event' && movingIds.has(cue.driver.id)))
            throw new Error('目标动作属于声画同步组，请先独立其时间再取停顿。');
          next = spacer.applyInsertGap(draft, request, { extensionToMs: checked.extensionToMs });
          break;
        }
        case 'pose': {
          const actor = before.layers.find(layer => layer.id === slot.layerId)!;
          if (actor.shotMotion?.tracks.some(({target, keys}) => keys.some(key => key.timeMs === timeMs) &&
            (target.kind === 'character-part' && step.pose.parts.some(part => part.partId === target.partId) ||
             target.kind === 'character-bone' && step.pose.bones?.some(bone => bone.boneId === target.boneId))))
            throw new Error('目标帧已有身体姿势键，请选空闲帧。');
          const planned = planCharacterBodyPoseSnapshot(draft, { ...target, timeMs, autoKey: true }, step.pose);
          if (planned.missingPartIds.length || planned.missingBoneIds.length || planned.actionPartIds.length ||
              planned.unrepresentablePartIds.length || planned.project === draft)
            throw new Error('目标演员的姿势部件或骨骼不完全匹配，未修改已有表演。');
          next = planned.project;
          break;
        }
        case 'preset': {
          const parameters = { ...step.parameters };
          if (step.relativeTarget && step.presetId === 'move-to') {
            parameters.targetX = origin.tx + ((slot.offset?.x ?? 0) - (originSlot?.offset?.x ?? 0) + step.relativeTarget.x) * spacing;
            parameters.targetY = origin.ty + ((slot.offset?.y ?? 0) - (originSlot?.offset?.y ?? 0) + step.relativeTarget.y) * spacing;
          }
          if (parameters.amplitudeX !== undefined) parameters.amplitudeX *= strength;
          if (parameters.amplitudeY !== undefined) parameters.amplitudeY *= strength;
          if (parameters.scaleFactor !== undefined) parameters.scaleFactor = Math.max(0.05, 1 + (parameters.scaleFactor - 1) * strength);
          const events = createPresetEvents(draft, shotId, slot.layerId, step.presetId, { ...parameters, startMs: timeMs, durationMs: endMs - timeMs });
          const valid = validatePresetApplication(draft, shotId, slot.layerId, events);
          if (!valid.ok) throw new Error(valid.errors.join('；'));
          next = applyPresetEvents(draft, shotId, events);
          break;
        }
        case 'action':
        case 'expression': {
          const legacy = { id: step.id, offsetMs: 0, durationMs: endMs - timeMs, kind: step.kind, preferredName: step.preferredName };
          const available = actionRecipeBindingOptions(draft, target, legacy);
          const requested = options.stepBindings?.[step.id];
          const match = requested ? available.find(row => row.id === requested) :
            available.find(row => row.name.trim().toLocaleLowerCase() === step.preferredName.trim().toLocaleLowerCase());
          if (!match && step.kind === 'action') {
            const candidates = listAllUniversalMotions(draft.universalMotions).filter(motion => requested
              ? motion.id === requested : motion.name.trim().toLocaleLowerCase() === step.preferredName.trim().toLocaleLowerCase());
            if (candidates.length > 1 && !step.fallback) throw new Error(`有多个通用动作叫“${step.preferredName}”；请指定动作。`);
            if (candidates.length === 1) {
              try {
                const retargeted = applyUniversalMotionRetarget(draft, candidates[0]!.id, {
                  ...target, endMs, eventAmplitudeScale: strength, loop: step.loop,
                  playbackRate: Math.max(CHARACTER_ACTION_SOURCE_MIN_RATE, Math.min(CHARACTER_ACTION_SOURCE_MAX_RATE, tempo * (step.sourceRate ?? 1))),
                });
                if (retargeted.plan.ambiguousSlots.length) throw new Error('通用动作有多义骨骼，请先保存明确映射。');
                if (!retargeted.eventId) throw new Error('通用动作没有生成可编辑事件。');
                next = step.sourceStartMs !== undefined || step.sourceEndMs !== undefined || step.reverse
                  ? applyCharacterActionEventSourceMapping(retargeted.project, { shotId, layerId: slot.layerId, eventId: retargeted.eventId }, {
                    sourceStartMs: step.sourceStartMs, sourceEndMs: step.sourceEndMs, reverse: step.reverse, loop: step.loop,
                  }) : retargeted.project;
                retargetWarnings.push(...retargeted.plan.warnings.map(warning => `${slot.label}：${warning}`));
                break;
              } catch (error) {
                if (!step.fallback || requested) throw error;
              }
            }
          }
          if (!match && step.kind === 'action' && step.fallback) {
            const fallback = { ...legacy, kind: 'preset' as const, presetId: step.fallback };
            if (!ACTION_PRESET_BY_ID[fallback.presetId]) throw new Error('找不到该角色的备用动作。');
            const temporary = { ...recipe, ensemble: undefined, steps: [fallback] };
            next = applyActionRecipe({ ...draft, actionRecipes: draft.actionRecipes?.map(row => row.id === recipe.id ? temporary : row) },
              recipe.id, target, {});
            next = { ...next, actionRecipes: draft.actionRecipes };
            break;
          }
          if (!match) throw new Error(`当前演员没有“${step.preferredName}”；可为此槽单独补配。`);
          if (step.kind === 'action') {
            const eventId = crypto.randomUUID();
            next = upsertCharacterActionEvent(draft, shotId, slot.layerId, { actionId: match.id, startMs: timeMs, endMs,
              ...('kind' in match ? { amplitudeScale: strength, playbackRate: Math.max(CHARACTER_ACTION_SOURCE_MIN_RATE, Math.min(CHARACTER_ACTION_SOURCE_MAX_RATE, tempo * (step.sourceRate ?? 1))) } : {}) },
              () => eventId);
            if ('kind' in match && (step.sourceStartMs !== undefined || step.sourceEndMs !== undefined || step.reverse || step.loop)) {
              next = applyCharacterActionEventSourceMapping(next, { shotId, layerId: slot.layerId, eventId }, {
                sourceStartMs: step.sourceStartMs, sourceEndMs: step.sourceEndMs, reverse: step.reverse, loop: step.loop,
              });
            }
          } else {
            const temporary = { ...recipe, ensemble: undefined, steps: [legacy] };
            next = applyActionRecipe({ ...draft, actionRecipes: draft.actionRecipes?.map(row => row.id === recipe.id ? temporary : row) },
              recipe.id, target, { [step.id]: match.id });
            next = { ...next, actionRecipes: draft.actionRecipes };
          }
          break;
        }
        case 'mouth':
          if (before.timelineEvents.some(row => row.layerId === slot.layerId && row.type === 'mouth-cue' && row.startMs === timeMs))
            throw new Error('当前演员在此帧已有独立嘴型键。');
          next = upsertMouthCueEventAtTime(draft, shotId, slot.layerId, step.state, timeMs);
          break;
        case 'dialogue': {
          const actor = before.layers.find(row => row.id === slot.layerId);
          if (actor?.source.kind !== 'character') throw new Error('对白需要演员槽。');
          if (ensemble.comic?.triggerDialogueStepId === step.id) {
            const bound = targetTrigger?.kind === 'dialogue' && shot.dialogues.find(line => line.id === targetTrigger.id);
            if (!bound || bound.speakerLayerId !== slot.layerId || bound.startMs !== timeMs)
              throw new Error('目标触发对白与语义角色或实际时间不匹配。');
            receipts.set(step.id, { ...base, status: 'applied', boundDialogueId: bound.id });
            continue;
          }
          if (ensemble.comic && shot.dialogues.some(line => line.speakerLayerId === slot.layerId && overlaps(line.startMs, line.endMs)))
            throw new Error('目标已有该演员的对白，不覆盖。');
          const audioAssetId = ensemble.comic ? explicit ?? undefined : step.audioAssetId;
          if (ensemble.comic && audioAssetId && !draft.assets.some(asset => asset.id === audioAssetId && asset.kind === 'audio'))
            throw new Error('指定对白音源不可用。');
          if (ensemble.comic && step.audioAssetId && !audioAssetId) retargetWarnings.push(slot.label + '：缺绑定音源，本步仅保留对白文字。');
          next = dialogue.createManyTimed(draft, { shotId, lines: [{ speakerLayerId: slot.layerId, characterId: actor.source.characterId,
            text: step.text, startMs: timeMs, endMs, durationMode: 'manual', audioAssetId, offsetMs: audioAssetId === step.audioAssetId ? step.sourceOffsetMs : undefined,
            presentation: step.autoSpeechDisabled === undefined ? undefined : { autoSpeechDisabled: step.autoSpeechDisabled } }] }).project;
          const made = shots(next, shotId).dialogues.find(line => !before.dialogues.some(old => old.id === line.id));
          if (made && step.subtitleHidden !== undefined) next = dialogue.update(next, { shotId, dialogueId: made.id, subtitleHidden: step.subtitleHidden });
          break;
        }
        case 'comic-controller': {
          const layer = before.layers.find(row => row.id === slot.layerId)!;
          const controller = step.source;
          if (layer.proceduralMotion?.some(row => overlaps(row.startMs, row.endMs)) ||
              shot.timelineEvents.some(event => event.layerId === layer.id && overlaps(event.startMs, event.endMs)) ||
              layer.shotMotion?.tracks.some(track => track.keys.some(key => overlaps(key.timeMs, key.timeMs))) || layer.endEffectorLocks?.length ||
              layer.contactPasses?.length || layer.doorGrip || layer.locked)
            throw new Error('目标区间已有动作控制或接触保护。');
          const shift = timeMs - controller.startMs;
          if (endMs - timeMs !== step.durationMs) throw new Error('目标帧网格不能保持原控制范围。');
          next = layers.setProceduralMotion(draft, shotId, layer.id, [...(layer.proceduralMotion ?? []), {
            ...controller, id: crypto.randomUUID(), startMs: timeMs, endMs,
            ...(controller.bakedRanges && { bakedRanges: controller.bakedRanges.map(range => ({
              ...range, startMs: range.startMs + shift, endMs: range.endMs + shift, keys: range.keys.map(key => ({ ...key, timeMs: key.timeMs + shift })),
            })) }),
          }]);
          break;
        }
        case 'comic-gaze': {
          const line = receipts.get(step.dialogueStepId);
          const dialogueId = line?.boundDialogueId ?? line?.dialogueIds?.[0];
          const targetLayerId = assigned.get(step.targetSlot)?.layerId;
          const parts = options.comicGazeParts?.[step.id];
          if (!dialogueId || !targetLayerId || !parts || (!!parts.eyePartId !== !!step.preferredEyePart))
            throw new Error('请选择明确的听者头部、独立眼睛及目标道具；不猜测缺槽。');
          next = rehearseComicPerfCue(draft, shotId, { listenerGaze: { ...step.calibration, ...parts,
            dialogueId, listenerLayerId: slot.layerId, targetLayerId } });
          break;
        }
        case 'comic-visual': {
          const line = receipts.get(step.dialogueStepId);
          const dialogueId = line?.boundDialogueId ?? line?.dialogueIds?.[0];
          if (!dialogueId) throw new Error('包袱触发对白未建立。');
          const actualLayer = before.layers.find(row => row.id === slot.layerId);
          if (step.target.kind === 'visibility' && (actualLayer?.source.kind !== 'asset' || actualLayer.source.assetId !== explicit ||
              !draft.assets.some(asset => asset.id === explicit && asset.kind === 'image')))
            throw new Error('需明确授权该显隐槽所绑定的普通图片，不能任意借图。');
          const target = step.target.kind === 'visibility'
            ? { ...step.target, layerId: slot.layerId }
            : { kind: 'expression' as const, layerId: slot.layerId, expressionId: explicit! };
          next = rehearseComicPerfCue(draft, shotId, { cue: { ...step.timing, token: options.comicTokens?.[step.id] ?? step.timing.token, dialogueId }, target });
          break;
        }
        case 'sound':
          next = audio.create(draft, { shotId, assetId: ensemble.comic ? explicit! : step.assetId, role: step.role ?? 'sfx', startMs: timeMs, endMs,
            offsetMs: ensemble.comic && explicit !== step.assetId ? undefined : step.sourceOffsetMs, volume: Math.min(2, (step.volume ?? 1) * strength) });
          break;
        case 'effect': {
          const marker = step.syncId && markers.get(step.syncId);
          let driver: EffectDriver;
          if (marker) driver = { kind: 'marker', id: marker.id };
          else {
            const hit = setEffectMarker(next, shotId, { name: `${recipe.name} · ${step.style}`.slice(0, 120), timeMs });
            next = hit.project;
            driver = { kind: 'marker', id: hit.marker.id };
          }
          let template = step.templateSlot ? assigned.get(step.templateSlot)?.layerId : undefined;
          if (!ensemble.comic && !template && !step.templateAssetId) template = slots.find(row => row.kind === 'prop' && row.layerId)?.layerId;
          if (ensemble.comic && step.templateSlot && !template) throw new Error('特效原道具槽未绑定。');
          const selectedAsset = ensemble.comic ? explicit : step.templateAssetId;
          if (ensemble.comic && template && !next.shots.find(row => row.id === shotId)?.layers.some(row => row.id === template && row.source.kind === 'asset' && row.source.assetId === selectedAsset))
            throw new Error('目标特效道具不使用明确授权素材。');
          const asset = !template && selectedAsset ? next.assets.find(row => row.id === selectedAsset && row.kind === 'image') : undefined;
          const transient = !template && asset ? LayerSchema.parse({ id: crypto.randomUUID(), name: asset.name, x: project.width / 2, y: project.height / 2,
            anchor: LAYER_ANCHOR, zIndex: Math.max(0, ...shots(next, shotId).layers.map(row => row.zIndex)) + 1,
            locked: false, flipX: false, source: { kind: 'asset', assetId: asset.id } }) : undefined;
          if (transient) {
            template = transient.id;
            next = { ...next, shots: next.shots.map(scene => scene.id === shotId ? { ...scene, layers: [...scene.layers, transient] } : scene) };
          }
          if (!template) throw new Error('请选择可作为特效模板的道具或图片素材。');
          const source = shots(next, shotId).layers.find(row => row.id === template);
          if (!source) throw new Error('特效模板已不存在。');
          // The effect samples a reusable source, not the prop's ownership track.
          // Work on an unparented template view, then restore the exact prop.
          const unparented = source.parentLayerId || source.parentKeys?.length || source.parentSpaceOffset;
          const replaceTemplate = (p: Project, actual: typeof source) => ({ ...p, shots: p.shots.map(scene => scene.id !== shotId
            ? scene : { ...scene, layers: scene.layers.map(layer => layer.id === template ? actual : layer) }) });
          const view = unparented ? replaceTemplate(next, { ...source, parentLayerId: undefined, parentKeys: undefined,
            parentSpaceOffset: undefined, parentAttachment: undefined }) : next;
          next = generateLinkedBurst(view, { shotId, sourceLayerId: template, anchorLayerId: slot.layerId, driver, startFrame: frameIndexForTimeMs(timeMs, project.fps),
            radius: Math.max(1, step.radius * strength), seed: seedText(step.id), durationFrames: Math.max(1, frameIndexForTimeMs(endMs - timeMs, project.fps)),
            count: step.count, style: step.style }).project;
          if (unparented) next = replaceTemplate(next, source);
          if (transient) next = { ...next, shots: next.shots.map(scene => scene.id !== shotId ? scene : {
            ...scene, layers: scene.layers.filter(layer => layer.id !== transient.id),
            effectCues: scene.effectCues?.map(cue => cue.sourceLayerId === transient.id ? { ...cue, sourceLayerId: slot.layerId } : cue),
          }) };
          alreadyLinked = true;
          break;
        }
        case 'prop': {
          const prop = assigned.get(step.propSlot);
          if (!prop?.layerId) throw new Error('道具槽未绑定。');
          if (before.layers.find(row => row.id === prop.layerId)?.parentKeys?.some(key => key.timeMs === timeMs))
            throw new Error('该道具在交接帧已有独立父子切换。');
          next = layers.setParentKey(draft, shotId, prop.layerId, timeMs, slot.layerId);
          break;
        }
        case 'camera': {
          if (!before.camera || before.camera.mode === 'static') next = setShotCameraMode(next, shotId, 'manual');
          next = applyCameraMotionPreset(next, shotId, { preset: step.preset, startTimeMs: timeMs, durationMs: endMs - timeMs,
            amplitude: step.amplitude, targetLayerId: slot.layerId, startTargetLayerId: step.fromSlot ? assigned.get(step.fromSlot)?.layerId : undefined });
          break;
        }
      }
      draft = next;
      const after = shots(draft, shotId);
      const created = <T extends { id: string }>(a: readonly T[], b: readonly T[]) => a.filter(row => !b.some(old => old.id === row.id)).map(row => row.id);
      if (step.kind === 'prop') {
        const prop = assigned.get(step.propSlot);
        const key = after.layers.find(row => row.id === prop?.layerId)?.parentKeys?.find(row => row.timeMs === timeMs && row.parentLayerId === slot.layerId);
        if (prop?.layerId && key) parentKeysByStep.set(step.id, [{ layerId: prop.layerId, timeMs: key.timeMs }]);
      }
      const beforeCamera = new Set(before.camera?.keys.map(row => row.timeMs) ?? []);
      if (step.kind === 'camera') cameraKeysByStep.set(step.id, after.camera?.keys.filter(row => row.timeMs > 0 && !beforeCamera.has(row.timeMs)).map(row => row.timeMs) ?? []);
      receipts.set(step.id, { ...base, status: 'applied',
        eventIds: alreadyLinked ? [] : created(after.timelineEvents, before.timelineEvents),
        audioClipIds: step.kind === 'dialogue' ? [] : created(after.audioClips, before.audioClips),
        dialogueIds: created(after.dialogues, before.dialogues), layerIds: created(after.layers, before.layers),
        ...(ensemble.comic && step.kind === 'comic-controller' && { controllerRefs: after.layers.flatMap(layer =>
          (layer.proceduralMotion ?? []).filter(controller => !before.layers.find(row => row.id === layer.id)?.proceduralMotion?.some(old => old.id === controller.id))
            .map(controller => ({ layerId: layer.id, id: controller.id }))) }),
        ...(ensemble.comic && step.kind === 'comic-gaze' && { gazeRefs: after.layers.flatMap(layer =>
          layer.comicGazeOwnership && before.layers.find(row => row.id === layer.id)?.comicGazeOwnership?.id !== layer.comicGazeOwnership.id
            ? [{ layerId: layer.id, id: layer.comicGazeOwnership.id }] : []) }),
      });
    } catch (cause) { skip(cause instanceof Error ? cause.message : '无法生成本步。'); }
  }
  for (const step of cyclic) receipts.set(step.id, { stepId: step.id, slot: step.slot, kind: step.kind, timeMs: timeFor(step),
    status: 'skipped', reason: '依赖关系成环。' });
  const applied = [...receipts.values()].filter(row => row.status === 'applied');
  let comicInstanceId: string | undefined;
  if (ensemble.comic && applied.length) {
    const added = setEffectMarker(draft, shotId, { name: `${recipe.name} · ${ensemble.comic.trigger}`.slice(0, 120), timeMs: clock(0) });
    comicInstanceId = added.marker.id;
    draft = added.project;
  }
  const warnings: string[] = [...retargetWarnings];
  for (const [markerId, marker] of markers) {
    const group = ensemble.steps.filter(step => step.syncId === markerId && receipts.get(step.id)?.status === 'applied');
    const eventIds = group.flatMap(row => receipts.get(row.id)?.eventIds ?? []);
    const audioClipIds = group.flatMap(row => receipts.get(row.id)?.audioClipIds ?? []);
    const dialogueIds = group.flatMap(row => receipts.get(row.id)?.dialogueIds ?? []);
    const cameraKeyTimes = [...new Set(group.flatMap(row => cameraKeysByStep.get(row.id) ?? []))];
    const parentKeys = group.flatMap(row => parentKeysByStep.get(row.id) ?? []);
    if (!eventIds.length && !audioClipIds.length && !dialogueIds.length && !cameraKeyTimes.length && !parentKeys.length) continue;
    const sourceMarker = ensemble.markers.find(row => row.id === markerId);
    const sourceOccurrence = ensemble.comic?.occurrence;
    const sourceCue = sourceMarker?.comicSourceCue;
    const exactTrigger = sourceOccurrence && sourceCue && (sourceOccurrence.kind === 'cue'
      ? sourceCue.id === sourceOccurrence.id
      : sourceCue.driver.kind === sourceOccurrence.kind && sourceCue.driver.id === sourceOccurrence.id &&
        'edge' in sourceCue.driver && sourceCue.driver.edge === sourceOccurrence.edge);
    const nativeTrigger = exactTrigger && targetTrigger
      ? targetTrigger.kind === 'cue' ? shot.effectCues?.find(row => row.id === targetTrigger.id)?.driver : targetTrigger : undefined;
    try {
      const linked = bindEffectCue(draft, shotId, { name: marker.label, driver: nativeTrigger ?? { kind: 'marker', id: marker.id }, layerIds: [],
        eventIds, audioClipIds, dialogueIds, cameraKeyTimes, parentKeys });
      draft = linked.project;
      group.forEach(step => cueByStep.set(step.id, linked.cue.id));
    }
    catch (error) { warnings.push(`${marker.label}：${error instanceof Error ? error.message : '未绑定联动。'}`); }
  }
  if (ensemble.comic && comicInstanceId) {
    draft = attachComicInstance(draft, shotId, comicInstanceId, { shotId, sourceShotId: ensemble.comic.sourceShotId, recipeId: recipe.id },
      applied.map(row => ({ stepId: row.stepId, label: `${assigned.get(row.slot)?.label ?? '独立声音'} · ${row.kind}`.slice(0, 200),
        kind: row.kind, timeMs: row.timeMs, eventIds: row.eventIds ?? [], audioClipIds: row.audioClipIds ?? [],
        dialogueIds: row.dialogueIds ?? [], layerIds: row.layerIds ?? [], boundDialogueId: row.boundDialogueId,
        cueId: cueByStep.get(row.stepId), controllerRefs: row.controllerRefs ?? [], gazeRefs: row.gazeRefs ?? [],
        parentKeys: parentKeysByStep.get(row.stepId) ?? [] })));
  }
  const reference = ensemble.reference;
  const partnerAllowed = ensemble.referenceTargets !== 'evidence-only' && (ensemble.referenceTargets !== 'motion-only' ||
    applied.some(step => step.kind === 'action' || step.kind === 'preset'));
  const partner = applied.length && reference?.primarySlot && partnerAllowed && applyEnsemblePartnerTargets(draft, shots(draft, shotId), reference, startMs, project.fps,
    tempo, spacing, assigned.get(reference.primarySlot)?.layerId, new Map(ensemble.roles.filter(role => role.kind === 'actor').map(role => [role.id, role.label])));
  return { project: applied.length ? (partner ? partner.project : draft) : project, slots,
    steps: ensemble.steps.flatMap(row => receipts.get(row.id) ?? []),
    warnings: partner ? [...warnings, ...partner.warnings] : warnings, applied: applied.length, comicInstanceId, ...(partner ? { referenceTargets: partner.targets } : {}) };
}
