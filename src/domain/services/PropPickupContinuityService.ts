import { characterEndEffectorLayerStageMatrix, CHARACTER_END_EFFECTOR_LOCK_TOLERANCE } from '../character-end-effector-lock';
import { contactHandBones } from '../character-semantic-slots';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type { Layer } from '../models/layer';
import type { Project } from '../models/project';
import type { PropPickupContinuity } from '../models/propPickupContinuity';
import type { Shot } from '../models/shot';
import { editorialClock, editorialView } from '../selectors/editorialClock';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../timeline/frame-grid';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import { pointThroughContactMatrix } from './LayerContactMarkService';

type Hand = PropPickupContinuity['incomingHand'];
const distance = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
const sameDepth = (a: number | undefined, b: number | undefined) => Math.abs((a ?? 0) - (b ?? 0)) <= 1e-6;
const tolerance = CHARACTER_END_EFFECTOR_LOCK_TOLERANCE;
const visible = (row: ReturnType<typeof evaluateShotAtTime>['layers'][number] | undefined) =>
  row?.visible && row.opacity > 0.01 && !row.control && !row.parentSpaceUnavailable &&
  !row.parentAttachmentFallback && row.effectiveCameraSpace !== 'screen' ? row : undefined;

function sample(project: Project, shot: Shot, timeMs: number) {
  return projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, timeMs, project)).layers;
}
function heldHand(project: Project, shot: Shot, prop: Layer, input: Hand, timeMs: number) {
  const actor = shot.layers.find(layer => layer.id === input.actorLayerId);
  const characterId = actor?.source.kind === 'character' && actor.source.characterId;
  const character = project.characters.find(row => row.id === characterId);
  const grip = prop.contactMarks?.find(mark => mark.id === input.gripMarkId && mark.kind === 'grip');
  if (!actor || character?.mode !== 'adaptive-parts' || !grip || activeRiglessAppearance(character, actor)) return;
  const hand = contactHandBones(resolveEffectiveRig(character, actor)).find(bone => bone.id === input.handBoneId);
  const binding = resolveLayerParentBindingAtTime(prop, timeMs);
  if (!hand?.partId || binding.parentLayerId !== actor.id || binding.parentAttachment?.target.kind !== 'character-part' ||
    binding.parentAttachment.target.partId !== hand.partId) return;
  const scene = sample(project, shot, timeMs);
  const object = visible(scene.find(row => row.id === prop.id)), body = visible(scene.find(row => row.id === actor.id));
  const nativeBone = body?.characterBonePose?.find(bone => bone.boneId === hand.id)?.world;
  if (!object || !body || !nativeBone || !sameDepth(object.effectiveDepth, body.effectiveDepth)) return;
  const center = createCharacterPartAnimationClip(project, shot.id, actor.id).adaptiveBasis.fixedCharacterCenter;
  const wrist = pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(body, center), { x: nativeBone.tx, y: nativeBone.ty });
  const gripPoint = pointThroughContactMatrix(evaluatedLayerWorldMatrix(object), grip.start);
  const gapPx = distance(wrist, gripPoint);
  return gapPx <= tolerance ? { actorLayerId: actor.id, characterId: character.id, handBoneId: hand.id, timeMs, gapPx, basis: 'single-native-model-sample' as const } : undefined;
}

/** Read only: this proves a grounded/held continuity gap, not a motion solve
 * or an inference about the original actor's intention. */
export function inspectPropPickupContinuity(project: Project, input: PropPickupContinuity) {
  const clock = editorialClock(editorialView(project, input.sequenceId));
  const left = clock.spans.find(row => row.occurrence?.id === input.outgoingOccurrenceId);
  const right = left && clock.spans[left.index + 1];
  if (!left || !right || right.occurrence?.id !== input.incomingOccurrenceId || left.shot.id === right.shot.id) {
    throw new Error('请选择作品序列中彼此紧邻的两个确切镜头实例。');
  }
  const detail = { sequenceId: input.sequenceId, outgoing: { occurrenceId: input.outgoingOccurrenceId, shotId: left.shot.id, layerId: input.outgoingPropId },
    incoming: { occurrenceId: input.incomingOccurrenceId, shotId: right.shot.id, layerId: input.incomingPropId }, cutMs: right.startMs };
  const candidate = (reason: string) => ({ status: 'candidate-only' as const, reason, ...detail });
  if (left.rate !== 1 || right.rate !== 1 || left.reverse || right.reverse || left.sourceInMs !== 0 ||
    left.sourceOutMs !== left.shot.durationMs || right.sourceInMs !== 0 || right.transitionMs || left.endMs !== right.startMs ||
    left.occurrence?.takeId || right.occurrence?.takeId || left.occurrence?.rehearsalDraft || right.occurrence?.rehearsalDraft || left.shot.sharedSceneLink || right.shot.sharedSceneLink) {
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
    (source?.adaptation?.mode === 'free' && !authored[0]!.actionOutcome.mustKeep)) {
    return candidate('此镜头缺少同一动作必须保住漏接的原文结果，或改编试演改变了结果。');
  }
  const outcome = { sourceId: input.sourceId, label: input.outcomeLabel, version: source?.adaptation?.version,
    outcome: 'miss' as const, basis: 'authored-outcome-only' as const };
  const frameAt = (frame: number) => frameTimeMs(frame, project.fps);
  const last = lastValidFrameTime(left.shot.durationMs, project.fps);
  const landingMs = frameAt(input.landingFrame);
  const endFrame = frameIndexForTimeMs(last, project.fps);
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
  const groundAt = (timeMs: number) => {
    const at = sample(project, left.shot, timeMs);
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
  if (sample(project, right.shot, 0).filter(row => incomingCopies.has(row.id) && visible(row)).length !== 1) {
    return candidate('下一镜开头有遮挡失效或多个同素材的可见实例。');
  }
  const incomingHeld = heldHand(project, right.shot, after, input.incomingHand, 0);
  if (!incomingHeld) return candidate('下一镜开头没有核到指定真手骨与握点的正式持有。');
  const parentChanges = (before.parentKeys ?? []).filter(key => key.timeMs > landingMs && key.timeMs <= last && key.parentLayerId);
  if (parentChanges.length) {
    const joined = parentChanges[0]!;
    const fromGround = groundAt(joined.timeMs - 1);
    const startHeld = input.outgoingHand && heldHand(project, left.shot, before, input.outgoingHand, joined.timeMs);
    const endHeld = input.outgoingHand && heldHand(project, left.shot, before, input.outgoingHand, last);
    const atEnd = groundAt(last);
    if (parentChanges.length !== 1 || resolveLayerParentBindingAtTime(before, joined.timeMs - 1).parentLayerId ||
      !startHeld || !endHeld || startHeld.characterId !== incomingHeld.characterId || !fromGround || !atEnd ||
      distance(fromGround.point, fromGround.ground) > tolerance || distance(atEnd.point, atEnd.ground) <= tolerance) {
      return candidate('落地后已有归属键或动作，不能重复补拍；请先核对现有过渡。');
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
    const at = groundAt(timeMs);
    if (!at || resolveLayerParentBindingAtTime(before, timeMs).parentLayerId ||
      distance(at.point, at.ground) > tolerance || distance(at.point, landing.point) > tolerance) {
      return candidate('落地至切镜的实际状态在变化，不能断定缺少捡起。');
    }
  }
  return { status: 'missing-pickup' as const, ...detail, outcome, assetId: asset.id, landingMs, incomingHeld, evidence,
    suggestedOrder: ['保留漏接与落地', '再补捡起', '转身及视线过渡需另外试演'] };
}
