import { multiplyAffineMatrices, projectAffinePoint, type AffineMatrix2D } from '../../shared/affine-matrix';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { resolveLayerVisualParts } from '../selectors/visualParts';
import { resolveVisualWorldMatrix } from '../layout/layerAlignDistribute';
import { transformRectToWorldBounds } from '../layout/excalidrawBoundsMath';
import { resolveCharacterSemanticPartSlots } from '../character-semantic-slots';
import { frameIndexForTimeMs, frameTimeMs, isValidFrameTime } from '../timeline/frame-grid';
import { planCharacterBodyPose } from './CharacterBodyPoseService';
import { applyUniversalMotionRetarget } from './UniversalMotionService';
import { type Project } from '../models/project';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { CharacterPartInstanceService } from './CharacterPartInstanceService';
import { LayerService } from './LayerService';
import { editShotTake, listShotTakes, preserveShotTakes } from './ShotTakeService';

const parity = (m: { a: number; b: number; c: number; d: number }) => {
  const det = m.a * m.d - m.b * m.c;
  return Number.isFinite(det) && Math.abs(det) > 1e-10 ? Math.sign(det) : 0;
};
const closePoint = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.hypot(a.x - b.x, a.y - b.y) < 1e-5;

/** Bounded native frame observations, never a write or proof of continuity.
 * Whole-layer flip, Body Pose mirror and Action mirror remain separate owners.
 * The counterreflection is a disposable candidate, not a durable protection rule. */
export type CharacterMirrorMode = { kind: 'whole' } | { kind: 'body'; poseId: string } | { kind: 'action'; motionId: string };
export type CharacterMirrorInput = {
  shotId: string; layerId: string; times: readonly [number, number]; protectedPartIds: readonly string[];
  mode?: CharacterMirrorMode;
  includeMiddle?: boolean;
};
export function previewCharacterMirror(project: Project, input: CharacterMirrorInput) {
  const { shotId, layerId, times: endpoints } = input;
  const mode = input.mode ?? { kind: 'whole' };
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === layerId);
  if (!shot || layer?.source.kind !== 'character' || endpoints[0] === endpoints[1] || endpoints.some(t => !Number.isFinite(t) || t < 0 || t >= shot.durationMs))
    throw new Error('请选择同一镜头中的两个有效观察时刻。');
  const characterId = layer.source.characterId;
  const raw = project.characters.find(row => row.id === characterId);
  if (raw?.mode !== 'adaptive-parts') throw new Error('无法定位可分件的演员。');
  const character = resolveEffectiveRig(raw, layer);
  const selected = [...new Set(input.protectedPartIds)];
  if (selected.some(id => !character.parts.some(part => part.partId === id))) throw new Error('选中的部件已不存在。');
  const times = [...endpoints];
  if (input.includeMiddle || mode.kind !== 'whole') {
    const middle = frameTimeMs(Math.floor((frameIndexForTimeMs(endpoints[0]) + frameIndexForTimeMs(endpoints[1])) / 2));
    if (middle > Math.min(...endpoints) && middle < Math.max(...endpoints)) times.push(middle);
    times.sort((a, b) => a - b);
  }
  const protectedBonePath = new Set<string>();
  // A protected hand or badge can inherit motion from a parent Bone.
  // Inspect the native rig ownership; coinciding samples cannot overrule
  // a selected part's explicitly affected source or destination channel.
  for (const bone of character.bones ?? []) if (bone.partId && selected.includes(bone.partId)) {
    let current = bone.id;
    const seen = new Set<string>();
    while (current && !seen.has(current)) {
      seen.add(current);
      protectedBonePath.add(current);
      current = character.bones?.find(row => row.id === current)?.parentBoneId ?? '';
    }
  }
  const notices: string[] = [];
  const retentionBlockers: string[] = [];
  let referencePreview = project;
  let mirrored: Project;
  if (mode.kind === 'whole') mirrored = new LayerService().toggleFlipX(project, shotId, layerId);
  else {
    // This is explicitly a different operation from reflecting the actor's layer.
    // Both directions use the same native pose or retarget planning owner.
    if (character !== raw || activeRiglessAppearance(raw, layer) || layer.parkedRigPerformance)
      throw new Error('此候选使用替代绑定；请先在原生身体姿势或通用动作工具中核对。');
    if (mode.kind === 'body') {
      const address = { shotId, layerId, timeMs: endpoints[0], autoKey: true };
      const before = planCharacterBodyPose(project, address, mode.poseId);
      const after = planCharacterBodyPose(project, address, mode.poseId, { mirrorX: true });
      referencePreview = before.project;
      mirrored = after.project;
      notices.push('只在第一指定时刻应用所选身体姿势键；后续画面仍按原生关键帧求值。');
      for (const [direction, plan] of [['原向', before], ['镜像', after]] as const) {
        const omitted = plan.missingPartIds.length + plan.missingBoneIds.length + plan.actionPartIds.length + plan.unrepresentablePartIds.length;
        if (omitted) notices.push(direction + '有部件或骨骼未应用：' + omitted + ' 项；用原生姿势编辑补齐。');
      }
      if ([...before.targetPartIds, ...after.targetPartIds].some(id => selected.includes(id)) ||
        [...before.targetBoneIds, ...after.targetBoneIds].some(id => protectedBonePath.has(id)))
        retentionBlockers.push('镜像姿势包含所选保护部件，请先调整姿势选区。');
    } else {
      if (!isValidFrameTime(endpoints[0]) || !isValidFrameTime(endpoints[1]) || endpoints[1] <= endpoints[0] ||
        frameIndexForTimeMs(endpoints[1]) - frameIndexForTimeMs(endpoints[0]) >= 120)
        throw new Error('请选择正向、至多 120 帧的有效动作范围。');
      if (shot.timelineEvents.some(event => event.layerId === layerId && event.type === 'character-action' &&
        event.startMs <= endpoints[1] && event.endMs > endpoints[0]))
        throw new Error('该范围已有原生动作，使用动作工具核对重叠后再试镜像。');
      const address = { shotId, layerId, startMs: endpoints[0], endMs: endpoints[1], bakeToKeyframes: true } as const;
      const before = applyUniversalMotionRetarget(project, mode.motionId, address);
      const after = applyUniversalMotionRetarget(project, mode.motionId, { ...address, mirror: true });
      referencePreview = before.project;
      mirrored = after.project;
      if ([...before.plan.boneTracks, ...after.plan.boneTracks].some(track => protectedBonePath.has(track.boneId)))
        retentionBlockers.push('原向或镜像动作涉及保护部件的骨骼链；请在通用动作中明确排除或手调。');
      notices.push('动作源 ' + after.plan.durationMs + 'ms；本次按原倍率烘焙 ' + (endpoints[1] - endpoints[0]) + 'ms 范围，未核对表演节奏。');
      notices.push(...after.plan.warnings);
      if (after.plan.skippedSlots.length || after.plan.ambiguousSlots.length)
        notices.push('部分动作目标未匹配；请在通用动作映射中核对，不代表全部运动已镜像。');
    }
    // Do not silently retarget the owner of an existing handoff, grip lock,
    // support or attachment. A disposable comparison still helps the director.
    const related = layer.endEffectorLocks?.length || layer.parentAttachment || layer.parentKeys?.some(key => key.parentAttachment) ||
      shot.layers.some(row => row.parentLayerId === layerId || row.parentKeys?.some(key => key.parentLayerId === layerId) ||
        row.animationTimeLink?.sourceLayerId === layerId || row.doorGrip?.actorLayerId === layerId ||
        row.contactPasses?.some(pass => pass.layerId === layerId || pass.locks.some(lock => lock.layerId === layerId)));
    if (related) retentionBlockers.push('所选演员有挂接、支撑或握点责任，须用原有接触工具独立复核，不能自动采用镜像。');
  }
  const semantic = resolveCharacterSemanticPartSlots(character);
  function read(candidate: Project, timeMs: number) {
    const current = candidate.shots.find(row => row.id === shotId)!;
    const evaluated = evaluateShotAtTime(current, timeMs, candidate).layers.find(row => row.id === layerId);
    if (!evaluated) throw new Error('此时刻没有可观察的演员。');
    const visual = resolveLayerVisualParts(candidate, current, evaluated, timeMs, undefined, { collectCandidates: false, omitTemporalEffects: true });
    const owner = resolveVisualWorldMatrix(evaluated, visual);
    return character.parts.map(part => {
      const art = visual.parts.filter(row => 'characterPartId' in row.source && row.source.characterPartId === part.partId);
      const row = art.length === 1 ? art[0] : undefined;
      const evidence = row?.source.kind === 'adaptive-part' && row.imageTransform && !row.bitmapSkin && !row.vectorSkin &&
        !row.bitmapSkinStatus && !row.compositionClips?.length && row.visible !== false && row.opacity !== 0 && !visual.headGroup?.partIds.includes(row.partId)
        && evaluated.visible !== false && evaluated.opacity !== 0 && !row.flipX && !row.rotationDeg
        ? (() => { const matrix = multiplyAffineMatrices(owner, row.imageTransform);
          return { assetId: row.source.assetId, parity: parity(matrix), matrix,
            bounds: transformRectToWorldBounds(row.localRect, matrix), center: projectAffinePoint(matrix,
            { x: row.localRect.x + row.localRect.width / 2, y: row.localRect.y + row.localRect.height / 2 }) }; })() : undefined;
      return { partId: part.partId, name: part.displayName ?? part.partId, role: character.semanticSlotRoles?.[part.partId], slot: semantic.get(part.partId)?.slot, evidence };
    });
  }
  const original = times.map(t => read(project, t));
  const reference = mode.kind === 'whole' ? original : times.map(t => read(referencePreview, t));
  const flipped = times.map(t => read(mirrored, t));
  let protectedPreview = mirrored;
  const decisions: { partId: string; status: 'trial' | 'manual'; reason?: string }[] = [];
  for (const partId of selected) {
    if (mode.kind !== 'whole') {
      const unchanged = times.every((_, index) => {
        const find = (items: ReturnType<typeof read>) => items.find(row => row.partId === partId)?.evidence;
        const old = find(original[index]!), candidate = find(flipped[index]!);
        return old && candidate && old.assetId === candidate.assetId && old.parity !== 0 &&
          (Object.keys(old.matrix) as (keyof AffineMatrix2D)[]).every(key => Math.abs(old.matrix[key] - candidate.matrix[key]) < 1e-5);
      });
      decisions.push(unchanged ? { partId, status: 'trial' } : { partId, status: 'manual', reason: '观察帧中原部件位置、形状或来源不能确认不变；请局部调整，握点和人物左右仍需核对。' });
      if (!unchanged) retentionBlockers.push('所选保护部件未保持原样。');
      continue;
    }
    try {
      const candidate = new CharacterPartInstanceService().previewInheritedRigidReflection(protectedPreview, { shotId, layerId, partId });
      const verified = times.every((t, index) => {
        const find = (items: ReturnType<typeof read>) => items.find(row => row.partId === partId)?.evidence;
        const old = find(original[index]!), plain = find(flipped[index]!), corrected = find(read(candidate, t));
        return old && plain && corrected && old.assetId === plain.assetId && old.assetId === corrected.assetId &&
          old.parity !== 0 && plain.parity === -old.parity && corrected.parity === old.parity && closePoint(plain.center, corrected.center);
      });
      if (!verified) throw new Error('观察时刻无法证明同一图案手性和镜像位置均保持。');
      protectedPreview = candidate;
      decisions.push({ partId, status: 'trial' });
    } catch (error) {
      decisions.push({ partId, status: 'manual', reason: error instanceof Error ? error.message : '需手调。' });
    }
  }
  const final = times.map(t => read(protectedPreview, t));
  // A rectangle is geometry only (not alpha pixels, a measured person or
  // centre of gravity). Never estimate a full height from missing parts.
  const placement = (rows: ReturnType<typeof read>) => {
    const feet = rows.filter(row => row.slot === 'foot.L' || row.slot === 'foot.R');
    const bounds = rows.map(row => row.evidence?.bounds);
    const complete = bounds.length > 0 && bounds.every(b => b !== undefined && b !== null);
    const extent = complete ? {
      height: Math.max(...bounds.map(b => b!.maxY)) - Math.min(...bounds.map(b => b!.minY)),
      center: { x: (Math.max(...bounds.map(b => b!.maxX)) + Math.min(...bounds.map(b => b!.minX))) / 2,
        y: (Math.max(...bounds.map(b => b!.maxY)) + Math.min(...bounds.map(b => b!.minY))) / 2 },
    } : undefined;
    return { extent, feet: feet.map(row => ({ partId: row.partId, name: row.name, bottom: row.evidence?.bounds?.maxY })) };
  };
  return { mode, mirrored, referencePreview, protectedPreview, decisions, notices, retentionBlockers: [...new Set(retentionBlockers)],
    samples: times.map((timeMs, index) => ({
      timeMs, placement: { original: placement(original[index]!), reference: placement(reference[index]!), trial: placement(final[index]!) },
      parts: original[index]!.map((row, i) => ({ ...row, reference: reference[index]![i]!.evidence, flipped: flipped[index]![i]!.evidence, trial: final[index]![i]!.evidence })),
    })) };
}

/** Retain the concrete authored shot variant, not a rule for later automatic mirror changes.
 * The normal Take editor owns switching, subsequent manual adjustments and preservation of originals. */
export function retainCharacterMirrorCandidate(project: Project, input: CharacterMirrorInput) {
  const plan = previewCharacterMirror(project, input);
  if (plan.retentionBlockers.length) throw new Error(plan.retentionBlockers.join('；'));
  if (plan.mode.kind !== 'whole' && JSON.stringify(plan.protectedPreview.characters) !== JSON.stringify(project.characters))
    throw new Error('候选含角色库变更，不能作为独立镜头方案保存。');
  const { shotId } = input;
  const prior = listShotTakes(project, shotId);
  const title = plan.mode.kind === 'body' ? '身体姿势镜像候选' : plan.mode.kind === 'action' ? '动作镜像候选' : '镜像候选';
  const label = plan.decisions.some(row => row.status === 'manual') ? title + '（待手调）' : title;
  let name = label;
  for (let i = 2; prior?.some(row => row.name === name); i++) name = label + ' ' + i;
  // Fork through the native Take owner, apply the exact visible variant,
  // rebase the retained original, then return to that original as active.
  const forked = editShotTake(project, shotId, { kind: 'fork', name });
  const takes = listShotTakes(forked, shotId)!;
  const alternate = takes.find(row => row.active)!;
  const original = prior?.find(row => row.active) ?? takes.find(row => row.id !== alternate.id)!;
  const changed = preserveShotTakes(forked, { ...forked, shots: plan.protectedPreview.shots });
  return editShotTake(changed, shotId, { kind: 'switch', takeId: original.id });
}
