import type { CreativeActionBinding } from '../models/creativeActionBinding';
import type { CreativeIntentSource } from '../../shared/creative-intent-source';
import { transformActionPresetBatchApplication } from '../actions/action-preset-batch';
import { ACTION_PRESET_BY_ID } from '../actions/ActionPreset';
import type { CreatePresetEventsParams } from '../actions/createPresetEvents';
import { listCharacterActionVisualAssetIds } from '../selectors/temporalRender';
import { userMotionPresetRange } from '../user-motion-presets';
import { snapToFrame } from '../timeline/frame-grid';
import { LayerMotionService } from './LayerMotionService';
export type { CreativeIntentSource } from '../../shared/creative-intent-source';
import { ProjectSchema, type CreativeIntent, type LayeredCharacterAction, type Project, type Shot } from '../models';
import { activeRiglessAppearance, effectiveRigGeometry, resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { captureCharacterPartAnimationBasis, characterFaceAndMouthPartIds } from '../character-part-animation';
import { AudioClipService } from './AudioClipService';
import { upsertCharacterActionEvent } from './CharacterActionEventService';

export type CreativeIntentEdit =
  | { kind: 'create'; intent: Omit<Extract<CreativeIntent, { kind: 'action' }>, 'id'> | Omit<Exclude<CreativeIntent, { kind: 'action' }>, 'id'> }
  | { kind: 'update'; intentId: string; name: string; startMs: number; endMs: number }
  | { kind: 'duplicate'; intentId: string }
  | { kind: 'remove'; intentId: string };

export interface CreativeIntentPlan {
  /** Captures the exact in-memory Project snapshot, not a caller-supplied revision. */
  readonly project: Project;
  readonly result: Project;
  readonly shotId: string;
  readonly intent: CreativeIntent;
  readonly startMs: number;
  readonly endMs: number;
  readonly actionBinding?: CreativeActionBinding;
  readonly mediaAssetIds: readonly string[];
}

function getShot(project: Project, shotId: string): Shot {
  const shot = project.shots.find(candidate => candidate.id === shotId);
  if (!shot) throw new Error('镜头已不存在。');
  return shot;
}

function getIntent(shot: Shot, intentId: string): CreativeIntent {
  const intent = shot.creativeIntents?.find(candidate => candidate.id === intentId);
  if (!intent) throw new Error('待绑定安排已不存在。');
  return intent;
}

function editShot(project: Project, nextShot: Shot): Project {
  return ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id === nextShot.id ? nextShot : shot) });
}

function checkRange(intent: Pick<CreativeIntent, 'startMs' | 'endMs'>, shot: Shot): void {
  if (!Number.isSafeInteger(intent.startMs) || !Number.isSafeInteger(intent.endMs) ||
      intent.startMs < 0 || intent.endMs <= intent.startMs || intent.endMs > shot.durationMs) {
    throw new Error('安排必须在镜头范围内，且结束时间晚于开始时间。');
  }
}

function checkName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 200) throw new Error('请输入 1 到 200 个字符的安排名称。');
  return trimmed;
}

function checkTarget(shot: Shot, intent: CreativeIntent) {
  if (intent.kind !== 'action') return undefined;
  const layer = shot.layers.find(candidate => candidate.id === intent.layerId);
  if (!layer || layer.source.kind !== 'character') throw new Error('请选择镜头中的角色图层。');
  if (layer.locked) throw new Error('该角色图层已锁定。');
  return layer;
}

export function editCreativeIntent(
  project: Project,
  shotId: string,
  command: CreativeIntentEdit,
  createId: () => string = () => crypto.randomUUID(),
): { project: Project; intentId: string } {
  const shot = getShot(project, shotId);
  const entries = shot.creativeIntents ?? [];
  if (command.kind === 'create') {
    const intent: CreativeIntent = { ...command.intent, id: createId(), name: checkName(command.intent.name) };
    checkRange(intent, shot);
    checkTarget(shot, intent);
    return { project: editShot(project, { ...shot, creativeIntents: [...entries, intent] }), intentId: intent.id };
  }
  const intent = getIntent(shot, command.intentId);
  checkTarget(shot, intent);
  if (command.kind === 'remove') {
    return { project: editShot(project, withoutIntent(shot, intent.id)), intentId: intent.id };
  }
  if (command.kind === 'duplicate') {
    const length = intent.endMs - intent.startMs;
    const startMs = Math.min(intent.endMs, shot.durationMs - length);
    const copy = { ...intent, id: createId(), startMs, endMs: startMs + length };
    return { project: editShot(project, { ...shot, creativeIntents: [...entries, copy] }), intentId: copy.id };
  }
  const name = checkName(command.name);
  const { startMs, endMs } = command;
  checkRange(command, shot);
  if (name === intent.name && startMs === intent.startMs && endMs === intent.endMs) return { project, intentId: intent.id };
  return { project: editShot(project, { ...shot, creativeIntents: entries.map(entry =>
    entry === intent ? { ...entry, name, startMs, endMs } : entry,
  ) }), intentId: intent.id };
}

function withoutIntent(shot: Shot, id: string): Shot {
  const remaining = shot.creativeIntents?.filter(candidate => candidate.id !== id) ?? [];
  const { creativeIntents: _, ...rest } = shot;
  void _;
  return remaining.length ? { ...rest, creativeIntents: remaining } : rest;
}

export function planCreativeIntentBinding(project: Project, shotId: string, intentId: string, source: CreativeIntentSource): CreativeIntentPlan {
  const shot = getShot(project, shotId);
  const intent = getIntent(shot, intentId);
  checkRange(intent, shot);
  const layer = checkTarget(shot, intent);
  const base = editShot(project, withoutIntent(shot, intentId));
  if (intent.kind !== 'action') {
    if (source.kind !== 'audio') throw new Error('该安排需要实际音频素材。');
    const result = new AudioClipService({ createId: () => intent.id }).create(base, {
      shotId, assetId: source.assetId, role: intent.kind, startMs: intent.startMs, endMs: intent.endMs,
      name: intent.name, offsetMs: source.offsetMs,
    });
    const endMs = getShot(result, shotId).audioClips.find(candidate => candidate.id === intent.id)!.endMs;
    if (!source.shorten && endMs !== intent.endMs) {
      throw new Error('素材不足以覆盖安排时长。请换用更长的素材，或明确允许缩短该安排。');
    }
    return { project, result, shotId, intent, startMs: intent.startMs, endMs, mediaAssetIds: [source.assetId] };
  }
  if (source.kind === 'audio' || !layer) throw new Error('该安排需要兼容的角色动作。');
  if (source.kind !== 'action') {
    const { result, actionBinding } = applyCreativeActionResource(base, shot, layer, intent, source);
    const actual = actionBinding ? summarizeCreativeActionBinding(actionBinding) : intent;
    return { project, result, shotId, intent, startMs: actual.startMs, endMs: actual.endMs, actionBinding, mediaAssetIds: [] };
  }
  const ownerId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
  const raw = project.characters.find(candidate => candidate.id === ownerId);
  const character = resolveLayerCharacter(project, layer);
  const action = character?.actions?.find(candidate => candidate.id === source.actionId);
  if (!character || !action || activeRiglessAppearance(raw, layer)) throw new Error('该出场没有兼容的动作来源。');
  if ('kind' in action) {
    if (character.mode !== 'adaptive-parts') throw new Error('该出场不能执行分件动作。');
    const protectedParts = characterFaceAndMouthPartIds(character);
    const partIds = new Set((layer.shotMotion?.adaptiveBasis?.parts.filter(part => part.visible).map(({ target }) => target.partId)) ??
      character.parts.filter(part => part.visible).map(({ partId }) => partId));
    if (raw?.mode === 'adaptive-parts' && effectiveRigGeometry(raw, layer)) {
      const oldBasis = captureCharacterPartAnimationBasis(project, raw, layer.id).adaptiveBasis;
      const activeBasis = layer.shotMotion?.adaptiveBasis ?? captureCharacterPartAnimationBasis(project, character, layer.id).adaptiveBasis;
      const affected = new Set([...action.tracks.map(track => track.partId), ...(action.headAnchorPartId ? [action.headAnchorPartId] : [])]);
      const signature = (basis: typeof oldBasis, id: string) => {
        const part = basis.parts.find(entry => entry.target.partId === id);
        return part ? JSON.stringify([basis.fixedCharacterCenter, part.baseTransform, part.pivot]) : undefined;
      };
      if ([...affected].some(id => !signature(oldBasis, id) || signature(oldBasis, id) !== signature(activeBasis, id))) {
        throw new Error('当前借用骨骼的动作基准不一致。原安排与暂存表演均保留。');
      }
    }
    const overlapsManual = action.tracks.some(track => layer.shotMotion?.tracks.some(manual =>
      manual.target.kind === 'character-part' && manual.target.partId === track.partId && manual.property === track.property));
    if (overlapsManual) throw new Error('该动作与已有手工部件轨冲突。原轨与待绑定安排均保留。');
    if (!action.tracks.length || action.tracks.some(track => !partIds.has(track.partId) || protectedParts.has(track.partId))) {
      throw new Error('该动作与当前分件或表情不兼容。原安排保留。');
    }
  } else {
    if (character.mode === 'adaptive-parts' || !project.animations.some(animation => animation.id === action.animationId)) {
      throw new Error('该整帧动作会遮盖当前分件表演，或其来源已不存在。');
    }
  }
  const result = upsertCharacterActionEvent(base, shotId, intent.layerId, {
    actionId: source.actionId, startMs: intent.startMs, endMs: intent.endMs, name: intent.name,
  }, () => intent.id);
  const applied = getShot(result, shotId);
  const mediaAssetIds = listCharacterActionVisualAssetIds(result, {
    ...applied, timelineEvents: applied.timelineEvents.filter(event => event.id === intent.id),
  });
  return { project, result, shotId, intent, startMs: intent.startMs, endMs: intent.endMs, mediaAssetIds };

}

const builtinIntentPresets = ['enter-left', 'enter-right', 'scale-emphasis', 'shake', 'fade-in', 'fade-out'] as const;

function applyCreativeActionResource(
  project: Project, shot: Shot, layer: Shot['layers'][number], intent: Extract<CreativeIntent, { kind: 'action' }>,
  source: Exclude<CreativeIntentSource, { kind: 'audio' } | { kind: 'action' }>,
): { result: Project; actionBinding?: CreativeActionBinding } {
  if (source.kind === 'segment') throw new Error('动画片段只能作为独立元件图层放置；不能替换此角色的现有出场。');
  let firstEvent = true;
  const steps: CreativeActionBinding['steps'] = [];
  const applyPreset = (draft: Project, presetId: keyof typeof ACTION_PRESET_BY_ID, startMs: number, endMs: number,
    params?: CreatePresetEventsParams): Project => {
    if (endMs > intent.endMs || endMs <= startMs) throw new Error('步骤超出所安排的时间。');
    const result = transformActionPresetBatchApplication(draft, {
      shotId: shot.id, layerIds: [layer.id], presetId, conflict: 'preserve',
      params: { ...params, startMs, durationMs: endMs - startMs },
    });
    if (!result.ok) throw new Error(result.errors.join('；'));
    const generated = getShot(result.project, shot.id);
    const event = generated.timelineEvents.find(item => item.id === result.eventIds[0]);
    if (!event) throw new Error('未生成可追踪的动作事件。');
    const eventId = firstEvent ? intent.id : event.id;
    firstEvent = false;
    steps.push({ kind: 'event', name: ACTION_PRESET_BY_ID[presetId].label,
      startMs: event.startMs, endMs: event.endMs, eventId });
    return eventId === event.id ? result.project : editShot(result.project, { ...generated,
      timelineEvents: generated.timelineEvents.map(item => item.id === event.id ? { ...item, id: eventId } : item),
    });
  };
  const applyMotion = (draft: Project, presetId: string, startMs: number) => {
    const preset = draft.userMotionPresets?.find(entry => entry.id === presetId);
    if (!preset) throw new Error('运动预设已不存在。');
    if (startMs !== snapToFrame(startMs)) throw new Error('该运动需要在帧边界开始，原安排没有移动。');
    const range = userMotionPresetRange(preset, startMs, shot.durationMs);
    if ((range.restoreAtMs ?? range.endMs) > intent.endMs) throw new Error('预设与还原关键帧超出安排时长。');
    const activeShot = getShot(draft, shot.id);
    const activeLayer = activeShot.layers.find(item => item.id === layer.id);
    const properties = new Set<string>(preset.tracks.map(track => track.property));
    if (activeLayer?.shotMotion?.tracks.some(track =>
      track.target.kind === 'layer' && track.target.layerId === layer.id && properties.has(track.property) &&
      track.keys.some(key => key.timeMs >= startMs))) {
      throw new Error('该运动与已有手工关键帧重叠；原安排和关键帧均保留。');
    }
    const geometric = preset.tracks.some(({ property }) => property === 'transform.offsetX' || property === 'transform.offsetY'
      || property === 'transform.scaleX' || property === 'transform.scaleY');
    if (geometric && activeShot.timelineEvents.some(event => event.layerId === layer.id && event.endMs >= startMs &&
      event.startMs <= intent.endMs && ['move', 'shake', 'scale'].includes(event.type))) {
      throw new Error('与现有根运动重叠，原安排及运动均保留。');
    }
    const next = new LayerMotionService().applyUserMotionPreset(draft,
      { shotId: shot.id, layerId: layer.id, timeMs: startMs }, presetId, { allowOrdinaryRoot: true });
    steps.push({ kind: 'keyframes', name: preset.name, startMs, endMs: range.endMs, restoreAtMs: range.restoreAtMs });
    return next;
  };
  if (source.kind === 'preset') return { result: applyPreset(project, source.presetId, intent.startMs, intent.endMs) };
  let candidate: Project;
  let sourceName: string;
  if (source.kind === 'motion') {
    candidate = applyMotion(project, source.presetId, intent.startMs);
    sourceName = steps[0]!.name;
  } else {
    const recipe = project.actionRecipes?.find(entry => entry.id === source.recipeId);
    if (!recipe) throw new Error('配方已不存在。');
    sourceName = recipe.name;
    candidate = recipe.steps.reduce((draft, step, index) => {
      const start = intent.startMs + step.offsetMs;
      if (step.kind === 'motion') return applyMotion(draft, step.presetId, start);
      if (step.kind === 'preset') return applyPreset(draft, step.presetId, start, start + step.durationMs, step.parameters);
      throw new Error(`第 ${index + 1} 步需要单独指定角色动作或表情，请从动作工具箱选择对应项；原安排保留。`);
    }, project);
  }
  const actionBinding: CreativeActionBinding = {
    id: intent.id, name: intent.name, sourceName, requestedStartMs: intent.startMs, requestedEndMs: intent.endMs, steps,
  };
  const updated = getShot(candidate, shot.id);
  return { result: editShot(candidate, { ...updated, layers: updated.layers.map(item => item.id === layer.id
    ? { ...item, creativeActionBindings: [...(item.creativeActionBindings ?? []), actionBinding] } : item) }), actionBinding };
}

export function summarizeCreativeActionBinding(binding: CreativeActionBinding) {
  const byTime = [...binding.steps].sort((a, b) => a.startMs - b.startMs);
  const startMs = byTime[0]!.startMs;
  const endMs = Math.max(...byTime.map(step => step.endMs));
  const converted = byTime.some(step => step.kind === 'keyframes');
  const uncovered: { startMs: number; endMs: number }[] = [];
  let coveredTo = binding.requestedStartMs;
  for (const step of byTime) {
    if (step.startMs > coveredTo) uncovered.push({ startMs: coveredTo, endMs: step.startMs });
    coveredTo = Math.max(coveredTo, step.endMs);
  }
  if (coveredTo < binding.requestedEndMs) uncovered.push({ startMs: coveredTo, endMs: binding.requestedEndMs });
  const coveredDurationMs = binding.requestedEndMs - binding.requestedStartMs -
    uncovered.reduce((total, gap) => total + gap.endMs - gap.startMs, 0);
  return { startMs, endMs, coveredDurationMs, converted, uncovered, requiresAcceptance: converted || uncovered.length > 0 };
}

export function applyCreativeIntentBinding(project: Project, plan: CreativeIntentPlan, acceptActionChanges = false): Project {
  if (project !== plan.project) throw new Error('工程已变化，请重新预览绑定。');
  if (plan.actionBinding && summarizeCreativeActionBinding(plan.actionBinding).requiresAcceptance && !acceptActionChanges) {
    throw new Error('请明确接受转为关键帧或未覆盖的安排区间；原安排保留。');
  }
  return plan.result;
}

/** Real project sources for the picker. Compatibility still goes through the binding plan. */
export function creativeIntentSources(project: Project, shotId: string, intentId: string): Array<{ source: CreativeIntentSource; name: string }> {
  const shot = getShot(project, shotId);
  const intent = getIntent(shot, intentId);
  if (intent.kind !== 'action') return project.assets.flatMap(asset =>
    asset.kind === 'audio' && asset.durationMs !== undefined && asset.durationMs > 0 && asset.metadata?.status !== 'error'
      ? [{ source: { kind: 'audio', assetId: asset.id }, name: asset.name }] : []);
  const layer = shot.layers.find(candidate => candidate.id === intent.layerId);
  if (!layer || layer.locked) return [];
  const sources: Array<{ source: CreativeIntentSource; name: string }> = (resolveLayerCharacter(project, layer)?.actions ?? []).flatMap(action => {
    const owner = 'instanceScope' in action ? (action as LayeredCharacterAction).instanceScope?.layerId : undefined;
    return owner && owner !== layer.id ? [] : [{ source: { kind: 'action', actionId: action.id }, name: action.name }];
  });
  return [...sources,
    ...builtinIntentPresets.map(presetId => ({ source: { kind: 'preset' as const, presetId }, name: '内置 · ' + ACTION_PRESET_BY_ID[presetId].label })),
    ...(project.userMotionPresets ?? []).map(preset => ({ source: { kind: 'motion' as const, presetId: preset.id }, name: '运动 · ' + preset.name })),
    ...(project.actionRecipes ?? []).map(recipe => ({ source: { kind: 'recipe' as const, recipeId: recipe.id }, name: '配方 · ' + recipe.name })),
    ...(project.animationSegments ?? []).map(segment => ({ source: { kind: 'segment' as const, segmentId: segment.id }, name: '片段 · ' + segment.name })),
  ];
}
