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

export type CreativeIntentSource =
  | { kind: 'audio'; assetId: string; offsetMs?: number; shorten?: boolean }
  | { kind: 'action'; actionId: string };

export interface CreativeIntentPlan {
  /** Captures the exact in-memory Project snapshot, not a caller-supplied revision. */
  readonly project: Project;
  readonly result: Project;
  readonly shotId: string;
  readonly intent: CreativeIntent;
  readonly endMs: number;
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
    return { project, result, shotId, intent, endMs };
  }
  if (source.kind !== 'action' || !layer) throw new Error('该安排需要兼容的角色动作。');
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
  return { project, result, shotId, intent, endMs: intent.endMs };
}

export function applyCreativeIntentBinding(project: Project, plan: CreativeIntentPlan): Project {
  if (project !== plan.project) throw new Error('工程已变化，请重新预览绑定。');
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
  return (resolveLayerCharacter(project, layer)?.actions ?? []).flatMap(action => {
    const owner = 'instanceScope' in action ? (action as LayeredCharacterAction).instanceScope?.layerId : undefined;
    return owner && owner !== layer.id ? [] : [{ source: { kind: 'action', actionId: action.id }, name: action.name }];
  });
}
