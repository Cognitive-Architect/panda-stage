import { ProjectSchema, type Project } from '../models/project';
import { MusePropRevisionReceiptSchema, type MusePropRevisionRequest } from '../models/museAdaptation';
import { planGenesisVisual } from '../services/GenesisVisualService';
import { previewMusePropRevision } from './museAdaptation';
import { planMusePropGroup, withdrawMusePropGroup } from './musePropGroup';
import { propRevisionDigest as digest, propRevisionIdentity as identity, reconstructPropRevisionBasis } from './musePropRevisionChain';

function sourceOf(project: Project, sourceId: string) {
  const source = project.genesisScriptSources?.find(row => row.id === sourceId);
  if (!source?.adaptation) throw Error('原著来源不存在。');
  return source;
}
export function planMusePropRevision(project: Project, request: MusePropRevisionRequest) {
  const source = sourceOf(project, request.sourceId);
  const restore = source.withdrawnPropRevisions?.find(row => row.request.operationId === request.operationId);
  if (restore && digest(restore.request) !== digest(request)) throw Error('请使用原撤回记录恢复。');
  if ((source.propRevisions?.length ?? 0) >= 24) throw Error('已达到局部版本记录上限。');
  if (request.group) {
    const result = planMusePropGroup(project, source, request);
    if (restore && digest(result.receipt) !== digest(restore)) throw Error('撤回后同一道具已变动，请保留手修。');
    return result;
  }
  if (request.review.causalReview.affectedOccurrenceIds.length !== 1)
    throw Error('请逐镜明确绑定道具，或明确缩选后再提交。');
  const report = previewMusePropRevision(project, source, request.review);
  if (!report.candidate || report.unresolved.length) throw Error('未获得单独道具的完整采纳依据；保留原版。');
  const { selected } = report;
  if (selected.sourceSha256 === selected.replacementSha256) throw Error('新旧素材内容相同，无需采纳。');
  if (project.genesisScriptSources?.some(row => row.id !== source.id && row.shots.some(shot => shot.shotId === selected.shotId)))
    throw Error('其他剧本来源仍关联该镜头。');
  const shot = project.shots.find(row => row.id === selected.shotId)!;
  const target = shot.layers.find(row => row.id === selected.layerId)!;
  if (target.parentLayerId || target.parentAttachment || target.maskTargets || target.effectStack?.length ||
      target.particleEmitter || target.adjustment || target.proceduralMotion || target.motionBorrowReceipt ||
      target.ordinaryPopShakes?.length || target.animationTimeLink ||
      shot.layers.some(row => row.parentLayerId === target.id || row.maskTargets?.includes(target.id) ||
        row.motionBorrowReceipt?.sourceLayerId === target.id) ||
      shot.sharedSceneLink)
    throw Error('目标道具具有附着、遮罩或其他复杂视觉依赖；保留原版。');
  const next = planGenesisVisual(project, { kind: 'replace', shotId: selected.shotId, layerId: selected.layerId,
    assetId: selected.replacementAssetId, keepPlaceholder: true }).project;
  const receipt = MusePropRevisionReceiptSchema.parse({ request, projectId: project.id, shotId: selected.shotId,
    sourceSha256: selected.sourceSha256, replacementSha256: selected.replacementSha256, sourceKeys: [...new Set(report.sourceKeys)],
    beforeDigest: identity(project, request), afterDigest: identity(next, request) });
  // Prove exact withdrawal before adoption; this does not advance the globally
  // recorded source revision, which also owns untouched clues and excerpts.
  const restored = planGenesisVisual(next, { kind: 'replace', shotId: receipt.shotId, layerId: request.review.targetId,
    assetId: request.review.sourceAssetId, keepPlaceholder: true }).project;
  if (identity(restored, request) !== receipt.beforeDigest) throw Error('无法精确还原原始道具。');
  return { receipt, project: ProjectSchema.parse({ ...next, genesisScriptSources: next.genesisScriptSources!.map(row =>
    row.id === source.id ? { ...row, propRevisions: [...(row.propRevisions ?? []), receipt] } : row) }) };
}

/** Caller must be the Main-verified native command path. */
export function applyMusePropRevision(project: Project, request: MusePropRevisionRequest, expectedDigest: string) {
  const prior = sourceOf(project, request.sourceId).propRevisions?.find(row => row.request.operationId === request.operationId);
  if (prior) {
    if (prior.members) {
      if (prior.projectId !== project.id || digest(prior.request) !== digest(request) || prior.beforeDigest !== expectedDigest ||
          prior.members.some(item => sourceOf(project, request.sourceId).propRevisions?.filter(receipt =>
            receipt.members?.some(row => row.targetId === item.targetId && row.occurrenceId === item.occurrenceId)).at(-1) !== prior))
        throw Error('已有采纳依据已变化或已被后续版本替代。');
      return { project, receipt: prior };
    }
    reconstructPropRevisionBasis(project, sourceOf(project, request.sourceId));
    const latest = sourceOf(project, request.sourceId).propRevisions?.filter(row =>
      row.request.review.occurrenceId === request.review.occurrenceId && row.request.review.targetId === request.review.targetId).at(-1);
    if (prior !== latest || prior.projectId !== project.id || digest(prior.request) !== digest(request) ||
        prior.beforeDigest !== expectedDigest) throw Error('已有采纳依据已变化或已被后续版本替代。');
    return { project, receipt: prior };
  }
  const result = planMusePropRevision(project, request);
  if (result.receipt.beforeDigest !== expectedDigest) throw Error('预览已变化。');
  return result;
}
export function withdrawMusePropRevision(project: Project, sourceId: string, operationId: string) {
  const source = sourceOf(project, sourceId);
  const group = source.propRevisions?.find(row => row.request.operationId === operationId && row.members);
  if (group) return withdrawMusePropGroup(project, source, group);
  const receipt = source.propRevisions?.at(-1);
  if (!receipt || receipt.request.operationId !== operationId || receipt.projectId !== project.id || receipt.afterDigest !== identity(project, receipt.request))
    throw Error('原采纳记录已变化；保留手修。');
  reconstructPropRevisionBasis(project, source);
  const next = planGenesisVisual(project, { kind: 'replace', shotId: receipt.shotId, layerId: receipt.request.review.targetId,
    assetId: receipt.request.review.sourceAssetId, keepPlaceholder: true }).project;
  if (identity(next, receipt.request) !== receipt.beforeDigest) throw Error('无法精确还原原始道具。');
  return ProjectSchema.parse({ ...next, genesisScriptSources: next.genesisScriptSources!.map(row => row.id === source.id
    ? { ...row, propRevisions: row.propRevisions!.length > 1 ? row.propRevisions!.slice(0, -1) : undefined } : row) });
}
