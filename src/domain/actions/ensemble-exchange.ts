import { contactHandBones } from '../character-semantic-slots';
import { characterEndEffectorLayerStageMatrix } from '../character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import { evaluateShotAtTime, type EvaluatedLayer } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { EnsembleRecipeSchema, type EnsembleRecipe, type EnsembleRecipeRun } from '../models/actionRecipe';
import { EnsembleExchangeCaptureSchema, type EnsembleExchangeCapture } from '../models/ensembleExchange';
import { assertShotEditable } from '../models/shotFinal';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { editorialClock, editorialView } from '../selectors/editorialClock';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { AudioClipService } from '../services/AudioClipService';
import { bindEffectCue, setEffectMarker } from '../services/EffectCueService';
import { pointThroughContactMatrix, projectPointOnContactLine } from '../services/LayerContactMarkService';
import { planPropHandoff } from '../services/PropHandoffService';
import { planPropRebound } from '../services/PropReboundService';
import { planShotSplit } from '../services/ShotStructureService';
import { TimelineEventBatchService } from '../services/TimelineEventBatchService';
import { frameIndexForTimeMs, frameTimeMs, isValidFrameTime } from '../timeline/frame-grid';
import type { Point } from '../geometry';
import { saveActionRecipe } from './action-recipe';
import { planEnsembleExtraction } from './extract-ensemble-recipe';

const shotOf = (project: Project, id: string) => {
  const shot = project.shots.find(row => row.id === id);
  if (!shot) throw new Error('找不到所选镜头。');
  return shot;
};
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const sampleTime = (project: Project, shot: Shot, at: number, id: string): EvaluatedLayer => {
  const layer = projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, at, project)).layers.find(row => row.id === id);
  if (!layer?.visible || layer.opacity <= 0.01 || layer.control || layer.parentSpaceUnavailable ||
    layer.parentAttachmentFallback || layer.effectiveCameraSpace === 'screen') throw new Error('无法评估指定镜头中的实际可见世界姿态。');
  return layer;
};
const sample = (project: Project, shot: Shot, frame: number, id: string) => sampleTime(project, shot, frameTimeMs(frame), id);
const pivot = (pose: EvaluatedLayer) => {
  const world = evaluatedLayerWorldMatrix(pose);
  return { x: world.tx, y: world.ty };
};
const contactMark = (project: Project, shot: Shot, frame: number, ref: { layerId: string; markId: string }) => {
  const at = sample(project, shot, frame, ref.layerId);
  const matrix = evaluatedLayerWorldMatrix(at);
  const mark = shot.layers.find(row => row.id === ref.layerId)?.contactMarks?.find(row => row.id === ref.markId);
  if (!mark) throw new Error('校准的接触标记已不存在。');
  return { kind: mark.kind, depth: at.effectiveDepth ?? 0, point: pointThroughContactMatrix(matrix, mark.start),
    end: mark.end && pointThroughContactMatrix(matrix, mark.end) };
};

/** Capture an existing real native performance, not geometry, source files or costumes. */
export function captureEnsembleExchange(project: Project, shotId: string, name: string, raw: EnsembleExchangeCapture) {
  const input = EnsembleExchangeCaptureSchema.parse(raw);
  const shot = shotOf(project, shotId);
  const prop = shot.layers.find(row => row.id === input.propId);
  const start = Math.min(input.first.graspFrame, input.second.graspFrame);
  const release = Math.max(input.first.releaseFrame, input.second.releaseFrame);
  const overlap = Math.max(input.first.graspFrame, input.second.graspFrame);
  if (!prop || input.first.actorId === input.second.actorId || input.first.markId === input.second.markId ||
    overlap >= Math.min(input.first.releaseFrame, input.second.releaseFrame) || release - start > 120 || input.pauseFrame < release ||
    input.pauseFrame + input.pauseFrames > input.landingFrame || frameTimeMs(input.landingFrame) >= shot.durationMs) {
    throw new Error('请选择已有两人共握、脱手及落点的完整局部演法。');
  }
  for (const grip of [input.first, input.second]) {
    const actor = shot.layers.find(row => row.id === grip.actorId && row.source.kind === 'character');
    const actorId = actor?.source.kind === 'character' ? actor.source.characterId : undefined;
    const rig = project.characters.find(row => row.id === actorId);
    const named = prop.contactMarks?.find(mark => mark.kind === 'grip' && mark.id === grip.markId);
    const lock = actor?.endEffectorLocks?.find(row => row.boneId === grip.handId &&
      row.activeRange?.startMs === frameTimeMs(grip.graspFrame) && row.activeRange.endMs === frameTimeMs(grip.releaseFrame) && row.targetSamples?.length);
    if (!actor || !lock || !named || rig?.mode !== 'adaptive-parts' || activeRiglessAppearance(rig, actor) ||
      !contactHandBones(resolveEffectiveRig(rig, actor)).some(row => row.id === grip.handId)) {
      throw new Error('原演法没有可核对的正式手骨、手锁及握点。');
    }
    const center = createCharacterPartAnimationClip(project, shotId, actor.id).adaptiveBasis.fixedCharacterCenter;
    for (let frame = grip.graspFrame; frame < grip.releaseFrame; frame++) {
      const ms = frameTimeMs(frame);
      for (const time of [ms, Math.floor((ms + frameTimeMs(frame + 1)) / 2)]) {
        const at = sampleTime(project, shot, time, actor.id), held = sampleTime(project, shot, time, prop.id);
        const leaf = at.characterBonePose?.find(row => row.boneId === grip.handId)?.world;
        const target = pointThroughContactMatrix(evaluatedLayerWorldMatrix(held), named.start);
        if (!leaf || Math.abs((at.effectiveDepth ?? 0) - (held.effectiveDepth ?? 0)) > 1e-6 ||
          distance(target, pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(at, center), { x: leaf.tx, y: leaf.ty })) > 2) {
          throw new Error(actor.name + ' · ' + frame + ' 帧的原演法手部没有实际接触所选握点。');
        }
      }
    }
  }
  const ownership = (prop.parentKeys ?? []).filter(key => key.timeMs >= frameTimeMs(start) && key.timeMs < frameTimeMs(release));
  const overlapSwitches = ownership.filter(row => row.timeMs >= frameTimeMs(overlap) &&
    row.timeMs < frameTimeMs(Math.min(input.first.releaseFrame, input.second.releaseFrame)) && row.parentLayerId === input.second.actorId);
  if (overlapSwitches.length > 1 || ownership.some(row => row.parentLayerId !== input.first.actorId && row.parentLayerId !== input.second.actorId) ||
    !ownership.length || resolveLayerParentBindingAtTime(prop, frameTimeMs(release)).parentLayerId) {
    throw new Error('源道具主导关系复杂或未脱手，不把它扁平化成简单争抢。');
  }
  const leadSwitch = overlapSwitches[0] && frameIndexForTimeMs(overlapSwitches[0].timeMs);
  for (let frame = start; frame < release; frame++) {
    const on = (grip: typeof input.first) => grip.graspFrame <= frame && frame < grip.releaseFrame;
    const first = on(input.first), second = on(input.second);
    const expected = first && second ? (leadSwitch !== undefined && frame >= leadSwitch ? input.second.actorId : input.first.actorId)
      : first ? input.first.actorId : second ? input.second.actorId : undefined;
    if (resolveLayerParentBindingAtTime(prop, frameTimeMs(frame)).parentLayerId !== expected) {
      throw new Error('原道具实际归属与可复用的双人交接模板不符；请保留原演法。');
    }
  }

  const cue = shot.effectCues?.find(row => row.id === input.effectCueId);
  const markerId = cue?.driver.kind === 'marker' ? cue.driver.id : undefined;
  const marker = shot.timelineMarkers?.find(row => row.id === markerId);
  const clip = cue?.audioClipIds.length === 1 ? shot.audioClips.find(row => row.id === cue.audioClipIds[0]) : undefined;
  const related = shot.timelineEvents.filter(row => cue?.eventIds.includes(row.id));
  const onsets = related.filter(row => row.type === 'visibility' && row.visible);
  const reaction = onsets.length === 1 ? onsets[0] : undefined;
  if (!marker || !isValidFrameTime(marker.timeMs, shot.durationMs) || !clip || clip.role !== 'sfx' || clip.muted || clip.volume <= 0 ||
    clip.startMs !== marker.timeMs || reaction?.type !== 'visibility' || !reaction.visible || reaction.startMs !== marker.timeMs ||
    cue?.sourceLayerId !== prop.id || cue.anchorLayerId !== input.table.layerId ||
    shot.effectCues?.filter(row => row.sourceLayerId === prop.id && row.anchorLayerId === input.table.layerId).length !== 1) {
    throw new Error('原演法需要一个正式碰桌拍点，恰有一次撞击音和可见反应。');
  }
  const contact = frameIndexForTimeMs(marker.timeMs);
  sample(project, shot, contact, reaction.layerId);
  if (contact <= release || contact >= input.landingFrame) throw new Error('原碰桌拍点必须在脱手与落盘之间。');
  const table = contactMark(project, shot, contact, input.table), plate = contactMark(project, shot, input.landingFrame, input.plate);
  const atTable = sample(project, shot, contact, prop.id), atPlate = sample(project, shot, input.landingFrame, prop.id);
  const landing = plate.end ? { x: (plate.point.x + plate.end.x) / 2, y: (plate.point.y + plate.end.y) / 2 } : plate.point;
  if (table.kind !== 'ground' || !table.end || table.depth !== (atTable.effectiveDepth ?? 0) || plate.depth !== (atPlate.effectiveDepth ?? 0) ||
    distance(pivot(atTable), projectPointOnContactLine(pivot(atTable), table.point, table.end)) > 2 || distance(pivot(atPlate), landing) > 2) {
    throw new Error('源演法的实际盘点或碰撞与留档不符。');
  }
  const paused = pivot(sample(project, shot, input.pauseFrame, prop.id));
  for (let frame = input.pauseFrame + 1; frame <= input.pauseFrame + input.pauseFrames; frame++) {
    if (distance(paused, pivot(sample(project, shot, frame, prop.id))) > 0.5) throw new Error('源道具所选区间并非真实停顿。');
  }
  const cutFrame = input.cutFrame;
  let sourceCut: { sequenceId: string; outgoingOccurrenceId: string; incomingOccurrenceId: string } | undefined;
  if (cutFrame !== undefined) {
    const cutTime = frameTimeMs(cutFrame);
    const matches = (project.editorialSequences ?? []).flatMap(sequence => {
      const spans = editorialClock(editorialView(project, sequence.id)).spans;
      return spans.flatMap((row, i) => {
        const next = spans[i + 1], outgoing = row.occurrence, incoming = next?.occurrence;
        if (!outgoing || !incoming || !next || outgoing.shotId !== shotId || row.sourceOutMs !== cutTime ||
          row.sourceInMs > frameTimeMs(start) || row.rate !== 1 || row.reverse || outgoing.exchange?.gap ||
          incoming.exchange?.gap || next.reverse || next.rate !== 1 || outgoing.takeId || project.shotTakes?.some(set => set.shotId === shotId) ||
          next.transitionMs !== 0 || row.endMs !== next.startMs) return [];
        return [{ sequenceId: sequence.id, outgoingOccurrenceId: outgoing.id, incomingOccurrenceId: incoming.id }];
      });
    });
    if (matches.length !== 1) throw new Error('切镜参考必须唯一对应正式原速、正放原演法出镜的可见硬切，不用空档、重叠或其他演法。');
    sourceCut = matches[0];
  }

  const body = planEnsembleExtraction(project, { shotId, name, layerIds: [input.first.actorId, input.second.actorId],
    startMs: frameTimeMs(start), endMs: frameTimeMs(input.landingFrame) });
  const actorOrder = shot.layers.filter(layer => layer.id === input.first.actorId || layer.id === input.second.actorId);
  const slots = new Map(actorOrder.map((layer, i) => ['actor-' + (i + 1), layer.id === input.first.actorId ? 'first' : 'second']));
  const bodySteps = body.ensemble.steps.flatMap(step => {
    const slot = slots.get(step.slot);
    if (!slot || step.kind !== 'action' && step.kind !== 'preset') return [];
    const syncOffset = body.ensemble.markers.find(row => row.id === step.syncId)?.offsetMs ?? 0;
    return [{ ...step, slot, offsetMs: step.offsetMs + syncOffset, syncId: undefined, requires: undefined }];
  });
  const gripTiming = (grip: EnsembleExchangeCapture['first']) => ({ graspFrame: grip.graspFrame - start, releaseFrame: grip.releaseFrame - start });
  const ensemble = EnsembleRecipeSchema.parse({
    roles: [{ id: 'first', label: '起手主导位', kind: 'actor' }, { id: 'second', label: '接手位', kind: 'actor' },
      { id: 'prop', label: '可替换物件', kind: 'prop' }],
    markers: [], steps: bodySteps,
    exchange: { first: gripTiming(input.first), second: gripTiming(input.second),
      ...(leadSwitch !== undefined && { leadSwitchFrame: leadSwitch - start }),
      sourceContactFrame: contact - start, landingFrame: input.landingFrame - start,
      pauseFrame: input.pauseFrame - start, pauseFrames: input.pauseFrames,
      ...(input.cutFrame !== undefined && { cutFrame: input.cutFrame - start }),
      soundFrames: Math.max(1, frameIndexForTimeMs(clip.endMs) - contact),
      reactionFrames: Math.max(1, frameIndexForTimeMs(reaction.endMs) - contact),
    },
  });
  const next = saveActionRecipe(project, { name, steps: [], ensemble });
  return { project: next, recipeId: next.actionRecipes!.at(-1)!.id, ensemble, sourceContactFrame: contact, sourceLanding: input.landingFrame, ...(sourceCut && { sourceCut }) };
}

export function planEnsembleExchangeRun(project: Project, options: EnsembleRecipeRun, ensemble: EnsembleRecipe,
  body: () => { project: Project; steps: { status: string; reason?: string }[] }) {
  const shot = shotOf(project, options.shotId);
  assertShotEditable(project, shot.id);
  const exchange = ensemble.exchange, config = options.exchange;
  if (!exchange || !config) throw new Error('请选择应用完整争抢，或只取停顿和切镜。');
  if ((project.editorialSequences ?? []).flatMap(row => row.occurrences.filter(item => item.shotId === shot.id)).length > 1 ||
    project.shotTakes?.some(row => row.shotId === shot.id)) throw new Error('请先为本次出镜隔离镜头，避免连带别处。');
  const start = frameIndexForTimeMs(options.startMs);
  const scale = (frames: number) => Math.round(frames / options.tempo);
  const frame = (offset: number) => start + scale(offset);
  if (config.kind === 'timing') {
    let next = project;
    if (!config.pause && !config.cut) throw new Error('请至少选择停顿或切镜。');
    let added = 0;
    if (config.pause) {
      const atMs = frameTimeMs(frame(exchange.pauseFrame));
      const durationMs = frameTimeMs(frame(exchange.pauseFrame) + Math.max(1, scale(exchange.pauseFrames))) - atMs;
      const apply = new TimelineEventBatchService();
      const request = { shotId: shot.id, atMs, durationMs };
      const check = apply.planInsertGap(next, request);
      if (check.unsupported.length || check.skipped.length) throw new Error('目标区段含不能整体移时的轨道，未挪动原内容。');
      if (check.changedCount > 0) {
        next = apply.applyInsertGap(next, request, { extensionToMs: check.extensionToMs });
      } else {
        throw new Error('目标停顿点之后无可延后的内容；请选择真实动作前的停顿。');
      }
      added = Math.max(1, scale(exchange.pauseFrames));
    }
    let cutShotId: string | undefined;
    if (config.cut) {
      if (exchange.cutFrame === undefined) throw new Error('此配方没有核实的切镜拍点。');
      // Captured cutFrame already includes the source pause. The inserted
      // gap moves target content, not this original reference clock.
      const split = planShotSplit(next, shot.id, frameTimeMs(frame(exchange.cutFrame)), crypto.randomUUID());
      if (split.issues.length || !split.rightId) throw new Error(split.issues.join('；') || '无法安全切镜。');
      next = split.project;
      cutShotId = split.rightId;
    }
    return { project: next, receipt: { kind: 'timing' as const, pauseFrames: added, ...(cutShotId && { cutShotId }) } };
  }

  const first = options.slotBindings.first, second = options.slotBindings.second, propId = options.slotBindings.prop;
  if (!first || !second || !propId || new Set([first, second, propId, config.reactionLayerId, config.table.layerId, config.plate.layerId]).size !== 6) {
    throw new Error('两位演员、替换物、桌、盘和反应图层都必须独立指派。');
  }
  for (const step of ensemble.steps) {
    if (step.kind !== 'action' && step.kind !== 'preset') throw new Error('争抢配方只能携带原生动作与相对表演步骤。');
    const actor = step.slot === 'first' ? first : second;
    const from = options.startMs + step.offsetMs / options.tempo;
    const to = from + step.durationMs / options.tempo;
    if (shot.timelineEvents.some(event => event.layerId === actor && event.startMs < to && from < event.endMs &&
      (step.kind === 'action' ? event.type === 'character-action'
        : event.type === 'move' || event.type === 'scale' || event.type === 'shake' || event.type === 'opacity'))) {
      throw new Error('演员在所选拍子已有手排动作；换空选段或仅借节拍，未覆盖。');
    }
  }
  const bodyPlan = ensemble.steps.length ? body() : { project, steps: [] };
  if (bodyPlan.steps.some(item => item.status !== 'applied')) {
    throw new Error('目的地演员动作不兼容：' + (bodyPlan.steps.find(item => item.reason)?.reason ?? '请校准两个角色槽。'));
  }
  const firstRelease = frame(exchange.first.releaseFrame) + config.delayFirstFrames;
  const secondRelease = frame(exchange.second.releaseFrame);
  const releaseFrame = Math.max(firstRelease, secondRelease);
  const landingFrame = frame(exchange.landingFrame);
  const targetProp = shot.layers.find(row => row.id === propId);
  if (targetProp?.shotMotion?.tracks.some(track => track.keys.some(key => key.timeMs > frameTimeMs(releaseFrame) &&
    key.timeMs <= frameTimeMs(landingFrame)))) throw new Error('目标道具已有手排飞行键，不覆盖。');
  const base = planPropHandoff(bodyPlan.project, shot.id, {
    propId, first: { actorId: first, ...config.first, graspFrame: frame(exchange.first.graspFrame), releaseFrame: firstRelease },
    second: { actorId: second, ...config.second, graspFrame: frame(exchange.second.graspFrame), releaseFrame: secondRelease },
    ...(exchange.leadSwitchFrame !== undefined && { leadSwitchFrame: frame(exchange.leadSwitchFrame) }),
    flightEndFrame: releaseFrame + 1, depthMode: config.depthMode, releasePush: { x: 3, y: 0 },
  });
  const bounced = planPropRebound(base.project, {
    shotId: shot.id, layerId: propId, startFrame: releaseFrame, releaseDelayFrames: 0, landingFrame,
    table: config.table, plate: config.plate, reaction: 'rebound', weight: 0.5, elasticity: 0.5, friction: 0.25,
    holdFrames: Math.max(1, scale(exchange.pauseFrames)), keepHold: true, replaceInside: true,
  });
  if (bounced.status !== 'planned' || bounced.contactFrame === null || bounced.ignored) {
    throw new Error('晚松手后没有足够的实际同深度碰桌与落盘时间；锁定拍点没有改变，未生成声音。');
  }
  const contactFrame = bounced.contactFrame, timeMs = frameTimeMs(contactFrame);
  const existing = shot.effectCues?.some(cue => cue.sourceLayerId === propId && cue.anchorLayerId === config.table.layerId);
  const clapCollision = shot.audioClips.some(clip => clip.assetId === config.soundId && clip.role === 'sfx' &&
    !clip.muted && clip.startMs <= timeMs && clip.endMs > timeMs);
  const soundEnd = frameTimeMs(contactFrame + Math.max(1, scale(exchange.soundFrames)));
  const reactionEnd = frameTimeMs(contactFrame + Math.max(1, scale(exchange.reactionFrames)));
  const reaction = shot.layers.find(row => row.id === config.reactionLayerId);
  if (existing || clapCollision || !reaction || reaction.locked || reaction.visible !== false ||
    evaluateShotAtTime(shot, Math.max(0, timeMs - 1), project).layers.find(row => row.id === reaction.id)?.visible ||
    shot.timelineEvents.some(row => row.layerId === reaction.id && row.type === 'visibility' && row.startMs >= timeMs && row.startMs <= reactionEnd)) {
    throw new Error('目标已有同一碰撞、音效或可见反应；不会重复播放或覆盖。');
  }
  if (soundEnd > shot.durationMs || reactionEnd > shot.durationMs) throw new Error('重新算出的声画反应超出本镜头。');
  const marker = setEffectMarker(bounced.project, shot.id, { name: '争抢 · 碰桌', timeMs });
  const audioClipId = crypto.randomUUID(), eventId = crypto.randomUUID(), reactionOffId = crypto.randomUUID();
  const audio = new AudioClipService({ createId: () => audioClipId }).create(marker.project, {
    shotId: shot.id, assetId: config.soundId, role: 'sfx', name: '实际碰桌', startMs: timeMs, endMs: soundEnd,
  });
  if (shotOf(audio, shot.id).audioClips.find(row => row.id === audioClipId)?.endMs !== soundEnd) {
    throw new Error('目标音源不足以播放指定碰撞片段。');
  }
  const withReaction: Project = { ...audio, shots: audio.shots.map(row => row.id !== shot.id ? row : { ...row,
    timelineEvents: [...row.timelineEvents,
      { id: eventId, layerId: reaction.id, type: 'visibility', visible: true, startMs: timeMs, endMs: reactionEnd },
      { id: reactionOffId, layerId: reaction.id, type: 'visibility', visible: false, startMs: reactionEnd, endMs: reactionEnd }],

  }) };
  const finalShot = shotOf(withReaction, shot.id);
  sample(withReaction, finalShot, contactFrame, reaction.id);
  if (evaluateShotAtTime(finalShot, reactionEnd, withReaction).layers.find(row => row.id === reaction.id)?.visible) {
    throw new Error('反应没有在规定帧恢复，未写入重复声画。');
  }
  const linked = bindEffectCue(withReaction, shot.id, { name: '争抢 · 单次碰桌', driver: { kind: 'marker', id: marker.marker.id },
    sourceLayerId: propId, anchorLayerId: config.table.layerId, layerIds: [], eventIds: [eventId, reactionOffId], audioClipIds: [audioClipId] });
  return { project: linked.project, receipt: { kind: 'full' as const, firstReleaseFrame: firstRelease, secondReleaseFrame: secondRelease, releaseFrame, contactFrame, landingFrame, cueId: linked.cue.id,
    audioClipId, eventId, bodySteps: bodyPlan.steps.length } };
}
