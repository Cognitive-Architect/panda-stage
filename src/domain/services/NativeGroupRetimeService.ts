import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { OrdinaryPositionGroupRetime, NativeGroupMember } from '../models/ordinaryLayerPerformance';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { frameTimeMs, TIMELINE_FPS } from '../timeline/frame-grid';
import { planGazeFollow } from './GazeFollowService';
import { contactHandBones } from '../character-semantic-slots';
import { resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { animatedContactPoints } from './AnimatedContactComparisonService';
import { inspectGripSlipVersions } from './GripSlipCheckService';
import { hasCurrentGeneratedContactPass } from './GeneratedContactPass';
import { retimeGeneratedPropCatch } from './PropHandoffService';

const digest = (value: unknown) => bytesToHex(sha256(stableReceiptJson(value)));
type NativeReceipt = {
  kind: NativeGroupMember['kind']; id: string; mode: NativeGroupMember['mode'];
  beforeMs: number; afterMs: number; beforeEndMs: number; afterEndMs: number;
  evidence: Record<string, unknown>;
};

/** A real, locally generated catch only. Legacy/manual contacts and links
 * are not converted to a guessed group receipt. */
export function generatedCatchMemberReceipt(shot: Shot, layerId: string) {
  const prop = shot.layers.find(layer => layer.id === layerId);
  const pass = prop?.contactPasses?.length === 1 ? prop.contactPasses[0] : undefined;
  if (!prop || !pass?.catchTiming || pass.kind !== 'catch' || pass.shotId !== shot.id ||
      pass.layerId !== layerId || pass.handoffLink || pass.handoffSource) return;
  return digest([pass, prop.source, prop.contactMarks]);
}

export function nativeGroupScopeAllowed(project: Project, shot: Shot) {
  const references = (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === shot.id));
  return project.fps === TIMELINE_FPS && !shot.sharedSceneLink && !shot.recurringRules?.length && !shot.projectedCompositionId &&
    !project.shotTakes?.some(set => set.shotId === shot.id) && references.length <= 1 &&
    !references.some(row => row.takeId || row.reverse || (row.rate ?? 1) !== 1 ||
      row.sourceInMs !== 0 || row.sourceOutMs !== shot.durationMs);
}

/** Exact source query only returns a still-owned reversible receipt summary,
 * never the native key/lock payload or a private Project. The native planner
 * still rechecks all dependencies and actual geometry upon preview/apply. */
export function readGeneratedCatchMember(project: Project, shotId: string, layerId: string) {
  const shot = project.shots.find(row => row.id === shotId);
  const prop = shot?.layers.find(row => row.id === layerId);
  const pass = prop?.contactPasses?.[0], timing = pass?.catchTiming;
  const expectedReceipt = shot && generatedCatchMemberReceipt(shot, layerId);
  const mark = prop?.contactMarks?.find(row => row.id === timing?.markId && row.kind === 'grip');
  if (!shot || !prop || !pass || !timing || !expectedReceipt || !nativeGroupScopeAllowed(project, shot) || prop.locked ||
      prop.source.kind !== 'asset' || prop.source.assetId !== timing.propAssetId || !mark ||
      mark.start.x !== timing.gripPoint.x || mark.start.y !== timing.gripPoint.y ||
      pass.startMs !== frameTimeMs(timing.flight.startFrame) || pass.endMs !== frameTimeMs(timing.releaseFrame)) return;
  if (!hasCurrentGeneratedContactPass(project, pass)) return;
  return { expectedReceipt, launchFrame: timing.flight.startFrame, gripFrame: timing.frame,
    releaseFrame: timing.releaseFrame, receiverId: timing.receiverId, handId: timing.handId, markId: timing.markId,
    timeDomain: 'shot-source-frames' as const };
}

export function planNativeGroupRetime(base: Project, edited: Project, shotId: string,
  input: OrdinaryPositionGroupRetime, followFrames: number | undefined) {
  const group = input.nativeGroup;
  if (!group) return { project: edited, members: [] as NativeReceipt[] };
  const original = base.shots.find(shot => shot.id === shotId)!;
  if (!nativeGroupScopeAllowed(base, original))
    throw Error('生成接触或新视线仅可在独立完整源镜共同改时；共享、裁切或已有演法请从原接触入口另留独立镜头。');
  let project = edited;
  const members: NativeReceipt[] = [];
  const check = (label: string, startMs: number, endMsInclusive: number) => {
    if (startMs < input.startMs || endMsInclusive >= input.endMs || startMs < 0 || endMsInclusive >= original.durationMs)
      throw Error(label + '：原生影响范围超出授权出场。');
    if (input.protectedRanges?.some(range => range.endMs > startMs && range.startMs <= endMsInclusive))
      throw Error(label + '：原生影响范围与保护区间重叠；请排除此成员或重新预演。');
  };
  const shiftFor = (row: NativeGroupMember) => {
    if (row.mode === 'fixed') return 0;
    if (row.mode === 'independent') return row.offsetFrames!;
    if (followFrames === undefined) throw Error('原生跟随成员须明确选择普通动作节拍键。');
    return followFrames;
  };
  // Contacts first; new look evaluates the actual candidate object positions.
  for (const row of [...group.members].sort((a, b) => Number(a.kind === 'new-gaze') - Number(b.kind === 'new-gaze'))) {
    const layerId = row.kind === 'generated-catch' ? row.layerId : row.gaze.layerId;
    const current = project.shots.find(shot => shot.id === shotId)!;
    const sourceLayer = original.layers.find(layer => layer.id === layerId);
    const currentLayer = current.layers.find(layer => layer.id === layerId);
    const label = sourceLayer?.name ?? '原生成员';
    if (!sourceLayer || !currentLayer || sourceLayer.locked || stableReceiptJson(currentLayer) !== stableReceiptJson(sourceLayer))
      throw Error(label + '：对象缺失、已锁定或同时被另一个成员修改；请排除冲突后重新预演。');
    const shift = shiftFor(row);
    if ((row.kind === 'new-gaze' || row.mode !== 'fixed' && shift !== 0) &&
        input.entries.some(entry => entry.layerId === layerId))
      throw Error(label + '：与普通选段（包括固定关键帧）重复授权，不能同时移动原生过程；请排除冲突成员后重新预演。');
    if (row.kind === 'generated-catch') {
      const pass = sourceLayer.contactPasses?.[0], timing = pass?.catchTiming;
      if (!pass || !timing || generatedCatchMemberReceipt(original, layerId) !== row.expectedReceipt)
        throw Error(label + '：生成接住回执或握点已变化，保留原演法。');
      const fromMs = frameTimeMs(timing.frame), releaseMs = frameTimeMs(timing.releaseFrame);
      const toMs = frameTimeMs(timing.frame + shift), toReleaseMs = frameTimeMs(timing.releaseFrame + shift);
      if (row.mode !== 'fixed' && shift) {
        if (timing.frame + shift <= timing.flight.startFrame)
          throw Error(label + '：接住点不能越过原脱手起点。');
        // Native catch preserves the exact release boundary but the released
        // image can hold its resulting pose to the end. Until a further
        // authored tail is proven equivalent, include that tail in scope.
        check(label, pass.startMs, original.durationMs - 1);
        if (sourceLayer.maskTargets?.length || sourceLayer.doorGrip || sourceLayer.animationTimeLink || sourceLayer.pinWarp ||
            sourceLayer.effectStack?.length || sourceLayer.visualEffects || sourceLayer.proceduralMotion || sourceLayer.controllerTracks?.length ||
            sourceLayer.particleEmitter || sourceLayer.endEffectorLocks?.length ||
            original.effectCues?.some(cue => cue.layerIds.includes(layerId) || cue.sourceLayerId === layerId || cue.anchorLayerId === layerId) ||
            original.dialogueAnchors?.some(anchor => anchor.target.kind === 'motion' && anchor.target.layerId === layerId) ||
            original.timelineEvents.some(event => event.layerId === layerId) ||
            original.layers.some(layer => layer.id !== layerId && (layer.parentLayerId === layerId ||
              layer.parentKeys?.some(key => key.parentLayerId === layerId) || layer.maskTargets?.includes(layerId) ||
              layer.particleEmitter?.anchor?.layerId === layerId || layer.animationTimeLink?.sourceLayerId === layerId)) ||
            base.shots.some(other => other.id !== shotId && other.layers.some(layer => layer.contactPasses?.some(contact =>
              contact.handoffLink?.rightShotId === shotId && contact.handoffLink.rightPropId === layerId ||
              contact.handoffSource?.shotId === shotId && contact.handoffSource.propId === layerId))))
          throw Error(label + '：仍有正式接点、对白、跨镜或反向依赖；请在原接触/接点入口编辑，不静默联动。');
        const beforeProject = project;
        const result = retimeGeneratedPropCatch(project, shotId, layerId, fromMs, toMs);
        const after = result.project.shots.find(shot => shot.id === shotId)!;
        const prop = after.layers.find(layer => layer.id === layerId)!;
        const rebuilt = prop.contactPasses?.[0]?.catchTiming;
        if (!rebuilt || rebuilt.frame !== timing.frame + shift || rebuilt.releaseFrame !== timing.releaseFrame + shift ||
            stableReceiptJson(rebuilt.flight) !== stableReceiptJson(timing.flight) ||
            rebuilt.receiverId !== timing.receiverId || rebuilt.handId !== timing.handId || rebuilt.markId !== timing.markId ||
            stableReceiptJson({ ...after, layers: [] }) !== stableReceiptJson({ ...current, layers: [] }) ||
            current.layers.some(layer => layer.id !== layerId && stableReceiptJson(layer) !== stableReceiptJson(after.layers.find(now => now.id === layer.id))))
          throw Error(label + '：原生接住未保持准确握持、释放和未选对象；整组未采纳。');
        let gripCheck: Record<string, unknown> = { status: 'unverified', reason: '未指定实际手掌与道具的像素标点；原生几何接触，不代表画面已验。' };
        if (row.gripPoints) {
          if (row.gripPoints.handPoint.layerId !== timing.receiverId || row.gripPoints.propPoint.layerId !== layerId)
            throw Error(label + '：GripSlipCheck 标点须属于这只实际手的演员及道具。');
          const actor = current.layers.find(layer => layer.id === timing.receiverId);
          const character = actor?.source.kind === 'character' ? beforeProject.characters.find(item =>
            actor.source.kind === 'character' && item.id === actor.source.characterId) : undefined;
          const handPart = actor && character?.mode === 'adaptive-parts' &&
            contactHandBones(resolveEffectiveRig(character, actor)).find(bone => bone.id === timing.handId)?.partId;
          const points = animatedContactPoints(beforeProject, current, timing.receiverId, fromMs);
          if (!handPart || !points.some(point => point.partId === row.gripPoints!.handPoint.partId && point.label === handPart))
            throw Error(label + '：标点不在生成接住的实际手掌部件上。');
          const report = inspectGripSlipVersions(
            { id: 'original-' + row.expectedReceipt, project: beforeProject, shot: current },
            { id: 'candidate-' + generatedCatchMemberReceipt(after, layerId), project: result.project, shot: after },
            { shotId, ...row.gripPoints, gripStartFrame: timing.frame + shift, releaseFrame: timing.releaseFrame + shift },
            { baselineFrameOffset: -shift });
          gripCheck = { status: report.status, checkDigest: report.checkDigest, sampledFrames: report.samples.length, baselineFrameOffset: report.baselineFrameOffset };
          if (report.status !== 'clear') throw Error(label + '：指定标点不能证明改时握持连续；保留原演法。');
        }
        project = result.project;
        members.push({ kind: row.kind, id: prop.id, mode: row.mode, beforeMs: fromMs, afterMs: toMs,
          beforeEndMs: releaseMs, afterEndMs: toReleaseMs,
          evidence: { basis: 'native-generated-contact', launchMs: pass.startMs, maxHoldGapPx: result.maxHoldGapPx,
            contactGapPx: result.contactGapPx, gripCheck, requiresVisualReview: true } });
      } else members.push({ kind: row.kind, id: layerId, mode: row.mode, beforeMs: fromMs, afterMs: fromMs,
        beforeEndMs: releaseMs, afterEndMs: releaseMs, evidence: { status: 'unchanged' } });
    } else {
      const gaze = row.gaze;
      const movingParts = new Set(gaze.headTravel === 0 ? gaze.eyePartIds : [...gaze.eyePartIds, ...gaze.headPartIds]);
      const anchored = current.layers.find(layer => {
        const anchor = layer.particleEmitter?.anchor;
        return anchor?.layerId === layerId && anchor.target.kind === 'part' && movingParts.has(anchor.target.partId);
      });
      if (anchored) throw Error(label + '：粒子“' + anchored.name + '”绑定到将移动的部件；其出生姿态或尾部无法可靠保持，请排除新视线。');
      if (sourceLayer.maskTargets?.length || current.layers.some(layer => layer.maskTargets?.includes(layerId)))
        throw Error(label + '：存在其它图层遮罩依赖，保留原新视线之外的对象。');
      const lead = gaze.eyePartIds.length ? gaze.leadFrames : 0;
      const start = gaze.headStartFrame - lead;
      if (row.mode === 'fixed') throw Error(label + '：新视线不是已有演法，固定时请不要纳入。');
      if (!original.camera || original.camera.inheritLegacyMode)
        throw Error(label + '：新视线共同改时需明确已保存机位，避免猜测当前自动运镜。');
      if (start + shift < 1) throw Error(label + '：新视线起点超出镜头或恢复边界。');
      check(label, frameTimeMs(Math.min(start - 1, start + shift - 1)), frameTimeMs(Math.max(gaze.endFrame, gaze.endFrame + shift)));
      // Generate the requested unshifted look from the real original, not
      // fabricated legacy ownership. Generate shifted look separately from
      // the working original (with already-retimed objects), using the same solver.
      const baseline = planGazeFollow(base, shotId, gaze);
      const result = planGazeFollow(project, shotId, { ...gaze,
        headStartFrame: gaze.headStartFrame + shift, endFrame: gaze.endFrame + shift,
        covered: gaze.covered?.map(range => ({ fromFrame: range.fromFrame + shift, toFrame: range.toFrame + shift })) });

      project = result.project;
      members.push({ kind: row.kind, id: gaze.layerId, mode: row.mode, beforeMs: frameTimeMs(baseline.startFrame),
        afterMs: frameTimeMs(result.startFrame), beforeEndMs: frameTimeMs(baseline.endFrame), afterEndMs: frameTimeMs(result.endFrame),
        evidence: { basis: 'native-new-gaze', targetLayerId: gaze.targetLayerId, baselineFrames: [baseline.startFrame, baseline.endFrame],
          candidateFrames: [result.startFrame, result.endFrame], originalUnavailableFrames: baseline.unavailableFrames,
          candidateUnavailableFrames: result.unavailableFrames, unavailableStrategy: gaze.unavailable, requiresVisualReview: true } });
    }
  }
  return { project, members };
}
