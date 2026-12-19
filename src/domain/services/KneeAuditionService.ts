import { characterBoneWorldRestTransforms } from '../character-bone-pose';
import { invertAffineMatrix, multiplyAffineMatrices } from '../../shared/affine-matrix';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { KneeAuditionSchema, KneePlaceholderSchema, type KneeAudition, type KneePlaceholder } from '../models/kneeAudition';
import { resolveCharacterPartVisualSource, type AdaptivePartsCharacter } from '../models/character';
import { ProjectSchema, type Project } from '../models/project';
import { assertShotEditable } from '../models/shotFinal';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { resolveLayerVisualParts, transformPointByVisualPart } from '../selectors/visualParts';
import { frameTimeMs, lastValidFrameTime } from '../timeline/frame-grid';
import { assertCharacterAppearanceConfirmed, planCharacterAppearance } from './CharacterAppearanceService';
import { pointThroughContactMatrix } from './LayerContactMarkService';
import { CharacterBoneService, characterBonePoseValues } from './CharacterBoneService';
import { LayerService } from './LayerService';

const bones = new CharacterBoneService();
const fallback = ['厚裙可用整块图层表演，裙下腿部保持未知', '用已有可靠替代姿势，不把缺件当作合身',
  '可用独立占位素材留原节拍和落点，补齐后再换掉占位'];
function rigKnee(rig: AdaptivePartsCharacter, side: KneeAudition['side']) {
  const lower = rig.bones?.filter(row => row.semanticSlot === 'lowerLeg.' + side);
  const upper = rig.bones?.filter(row => row.semanticSlot === 'upperLeg.' + side);
  const joint = lower?.length === 1 ? lower[0] : undefined;
  const leg = upper?.length === 1 ? upper[0] : undefined;
  const part = joint?.partId && rig.parts.find(row => row.partId === joint.partId && row.visible);
  const upperPart = leg?.partId && rig.parts.find(row => row.partId === leg.partId && row.visible);
  return joint && leg && part && upperPart && joint.parentBoneId === leg.id ? { joint, leg, part, upperPart } : undefined;
}

export function planKneeAudition(project: Project, shotId: string, raw: KneeAudition) {
  const input = KneeAuditionSchema.parse(raw), shot = project.shots.find(row => row.id === shotId);
  assertShotEditable(project, shotId);
  const layer = shot?.layers.find(row => row.id === input.layerId);
  const definitionId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const original = project.characters.find(row => row.id === definitionId);
  if (!shot || shot.sharedSceneLink || !layer || layer.locked || original?.mode !== 'adaptive-parts') {
    throw new Error('请选择原镜中独立、可编辑的分件角色。');
  }
  if ((project.editorialSequences ?? []).flatMap(row => row.occurrences.filter(ref => ref.shotId === shot.id)).length > 1 ||
    project.shotTakes?.some(row => row.shotId === shot.id)) throw new Error('镜头被不同出镜或演法共用；先另留一个镜头，再只改这次出镜。');
  const at = frameTimeMs(input.frame), before = frameTimeMs(input.frame - 1), after = frameTimeMs(input.frame + 1);
  const lastFrame = lastValidFrameTime(shot.durationMs);
  if (at > lastFrame) throw new Error('所选帧超出镜头范围。');
  const rig = resolveEffectiveRig(original, layer);
  const knee = activeRiglessAppearance(original, layer) ? undefined : rigKnee(rig, input.side);
  const candidates = project.characters.flatMap(other => {
    if (other.id === original.id || other.mode !== 'adaptive-parts' || other.riglessAppearance) return [];
    const candidate = rigKnee(other, input.side);
    return candidate ? [{ id: other.id, label: other.name, partId: candidate.part.partId }] : [];
  });
  const approximate = (reason: string) => ({ status: 'approximate' as const, reason, fallback, candidates, frame: input.frame,
    preservesTiming: true as const });
  if (!knee) return approximate('当前没有同时可见、明确绑定且相连的大腿与小腿；不生成假关节或假落点。');

  const probe = (state: Project, time: number) => {
    const scene = state.shots.find(row => row.id === shotId)!;
    const current = projectShotDialogueVisual(state, scene, evaluateShotAtTime(scene, time, state)).layers.find(row => row.id === layer.id);
    if (!current?.visible || current.opacity <= 0.01 || current.parentSpaceUnavailable || current.parentAttachmentFallback) return undefined;
    const visuals = resolveLayerVisualParts(state, scene, current, time, undefined, { omitTemporalEffects: true }).parts;
    const part = (id: string) => visuals.find(row => (row.source.kind === 'adaptive-part' || row.source.kind === 'adaptive-part-fla-graphic') &&
      row.source.characterPartId === id && row.visible !== false && (row.opacity ?? 1) * current.opacity > 0.01 &&
      !row.bitmapSkinStatus?.fallback && !row.vectorSkin?.fallback);
    const lower = part(knee.part.partId);
    const upper = part(knee.upperPart.partId);
    const joint = current.characterBonePose?.find(row => row.boneId === knee.joint.id);
    if (!lower || !upper || !joint) return undefined;
    const screening = visuals.some(row => {
      if (row.drawOrder <= lower.drawOrder || row.visible === false || (row.opacity ?? 1) < 0.8 ||
        (row.source.kind !== 'adaptive-part' && row.source.kind !== 'adaptive-part-fla-graphic')) return false;
      const id = row.source.characterPartId;
      if (!/裙|skirt|cloak/iu.test(rig.parts.find(part => part.partId === id)?.displayName ?? '')) return false;
      const { x, y, width, height } = row.localRect;
      const corners = [[x, y], [x + width, y], [x, y + height], [x + width, y + height]]
        .map(([u, v]) => transformPointByVisualPart({ x: u!, y: v! }, row));
      return joint.world.tx >= Math.min(...corners.map(point => point.x)) && joint.world.tx <= Math.max(...corners.map(point => point.x)) &&
        joint.world.ty >= Math.min(...corners.map(point => point.y)) && joint.world.ty <= Math.max(...corners.map(point => point.y));
    });
    return { lower, upper, screening, kneeDirection: Math.atan2(joint.world.b, joint.world.a) * 180 / Math.PI };
  };
  const rest = probe(project, at);
  if (rest?.screening) return approximate('前层长裙或披风的范围覆盖膝部，不能把遮挡处当成已确认的关节补图。');
  if (!rest) return approximate('选定帧的小腿或大腿不可见、缺图或依赖降级，无法做可信屈膝比较。');
  if (input.frame === 0 || after > lastFrame) return approximate('这一帧没有完整的前后帧，不能验证屈膝；仍可选替代姿势或独立占位。');
  const audition = (state: Project) => {
    const address = (timeMs: number) => ({ shotId, layerId: layer.id, boneId: knee.joint.id, timeMs, autoKey: true as const });
    const initial = characterBonePoseValues(state, address(at))['transform.rotationDeg'];
    const guard1 = bones.applyBonePose(state, address(before), characterBonePoseValues(state, address(before)));
    const guard2 = bones.applyBonePose(guard1, address(after), characterBonePoseValues(state, address(after)));
    return bones.applyBonePose(guard2, address(at), { 'transform.rotationDeg': initial + input.bendDegrees });
  };
  const baselinePreview = audition(project);
  const observed = probe(baselinePreview, at);
  const delta = observed && (observed.kneeDirection - rest.kneeDirection) * Math.PI / 180;
  const actualBendDeg = delta === undefined ? 0 : Math.abs(Math.atan2(Math.sin(delta), Math.cos(delta)) * 180 / Math.PI);
  if (!observed || observed.screening || actualBendDeg < 4) return approximate('现有 IK、骨骼约束或私有动作压住了试演；没有可验证的屈膝。');
  const report = { frame: input.frame, actualBendDeg, kneeBoneId: knee.joint.id, partId: knee.part.partId,
    originalAssetId: rest.lower.assetId, skinned: Boolean(observed.lower.bitmapSkin || observed.lower.vectorSkin),
    drawOrder: observed.lower.drawOrder, candidates };
  if (!input.donorCharacterId) {
    return { ...report, status: 'audition' as const, baselinePreview,
      guidance: ['核对实际屈膝的接缝与遮挡；黑线须人工确认', '只可采纳同侧、相同裁切座标的兼容原图'] };
  }
  const donor = project.characters.find(row => row.id === input.donorCharacterId && row.id !== original.id);
  const source = donor?.mode === 'adaptive-parts' && !donor.riglessAppearance ? rigKnee(donor, input.side) : undefined;
  if (!source) return approximate('兼容装配没有同侧的可见下肢部件，不采用。');
  const donorImage = resolveCharacterPartVisualSource(source.part);
  const part = original.parts.find(row => row.partId === knee.part.partId);
  if (!part || donorImage.kind !== 'image') return approximate('目标不是可换源的同一部件，或候选不是独立位图。');
  const targetImage = resolveCharacterPartVisualSource(part);
  const sameRest = (a: AdaptivePartsCharacter['parts'][number], b: AdaptivePartsCharacter['parts'][number]) =>
    (['a', 'b', 'c', 'd'] as const).every(key => Math.abs(a.restTransform[key] - b.restTransform[key]) < 0.005);
  const localJoint = (owner: AdaptivePartsCharacter, leg: typeof knee) => {
    const joint = characterBoneWorldRestTransforms(owner)?.get(leg.joint.id);
    const inverse = invertAffineMatrix(multiplyAffineMatrices(owner.sourceRootTransform, leg.part.restTransform));
    return joint && inverse && pointThroughContactMatrix(inverse, { x: joint.tx, y: joint.ty });
  };
  const sourceMount = donor?.mode === 'adaptive-parts' && localJoint(donor, source);
  const targetMount = localJoint(rig, knee);
  if (!sourceMount || !targetMount || Math.hypot(sourceMount.x - targetMount.x, sourceMount.y - targetMount.y) > 1 ||
    targetImage.kind !== 'image' || !sameRest(knee.part, source.part) ||
    JSON.stringify(targetImage.imageMapping.crop) !== JSON.stringify(donorImage.imageMapping.crop) ||
    typeof source.joint.length === 'number' && typeof knee.joint.length === 'number' &&
      Math.abs(source.joint.length - knee.joint.length) > Math.max(1, knee.joint.length * 0.1)) {
    return approximate('关节裁切、局部轴或尺寸不兼容。保留原图，请使用同构装配或另做补图。');
  }
  const applied = planCharacterAppearance(project, { scope: { kind: 'instance', shotId, layerId: layer.id },
    characterId: original.id, choices: [{ slot: { kind: 'part', partId: knee.part.partId }, assetId: donorImage.assetId }] });
  assertCharacterAppearanceConfirmed(applied);
  if (applied.affectedLayers !== 1) return approximate('目标蒙皮或私有图层覆盖阻止了局部换源，原关节保留。');
  const patched = audition(applied.project);
  const visible = probe(patched, at);
  if (!visible || visible.lower.assetId !== donorImage.assetId || Math.abs(visible.kneeDirection - observed.kneeDirection) > 0.1) {
    return approximate('补图未进入实际屈膝渲染，或改变了动作。未采用。');
  }
  return { ...report, status: 'compatible' as const, baselinePreview, patchedPreview: patched, project: applied.project,
    donorAssetId: donorImage.assetId, donorPartId: source.part.partId };
}

/** Stable image receipt, independent of the ephemeral audition curves. */
export function kneeAuditionReceipt(plan: ReturnType<typeof planKneeAudition>) {
  if (plan.status === 'approximate') return plan;
  if (plan.status === 'audition') {
    const { baselinePreview, ...receipt } = plan; void baselinePreview;
    return receipt;
  }
  const { baselinePreview, patchedPreview, project, ...receipt } = plan;
  void baselinePreview; void patchedPreview; void project;
  return receipt;
}

/** A separate native image occurrence for an explicitly marked stage point; never an inferred limb, pose or contact. */
export function planKneePlaceholder(project: Project, shotId: string, input: KneeAudition, raw: KneePlaceholder) {
  const { assetId, x, y } = KneePlaceholderSchema.parse(raw);
  const audition = planKneeAudition(project, shotId, input);
  if (audition.status !== 'approximate') throw new Error('此试演已有可检查的关节，不用占位替代。');
  if (x < 0 || y < 0 || x > project.width || y > project.height) throw new Error('占位坐标必须在舞台范围内。');
  const shot = project.shots.find(row => row.id === shotId)!;
  const startMs = frameTimeMs(input.frame);
  if (startMs >= shot.durationMs) throw new Error('播放头在镜头结束点，不能放置可见占位。请移到前一帧。');
  const endMs = Math.min(frameTimeMs(input.frame + 1), shot.durationMs);
  const { project: withImage, layer } = new LayerService().createFromAsset(project, shotId, {
    version: 2, type: 'asset-image', assetId, position: { x, y },
  });
  const visibility = (time: number, visible: boolean) => ({
    id: crypto.randomUUID(), type: 'visibility' as const, layerId: layer.id, visible, startMs: time, endMs: time,
  });
  const candidate = ProjectSchema.parse({ ...withImage, shots: withImage.shots.map(row => row.id === shot.id ? {
    ...row, layers: row.layers.map(item => item.id === layer.id ? {
      ...item, name: `屈膝占位 F${input.frame}`, visible: false, visualPlaceholder: true,
    } : item),
    timelineEvents: [...row.timelineEvents, visibility(startMs, true), visibility(endMs, false)],
  } : row) });
  return { project: candidate, status: 'placeholder-applied' as const, layerId: layer.id, assetId, startMs, endMs, x, y,
    contactVerified: false as const };
}
