import { invertAffineMatrix } from '../../shared/affine-matrix';
import { characterEndEffectorLayerStageMatrix } from '../character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import { evaluateShotAtTime, type EvaluatedLayer } from '../evaluate-shot-at-time';
import type { Point } from '../geometry';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { AppearanceTurnInputSchema, type AppearanceTurnInput } from '../models/appearanceTurn';
import { assertShotEditable } from '../models/shotFinal';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { activeRiglessAppearance, resolveActiveSkinIdAtTime, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { resolveLayerVisualParts } from '../selectors/visualParts';
import { prepareShotCamera } from '../shot-camera';
import { frameTimeMs, lastValidFrameTime } from '../timeline/frame-grid';
import { upsertCharacterSkinEvent } from './CharacterSkinAndMigrationService';
import { pointThroughContactMatrix as point, projectPointOnContactLine } from './LayerContactMarkService';

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const tolerance = 2;
const sameDepth = (a: EvaluatedLayer, b: EvaluatedLayer) => Math.abs((a.effectiveDepth ?? 0) - (b.effectiveDepth ?? 0)) <= 1e-6;

export const APPEARANCE_TURN_FALLBACK = ['校准同骨架侧面图及握点后重试', '选择已有替代角度',
  '如两套骨架不同，请用作品序列硬切到单独装配镜头'];

function sample(project: Project, shot: Shot, at: number) {
  const layers = projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, at, project)).layers;
  return (id: string) => {
    const node = layers.find(row => row.id === id);
    if (!node?.visible || node.opacity <= 0.01 || node.control || node.parentSpaceUnavailable || node.parentAttachmentFallback ||
      node.effectiveCameraSpace === 'screen') throw new Error('对象在第 ' + at + ' ms 没有可用世界姿态。');
    return node;
  };
}

export function planAppearanceTurn(project: Project, shotId: string, raw: AppearanceTurnInput) {
  const input = AppearanceTurnInputSchema.parse(raw);
  assertShotEditable(project, shotId);
  const shot = project.shots.find(row => row.id === shotId);
  const actor = shot?.layers.find(row => row.id === input.layerId);
  const characterId = actor?.source.kind === 'character' ? actor.source.characterId : undefined;
  const character = project.characters.find(row => row.id === characterId);
  if (!shot || shot.sharedSceneLink || !actor || actor.locked || character?.mode !== 'adaptive-parts' ||
    activeRiglessAppearance(character, actor)) throw new Error('请选择独立镜头里可编辑、有骨架的分件角色。');
  if (project.shotTakes?.some(row => row.shotId === shotId) ||
    (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === shotId)).length > 1) {
    throw new Error('此源镜头被多个出镜或演法共用；先为当前出镜单独留一个镜头，以免其他出镜也换面。');
  }
  const alternatives = character.skins?.filter(row => row.partImages && Object.keys(row.partImages).length > 0)
    .map(({ id, name }) => ({ id, name })) ?? [];
  const chosen = character.skins?.find(row => row.id === input.skinId && row.partImages && Object.keys(row.partImages).length > 0);
  if (!chosen || chosen.whole) {
    return { status: 'missing-angle' as const, alternatives, guidance: APPEARANCE_TURN_FALLBACK };
  }
  if (input.switchFrame < 1 || input.endFrame <= input.switchFrame || input.endFrame - input.switchFrame > 120 ||
    frameTimeMs(input.endFrame) > lastValidFrameTime(shot.durationMs)) throw new Error('请留换面前一帧与恢复帧，且核对区段不超过 120 帧。');

  const original = (current: Project) => current.shots.find(row => row.id === shotId)!;
  const switches = shot.timelineEvents.filter(row => row.type === 'character-skin' && row.layerId === actor.id);
  let base = project;
  if (input.retime) {
    const previous = input.retime;
    const earlier = switches.find(row => row.id === previous.switchEventId);
    const restore = switches.find(row => row.id === previous.restoreEventId);
    if (earlier?.type !== 'character-skin' || restore?.type !== 'character-skin' || earlier.skinId !== chosen.id ||
      earlier.startMs !== frameTimeMs(previous.oldSwitchFrame) || restore.startMs !== frameTimeMs(previous.oldEndFrame) ||
      earlier.startMs >= restore.startMs || switches.some(row => row.id !== earlier.id && row.id !== restore.id &&
        row.startMs >= earlier.startMs && row.startMs <= restore.startMs)) {
      throw new Error('旧换面或恢复事件已修改；不覆盖其他装配事件。');
    }
    const ids = new Set([earlier.id, restore.id]);
    if (shot.effectCues?.some(cue => cue.driver.kind === 'event' && ids.has(cue.driver.id) || cue.eventIds.some(id => ids.has(id))) ||
      shot.dialogueAnchors?.some(anchor => anchor.target.kind === 'event' && ids.has(anchor.target.eventId))) {
      throw new Error('旧换面或恢复点已绑定效果或对白；请用正式联动工具一起调整，未修改。');
    }
    base = ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id !== shotId ? row : { ...row,
      timelineEvents: row.timelineEvents.filter(event => event.id !== earlier.id && event.id !== restore.id),
    }) });
    const formerSkin = resolveActiveSkinIdAtTime(character, actor, original(base).timelineEvents, earlier.startMs - 1);
    if (formerSkin !== restore.skinId) throw new Error('旧恢复事件已不是先前装配；需手动核对。');
  }
  const at = frameTimeMs(input.switchFrame), end = frameTimeMs(input.endFrame), before = frameTimeMs(input.switchFrame - 1);
  const baseShot = original(base);
  if (baseShot.timelineEvents.some(row => row.type === 'character-skin' && row.layerId === actor.id && row.startMs >= at && row.startMs <= end)) {
    throw new Error('区段有其他装配事件；请选择相邻的空区段。');
  }
  const fromSkin = resolveActiveSkinIdAtTime(character, actor, baseShot.timelineEvents, before);
  if (fromSkin === chosen.id) throw new Error('当前已经是该装配；请选择不同的侧面或替代角度。');
  const switched = upsertCharacterSkinEvent(base, shotId, actor.id, at, chosen.id);
  const restored = upsertCharacterSkinEvent(switched.project, shotId, actor.id, end, fromSkin);
  const switchEventId = input.retime?.switchEventId ?? switched.eventId;
  const restoreEventId = input.retime?.restoreEventId ?? restored.eventId;
  const candidate = input.retime ? ProjectSchema.parse({ ...restored.project, shots: restored.project.shots.map(row => row.id !== shotId ? row : {
    ...row, timelineEvents: row.timelineEvents.map(event => event.id === switched.eventId ? { ...event, id: switchEventId }
      : event.id === restored.eventId ? { ...event, id: restoreEventId } : event),
  }) }) : restored.project;
  const nextShot = original(candidate);
  if (resolveActiveSkinIdAtTime(character, actor, nextShot.timelineEvents, end) !==
    resolveActiveSkinIdAtTime(character, actor, baseShot.timelineEvents, end)) {
    throw new Error('此装配默认值不能用两个现有切换点完整恢复；请另排切镜。');
  }

  const rig = resolveEffectiveRig(character, actor);
  const bones = rig.bones ?? [];
  const parentIds = new Set(bones.map(row => row.parentBoneId));
  const explicit = (id: string, slots: readonly string[], leaf: boolean) => {
    const bone = bones.find(row => row.id === id);
    if (!bone?.semanticSlot || !slots.includes(bone.semanticSlot) ||
      bones.filter(row => row.semanticSlot === bone.semanticSlot).length !== 1 || leaf && parentIds.has(id)) {
      throw new Error('请明确标定不歧义的手、支撑脚及头部骨骼；不按名字猜。');
    }
    return bone;
  };
  if (new Set(input.supports.map(row => row.boneId)).size !== input.supports.length) throw new Error('支撑脚不可重复。');
  const feet = input.supports.map(row => explicit(row.boneId, ['foot.L', 'foot.R'], true));
  const headBone = explicit(input.look.headBoneId, ['head'], false);
  const hand = explicit(input.grip.handBoneId, ['hand.L', 'hand.R'], true);
  if (!hand.partId || feet.some(foot => !foot.partId)) throw new Error('手脚骨骼都需要对应的真实可见部件。');
  const prop = shot.layers.find(row => row.id === input.grip.propLayerId);
  const grip = prop?.contactMarks?.find(row => row.id === input.grip.markId && row.kind === 'grip');
  if (!prop || prop.id === actor.id || !grip || input.look.targetLayerId === actor.id) {
    throw new Error('请选择独立视线目标与道具的实际命名握点。');
  }
  const center = createCharacterPartAnimationClip(base, shotId, actor.id).adaptiveBasis.fixedCharacterCenter;
  const coordinate = (node: EvaluatedLayer, boneId: string, local: Point = { x: 0, y: 0 }) => {
    const bone = node.characterBonePose?.find(row => row.boneId === boneId);
    if (!bone) throw new Error('镜头当前没有可评估的手、脚或头部骨骼。');
    return point(characterEndEffectorLayerStageMatrix(node, center), point(bone.world, local));
  };
  const first = sample(base, baseShot, before);
  const after = sample(candidate, nextShot, at);
  const renderedParts = (state: Project, frameShot: Shot, pose: EvaluatedLayer, time: number) =>
    resolveLayerVisualParts(state, frameShot, pose, time, undefined, { omitTemporalEffects: true }).parts
      .filter(row => row.visible !== false && (row.opacity ?? 1) * pose.opacity > 0.01 &&
        row.localRect.width > 0 && row.localRect.height > 0 &&
        !row.vectorSkin?.fallback && !row.bitmapSkinStatus?.fallback);
  const visibleAsset = (state: Project, part: ReturnType<typeof renderedParts>[number]) =>
    part.assetId && state.assets.some(asset => asset.id === part.assetId && asset.kind === 'image');
  const oldVisual = renderedParts(base, baseShot, sample(base, baseShot, at)(actor.id), at);
  const liveVisual = renderedParts(candidate, nextShot, after(actor.id), at);
  if (!liveVisual.some(part => {
    if (part.source.kind !== 'adaptive-part' || chosen.partImages?.[part.source.characterPartId]?.assetId !== part.assetId ||
      !visibleAsset(candidate, part)) return false;
    const partId = part.source.characterPartId;
    const old = oldVisual.find(row => row.source.kind === 'adaptive-part' && row.source.characterPartId === partId);
    return !old || old.assetId !== part.assetId || JSON.stringify([old.imageTransform, old.localRect]) !==
      JSON.stringify([part.imageTransform, part.localRect]);
  })) {
    throw new Error('所选侧面没有改变正式可见的图像部件；请修正装配的素材、透明度或改用切镜。');
  }
  const protectedIds = new Set([hand.partId, ...feet.map(foot => foot.partId)]);
  const contacts = input.supports.map(item => {
    const surface = shot.layers.find(row => row.id === item.layerId);
    const mark = surface?.contactMarks?.find(row => row.id === item.markId && row.kind === 'ground');
    if (!surface || surface.id === actor.id || !mark?.end) throw new Error('请选择明确的支撑线。');
    const stage = evaluatedLayerWorldMatrix(first(surface.id));
    const inverse = invertAffineMatrix(stage);
    if (!inverse || !sameDepth(first(actor.id), first(surface.id))) throw new Error('支撑线不可逆或不与角色同深度。');
    const localFoot = point(inverse, coordinate(first(actor.id), item.boneId));
    const anchor = point(stage, projectPointOnContactLine(localFoot, mark.start, mark.end));
    if (distance(anchor, coordinate(first(actor.id), item.boneId)) > tolerance) throw new Error('换向前脚未踩到所选支撑线；先用正式支撑锁校准。');
    return { ...item, anchor, local: point(inverse, anchor), label: mark.name };
  });

  const gripAtTime = (time: number) => point(evaluatedLayerWorldMatrix(sample(candidate, nextShot, time)(prop.id)), grip.start);
  let maxFootPx = 0, maxGripPx = Math.max(distance(gripAtTime(at - 1), gripAtTime(at)),
    distance(gripAtTime(end - 1), gripAtTime(end))), maxHeadingDeg = 0;
  let gazeNeedsReview = false;
  const samples = new Set([before, at, end]);
  for (let frame = input.switchFrame - 1; frame < input.endFrame; frame++) {
    samples.add(frameTimeMs(frame));
    samples.add(Math.floor((frameTimeMs(frame) + frameTimeMs(frame + 1)) / 2));
  }
  const beforeCamera = prepareShotCamera(base, baseShot, 'static');
  const afterCamera = prepareShotCamera(candidate, nextShot, 'static');
  for (const time of [...samples].sort((a, b) => a - b)) {
    if (JSON.stringify(beforeCamera(time)) !== JSON.stringify(afterCamera(time))) {
      throw new Error('换面改变了正式自动运镜，无法只改装配；请锁定机位或另排硬切。');
    }
    const find = sample(candidate, nextShot, time);
    const node = find(actor.id), held = find(prop.id);
    const parts = renderedParts(candidate, nextShot, node, time);
    for (const id of protectedIds) {
      if (!parts.some(part => part.source.kind === 'adaptive-part' && part.source.characterPartId === id && visibleAsset(candidate, part))) {
        throw new Error('换面期间手或支撑脚部件不可见、缺图或用了降级结果；未保存。');
      }
    }
    if (!renderedParts(candidate, nextShot, held, time).some(part => part.source.kind === 'asset' && visibleAsset(candidate, part))) {
      throw new Error('持握道具没有可见的正式图像；未保存。');
    }
    const binding = resolveLayerParentBindingAtTime(prop, time);
    if (binding.parentLayerId !== actor.id || binding.parentAttachment?.target.kind !== 'character-part' ||
      binding.parentAttachment.target.partId !== hand.partId || !sameDepth(node, held)) {
      throw new Error('道具没有以指定真手挂接或不在同一深度；请先接好持握。');
    }
    const gripAt = point(evaluatedLayerWorldMatrix(held), grip.start);
    maxGripPx = Math.max(maxGripPx, distance(gripAt, coordinate(node, hand.id)),
      distance(gripAt, point(evaluatedLayerWorldMatrix(sample(base, baseShot, time)(prop.id)), grip.start)));
    for (const contact of contacts) {
      const ground = find(contact.layerId), foot = coordinate(node, contact.boneId);
      if (!sameDepth(node, ground)) throw new Error('换向段改变了角色和支撑面的层深。');
      maxFootPx = Math.max(maxFootPx, distance(foot, contact.anchor),
        distance(contact.anchor, point(evaluatedLayerWorldMatrix(ground), contact.local)));
    }
    if (!headBone.partId || !parts.some(part => part.source.kind === 'adaptive-part' &&
      part.source.characterPartId === headBone.partId && visibleAsset(candidate, part))) {
      gazeNeedsReview = true;
      continue;
    }
    const head = coordinate(node, input.look.headBoneId);
    const aim = find(input.look.targetLayerId);
    if (!sameDepth(node, aim)) throw new Error('视线目标与头部不在校准的同一舞台平面。');
    const target = point(evaluatedLayerWorldMatrix(aim), { x: 0, y: 0 });
    const angle = (time >= at && time < end ? input.look.turnedAxisDeg : input.look.frontAxisDeg) * Math.PI / 180;
    const facing = coordinate(node, input.look.headBoneId, { x: Math.cos(angle), y: Math.sin(angle) });
    if (distance(head, target) < 2 || distance(head, facing) < 1e-6) throw new Error('头部方向或视线目标不可校准。');
    const error = Math.atan2(facing.y - head.y, facing.x - head.x) - Math.atan2(target.y - head.y, target.x - head.x);
    maxHeadingDeg = Math.max(maxHeadingDeg, Math.abs(Math.atan2(Math.sin(error), Math.cos(error)) * 180 / Math.PI));
  }
  if (maxFootPx > tolerance || maxGripPx > tolerance || maxHeadingDeg > 20) {
    throw new Error('换向未接住支撑、握点或校准头向：脚 ' + maxFootPx.toFixed(1) + ' px，手 ' + maxGripPx.toFixed(1) +
      ' px，头向 ' + maxHeadingDeg.toFixed(1) + '°。请先调手脚锁、头部姿态或改用硬切。');
  }
  return { status: 'planned' as const, project: candidate, switchEventId, restoreEventId,
    switchFrame: input.switchFrame, endFrame: input.endFrame, fromSkinId: fromSkin, skinId: chosen.id, skinName: chosen.name,
    maxFootPx, maxGripPx, gazeStatus: gazeNeedsReview ? 'needs-review' as const : 'verified' as const,
    maxHeadingDeg: gazeNeedsReview ? null : maxHeadingDeg, sampledCount: samples.size };
}
