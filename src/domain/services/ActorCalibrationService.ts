import { resolveCharacterEndEffectorLockChain } from '../character-end-effector-lock';
import { semanticSlotFromC02Role, type CharacterSemanticSlot } from '../character-semantic-slots';
import { projectAffinePoint } from '../../shared/affine-matrix';
import { resolveVisualWorldMatrix } from '../layout/layerAlignDistribute';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import type { AdaptivePartsCharacter, Layer, Project, Shot } from '../models';
import { resolveCharacterPartVisualSource } from '../models/character';
import { assertShotEditable } from '../models/shotFinal';
import { resolveActiveSkinIdAtTime, resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { resolveLayerVisualParts, transformPointByVisualPart, type LayerVisualPart } from '../selectors/visualParts';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../timeline/frame-grid';
import { CharacterBoneService, characterBonePoseValues } from './CharacterBoneService';
import { planCharacterGait, type GaitLegParts } from './CharacterGaitService';
import { planKneeAudition } from './KneeAuditionService';
import { resolveLayerContactMarkStagePoint } from './LayerContactMarkService';

export type ActorCalibrationInput = { kind: 'basis' } | { kind: 'knee' | 'raise-hand'; side: 'L' | 'R' } | { kind: 'walk' };
type TrialInput = Exclude<ActorCalibrationInput, { kind: 'basis' }>;

function sample(project: Project, shot: Shot, layerId: string, timeMs: number) {
  const evaluated = projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, timeMs, project)).layers.find(row => row.id === layerId);
  if (!evaluated || !evaluated.visible || evaluated.opacity <= 0.01 || evaluated.parentSpaceUnavailable ||
      evaluated.parentAttachmentFallback || evaluated.effectiveCameraSpace === 'screen') return;
  const visual = resolveLayerVisualParts(project, shot, evaluated, timeMs, undefined, { collectCandidates: false, omitTemporalEffects: true });
  const partRows = new Map<string, LayerVisualPart | null>();
  for (const row of visual.parts) {
    if (!('characterPartId' in row.source) || !partVisible(row)) continue;
    const id = row.source.characterPartId;
    partRows.set(id, partRows.has(id) ? null : row);
  }
  return { evaluated, visual, partRows };
}
type Sample = NonNullable<ReturnType<typeof sample>>;

function partVisible(row: LayerVisualPart) {
  return row.visible !== false && (row.opacity ?? 1) > 0.01 && !row.bitmapSkinStatus?.fallback && !row.vectorSkin?.fallback;
}
function mappedPart(at: Sample, id: string) {
  return at.partRows.get(id) ?? undefined;
}
function uniqueBone(rig: AdaptivePartsCharacter, slot: CharacterSemanticSlot) {
  const matches = rig.bones?.filter(row => row.semanticSlot === slot);
  return matches?.length === 1 ? matches[0] : undefined;
}

/** The preflight reports the exact effective render projection, not a fresh
 * read of file bytes, silhouette coverage or a new permission grant. */
function calibrationBasis(project: Project, shot: Shot, layer: Layer, rig: AdaptivePartsCharacter, timeMs: number, at: Sample) {
  const assets = new Map(project.assets.map(asset => [asset.id, asset]));
  const sourceRecord = (id: string | undefined) => {
    const asset = id && assets.get(id);
    return asset && asset.kind === 'image' ? { assetId: asset.id, assetName: asset.name, recordedSha256: asset.sha256 ?? null,
      originalPsd: asset.derivedSource?.psd ?? null } : null;
  };
  const partBones = new Map<string, Array<NonNullable<AdaptivePartsCharacter['bones']>[number]>>();
  for (const bone of rig.bones ?? []) if (bone.partId) partBones.set(bone.partId, [...(partBones.get(bone.partId) ?? []), bone]);
  const parts = rig.parts.slice(0, 64).map(part => {
    const visual = mappedPart(at, part.partId);
    const bone = partBones.get(part.partId);
    const source = resolveCharacterPartVisualSource(part);
    return { partId: part.partId, name: part.displayName ?? null, boneId: bone?.length === 1 ? bone[0]!.id : null,
      slot: bone?.length === 1 ? bone[0]!.semanticSlot ?? null : semanticSlotFromC02Role(rig.semanticSlotRoles?.[part.partId]),
      source: visual?.source ?? source, image: sourceRecord(visual?.assetId), drawOrder: visual?.drawOrder ?? null,
      geometry: visual ? 'sampled' as const : 'unavailable' as const };
  });
  const hands = (['L', 'R'] as const).map(side => {
    const bone = uniqueBone(rig, 'hand.' + side as CharacterSemanticSlot);
    const available = !!bone?.partId && !!mappedPart(at, bone.partId);
    const poseAvailable = available && at.evaluated.characterBonePose?.some(row => row.boneId === bone!.id);
    const marks = bone ? (layer.contactMarks ?? []).filter(mark => mark.anchorBoneId === bone.id && mark.kind === 'grip')
      .map(mark => ({ id: mark.id, name: mark.name,
        stage: poseAvailable ? resolveLayerContactMarkStagePoint(layer, at.evaluated, mark) : null })) : [];
    return { side, boneId: bone?.id ?? null, partId: bone?.partId ?? null,
      chain: bone && resolveCharacterEndEffectorLockChain(rig, { boneId: bone.id }).ok ? 'structurally-solvable' : 'unknown',
      mappedPartVisible: !!available, marks };
  });
  const support = (['L', 'R'] as const).map(side => {
    const bone = uniqueBone(rig, 'foot.' + side as CharacterSemanticSlot);
    const locks = bone ? (layer.endEffectorLocks ?? []).filter(lock => lock.boneId === bone.id && (!lock.activeRange ||
      lock.activeRange.startMs <= timeMs && timeMs < lock.activeRange.endMs)).map(lock => lock.id) : [];
    const markers = (shot.timelineMarkers ?? []).filter(row => row.timeMs === timeMs && row.footContact?.layerId === layer.id &&
      row.footContact.side === (side === 'L' ? 'left' : 'right')).map(row => ({ id: row.id, contact: row.footContact }));
    return { side, boneId: bone?.id ?? null, partId: bone?.partId ?? null,
      mappedPartVisible: !!bone?.partId && !!mappedPart(at, bone.partId), locks, markers };
  });
  const face = at.visual.activeFace;
  return { status: 'sampled-geometry' as const, timeMs, parts, hands, support,
    partCount: rig.parts.length, sampledPartCount: rig.parts.filter(row => mappedPart(at, row.partId)).length,
    omittedParts: Math.max(0, rig.parts.length - parts.length),
    face: face ? { expressionId: face.currentExpressionId, expressionName: rig.expressions?.find(row => row.id === face.currentExpressionId)?.name ?? null, active: face.source, image: sourceRecord(face.assetId),
      fallback: sourceRecord(face.fallbackAssetId ?? undefined), source: face.visualSource ?? null } : null,
    fileBytesVerified: false, occlusionVerified: false, contactVerified: false };
}

function trial(project: Project, shot: Shot, layer: Layer, rig: AdaptivePartsCharacter, input: TrialInput, timeMs: number) {
  const frame = frameIndexForTimeMs(timeMs), at = frameTimeMs(frame), before = frameTimeMs(frame - 1), after = frameTimeMs(frame + 1);
  const blocked = (reason: string) => ({ candidate: undefined, startMs: undefined, receipt: { status: 'unavailable' as const, kind: input.kind, reason } });
  const preview = (candidate: Project, startMs: number, evidence: object) => ({ candidate, startMs,
    receipt: { status: 'native-preview-required' as const, kind: input.kind, ...evidence } });
  try {
    assertShotEditable(project, shot.id);
    if (layer.locked || shot.sharedSceneLink || project.shotTakes?.some(row => row.shotId === shot.id) ||
        (project.editorialSequences ?? []).flatMap(row => row.occurrences.filter(ref => ref.shotId === shot.id)).length > 1)
      return blocked('请选择未锁定、独立的镜头试演。');
    if (at !== timeMs || at > lastValidFrameTime(shot.durationMs)) return blocked('请选择镜头内的准确时间轴帧再试演。');
    if (input.kind === 'knee') {
      const plan = planKneeAudition(project, shot.id, { layerId: layer.id, frame, side: input.side, bendDegrees: 32 });
      if (plan.status === 'approximate') return blocked(plan.reason);
      return preview(plan.baselinePreview, before, { frame, boneId: plan.kneeBoneId, partId: plan.partId, actualBendDeg: plan.actualBendDeg });
    }
    // Do not use a contact-dependent or parent-linked performance to audition
    // arbitrary limb motion. Unsupported routes remain in their existing tools.
    if (layer.parentLayerId || layer.parentKeys?.length || layer.contactPasses?.length || layer.endEffectorLocks?.length ||
        layer.doorGrip || layer.maskTargets?.length || shot.layers.some(row => row.parentLayerId === layer.id ||
          row.parentKeys?.some(key => key.parentLayerId === layer.id))) return blocked('已有关联、支撑或遮罩；请用对应的原生工具核对，不生成任意试演。');
    if (input.kind === 'raise-hand') {
      if (!frame || after > lastValidFrameTime(shot.durationMs)) return blocked('抬手试演需要完整前后帧。');
      const upper = uniqueBone(rig, 'upperArm.' + input.side as CharacterSemanticSlot);
      const lower = uniqueBone(rig, 'lowerArm.' + input.side as CharacterSemanticSlot);
      const hand = uniqueBone(rig, 'hand.' + input.side as CharacterSemanticSlot);
      if (!upper || !lower || !hand?.partId || lower.parentBoneId !== upper.id || hand.parentBoneId !== lower.id ||
          !upper.partId || !lower.partId) return blocked('缺少明确相连的同侧上臂、前臂和手部绑定。');
      const probe = (state: Project) => {
        const scene = state.shots.find(row => row.id === shot.id)!;
        const current = sample(state, scene, layer.id, at);
        if (!current || [upper.partId!, lower.partId!, hand.partId!].some(id => !mappedPart(current, id))) return;
        if (!current.evaluated.characterBonePose?.some(row => row.boneId === hand.id)) return;
        const part = mappedPart(current, hand.partId!)!;
        const bone = resolveLayerContactMarkStagePoint(scene.layers.find(row => row.id === layer.id)!, current.evaluated,
          { anchorBoneId: hand.id, start: { x: 0, y: 0 } });
        // Conservatively require a change in the ordinary mapped artwork as
        // well as its rig point, not only a change in the Bone's transform.
        if (part.bitmapSkin || part.vectorSkin || part.flaGraphic || part.nestedGroup) return;
        const art = projectAffinePoint(resolveVisualWorldMatrix(current.evaluated, current.visual),
          transformPointByVisualPart({ x: part.localRect.x + part.localRect.width / 2, y: part.localRect.y + part.localRect.height / 2 }, part));
        return { bone, art };
      };
      const origin = probe(project);
      if (!origin) return blocked('没有可核对的手部几何。');
      const bones = new CharacterBoneService();
      const address = (timeMs: number) => ({ shotId: shot.id, layerId: layer.id, boneId: upper.id, timeMs, autoKey: true as const });
      const initial = characterBonePoseValues(project, address(at))['transform.rotationDeg'];
      const guard1 = bones.applyBonePose(project, { ...address(before), forceWrite: true }, characterBonePoseValues(project, address(before)));
      const guard2 = bones.applyBonePose(guard1, { ...address(after), forceWrite: true }, characterBonePoseValues(project, address(after)));
      for (const angle of [-35, 35]) {
        const candidate = bones.applyBonePose(guard2, address(at), { 'transform.rotationDeg': initial + angle });
        const observed = probe(candidate);
        if (observed && observed.bone.y < origin.bone.y - 2 && observed.art.y < origin.art.y - 2) return preview(candidate, before, {
          frame, boneId: upper.id, handBoneId: hand.id, before: origin, after: observed, raisedStagePx: origin.bone.y - observed.bone.y, raisedArtworkCenterPx: origin.art.y - observed.art.y,
        });
      }
      return blocked('所选约束或姿态未产生可观察的抬手，不推断握持。');
    }
    const end = frameTimeMs(frame + 24);
    if (end > lastValidFrameTime(shot.durationMs)) return blocked('走路试演需要完整一秒的镜头时间。');
    const definition = project.characters.find(row => row.id === rig.id);
    const current = sample(project, shot, layer.id, at);
    if (!current || definition?.mode !== 'adaptive-parts' || layer.characterAppearance ||
        resolveActiveSkinIdAtTime(definition, layer, shot.timelineEvents, at) || shot.timelineEvents.some(event =>
          event.type === 'character-skin' && event.layerId === layer.id && at < event.startMs && event.startMs <= end))
      return blocked('当前造型具有局部或换肤配置，请先在走跑工具明确选择部件。');
    const leg = (side: 'L' | 'R'): GaitLegParts | undefined => {
      const part = (slot: CharacterSemanticSlot) => {
        const ids = new Set([
          ...(rig.bones ?? []).filter(row => row.semanticSlot === slot).flatMap(row => row.partId ? [row.partId] : []),
          ...rig.parts.filter(row => semanticSlotFromC02Role(rig.semanticSlotRoles?.[row.partId]) === slot).map(row => row.partId),
        ]);
        if (ids.size !== 1) return;
        const id = [...ids][0]!;
        return mappedPart(current, id) ? id : undefined;
      };
      const thigh = part(`upperLeg.${side}`), shin = part(`lowerLeg.${side}`), foot = part(`foot.${side}`);
      return thigh && shin && foot ? { thigh, shin, foot } : undefined;
    };
    const left = leg('L'), right = leg('R');
    if (!left || !right) return blocked('六个腿脚部件未明确绑定或不可见；请在走跑工具选择。');
    const candidate = planCharacterGait(project, { shotId: shot.id, layerId: layer.id, gait: 'walk',
      startMs: at, endMs: end, cycles: 1, direction: 1, travel: false, parts: { left, right } });
    const scene = candidate.shots.find(row => row.id === shot.id)!;
    const samples = [frame, frame + 6, frame + 12, frame + 18, frame + 24].map(index => {
      const observed = sample(candidate, scene, layer.id, frameTimeMs(index));
      if (!observed) return;
      const points = [left.foot, right.foot].map(id => {
        const row = mappedPart(observed, id);
        return row && !row.bitmapSkin && !row.vectorSkin && !row.flaGraphic && !row.nestedGroup ? transformPointByVisualPart({ x: row.localRect.x + row.localRect.width / 2, y: row.localRect.y + row.localRect.height / 2 }, row) : null;
      });
      return points.every(Boolean) ? { frame: index, feet: points } : undefined;
    });
    const initial = samples[0];
    if (!initial || samples.some(row => !row) || !samples.some(row => row?.feet.some((point, index) => point &&
      Math.hypot(point.x - initial.feet[index]!.x, point.y - initial.feet[index]!.y) > 1)))
      return blocked('原生步态未在实际部件几何中产生可观察变化。');
    return preview(candidate, at, { samples, coordinateSpace: 'character-local', sampling: 'five-native-frames', parts: { left, right }, bodyTravel: false });
  } catch (cause) { return blocked(cause instanceof Error ? cause.message : '原生试演不可用。'); }
}

/** One read-only exact current calibration and, when requested, one native
 * candidate. Its preview belongs to the existing project-preview owner. */
export function planActorCalibration(project: Project, shot: Shot, layer: Layer, timeMs: number, input: ActorCalibrationInput) {
  const characterId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
  const definition = project.characters.find(row => row.id === characterId);
  const rig = resolveLayerCharacter(project, layer, resolveActiveSkinIdAtTime(definition, layer, shot.timelineEvents, timeMs));
  const current = timeMs >= 0 && timeMs < shot.durationMs ? sample(project, shot, layer.id, timeMs) : undefined;
  if (!current || rig?.mode !== 'adaptive-parts') return { basis: { status: 'unavailable' as const, reason: '当前出场不是可采样的分件角色。' }, trial: undefined };
  const basis = calibrationBasis(project, shot, layer, rig, timeMs, current);
  return { basis, trial: input.kind !== 'basis' ? trial(project, shot, layer, rig, input, timeMs) : undefined };
}
