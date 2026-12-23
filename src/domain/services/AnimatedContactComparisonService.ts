import { resolveCharacterActionSourceSample } from '../character-action-source-time';
import { applyCharacterActionEventSourceMapping } from './CharacterActionCopyService';
import { projectAffinePoint } from '../../shared/affine-matrix';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { resolveVisualWorldMatrix } from '../layout/layerAlignDistribute';
import { assertShotEditable } from '../models/shotFinal';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { resolveLayerVisualParts, transformPointByVisualPart, visualHeadGroupRenderTransform } from '../selectors/visualParts';
import { frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { planEffectCueRetime } from './EffectCueRetimeService';
import { TimelineEventBatchService } from './TimelineEventBatchService';
import { shotTakeOverrides } from './RehearsalChanges';
import { konvaTransformToMatrix } from './StagePickService';
import { editShotTake } from './ShotTakeService';

export type AnimatedContactPoint = { layerId: string; partId: string; x: number; y: number };
export type AnimatedContactInput = {
  attackEventId: string;
  reactionEventId: string;
  attackPoint: AnimatedContactPoint;
  reactionPoint: AnimatedContactPoint;
  firstFrame: number;
  lastFrame: number;
  delayFrames: number;
  pause?: { actor: 'attack' | 'reaction'; frame: number };
  effectLayerIds?: readonly string[];
  effectAudioIds?: readonly string[];
};

/** A creator-selected point on an ordinary drawable bitmap, not physical collision detection. */
export function animatedContactPoints(project: Project, shot: Shot, layerId: string, timeMs: number) {
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find(row => row.id === layerId);
  if (!evaluated?.visible || evaluated.opacity <= 0 || evaluated.parentSpaceUnavailable || evaluated.effectiveCameraSpace === 'screen') return [];
  const visual = resolveLayerVisualParts(project, shot, evaluated, timeMs, undefined, { omitTemporalEffects: true });
  const matrix = resolveVisualWorldMatrix(evaluated, visual);
  return visual.parts.flatMap(part => {
    if (!part.assetId || part.flaGraphic || part.bitmapSkin || part.vectorSkin || part.nestedGroup ||
      part.visible === false || (part.opacity ?? 1) <= 0 || part.localRect.width <= 0 || part.localRect.height <= 0) return [];
    return [{ assetId: part.assetId, partId: visual.parts.length === 1 && part.source.kind !== 'adaptive-part' ? layerId + ':whole-image' : part.partId, label: part.source.kind === 'adaptive-part'
      ? part.source.characterPartId : part.slot, point: (x: number, y: number) => {
        let point = transformPointByVisualPart({ x: part.localRect.x + x * part.localRect.width,
          y: part.localRect.y + y * part.localRect.height }, part);
        if (visual.headGroup?.partIds.includes(part.partId))
          point = projectAffinePoint(konvaTransformToMatrix(visualHeadGroupRenderTransform(visual.headGroup)), point);
        return projectAffinePoint(matrix, point);
      } }];
  });
}

function measure(project: Project, shot: Shot, input: AnimatedContactInput) {
  const frames = [];
  for (let frame = input.firstFrame; frame <= input.lastFrame; frame++) {
    const timeMs = frameTimeMs(frame);
    const a = animatedContactPoints(project, shot, input.attackPoint.layerId, timeMs).find(row => row.partId === input.attackPoint.partId);
    const b = animatedContactPoints(project, shot, input.reactionPoint.layerId, timeMs).find(row => row.partId === input.reactionPoint.partId);
    if (!a || !b) continue;
    const hand = a.point(input.attackPoint.x, input.attackPoint.y), target = b.point(input.reactionPoint.x, input.reactionPoint.y);
    frames.push({ frame, timeMs, hand, target, gapPx: Math.hypot(hand.x - target.x, hand.y - target.y) });
  }
  return { samples: frames, closest: frames.reduce<typeof frames[number] | undefined>((best, row) =>
    !best || row.gapPx < best.gapPx ? row : best, undefined), missing: input.lastFrame - input.firstFrame + 1 - frames.length };
}

/** Only explicit visual-effect objects, never infer from layer names. */
export function animatedContactEffectLayers(shot: Shot, actorIds: readonly string[]) {
  const linkedEffects = new Set(shot.effectCues?.flatMap(row => row.layerIds));
  const anchors = new Set(shot.effectCues?.flatMap(row => [row.sourceLayerId, row.anchorLayerId]).filter(Boolean));
  return shot.layers.filter(layer => !actorIds.includes(layer.id) && layer.id !== shot.backgroundLayerId &&
    !anchors.has(layer.id) && !layer.maskTargets?.length &&
    !shot.layers.some(child => child.maskTargets?.includes(layer.id) || child.parentLayerId === layer.id ||
      child.parentKeys?.some(key => key.parentLayerId === layer.id)) &&
    (layer.source.kind === 'particle' || layer.source.kind === 'asset' &&
      (Boolean(layer.particleEmitter) || linkedEffects.has(layer.id))));
}

const batch = new TimelineEventBatchService();
export function planAnimatedContactComparison(project: Project, shotId: string, input: AnimatedContactInput) {
  assertShotEditable(project, shotId);
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot || shot.sharedSceneLink) throw new Error('请选择独立可编辑的同一镜头。');
  const attack = shot.timelineEvents.find(row => row.id === input.attackEventId);
  const reaction = shot.timelineEvents.find(row => row.id === input.reactionEventId);
  if (attack?.type !== 'character-action' || reaction?.type !== 'character-action' ||
    attack.layerId === reaction.layerId || attack.layerId !== input.attackPoint.layerId ||
    reaction.layerId !== input.reactionPoint.layerId || reaction.referencePhase ||
    ![attack.layerId, reaction.layerId].every(id => shot.layers.some(row => row.id === id && !row.locked && row.source.kind === 'character')))
    throw new Error('请选择两个不同演员各自的正式动作与可见部件。');
  if (![input.firstFrame, input.lastFrame, input.delayFrames].every(Number.isSafeInteger) ||
      input.firstFrame < 0 || input.lastFrame <= input.firstFrame || input.lastFrame - input.firstFrame > 120 ||
      frameTimeMs(input.lastFrame) >= shot.durationMs || !input.delayFrames || Math.abs(input.delayFrames) > 24 ||
      ![input.attackPoint, input.reactionPoint].every(point => [point.x, point.y].every(value => Number.isFinite(value) && value >= 0 && value <= 1)))
    throw new Error('请选择镜头内最多120帧的短段、明确标点，并选择非零帧偏移。');
  const toFrame = frameIndexForTimeMs(reaction.startMs) + input.delayFrames;
  const toMs = frameTimeMs(toFrame);
  const start = Math.min(attack.startMs, reaction.startMs, toMs);
  // When the choreography starts on frame zero there is no earlier
  // in-shot frame; the first authored frame is the shared comparison origin.
  const startsAtOrigin = input.firstFrame === 0 && start === 0;
  if ((!startsAtOrigin && frameTimeMs(input.firstFrame) >= start) || frameTimeMs(input.lastFrame) < Math.max(reaction.startMs, toMs, attack.startMs) || toFrame < 0 || toMs >= shot.durationMs)
    throw new Error('两版从共同起手前开始，且反应必须位于镜头内。');
  if (shot.dialogueAnchors?.some(row => row.target.kind === 'event' && row.target.eventId === reaction.id) ||
      shot.layers.some(row => row.animationTimeLink?.eventId === reaction.id || row.parkedRigActionLink?.eventId === reaction.id))
    throw new Error('反应已有其他正式绑定，请从原联动路径编辑。');
  const cues = shot.effectCues?.filter(cue => cue.driver.kind === 'event' && cue.driver.id === reaction.id || cue.eventIds.includes(reaction.id)) ?? [];
  if (cues.length > 1 || cues.length === 1 && !(cues[0]!.driver.kind === 'event' && cues[0]!.driver.id === reaction.id))
    throw new Error('反应存在其他接点关系，请先明确独立的跟随范围。');
  let candidate: Project;
  if (cues.length) {
    const cue = cues[0]!;
    const plan = planEffectCueRetime(project, shotId, cue.id,
      cue.driver.kind === 'event' && cue.driver.edge === 'end' ? reaction.endMs + toMs - reaction.startMs : toMs);
    if (!plan.receipt.changed || plan.receipt.conflicts.length) throw new Error(plan.receipt.conflicts[0] ?? '无法精确移动反应。');
    candidate = plan.project;
  } else {
    const edit = { shotId, eventIds: [reaction.id], edit: { action: 'shift', deltaMs: toMs - reaction.startMs } as const,
      boundaryMode: 'reject' as const };
    const plan = batch.plan(project, edit);
    if (!plan.changedCount || plan.skipped.length || plan.effectiveDeltaMs !== toMs - reaction.startMs)
      throw new Error(plan.skipped[0]?.reason ?? '不跨越其他演法或镜头边界。');
    candidate = batch.apply(project, edit);
  }
  if (input.pause) {
    const pauseId = input.pause.actor === 'attack' ? attack.id : reaction.id;
    const targetShot = candidate.shots.find(row => row.id === shotId)!;
    const event = targetShot.timelineEvents.find(row => row.id === pauseId);
    const actor = targetShot.layers.find(row => row.id === event?.layerId);
    const characterId = actor?.source.kind === 'character' ? actor.source.characterId : undefined;
    const character = candidate.characters.find(row => row.id === characterId);
    const action = character?.actions?.find(row => event?.type === 'character-action' && row.id === event.actionId);
    const time = frameTimeMs(input.pause.frame);
    if (!Number.isSafeInteger(input.pause.frame) || input.pause.frame < input.firstFrame || input.pause.frame > input.lastFrame ||
      event?.type !== 'character-action' || !action || !('kind' in action) || event.referencePhase ||
      event.reverse || event.loop || (event.playbackRate ?? 1) !== 1 || time <= event.startMs || time >= event.endMs)
      throw new Error('保持末姿只支持当前正向分件动作内的确定帧，且不能越过原动作区间。');
    const sample = resolveCharacterActionSourceSample(event, action, time);
    if (!sample || !Number.isSafeInteger(sample.continuousSourceTimeMs) ||
        frameTimeMs(frameIndexForTimeMs(sample.continuousSourceTimeMs)) !== sample.continuousSourceTimeMs ||
        sample.continuousSourceTimeMs <= sample.mapping.sourceStartMs)
      throw new Error('该帧不能准确定位到动作源网格。');
    candidate = applyCharacterActionEventSourceMapping(candidate, {
      shotId, layerId: event.layerId, eventId: event.id, expectedActionId: event.actionId,
    }, { sourceStartMs: sample.mapping.sourceStartMs, sourceEndMs: sample.continuousSourceTimeMs, sourceEndBehavior: 'hold' });
  }
  const next = candidate.shots.find(row => row.id === shotId)!;
  const after = next.timelineEvents.find(row => row.id === reaction.id);
  const attackAfter = next.timelineEvents.find(row => row.id === attack.id);
  if (after?.startMs !== toMs || JSON.stringify(next.dialogues) !== JSON.stringify(shot.dialogues) ||
    !attackAfter || attackAfter.startMs !== attack.startMs || attackAfter.endMs !== attack.endMs ||
    input.pause?.actor !== 'attack' && JSON.stringify(attackAfter) !== JSON.stringify(attack))
    throw new Error('候选会意外改动起手或对白。');
  const masked = (source: Project) => {
    const layerIds = new Set(input.effectLayerIds), audioIds = new Set(input.effectAudioIds);
    const allowed = new Set(animatedContactEffectLayers(shot, [attack.layerId, reaction.layerId]).map(row => row.id));
    if ([...layerIds].some(id => !allowed.has(id)) ||
      [...audioIds].some(id => !shot.audioClips.some(row => row.id === id && row.role === 'sfx')))
      throw new Error('盲看仅允许明确选中的独立正式效果图层与音效。');
    return ProjectSchema.parse({ ...source, shots: source.shots.map(row => row.id !== shotId ? row : {
      ...row, layers: row.layers.map(layer => layerIds.has(layer.id) ? { ...layer, visible: false } : layer),
      timelineEvents: row.timelineEvents.filter(event => !layerIds.has(event.layerId) || event.type !== 'visibility'),
      audioClips: row.audioClips.map(clip => audioIds.has(clip.id) ? { ...clip, muted: true } : clip),
    }) });
  };
  const originalQuiet = masked(project), candidateQuiet = masked(candidate);
  const originalEvidence = measure(project, shot, input), candidateEvidence = measure(candidate, next, input);
  if (!originalEvidence.closest || !candidateEvidence.closest) throw new Error('两版都需要至少一个可见部件标点；请重新选择。');
  return { original: { project, quiet: originalQuiet, evidence: originalEvidence },
    candidate: { project: candidate, quiet: candidateQuiet, evidence: candidateEvidence } };
}

/** Save the alternate as an existing native Shot Take; only an explicit adoption switches. */
export function retainAnimatedContactComparison(base: Project, shotId: string, alternate: Project, adopt: boolean) {
  const source = base.shots.find(row => row.id === shotId), target = alternate.shots.find(row => row.id === shotId);
  if (!source || !target) throw new Error('原镜头或试演已不存在。');
  const sets = base.shotTakes?.find(row => row.shotId === shotId);
  const used = new Set(sets?.takes.map(row => row.name));
  let name = '反应试演';
  for (let i = 2; used.has(name); i++) name = '反应试演 ' + i;
  const forked = editShotTake(base, shotId, { kind: 'fork', name });
  const set = forked.shotTakes!.find(row => row.shotId === shotId)!;
  const trialId = set.activeId;
  const originalId = sets?.activeId ?? set.takes[0]!.id;
  const original = editShotTake(forked, shotId, { kind: 'switch', takeId: originalId });
  const staged = ProjectSchema.parse({ ...original, shotTakes: original.shotTakes!.map(row => row.shotId !== shotId ? row : {
    ...row, takes: row.takes.map(take => take.id === trialId ? { ...take, overrides: shotTakeOverrides(source, target) } : take),
  }) });
  return adopt ? editShotTake(staged, shotId, { kind: 'switch', takeId: trialId }) : staged;
}
