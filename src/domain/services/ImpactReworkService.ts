import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { characterBoneProtectedPartIds, characterBoneTargetRef } from '../character-bone-pose';
import { characterEndEffectorLayerStageMatrix, CHARACTER_END_EFFECTOR_LOCK_TOLERANCE,
  resolveCharacterEndEffectorLockChain } from '../character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import { insertAnimationTrackSample } from '../evaluate-animation-core';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../layer-parent-space';
import type { AnimationKey } from '../models/animationCore';
import { assertShotEditable } from '../models/shotFinal';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { ImpactReworkEditSchema, ImpactReworkLocatorSchema, ImpactReworkProtectionSchema,
  type ImpactReworkEdit, type ImpactReworkLocator, type ImpactReworkProtection } from '../models/impactRework';
import { editorialClock, editorialView } from '../selectors/editorialClock';
import { editorialSourceTime, editorialTimeForSource } from '../selectors/editorialTiming';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { frameIndexForTimeMs, frameTimeMs, isValidFrameTime } from '../timeline/frame-grid';
import { replaceAudioAssetInPlace } from './BatchLayerEditService';
import { characterBonePoseValues, CharacterBoneService } from './CharacterBoneService';
import { CharacterEndEffectorLockService } from './CharacterEndEffectorLockService';
import { followEffectCues, setEffectMarker } from './EffectCueService';
import { pointThroughContactMatrix, projectPointOnContactLine } from './LayerContactMarkService';
import { rehearsalChanges, shotTakeOverrides } from './RehearsalChanges';
import { replaceLayerAnimation } from './replaceLayerAnimation';

const strengthAngle = { soft: 10, medium: 24, strong: 40 } as const;
const boneService = new CharacterBoneService();
const intersects = (first: number, last: number, a: number, b: number) => first < b && last > a;
const oneFrame = (t: number) => frameTimeMs(frameIndexForTimeMs(t) + 1) - t;

/** Fingerprint the resolved editable Shot, not only its reusable identity. */
export function impactShotDigest(shot: Shot) {
  return bytesToHex(sha256(JSON.stringify(shot, (_, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : value)));
}

export function resolveImpactOccurrence(project: Project, raw: ImpactReworkLocator) {
  const locator = ImpactReworkLocatorSchema.parse(raw);
  if (project.id !== locator.projectId) throw new Error('请先打开审片来源工程。');
  const view = editorialView(project, locator.sequenceId);
  const spans = editorialClock(view).spans;
  const span = spans.find(row => row.occurrence?.id === locator.occurrenceId);
  const source = project.shots.find(row => row.id === locator.shotId);
  const take = project.shotTakes?.find(row => row.shotId === locator.shotId);
  if (!source || !span?.occurrence || span.shot.id !== source.id ||
    (span.occurrence.takeId ?? take?.activeId) !== locator.takeId ||
    span.sourceInMs !== locator.sourceInMs || span.sourceOutMs !== locator.sourceOutMs || span.startMs !== locator.startMs ||
    span.endMs !== locator.endMs || span.rate !== locator.rate || span.reverse !== locator.reverse ||
    locator.sequenceTimeMs < span.startMs || locator.sequenceTimeMs >= span.endMs ||
    editorialSourceTime(span, locator.sequenceTimeMs) !== locator.sourceTimeMs) {
    throw new Error('审片定位和当前出镜、剪辑时钟或方案不再一致；请核对原留档或重新审片。');
  }
  if (locator.contentSha256 && impactShotDigest(span.shot) !== locator.contentSha256) {
    throw new Error('当前演法已不同于交付时的原始内容；请重新审片交付，不会冒用原版。');
  }
  return { locator, view, spans, span, source, take };
}

function sample(project: Project, shot: Shot, timeMs: number, layerId: string) {
  const at = projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, timeMs, project)).layers.find(row => row.id === layerId);
  if (!at?.visible || at.parentSpaceUnavailable || at.effectiveCameraSpace === 'screen') throw new Error('拍桌对象在这一帧没有可用的世界坐标。');
  return at;
}

type Protection = readonly ImpactReworkProtection[];
function checkProtected(protectedRanges: Protection, mode: 'picture' | 'sound', first: number, last: number) {
  const conflict = protectedRanges.find(range => (range.kind === 'both' || range.kind === mode) &&
    intersects(first, last, range.startMs, range.endMs));
  if (conflict) throw new Error(`会触及保护段“${conflict.label}”；请缩小返工区间。`);
}

/** Fork a local option for the traced occurrence, not the reusable source Shot. */
export function planImpactRework(project: Project, locator: ImpactReworkLocator, raw: ImpactReworkEdit,
  protections: Protection = [], createId = () => crypto.randomUUID()) {
  const edit = ImpactReworkEditSchema.parse(raw);
  const ranges = protections.map(row => ImpactReworkProtectionSchema.parse(row));
  const { spans, span, source, take } = resolveImpactOccurrence(project, locator);
  assertShotEditable(project, source.id);
  const original = span.shot;
  if (original.sharedSceneLink) throw new Error('共享场景需先明确本出镜的独立方案。');
  const picked = span.occurrence!;
  // Evaluate the existing occurrence's take as an ordinary isolated Shot.
  // No shared source definition or actual base Shot is written by the final result.
  const base = { ...project, shots: project.shots.map(row => row === source ? original : row) };
  const shotOf = (project: Project) => project.shots.find(row => row.id === source.id)!;
  const mapRange = (a: number, b: number) => {
    const first = editorialTimeForSource(span, a), last = editorialTimeForSource(span, b);
    return [Math.min(first, last), Math.max(Math.min(first, last) + 1, Math.max(first, last))] as const;
  };
  const direct: string[] = [], following: string[] = [], preserved: string[] = [];
  let candidate: Project;
  let observation: { atFrame: number; anticipationLift: number; handResidual: number } | undefined;

  if (edit.kind === 'sound') {
    const old = original.audioClips.find(row => row.id === edit.clipId);
    const observed = project.assets.find(asset => asset.id === edit.expectedAssetId);
    if (edit.expectedAssetSha256 && observed?.sha256 !== edit.expectedAssetSha256) {
      throw new Error('旧撞击音源的指纹与交付不一致，请重新核对。');
    }
    if (!old || old.assetId !== edit.expectedAssetId || old.role !== 'sfx' || old.muted || old.volume <= 0 ||
      original.dialogues.some(line => line.audioClipId === edit.clipId) ||
      original.effectCues?.some(cue => cue.driver.kind === 'audio' && cue.driver.id === old.id)) {
      throw new Error('只能换审片中已核对且没有驱动画面的独立撞击声。');
    }
    // Source clocks may run in reverse or with a continuous rate. The sound
    // has an independent sampling clock so allow the output picture's local
    // frame neighborhood, never an arbitrary silent or off-occurrence clip.
    const proximity = Math.ceil(42 * span.rate);
    if (old.startMs >= locator.sourceTimeMs + proximity || old.endMs <= locator.sourceTimeMs - proximity ||
      old.endMs <= span.sourceInMs || old.startMs >= span.sourceOutMs) throw new Error('这条音效不在审片接触附近。');
    checkProtected(ranges, 'sound', ...mapRange(old.startMs, old.endMs));
    if (old.assetId === edit.assetId) throw new Error('请选不同的音源。');
    const soundAsset = project.assets.find(asset => asset.id === edit.assetId && asset.kind === 'audio');
    const required = old.offsetMs + old.endMs - old.startMs;
    if (!soundAsset || soundAsset.kind !== 'audio' || soundAsset.durationMs === undefined || required > soundAsset.durationMs) {
      throw new Error('替换音源不足以保留这一撞击声的原取段、占位和时序。');
    }
    candidate = replaceAudioAssetInPlace(base, [{ shotId: source.id, kind: 'audio-clip', clipId: old.id }], edit.assetId).project;
    const changed = rehearsalChanges(base, candidate, [source.id]);
    if (changed.length !== 1 || JSON.stringify(changed[0]!.path.slice(-3)) !== JSON.stringify([
      { field: 'audioClips' }, { id: old.id }, { field: 'assetId' },
    ])) throw new Error('无法保证此次只换声音，不改变画面、声音位置或占位。');
    direct.push('仅换撞击声 · ' + old.name);
    preserved.push('手、桌、杯子和画面不动', '所有音轨位置、时长和音量保持');
  } else {
    const actorLayer = original.layers.find(row => row.id === edit.actorLayerId);
    const table = original.layers.find(row => row.id === edit.tableLayerId);
    const cup = original.layers.find(row => row.id === edit.cupLayerId);
    const actorId = actorLayer?.source.kind === 'character' ? actorLayer.source.characterId : null;
    const actor = project.characters.find(row => row.id === actorId);
    const support = table?.contactMarks?.find(row => row.id === edit.supportMarkId && row.kind === 'ground');
    const marker = original.timelineMarkers?.find(row => row.id === edit.markerId);
    const cue = original.effectCues?.find(row => row.id === edit.cueId);
    if (!actorLayer || actorLayer.locked || !table || !support?.end || !marker || marker.footContact ||
      !cue || cue.driver.kind !== 'marker' || cue.driver.id !== marker.id || cue.lastDriverMs !== marker.timeMs ||
      cue.anchorLayerId !== table.id || cue.sourceLayerId && cue.sourceLayerId !== actorLayer.id ||
      (edit.cupLayerId && (!cup || cup.id === table.id || cup.id === actorLayer.id)) ||
      actor?.mode !== 'adaptive-parts' || activeRiglessAppearance(actor, actorLayer)) {
      throw new Error('请核对角色手骨、桌面线及以该拍桌标记驱动且锚定此桌的声画关联。');
    }
    if (!isValidFrameTime(marker.timeMs) || Math.abs(marker.timeMs - locator.sourceTimeMs) > Math.ceil(42 * span.rate) ||
      original.effectCues?.filter(row => row.driver.kind === 'marker' && row.driver.id === marker.id).length !== 1) {
      throw new Error('只修改审片当前拍桌的唯一联系，不合并其他落点。');
    }
    const permitted = new Set([table.id, ...(cup ? [cup.id] : [])]);
    const allowedEvents = new Set(cue.eventIds);
    if (cue.layerIds.some(id => !permitted.has(id)) || cue.parentKeys?.some(key => !permitted.has(key.layerId)) ||
      cue.eventIds.some(id => !original.timelineEvents.some(event => event.id === id && permitted.has(event.layerId))) ||
      cue.dialogueIds?.length || cue.cameraKeyTimes?.length ||
      original.layers.some(layer => layer.locked && permitted.has(layer.id) &&
        (cue.layerIds.includes(layer.id) || cue.parentKeys?.some(key => key.layerId === layer.id) ||
          cue.eventIds.some(id => original.timelineEvents.find(event => event.id === id)?.layerId === layer.id)))) {
      throw new Error('接触会动到保护或未授权对象；先扩查，不改工程。');
    }
    const originalContact = frameIndexForTimeMs(marker.timeMs);
    const impactFrame = originalContact + edit.delayFrames;
    const startFrame = Math.min(originalContact, impactFrame) - 4;
    const endFrame = Math.max(originalContact, impactFrame) + 3;
    const startMs = frameTimeMs(startFrame), impactMs = frameTimeMs(impactFrame), endMs = frameTimeMs(endFrame);
    if (startFrame < 0 || startMs < span.sourceInMs || endMs >= span.sourceOutMs || endMs >= original.durationMs ||
      original.timelineEvents.some(event => event.type === 'character-action' && event.layerId === actorLayer.id && event.startMs < endMs && event.endMs > startMs)) {
      throw new Error('需要完全位于本出镜内的可编辑镜头骨骼选段；私有动作请先显式处理其来源。');
    }
    checkProtected(ranges, 'picture', ...mapRange(startMs, endMs));
    const rig = resolveEffectiveRig(actor, actorLayer);
    const resolved = resolveCharacterEndEffectorLockChain(rig, { boneId: edit.handBoneId });
    const handBone = rig.bones?.find(bone => bone.id === edit.handBoneId);
    const forearm = rig.bones?.find(bone => bone.id === handBone?.parentBoneId);
    const protectedParts = characterBoneProtectedPartIds(rig);
    if (!resolved.ok || !handBone || !forearm || !forearm.parentBoneId ||
      !([handBone.id, ...resolved.chain.movableBoneIds].every(id => !protectedParts.has(rig.bones?.find(bone => bone.id === id)?.partId ?? ''))) ||
      !(handBone.semanticSlot?.startsWith('hand.') || /手腕|手掌|手$|hand|wrist/iu.test(handBone.name ?? ''))) {
      throw new Error('请选择真实的手末端骨与不含脸部/根骨的可编辑手臂链。');
    }
    const look = createCharacterPartAnimationClip(base, source.id, actorLayer.id);
    const center = look.adaptiveBasis.fixedCharacterCenter;
    const forearmTarget = characterBoneTargetRef(actorLayer.id, forearm.id);
    const oldTrack = look.tracks.find(track => track.target.kind === 'character-bone' &&
      track.target.boneId === forearm.id && track.property === 'transform.rotationDeg');
    const oldKeys: AnimationKey[] = oldTrack?.keys ?? [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }];
    if (oldKeys.some(key => key.timeMs > startMs && key.timeMs < endMs)) throw new Error('选段内有手排的前臂转角键；请缩小局部选段，不覆盖手修。');
    const guards = insertAnimationTrackSample(insertAnimationTrackSample(oldKeys, startMs), endMs);
    const poses = { ...look, tracks: [
      ...look.tracks.filter(row => row !== oldTrack), { target: forearmTarget, property: 'transform.rotationDeg' as const, keys: guards },
    ] };
    const guarded = replaceLayerAnimation(base, source.id, actorLayer.id, poses);
    const getHand = (project: Project, time: number) => {
      const performer = sample(project, shotOf(project), time, actorLayer.id);
      const limb = performer.characterBonePose?.find(row => row.boneId === edit.handBoneId)?.world;
      if (!limb) throw new Error('当前帧没有可验证的手姿。');
      return { performer, hand: pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(performer, center), { x: limb.tx, y: limb.ty }) };
    };
    const peakMs = frameTimeMs(impactFrame - 2);
    const baseLift = getHand(base, peakMs).hand.y;
    const address = { shotId: source.id, layerId: actorLayer.id, boneId: forearm.id, timeMs: peakMs, autoKey: true };
    const value = characterBonePoseValues(guarded, address)['transform.rotationDeg'];
    const variants = [-1, 1].map(direction => boneService.applyBonePose(guarded, address,
      { 'transform.rotationDeg': value + direction * strengthAngle[edit.strength] }));
    const pickedVariant = variants.map(project => ({ project, lift: baseLift - getHand(project, peakMs).hand.y }))
      .sort((a, b) => b.lift - a.lift)[0]!;
    if (pickedVariant.lift < 1) throw new Error('骨骼约束未产生可核对的抬手力度，未改画面。');
    const contacted = getHand(pickedVariant.project, impactMs);
    const tablePose = sample(pickedVariant.project, shotOf(pickedVariant.project), impactMs, table.id);
    if (Math.abs((tablePose.effectiveDepth ?? 0) - (contacted.performer.effectiveDepth ?? 0)) > 1e-6) {
      throw new Error('手与桌面不在同一有效深度。');
    }
    const line = evaluatedLayerWorldMatrix(tablePose);
    const target = projectPointOnContactLine(contacted.hand, pointThroughContactMatrix(line, support.start),
      pointThroughContactMatrix(line, support.end));
    const locked = new CharacterEndEffectorLockService({ createId }).addLock(pickedVariant.project, address, {
      boneId: edit.handBoneId, space: 'stage', target, activeRange: { startMs: impactMs, endMs: impactMs + oneFrame(impactMs) },
    });
    const handAt = getHand(locked, impactMs).hand;
    const initialResidual = Math.hypot(handAt.x - target.x, handAt.y - target.y);
    if (initialResidual > CHARACTER_END_EFFECTOR_LOCK_TOLERANCE) throw new Error('手碰不到桌面标记；不把视觉抬手当作真实拍桌。');
    const shifted = impactMs === marker.timeMs ? locked : setEffectMarker(locked, source.id,
      { id: marker.id, name: marker.name, timeMs: impactMs }).project;
    candidate = followEffectCues(base, shifted);
    const settledShot = shotOf(candidate);
    const finalHand = getHand(candidate, impactMs);
    const finalTable = sample(candidate, settledShot, impactMs, table.id);
    const finalLine = evaluatedLayerWorldMatrix(finalTable);
    const finalPoint = projectPointOnContactLine(finalHand.hand, pointThroughContactMatrix(finalLine, support.start),
      pointThroughContactMatrix(finalLine, support.end));
    const handResidual = Math.hypot(finalHand.hand.x - finalPoint.x, finalHand.hand.y - finalPoint.y);
    if (Math.abs((finalTable.effectiveDepth ?? 0) - (finalHand.performer.effectiveDepth ?? 0)) > 1e-6 ||
      handResidual > CHARACTER_END_EFFECTOR_LOCK_TOLERANCE) throw new Error('联动位移后手未接触桌面；未保存。');

    const beforeClips = new Map(original.audioClips.map(clip => [clip.id, clip]));
    for (const clip of settledShot.audioClips) {
      const previous = beforeClips.get(clip.id)!;
      if (clip.startMs === previous.startMs && clip.endMs === previous.endMs) continue;
      if (clip.role !== 'sfx' || !cue.audioClipIds.includes(clip.id) || cue.lockedAudioClipIds?.includes(clip.id) ||
        clip.startMs - previous.startMs !== impactMs - marker.timeMs || clip.endMs - previous.endMs !== impactMs - marker.timeMs) {
        throw new Error('接触声没有按本次位移结算一次；请在正式声画关联中核对。');
      }
      checkProtected(ranges, 'sound', ...mapRange(Math.min(clip.startMs, previous.startMs), Math.max(clip.endMs, previous.endMs)));
      following.push(`接触声 · ${clip.name} ${previous.startMs} → ${clip.startMs} ms`);
    }
    // Do not claim that a timing edit is local if it shifts a whole animated
    // prop or unselected event outside the authorized beat.
    const followerChanges = rehearsalChanges(shifted, candidate, [source.id]);
    for (const change of followerChanges) {
      const field = change.path[2], member = change.path[3];
      const group = field && 'field' in field ? field.field : '';
      const memberId = member && 'id' in member ? member.id : '';
      if (group === 'layers') {
        const a = original.layers.find(row => row.id === memberId), b = settledShot.layers.find(row => row.id === memberId);
        if (!a || !b || !permitted.has(memberId)) throw new Error('出现额外的图层改动，请扩查。');
        const times = [a.startTimeMs, b.startTimeMs,
          ...[a, b].flatMap(row => [...(row.parentKeys ?? []), ...(row.shotMotion?.tracks.flatMap(track => track.keys) ?? [])].map(key => key.timeMs))]
          .filter((time): time is number => time !== undefined);
        if (times.some(time => time < startMs || time > endMs)) throw new Error('桌杯的联动超出局部拍子；先检查完整效果段。');
        if (!following.includes('联动 · ' + b.name)) following.push('联动 · ' + b.name);
      } else if (group === 'timelineEvents') {
        const a = original.timelineEvents.find(event => event.id === memberId), b = settledShot.timelineEvents.find(event => event.id === memberId);
        if (!a || !b || !allowedEvents.has(memberId) || Math.min(a.startMs, b.startMs) < startMs || Math.max(a.endMs, b.endMs) > endMs) {
          throw new Error('动作或效果跨出局部区间；先扩查相关镜头。');
        }
        const name = settledShot.layers.find(row => row.id === a.layerId)?.name ?? memberId;
        if (!following.includes('联动 · ' + name)) following.push('联动 · ' + name);
      } else if (!['audioClips', 'effectCues'].includes(group)) throw new Error('存在其他未授权的跟随变化。');
    }
    direct.push(`手臂 · ${edit.strength === 'soft' ? '轻' : edit.strength === 'medium' ? '中' : '重'}，实际抬高 ${Math.round(pickedVariant.lift)} px`,
      `拍桌接触 · 第 ${impactFrame} 帧`);
    preserved.push('口型、对白与角色根位移保持', '未点名杯桌不动');
    observation = { atFrame: impactFrame, anticipationLift: pickedVariant.lift, handResidual };
  }

  const proposedShot = shotOf(candidate);
  if (!rehearsalChanges(base, candidate, [source.id]).length) throw new Error('没有可采纳的改动。');
  const newId = createId();
  const label = (edit.kind === 'sound' ? '撞击声' : edit.strength === 'soft' ? '轻拍' : edit.strength === 'medium' ? '中拍' : '重拍') +
    ' · 出镜 ' + (span.index + 1);
  const baseSet = take ?? { shotId: source.id, activeId: createId(), takes: [] };
  const priorTakes = baseSet.takes.length ? baseSet.takes : [{ id: baseSet.activeId, name: '原版', overrides: [] }];
  let name = label;
  for (let i = 2; priorTakes.some(row => row.name === name); i++) name = label + ' ' + i;
  const shotTakes = [...(project.shotTakes ?? []).filter(row => row.shotId !== source.id),
    { ...baseSet, takes: [...priorTakes, { id: newId, name, overrides: shotTakeOverrides(source, proposedShot) }] }];
  const next = ProjectSchema.parse({ ...project, shotTakes,
    editorialSequences: project.editorialSequences!.map(sequence => sequence.id !== locator.sequenceId ? sequence : { ...sequence,
      occurrences: sequence.occurrences.map(row => row.id === picked.id ? { ...row, takeId: newId,
        selectionReason: row.selectionReasonTakeId ? undefined : row.selectionReason,
        selectionReasonTakeId: undefined, rehearsalDraft: undefined } : row),
    }),
  });
  const check = editorialClock(editorialView(next, locator.sequenceId)).spans.find(row => row.occurrence?.id === locator.occurrenceId);
  if (!check || rehearsalChanges(candidate, { ...candidate, shots: candidate.shots.map(row => row === proposedShot ? check.shot : row) },
    [source.id]).length) throw new Error('方案未能在实际出镜复现；未保存。');
  const previewStart = spans[Math.max(0, span.index - 1)]!.startMs;
  const previewEnd = spans[Math.min(spans.length - 1, span.index + 1)]!.endMs;
  return { project: next, locator: { ...locator, takeId: newId, contentSha256: impactShotDigest(check.shot) }, takeId: newId, label, direct, following,
    preserved: [...preserved, '其他出镜及原镜头保持原样', ...ranges.map(row => row.label)],
    reviewOccurrenceIds: spans.filter(row => Math.abs(row.index - span.index) <= 1 && row.occurrence)
      .map(row => row.occurrence!.id), previewRange: { startMs: previewStart, endMs: previewEnd }, ...(observation && { observation }) };
}

export function impactPreviewProject(project: Project, sequenceId: string, range: { startMs: number; endMs: number }) {
  const view = editorialView(project, sequenceId);
  return { ...view, editorialSequences: view.editorialSequences?.map(row => row.id === sequenceId ? { ...row, range } : row) };
}
