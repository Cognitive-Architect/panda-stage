import type { FaceRepairScope } from '../../shared/rehearsal-repair-api';
import type { Project } from '../models/project';
import { frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { resolveLayerVisualParts } from '../selectors/visualParts';
import { resolveExpressionVisualSource } from '../models/character';
import { editorialSequence, editorialClock, editorialView } from '../selectors/editorialClock';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { upsertExpressionEventAtTime } from './ExpressionEventService';
import { readImageSourceEvidence } from './PartSourceEvidenceService';
import { artworkReturnShotBlock } from './ShotArtworkReturnService';

/** A missing managed expression is not interchangeable with an intentional
 * disappearance. The real neighboring native part and explicitly approved
 * inherited source must match on both sides. The caller (Main) additionally
 * verifies actual file absence and the original file digest. */
export function planRehearsalFaceRepair(project: Project, scope: FaceRepairScope) {
  const shot = project.shots.find(row => row.id === scope.shotId);
  const layer = shot?.layers.find(row => row.id === scope.layerId);
  const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = project.characters.find(row => row.id === characterId);
  if (!shot || !layer || layer.locked || !character || character.mode !== 'adaptive-parts' ||
      character.faceBinding?.targetPartId !== scope.facePartId || artworkReturnShotBlock(project, shot))
    throw new Error('请选择原生未锁定脸部及可独立编辑的镜头。');
  const occurrences = (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === shot.id));
  if (occurrences.length > 1 || project.shotTakes?.some(row => row.shotId === shot.id))
    throw new Error('此镜头含独立演法或重复出镜；先隔离原场次，避免修改其他出镜。');
  if (Boolean(occurrences.length) !== Boolean(scope.occurrence)) throw new Error('须明确唯一原出镜身份。');
  const key = shot.timelineEvents.find(row => row.type === 'expression' && row.id === scope.expressionEventId);
  if (!key || key.type !== 'expression' || key.layerId !== layer.id || key.localControllerBakeId ||
      shot.timelineEvents.filter(row => row.type === 'expression' && row.layerId === layer.id && row.startMs === key.startMs).length !== 1)
    throw new Error('尚无可核对的唯一原生掉脸表情键。');
  const nextKey = shot.timelineEvents.filter(row => row.type === 'expression' && row.layerId === layer.id &&
    row.startMs > key.startMs).sort((a,b) => a.startMs-b.startMs)[0];
  if (!nextKey) throw new Error('缺少确定的结束键；不推断故障延续范围。');
  const first = frameIndexForTimeMs(key.startMs, project.fps), after = frameIndexForTimeMs(nextKey.startMs, project.fps);
  if (first < 1 || after <= first || after - first > 24 || frameTimeMs(first, project.fps) !== key.startMs ||
      frameTimeMs(after, project.fps) !== nextKey.startMs || nextKey.startMs >= shot.durationMs ||
      first !== scope.range.startFrame || after - 1 !== scope.range.endFrame ||
      scope.protectedRanges?.some(range => first <= range.endFrame && after > range.startFrame))
    throw new Error('故障须是有完整邻帧且不跨保护区的确定有界表情段。');
  if (scope.occurrence) {
    const { sequenceId, occurrenceId } = scope.occurrence;
    const span = editorialSequence(project, sequenceId) && editorialClock(editorialView(project, sequenceId)).spans
      .find(row => row.occurrence?.id === occurrenceId);
    if (!span || span.shot.id !== shot.id || frameTimeMs(first-1, project.fps) < span.sourceInMs ||
        nextKey.startMs >= span.sourceOutMs) throw new Error('原出镜及其邻帧已变化。');
  }
  const missingExpression = character.expressions?.find(row => row.id === key.expressionId);
  const originalExpressions = (character.expressions ?? []).filter(row => {
    const source = resolveExpressionVisualSource(row);
    return source.kind === 'image' && source.assetId === scope.originalAssetId;
  });
  const originalExpression = originalExpressions.length === 1 ? originalExpressions[0] : undefined;
  const missingSource = missingExpression && resolveExpressionVisualSource(missingExpression);
  if (!missingSource || missingSource.kind !== 'image' || !originalExpression)
    throw new Error('原脸表情身份不唯一或缺失。');
  const missingId = missingSource.assetId;
  const missing = project.assets.find(row => row.kind === 'image' && row.id === missingId);
  const original = project.assets.find(row => row.kind === 'image' && row.id === scope.originalAssetId);
  if (!missing || missing.kind !== 'image' || !missing.sha256 || !original || original.kind !== 'image' ||
      original.sha256 !== scope.originalSha256 || missing.id === original.id || missing.sha256 === original.sha256 ||
      missing.width !== original.width || missing.height !== original.height ||
      readImageSourceEvidence(project, original.id, 'project-use').status !== 'allowed')
    throw new Error('没有唯一已获准同注册尺寸、确切版本的原脸。');
  const candidate = upsertExpressionEventAtTime(project, shot.id, layer.id, originalExpression.id, key.startMs);
  const shotAfter = candidate.shots.find(row => row.id === shot.id)!;
  const originalKey = shotAfter.timelineEvents.find(row => row.id === key.id);
  if (originalKey?.type !== 'expression' || originalKey.expressionId !== originalExpression.id)
    throw new Error('未产生原生恢复键。');
  const clean = { ...candidate, updatedAt: project.updatedAt, shots: candidate.shots.map(row => row.id === shot.id
    ? { ...row, timelineEvents: row.timelineEvents.map(event => event.id === key.id ? key : event) } : row) };
  if (stableReceiptJson(clean) !== stableReceiptJson(project)) throw new Error('原生表情改动了其他内容。');
  const visual = (model: Project, scene: typeof shot, frame: number) => {
    const time = frameTimeMs(frame, model.fps);
    const pose = evaluateShotAtTime(scene, time, model).layers.find(row => row.id === layer.id);
    if (!pose?.visible || pose.opacity < 1 || pose.parentAttachmentFallback || pose.parentSpaceUnavailable)
      throw new Error('不把隐藏、淡化或未知空间当掉脸。');
    const evaluated = resolveLayerVisualParts(model, scene, pose, time);
    const face = evaluated.activeFace;
    if (!face || face.source !== 'expression' || !face.assetId || pose.currentExpressionId !== face.currentExpressionId)
      throw new Error('该脸部不是可核对的原生表情；保留原版。');
    // activeFace describes the expression projection even when the target
    // Part has been intentionally hidden. Require the exact rendered Part.
    const parts = evaluated.parts.filter(part => part.ownerLayerId === layer.id &&
      part.source.kind === 'adaptive-part' && part.source.characterPartId === scope.facePartId);
    const actual = parts.length === 1 ? parts[0] : undefined;
    if (!actual || actual.source.kind !== 'adaptive-part' || actual.source.assetId !== face.assetId ||
        actual.assetId !== face.assetId || actual.visible === false || (actual.opacity ?? 1) < 1)
      throw new Error('脸部未实际可见或表情部件不唯一；不能将故意隐藏当成掉脸。');
    return { assetId: face.assetId, expressionId: face.currentExpressionId };
  };
  for (let frame = first - 1; frame <= after; frame++) {
    const inRange = frame >= first && frame < after;
    const beforeVisual = visual(project, shot, frame), afterVisual = visual(candidate, shotAfter, frame);
    if (beforeVisual.assetId !== (inRange ? missing.id : original.id) ||
        beforeVisual.expressionId !== (inRange ? key.expressionId : originalExpression.id) ||
        afterVisual.assetId !== original.id || afterVisual.expressionId !== originalExpression.id)
      throw new Error('两侧原脸或实际候选不一致；不推断原脸。');
  }
  return { candidate, key, missing, original, frames: { startFrame: first, endFrame: after - 1 },
    neighborFrames: [first-1, after] as const };
}
