import { ProjectSchema, type Project } from '../models/project';
import { MuseCausalBindingReceiptSchema, type MuseCausalBindingRequest } from '../models/museAdaptation';
import { previewMuseCausalReview } from './museAdaptation';
import { stableReceiptJson } from './stable-receipt-json';

function owner(project: Project, sourceId: string) {
  const source = project.genesisScriptSources?.find(row => row.id === sourceId);
  if (!source?.adaptation) throw Error('找不到原著来源。');
  return source;
}

export function planMuseCausalBinding(project: Project, request: MuseCausalBindingRequest) {
  const source = owner(project, request.sourceId);
  const old = source.causalBindings?.find(row => row.request.operationId === request.operationId);
  if (old && stableReceiptJson(old.request) !== stableReceiptJson(request)) throw Error('绑定操作编号已使用。');
  const report = previewMuseCausalReview(project, source, { sourceVersion: request.sourceVersion, sequenceId: request.sequenceId,
    affectedOccurrenceIds: [request.binding.occurrenceId], operation: 'delete-scene', bindings: [request.binding] });
  const row = report.rows.find(candidate => candidate.clueKey === request.binding.clueKey &&
    candidate.cueIndex === request.binding.cueIndex && candidate.occurrenceId === request.binding.occurrenceId &&
    candidate.shotId === request.binding.shotId && candidate.takeId === request.binding.takeId &&
    candidate.targetId === request.binding.targetId && candidate.role === request.binding.role);
  if (!row || row.status !== 'located' || !('proof' in row) || !row.proof)
    throw Error('所选原著定位或当前原生版本未核实。');
  if (row.confirmationId && row.confirmationId !== request.operationId)
    throw Error('已有正式绑定，请先明确撤回，不可覆盖。');
  const pictureAsset = 'pictureAsset' in row && row.pictureAsset ? {assetId:row.pictureAsset.assetId,sha256:row.pictureAsset.sha256} : undefined;
  const receipt = MuseCausalBindingReceiptSchema.parse({ request, proof: row.proof, channel: row.channel,
    atMs: row.atMs, sourceKeys: row.sourceKeys, sourceOccurred: row.sourceOccurred, sourceReveal: row.sourceReveal,
    knowledge: row.knowledge, disposition: row.disposition, pictureAsset });
  if (old && stableReceiptJson(old) !== stableReceiptJson(receipt)) throw Error('原绑定证据已变化。');
  return receipt;
}

/** Main-verified command only; exact draft proof is checked again against native data. */
export function confirmMuseCausalBinding(project: Project, request: MuseCausalBindingRequest, expectedProof: string) {
  const receipt = planMuseCausalBinding(project, request);
  if (receipt.proof !== expectedProof) throw Error('绑定预览已变化。');
  const source = owner(project, request.sourceId);
  if (source.causalBindings?.some(row => row.request.operationId === request.operationId)) return { project, receipt };
  if ((source.causalBindings?.length ?? 0) >= 64) throw Error('正式绑定已达上限。');
  return { receipt, project: ProjectSchema.parse({ ...project, genesisScriptSources: project.genesisScriptSources!.map(row =>
    row.id === source.id ? {...row, causalBindings:[...(row.causalBindings ?? []),receipt]} : row) }) };
}

export function withdrawMuseCausalBinding(project: Project, sourceId: string, operationId: string) {
  const source = owner(project, sourceId);
  if (source.propRevisions?.some(receipt => receipt.members?.some(member => member.priorBinding.request.operationId === operationId)))
    throw Error('此绑定仍有道具修订，请先撤回对应版本。');
  if (source.causalCuts?.some(row=>row.bindingMigration?.after.request.operationId===operationId ||
      row.middle?.priorBindings.some(binding => binding.request.operationId === operationId) ||
      row.merge?.priorBindings.some(binding => binding.request.operationId === operationId)))
    throw Error('此绑定属于已采纳剪法；请先撤回整次迁移。');
  if (!source.causalBindings?.some(row => row.request.operationId === operationId)) throw Error('找不到原绑定。');
  return ProjectSchema.parse({ ...project, genesisScriptSources: project.genesisScriptSources!.map(row =>
    row.id === sourceId ? {...row, causalBindings:row.causalBindings!.filter(binding => binding.request.operationId !== operationId)} : row) });
}
