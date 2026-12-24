import { effectiveMuseAdaptationMode } from '../scene/museAdaptation';
import { characterEndEffectorLayerStageMatrix, CHARACTER_END_EFFECTOR_LOCK_TOLERANCE } from '../character-end-effector-lock';
import { contactHandBones } from '../character-semantic-slots';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type { Layer } from '../models/layer';
import { ProjectSchema, type Project } from '../models/project';
import { PropPickupComparisonSchema, type PropPickupComparison, type PropPickupContinuity } from '../models/propPickupContinuity';
import type { Shot } from '../models/shot';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { resolveDirectCutOutputSamples } from '../selectors/projectTime';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime,
  resolveExportFrameAuthoringTime } from '../timeline/frame-grid';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import { planAuthoredPropTailHold } from './PropHandoffService';
import { shotTakeOverrides } from './RehearsalChanges';
import { pointThroughContactMatrix } from './LayerContactMarkService';
import { saveEditorialSequence } from './EditorialSequenceService';
import { assertShotEditable } from '../models/shotFinal';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { collectProjectResourceClosure } from './ProjectResourceImportPlanner';
import { hasVisibleMappedPalm } from './prop-contact-visuals';
import { prepareShotCamera } from '../shot-camera';
import { resolveLayerVisualParts } from '../selectors/visualParts';
import { resolveExpressionVisualSource } from '../models/character';
import { planAppearanceTurn } from './AppearanceTurnService';
import { upsertExpressionEventAtTime } from './ExpressionEventService';

type Hand = PropPickupContinuity['incomingHand'];
const distance = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
const sameDepth = (a: number | undefined, b: number | undefined) => Math.abs((a ?? 0) - (b ?? 0)) <= 1e-6;
const tolerance = CHARACTER_END_EFFECTOR_LOCK_TOLERANCE;
const visible = (row: ReturnType<typeof evaluateShotAtTime>['layers'][number] | undefined) =>
  row?.visible && row.opacity > 0.01 && !row.control && !row.parentSpaceUnavailable &&
  !row.parentAttachmentFallback && row.effectiveCameraSpace !== 'screen' ? row : undefined;

function sample(project: Project, shot: Shot, timeMs: number, outputFrame = false) {
  const options = outputFrame ? { graphicFrameTimeMs: resolveExportFrameAuthoringTime(timeMs, shot.durationMs) } : undefined;
  return projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, timeMs, project, options)).layers;
}
function heldHand(project: Project, shot: Shot, prop: Layer, input: Hand, timeMs: number, outputFrame = false) {
  const actor = shot.layers.find(layer => layer.id === input.actorLayerId);
  const characterId = actor?.source.kind === 'character' && actor.source.characterId;
  const character = project.characters.find(row => row.id === characterId);
  const grip = prop.contactMarks?.find(mark => mark.id === input.gripMarkId && mark.kind === 'grip');
  if (!actor || character?.mode !== 'adaptive-parts' || !grip || activeRiglessAppearance(character, actor)) return;
  const hand = contactHandBones(resolveEffectiveRig(character, actor)).find(bone => bone.id === input.handBoneId);
  const binding = resolveLayerParentBindingAtTime(prop, timeMs);
  if (!hand?.partId || binding.parentLayerId !== actor.id || binding.parentAttachment?.target.kind !== 'character-part' ||
    binding.parentAttachment.target.partId !== hand.partId) return;
  const scene = sample(project, shot, timeMs, outputFrame);
  const object = visible(scene.find(row => row.id === prop.id)), body = visible(scene.find(row => row.id === actor.id));
  const nativeBone = body?.characterBonePose?.find(bone => bone.boneId === hand.id)?.world;
  if (!object || !body || !nativeBone || !sameDepth(object.effectiveDepth, body.effectiveDepth) ||
    !hasVisibleMappedPalm(project, shot, body, hand.partId, timeMs)) return;
  const center = createCharacterPartAnimationClip(project, shot.id, actor.id).adaptiveBasis.fixedCharacterCenter;
  const wrist = pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(body, center), { x: nativeBone.tx, y: nativeBone.ty });
  const gripPoint = pointThroughContactMatrix(evaluatedLayerWorldMatrix(object), grip.start);
  const gapPx = distance(wrist, gripPoint);
  return gapPx <= tolerance ? { actorLayerId: actor.id, characterId: character.id, handBoneId: hand.id, timeMs, gapPx, basis: 'single-native-model-sample' as const } : undefined;
}

/** Read only: this proves a grounded/held continuity gap, not a motion solve
 * or an inference about the original actor's intention. */
export function inspectPropPickupContinuity(project: Project, input: PropPickupContinuity) {
  const view = editorialView(project, input.sequenceId);
  const clock = editorialClock(view);
  const left = clock.spans.find(row => row.occurrence?.id === input.outgoingOccurrenceId);
  const right = left && clock.spans[left.index + 1];
  if (!left || !right || right.occurrence?.id !== input.incomingOccurrenceId || left.shot.id === right.shot.id) {
    throw new Error('请选择作品序列中彼此紧邻的两个确切镜头实例。');
  }
  const detail = { sequenceId: input.sequenceId, outgoing: { occurrenceId: input.outgoingOccurrenceId, shotId: left.shot.id, layerId: input.outgoingPropId },
    incoming: { occurrenceId: input.incomingOccurrenceId, shotId: right.shot.id, layerId: input.incomingPropId }, cutMs: right.startMs };
  const candidate = (reason: string) => ({ status: 'candidate-only' as const, reason, ...detail });
  if (left.occurrence?.pickupSelection && left.occurrence.takeId === left.occurrence.pickupSelection.takeId &&
      left.occurrence.pickupSelection.input.incomingOccurrenceId === input.incomingOccurrenceId) {
    const selected = left.occurrence.pickupSelection;
    return { ...detail, status: 'candidate-only' as const, reason: '这次出镜已有独立拾取方案；请从现有方案核对、缩短或撤回。', selected };
  }
  if (left.rate !== 1 || right.rate !== 1 || left.reverse || right.reverse || left.sourceInMs !== 0 ||
    left.sourceOutMs !== left.shot.durationMs || right.sourceInMs !== 0 || right.transitionMs || left.endMs !== right.startMs ||
    left.occurrence?.exchange?.gap || right.occurrence?.exchange?.gap || left.occurrence?.takeId || right.occurrence?.takeId || left.occurrence?.rehearsalDraft || right.occurrence?.rehearsalDraft ||
    left.occurrence?.selectionReasonTakeId || left.occurrence?.selectionReason || left.shot.sharedSceneLink || right.shot.sharedSceneLink) {
    return candidate('选段、变速、独立表演版本、共享场景或重叠切点需要逐镜核对。');
  }
  const before = left.shot.layers.find(row => row.id === input.outgoingPropId);
  const after = right.shot.layers.find(row => row.id === input.incomingPropId);
  const id = before?.source.kind === 'asset' && before.source.assetId;
  const asset = project.assets.find(row => row.id === id && row.kind === 'image');
  if (!before || !after || !asset?.sha256 || after.source.kind !== 'asset' || after.source.assetId !== asset.id ||
    before.id === left.shot.backgroundLayerId || after.id === right.shot.backgroundLayerId) {
    return candidate('指定道具不是同一有登记摘要的项目素材的两次放置；未按名称推定身份。');
  }
  if (right.occurrence?.transitionIn?.preserveTiming || [left.shot.id, right.shot.id].some(shotId => project.shotFinals?.some(row => row.shotId === shotId)) || before.locked || after.locked) {
    return candidate('原镜或道具已锁定；保留候选，不改已认可切点。');
  }
  const source = project.genesisScriptSources?.find(row => row.id === input.sourceId);
  const authored = source?.adaptationBindings?.flatMap(binding => {
    if (binding.shotId !== left.shot.id || binding.dialogueId) return [];
    const link = source.adaptation?.links[binding.index];
    return link?.actionOutcome?.label === input.outcomeLabel ? [link] : [];
  });
  if (!authored || authored.length !== 1 || authored[0]!.action === 'omit' || authored[0]!.actionOutcome?.original !== 'miss' ||
    authored[0]!.actionOutcome.candidate !== 'miss' ||
    (effectiveMuseAdaptationMode(source, left.shot.id) === 'free' && !authored[0]!.actionOutcome.mustKeep)) {
    return candidate('此镜头缺少同一动作必须保住漏接的原文结果，或改编试演改变了结果。');
  }
  const outcome = { sourceId: input.sourceId, label: input.outcomeLabel, version: source?.adaptation?.version,
    outcome: 'miss' as const, basis: 'authored-outcome-only' as const };
  const frameAt = (frame: number) => frameTimeMs(frame, project.fps);
  // The cut belongs to the next occurrence. A legal authoring key at the
  // outgoing Shot's own duration can still be absent from its delivered frames.
  const samples = resolveDirectCutOutputSamples(view, left, right);
  if (!samples) return candidate('切点两侧没有可分别核对的前镜末帧和后镜首帧。');
  const last = samples.lastOutgoing.shotLocalTimeMs;
  const first = samples.firstIncoming.shotLocalTimeMs;
  const landingMs = frameAt(input.landingFrame);
  const endFrame = frameIndexForTimeMs(lastValidFrameTime(last, project.fps), project.fps);
  if (endFrame - input.landingFrame < 1 || endFrame - input.landingFrame > 24) {
    return candidate('只核对切镜前 2–25 帧内、已指定的落地与后续动作。');
  }
  const groundLayer = left.shot.layers.find(row => row.id === input.ground.layerId && row.id !== before.id);
  const mark = groundLayer?.contactMarks?.find(row => row.id === input.ground.markId && row.kind === 'ground');
  if (!groundLayer || !mark?.end) return candidate('未找到所选落地参考线。');
  const originalCopies = (shot: Shot) => new Set(shot.layers.filter(layer =>
    layer.source.kind === 'asset' && layer.source.assetId === asset.id).map(layer => layer.id));
  const outgoingCopies = originalCopies(left.shot);
  const incomingCopies = originalCopies(right.shot);
  const groundAt = (timeMs: number, outputFrame = false) => {
    const at = sample(project, left.shot, timeMs, outputFrame);
    const prop = visible(at.find(row => row.id === before.id)), surface = visible(at.find(row => row.id === groundLayer.id));
    if (!prop || !surface || at.filter(row => outgoingCopies.has(row.id) && visible(row)).length !== 1 ||
      !sameDepth(prop.effectiveDepth, surface.effectiveDepth)) return;
    const m = evaluatedLayerWorldMatrix(surface), p = evaluatedLayerWorldMatrix(prop);
    const a = pointThroughContactMatrix(m, mark.start), b = pointThroughContactMatrix(m, mark.end!);
    return { point: { x: p.tx, y: p.ty }, ground: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  };
  const landing = groundAt(landingMs);
  if (!landing || resolveLayerParentBindingAtTime(before, landingMs).parentLayerId ||
    distance(landing.point, landing.ground) > tolerance) return candidate('指定落点未证明道具无人持有且落于所选地面标记。');
  const approachTimes = [frameAt(input.landingFrame - 2), frameAt(input.landingFrame - 1)] as const;
  const approach = approachTimes.map(timeMs => {
    const at = groundAt(timeMs);
    return at && distance(at.ground, landing.ground) <= tolerance &&
      !resolveLayerParentBindingAtTime(before, timeMs).parentLayerId
      ? { timeMs, aboveMarkerPx: at.ground.y - at.point.y, gapPx: distance(at.point, at.ground) } : undefined;
  });
  if (!approach[0] || !approach[1] || approach[1].aboveMarkerPx <= tolerance ||
    approach[0].aboveMarkerPx <= approach[1].aboveMarkerPx + tolerance ||
    approach[0].gapPx <= approach[1].gapPx + tolerance ||
    before.parentKeys?.some(key => key.timeMs > approachTimes[0] && key.timeMs <= landingMs && key.parentLayerId)) {
    return candidate('指定帧虽然在地面，但此前未核到无人持有、从标记上方接近地面的原生姿态。');
  }
  const evidence = { assetBasis: 'same-registered-project-asset' as const, assetBytesVerified: false,
    poseBasis: 'native-model-samples' as const, approach: [approach[0], approach[1]] };
  if (sample(project, right.shot, first, true).filter(row => incomingCopies.has(row.id) && visible(row)).length !== 1) {
    return candidate('下一镜开头有遮挡失效或多个同素材的可见实例。');
  }
  const incomingHeld = heldHand(project, right.shot, after, input.incomingHand, first, true);
  if (!incomingHeld) return candidate('下一镜开头没有核到指定真手骨、可见手掌与握点的正式持有。');
  const parentChanges = (before.parentKeys ?? []).filter(key => key.timeMs > landingMs && key.timeMs <= left.sourceOutMs && key.parentLayerId);
  if (parentChanges.length) {
    const joined = parentChanges[0]!;
    const fromGround = groundAt(joined.timeMs - 1);
    const startHeld = input.outgoingHand && heldHand(project, left.shot, before, input.outgoingHand, joined.timeMs);
    const endHeld = input.outgoingHand && heldHand(project, left.shot, before, input.outgoingHand, last, true);
    const atEnd = groundAt(last, true);
    if (joined.timeMs > last || parentChanges.length !== 1 || resolveLayerParentBindingAtTime(before, joined.timeMs - 1).parentLayerId ||
      !startHeld || !endHeld || startHeld.characterId !== incomingHeld.characterId || !fromGround || !atEnd ||
      distance(fromGround.point, fromGround.ground) > tolerance || distance(atEnd.point, atEnd.ground) <= tolerance) {
      return candidate('落地后已有归属键或动作；请核对现有过渡及手掌，不重复补拍。');
    }
    return { status: 'already-authored' as const, ...detail, outcome, assetId: asset.id, landingMs, evidence,
      pickupAtMs: joined.timeMs, incomingHeld, pickupEvidence: {
        basis: 'authored-attachment-and-lift-endpoints' as const,
        continuousGripVerified: false, samples: [startHeld, endHeld],
      } };
  }
  // Check exact authored edges as well as frame samples so a legal off-grid
  // ground movement is not silently interpreted as a missing pickup.
  const times = new Set<number>([landingMs, last]);
  const addEdge = (time: number) => { for (const t of [time - 1, time, time + 1]) if (t >= landingMs && t <= last) times.add(t); };
  for (let frame = input.landingFrame + 1; frame <= endFrame; frame++) {
    times.add(frameAt(frame));
    times.add(Math.floor((frameAt(frame - 1) + frameAt(frame)) / 2));
  }
  const relevant = new Set([...outgoingCopies, groundLayer.id]);
  for (const row of left.shot.layers.filter(layer => relevant.has(layer.id))) {
    if (resolveLayerParentBindingAtTime(row, landingMs).parentLayerId ||
      row.parentKeys?.some(key => key.parentLayerId && key.timeMs > landingMs && key.timeMs <= last)) {
      return candidate('落地道具或参考地面有额外父级时序，保留现有动作。');
    }
    for (const track of row.shotMotion?.tracks ?? []) for (const key of track.keys) addEdge(key.timeMs);
    for (const key of row.parentKeys ?? []) addEdge(key.timeMs);
    for (const motion of row.proceduralMotion ?? []) if (motion.enabled) { addEdge(motion.startMs); addEdge(motion.endMs); }
  }
  for (const event of left.shot.timelineEvents) if ('layerId' in event && relevant.has(event.layerId)) {
    addEdge(event.startMs); addEdge(event.endMs);
  }
  if (times.size > 128) return candidate('落地至切镜间的关键边界过密；保留现有动作。');
  for (const timeMs of times) {
    const at = groundAt(timeMs, timeMs === last);
    if (!at || resolveLayerParentBindingAtTime(before, timeMs).parentLayerId ||
      distance(at.point, at.ground) > tolerance || distance(at.point, landing.point) > tolerance) {
      return candidate('落地至切镜的实际状态在变化，不能断定缺少捡起。');
    }
  }
  return { status: 'missing-pickup' as const, ...detail, outcome, assetId: asset.id, landingMs, incomingHeld, evidence,
    outgoingLastSourceMs: last,
    suggestedOrder: ['保留漏接与落地', '再补捡起', '转身及视线过渡需另外试演'] };
}

/** A transient take on only the requested occurrence, using an existing native reach. */
export function planPropPickupComparison(project: Project, raw: PropPickupComparison) {
  const input = PropPickupComparisonSchema.parse(raw);
  const proof = inspectPropPickupContinuity(project, input);
  if (proof.status !== 'missing-pickup') return { receipt: proof };
  const original = editorialView(project, input.sequenceId);
  const outgoing = project.shots.find(row => row.id === proof.outgoing.shotId)!;
  const span = editorialClock(original).spans.find(row => row.occurrence?.id === proof.outgoing.occurrenceId)!;
  const actor = outgoing.layers.find(row => row.id === input.outgoingHand.actorLayerId);
  const blocked = (reason: string) => ({ receipt: { ...proof, status: 'candidate-only' as const, reason } });
  const authoredSource = project.genesisScriptSources?.find(row => row.id === input.sourceId);
  if (effectiveMuseAdaptationMode(authoredSource, outgoing.id) === 'faithful')
    return blocked('忠实原文模式先保留缺口，不增加未经确认的拾起表演。');
  if (!actor || actor.source.kind !== 'character' || actor.source.characterId !== proof.incomingHeld.characterId ||
      input.outgoingHand.handBoneId !== input.incomingHand.handBoneId) {
    return blocked('请选择前镜同一人物同一真手骨及确切握点；不猜测新的交接。');
  }

  if (outgoing.layers.some(row => row.id !== input.outgoingPropId &&
      (row.parentLayerId === input.outgoingPropId || row.parentKeys?.some(key => key.parentLayerId === input.outgoingPropId)))) {
    return blocked('所选道具还带动其他图层，不能以单独补拍改变它们。');
  }

  let hold: ReturnType<typeof planAuthoredPropTailHold>;
  try {
    hold = planAuthoredPropTailHold(project, outgoing.id, {
      propId: input.outgoingPropId, receiverId: actor.id, handId: input.outgoingHand.handBoneId,
      markId: input.outgoingHand.gripMarkId, frame: input.pickupFrame,
    }, proof.outgoingLastSourceMs);
  } catch (error) {
    return blocked(error instanceof Error ? '已有原生拾取姿势尚不可用：' + error.message : '已有原生拾取姿势尚不可用。');
  }
  let authoredProject = hold.project;
  const follow = input.followThrough;
  if (follow) {
    // Work on an occurrence-private authoring snapshot; the shared source is
    // not edited. Only the resulting Shot delta is retained as the native take.
    if (follow.switchFrame <= input.pickupFrame || frameTimeMs(follow.endFrame, project.fps) > proof.outgoingLastSourceMs)
      return blocked('转身与视线必须在拾取后、原切点前完整恢复；请重新选择范围。');
    try {
      const { expressionId, ...turn } = follow;
      const privateProject = ProjectSchema.parse({ ...authoredProject, shotTakes: undefined,
        editorialSequences: undefined, activeEditorialSequenceId: undefined });
      const privateShot = privateProject.shots.find(row => row.id === outgoing.id)!;
      let next = privateProject;
      const begin = frameTimeMs(turn.switchFrame, project.fps), end = frameTimeMs(turn.endFrame, project.fps);
      if (expressionId) {
        if (privateShot.timelineEvents.some(event => event.type === 'expression' && event.layerId === actor.id &&
          event.startMs >= begin && event.startMs <= end)) return blocked('转身区段已有表情关键帧，保留手修。');
        const restore = sample(privateProject, privateShot, begin - 1).find(row => row.id === actor.id)?.currentExpressionId;
        if (!restore) return blocked('原表情无法独立恢复。');
        next = upsertExpressionEventAtTime(next, outgoing.id, actor.id, expressionId, begin, () => pickupEventId(input, 'expression'), 'frame');
        next = upsertExpressionEventAtTime(next, outgoing.id, actor.id, restore, end, () => pickupEventId(input, 'restore-expression'), 'frame');
      }
      const turnPlan = planAppearanceTurn(next, outgoing.id, {
        ...turn, layerId: actor.id,
        grip: { propLayerId: input.outgoingPropId, handBoneId: input.outgoingHand.handBoneId, markId: input.outgoingHand.gripMarkId },
      });
      if (turnPlan.status !== 'planned' || turnPlan.gazeStatus !== 'verified')
        return blocked('所选转身角度或明确视线缺少原生图像/方向证据。');
      next = turnPlan.project;
      const turned = next.shots.find(row => row.id === outgoing.id)!;
      if (expressionId && (sample(next, turned, begin).find(row => row.id === actor.id)?.currentExpressionId !== expressionId ||
          sample(next, turned, end).find(row => row.id === actor.id)?.currentExpressionId !==
            sample(privateProject, privateShot, end).find(row => row.id === actor.id)?.currentExpressionId))
        return blocked('未能核对指定表情及原表情恢复。');
      const originalCamera = prepareShotCamera(privateProject, privateShot, 'static');
      const candidateCamera = prepareShotCamera(next, turned, 'static');
      const stableShot = { ...turned, timelineEvents: turned.timelineEvents.map(event =>
        event.id === turnPlan.switchEventId ? { ...event, id: pickupEventId(input, 'turn') } :
        event.id === turnPlan.restoreEventId ? { ...event, id: pickupEventId(input, 'restore-turn') } : event) };
      // Recheck all sampled grip frames and every active foot/hand lock after
      // combining explicit expression and turn; never infer a new movement.
      for (let frame = turn.switchFrame - 1; frame <= turn.endFrame; frame++) {
        const at = frameTimeMs(frame, project.fps);
        const before = sample(privateProject, privateShot, at).find(row => row.id === actor.id);
        const after = sample(next, turned, at).find(row => row.id === actor.id);
        if (expressionId && frame >= turn.switchFrame && frame < turn.endFrame) {
          const character = next.characters.find(row => row.id === proof.incomingHeld.characterId);
          const expression = character?.expressions?.find(row => row.id === expressionId);
          const source = expression && resolveExpressionVisualSource(expression);
          const targetPartId = character?.mode === 'adaptive-parts' ? character.faceBinding?.targetPartId : undefined;
          const visual = after && resolveLayerVisualParts(next, turned, after, at, undefined, { omitTemporalEffects: true });
          const face = visual?.activeFace;
          // A model-level expression ID can remain set while lip-sync takes
          // over the same face, or while the actual target part is hidden.
          // Only claim the selected visible image projection when its exact
          // native face asset and part agree; unknown Graphic/mouth composition
          // is not evidence of the requested expression.
          if (!after || !after.visible || after.opacity <= 0.01 || after.currentExpressionId !== expressionId ||
              source?.kind !== 'image' || !targetPartId || face?.source !== 'expression' ||
              face.currentExpressionId !== expressionId || face.assetId !== source.assetId ||
              face.currentExpressionAssetId !== source.assetId ||
              // The native replacement can expose its target even while a
              // prior authored appearance track says hidden: do not override
              // that explicit animator decision just to prove an emotion.
              after.animationValues?.some(value => value.target.kind === 'character-part' &&
                value.target.partId === targetPartId && (value.property === 'appearance.visible' || value.property === 'appearance.opacity') &&
                value.value <= 0.01) ||
              !visual?.parts.some(part =>
                part.source.kind === 'adaptive-part' && part.source.characterPartId === targetPartId &&
                part.assetId === source.assetId && part.visible !== false && (part.opacity ?? 1) * after.opacity > 0.01 &&
                part.localRect.width > 0 && part.localRect.height > 0 && !part.vectorSkin?.fallback && !part.bitmapSkinStatus?.fallback))
            return blocked('续接段指定表情的正式可见图像未获证实（口型、素材或部件可能覆盖）；保留原演法。');
        }
        if (pickupTakeDigest(originalCamera(at)) !== pickupTakeDigest(candidateCamera(at))) return blocked('续接表演改变正式机位。');
        if (!before || !after || pickupTakeDigest(before.characterBonePose) !== pickupTakeDigest(after.characterBonePose))
          return blocked('转身或表情改变已有骨骼姿势/锁定，保留原版。');
        const held = stableShot.layers.find(row => row.id === input.outgoingPropId)!;
        if (!heldHand(next, stableShot, held, input.outgoingHand, at))
          return blocked('续接表演未能保住真实握点。');
      }
      authoredProject = ProjectSchema.parse({ ...authoredProject, shots: authoredProject.shots.map(row => row.id === outgoing.id ? stableShot : row) });
    } catch (error) {
      return blocked(error instanceof Error ? error.message : '无法校验转身与视线。');
    }
  }

  const compared = inspectPropPickupContinuity(authoredProject, input);
  if (compared.status !== 'already-authored' || compared.outcome.outcome !== proof.outcome.outcome ||
      compared.landingMs !== proof.landingMs || compared.cutMs !== proof.cutMs) {
    return blocked('未能同时保住漏接落地、已有拾起抬升和原切点；不生成试演。');
  }

  const authored = authoredProject.shots.find(row => row.id === outgoing.id)!;
  const priorTakes = project.shotTakes ?? [];
  const prior = priorTakes.find(row => row.shotId === outgoing.id);
  const originalId = prior?.activeId ?? crypto.randomUUID(), takeId = crypto.randomUUID();
  const savedTakes = prior?.takes ?? [{ id: originalId, name: '原版', overrides: [] }];
  const name = `临时拾取对照 ${takeId}`;
  const set = { shotId: outgoing.id, activeId: originalId,
    takes: [...savedTakes, { id: takeId, name, overrides: shotTakeOverrides(outgoing, authored) }] };
  const candidate = ProjectSchema.parse({ ...original, shotTakes: [...priorTakes.filter(row => row !== prior), set],
    editorialSequences: original.editorialSequences?.map(sequence => sequence.id !== input.sequenceId ? sequence : ({
      ...sequence, occurrences: sequence.occurrences.map(row => row.id !== input.outgoingOccurrenceId ? row : ({ ...row, takeId })),
    })) });
  const takeDigest = pickupTakeDigest(set.takes.find(row => row.id === takeId)!.overrides);
  // Replanning may generate a different temporary UUID but must match the
  // exact native source, evaluated occurrence, and complete proposed take
  // that the caller compared. A digest of only override keys is insufficient.
  const nextSpan = editorialClock(original).spans[span.index + 1]!;
  const candidateSpan = editorialClock(candidate).spans[span.index]!;
  const planDigest = pickupTakeDigest({
    input, projectId: project.id, fps: project.fps, source: authoredSource,
    sourceShot: outgoing, sourceState: span.shot, sourceOccurrence: span.occurrence,
    targetState: nextSpan.shot, targetOccurrence: nextSpan.occurrence,
    sourceStartMs: span.startMs, targetStartMs: nextSpan.startMs,
    asset: project.assets.find(row => row.id === proof.assetId),
    dependencies: collectProjectResourceClosure({ ...project, shots: project.shots.map(row =>
      row.id === outgoing.id ? candidateSpan.shot : row.id === nextSpan.shot.id ? nextSpan.shot : row) },
      [{ kind: 'whole-shot', id: outgoing.id }, { kind: 'whole-shot', id: nextSpan.shot.id }]),
    proof, compared, takeDigest, candidateState: candidateSpan.shot,
  });
  return { original, candidate, planDigest, startTimeMs: span.startMs + proof.evidence.approach[0]!.timeMs,
    receipt: { ...proof, status: 'pickup-comparison' as const, pickupAtMs: compared.pickupAtMs,
      heldUntilFrame: hold.releaseFrame, maxSampledHoldGapPx: hold.maxHoldGapPx, transientTakeId: takeId,
      nativeModelOnly: true, applied: false, sourceShotUnchanged: true, ...(follow && { followThrough: follow }), planDigest } };
}


function pickupEventId(input: PropPickupComparison, tag: string) {
  const hex = pickupTakeDigest({ input, tag });
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function pickupTakeDigest(value: unknown) {
  return bytesToHex(sha256(new TextEncoder().encode(stableReceiptJson(value))));
}

/** Exact source baseline for an adopted occurrence's reversible pin.
 * Ignore the newly retained native take list (other candidates are independent),
 * but bind all material source and adjacent editorial geometry. */
function pickupSourceDigest(project: Project, input: PropPickupComparison) {
  const clock = editorialClock(editorialView(project, input.sequenceId));
  const left = clock.spans.find(span => span.occurrence?.id === input.outgoingOccurrenceId);
  const right = left && clock.spans[left.index + 1];
  if (!left || !right || right.occurrence?.id !== input.incomingOccurrenceId) throw Error('原切镜不再存在。');
  return pickupTakeDigest({
    projectId: project.id, fps: project.fps,
    left, right, source: project.genesisScriptSources?.find(row => row.id === input.sourceId),
    dependencies: collectProjectResourceClosure({ ...project, shots: project.shots.map(row =>
      row.id === left.shot.id ? left.shot : row.id === right.shot.id ? right.shot : row) },
      [{ kind: 'whole-shot', id: left.shot.id }, { kind: 'whole-shot', id: right.shot.id }]),
  });
}

/** Adopt only a reviewed native occurrence-local take, never the source shot. */
export function adoptPropPickup(project: Project, input: PropPickupComparison, expectedPlanDigest: string) {
  const plan = planPropPickupComparison(project, input);
  if (!('candidate' in plan) || !plan.candidate || plan.planDigest !== expectedPlanDigest) throw Error('拾取候选已变化或未通过核对，请重新比较。');
  const sequence = editorialSequence(project, input.sequenceId)!;
  const occurrence = sequence.occurrences.find(row => row.id === input.outgoingOccurrenceId)!;
  const set = plan.candidate.shotTakes!.find(row => row.shotId === occurrence.shotId)!;
  const take = set.takes.find(row => row.id === plan.receipt.transientTakeId)!;
  const selected = { input, takeId: take.id, originalTakeId: set.activeId, takeDigest: pickupTakeDigest(take.overrides), sourceDigest: pickupSourceDigest(project, input) };
  const shotTakes = plan.candidate.shotTakes!.map(row => row !== set ? row : { ...row, takes: row.takes.map(item => item.id !== take.id ? item : { ...item, name: `拾取 F${input.pickupFrame} · ${take.id}` }) });
  const candidate = saveEditorialSequence({ ...project, shotTakes }, { ...sequence,
    occurrences: sequence.occurrences.map(row => row.id !== occurrence.id ? row : { ...row, takeId: take.id, pickupSelection: selected }) });
  return { project: candidate, selected, receipt: { ...plan.receipt, applied: true, status: 'pickup-adopted' as const } };
}

/** Return to the exact source used for the comparison. Keep the take itself
 * as a native saved alternative; never delete a later manual edit or peer pin. */
function originalForPickupEdit(project: Project, sequenceId: string, occurrenceId: string, expectedTakeId: string) {
  const sequence = editorialSequence(project, sequenceId);
  const occurrence = sequence?.occurrences.find(row => row.id === occurrenceId);
  const selected = occurrence?.pickupSelection;
  if (!sequence || !occurrence || !selected || selected.takeId !== expectedTakeId || occurrence.takeId !== selected.takeId ||
      selected.input.sequenceId !== sequenceId || selected.input.outgoingOccurrenceId !== occurrenceId) throw Error('没有这次出镜的独立拾取记录。');
  if (occurrence.selectionReasonTakeId || occurrence.selectionReason || occurrence.rehearsalDraft)
    throw Error('这次出镜后来附有独立版本认可或排练记录；保留原记录，不自动改绑。');
  assertShotEditable(project, occurrence.shotId);
  const set = project.shotTakes?.find(row => row.shotId === occurrence.shotId);
  const take = set?.takes.find(row => row.id === selected.takeId);
  if (!take || set?.activeId !== selected.originalTakeId || pickupTakeDigest(take.overrides) !== selected.takeDigest)
    throw Error('源方案或拾取方案后来已有编辑；保留现状，请重新比较。');
  const incoming = sequence.occurrences[sequence.occurrences.indexOf(occurrence) + 1];
  if (!incoming || incoming.id !== selected.input.incomingOccurrenceId || incoming.transitionIn?.preserveTiming)
    throw Error('原切点已变化或锁定；保留现有方案。');
  assertShotEditable(project, incoming.shotId);
  const original = saveEditorialSequence(project, { ...sequence, occurrences: sequence.occurrences.map(row => row.id !== occurrenceId ? row :
    { ...row, takeId: undefined, pickupSelection: undefined }) });
  if (pickupSourceDigest(original, selected.input) !== selected.sourceDigest)
    throw Error('原镜或相邻出镜的内容、范围、速度或切点后来已修改；保留现有拾取供重新比较。');
  return { original, selected };
}

/** Shorten only the inserted hold at another confirmed, later contact frame.
 * Actor movement remains authored. If there is no later real grip, no edit. */
export function planShorterPropPickup(project: Project, sequenceId: string, occurrenceId: string, expectedTakeId: string, pickupFrame: number) {
  const { original, selected } = originalForPickupEdit(project, sequenceId, occurrenceId, expectedTakeId);
  if (pickupFrame <= selected.input.pickupFrame) throw Error('缩短拾取持有须选择更晚的实际握持帧。');
  const input = { ...selected.input, pickupFrame };
  const plan = planPropPickupComparison(original, input);
  return plan.candidate ? { ...plan, original: editorialView(project, sequenceId), input, base: original } : { ...plan, input, base: original };
}
export function shortenPropPickup(project: Project, sequenceId: string, occurrenceId: string, expectedTakeId: string, pickupFrame: number, expectedPlanDigest: string) {
  const plan = planShorterPropPickup(project, sequenceId, occurrenceId, expectedTakeId, pickupFrame);
  return adoptPropPickup(plan.base, plan.input, expectedPlanDigest);
}
export function withdrawPropPickup(project: Project, sequenceId: string, occurrenceId: string, expectedTakeId: string) {
  return originalForPickupEdit(project, sequenceId, occurrenceId, expectedTakeId).original;
}
