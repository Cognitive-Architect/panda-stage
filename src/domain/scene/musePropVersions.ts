import type { GenesisScriptSource } from '../models/genesisScriptSource';
import type { MusePropRevisionReceipt, MusePropRevisionReview } from '../models/museAdaptation';
import type { Project } from '../models/project';
import { editorialClock, editorialView } from '../selectors/editorialClock';
import { planMusePropGroup, withdrawMusePropGroup } from './musePropGroup';
import { stableReceiptJson } from './stable-receipt-json';

type Revision = MusePropRevisionReview['compare'];
const related = (receipt: MusePropRevisionReceipt, operation: string) =>
  receipt.request.group?.some(item => item.bindingOperationId === operation);
const difference = (revision: Revision, key: string) =>
  revision.removedKeys.includes(key) ? null : revision.replacements.find(row => row.key === key);

export function musePropVersions(project: Project, source: GenesisScriptSource, sequenceId: string, compare?: Revision) {
  const spans = editorialClock(editorialView(project, sequenceId)).spans;
  const receipts = source.propRevisions ?? [];
  return (source.causalBindings ?? []).filter(row => row.request.sequenceId === sequenceId &&
    row.request.binding.role === 'prop').map(row => {
    const { binding, operationId } = row.request;
    const span = spans.find(item => item.occurrence?.id === binding.occurrenceId && item.shot.id === binding.shotId);
    const layer = span?.shot.layers.find(item => item.id === binding.targetId);
    const history = receipts.filter(item => related(item, operationId));
    const last = history.at(-1);
    const adopted = history.filter(item => !item.request.reviewOnly).at(-1);
    const previous = adopted?.members?.find(member => member.priorBinding.request.operationId === operationId);
    const grip = adopted?.request.group?.find(item => item.bindingOperationId === operationId)?.grip;
    const point = grip && layer?.contactMarks?.find(item => item.id === grip.markId)?.start;
    const manual = previous && (previous.after.x !== layer?.x || previous.after.y !== layer?.y ||
      stableReceiptJson(previous.after.point) !== stableReceiptJson(point));
    const held = last?.request.reviewOnly === 'retain';
    const proposed = compare ?? receipts.filter(item => item.request.review.causalReview.sequenceId === sequenceId &&
      item.request.review.compare.workId === source.adaptation?.workId).at(-1)?.request.review.compare;
    const changed = !!proposed && row.sourceKeys.some(key => {
      const next = difference(proposed, key);
      return next !== undefined && stableReceiptJson(next) !== stableReceiptJson(last && difference(last.request.review.compare, key));
    });
    const asset = layer?.source.kind === 'asset' ? layer.source.assetId : undefined;
    const status = !asset || row.pictureAsset?.assetId !== asset ? '绑定待核'
      : manual ? '手修待核' : held ? changed ? '依据变化，需复核' : '主动保留'
      : last?.request.reviewOnly === 'candidate' ? '另存候选' : changed ? '待审' : adopted ? '已采用' : '原版';
    return { operationId, status, name: span?.shot.name, version: adopted?.request.review.compare.version ?? source.adaptation?.version,
      reason: last?.request.group?.find(item => item.bindingOperationId === operationId)?.reason ?? binding.reason,
      sourceKeys: row.sourceKeys, point, previous: previous?.after, manual, assetId: asset };
  });
}

export function musePropLatest(source: GenesisScriptSource, receipt: MusePropRevisionReceipt) {
  if (!receipt.request.group) return source.propRevisions?.at(-1) === receipt;
  if (receipt.request.reviewOnly) return true;
  return receipt.request.group.every(item => source.propRevisions?.filter(row =>
    !row.request.reviewOnly && related(row, item.bindingOperationId)).at(-1) === receipt);
}

/** Rehearse just the related editions. Never replace an unrelated shot or persist the projection. */
export function previewMusePropVersion(project: Project, source: GenesisScriptSource, receipt: MusePropRevisionReceipt, before: boolean) {
  if (receipt.request.reviewOnly) {
    if (before || receipt.request.reviewOnly === 'retain') return project;
    const copy = { ...source, propRevisions: source.propRevisions?.filter(row => row !== receipt) };
    const trial = planMusePropGroup(project, copy, receipt.request);
    if (trial.receipt.beforeDigest !== receipt.beforeDigest) throw Error('候选依据已变，请重新预演。');
    return trial.projection;
  }
  const history = source.propRevisions ?? [];
  const index = history.indexOf(receipt);
  if (index < 0 || !receipt.members) throw Error('未找到这一组换件。');
  const ids = new Set(receipt.request.group!.map(item => item.bindingOperationId));
  const linked = history.slice(index + (before ? 0 : 1)).filter(row => {
    if (row.request.reviewOnly || !row.request.group?.some(item => ids.has(item.bindingOperationId))) return false;
    for (const item of row.request.group) ids.add(item.bindingOperationId);
    return true;
  });
  return linked.reverse().reduce((live, row) => {
    const owner = live.genesisScriptSources!.find(item => item.id === source.id)!;
    return withdrawMusePropGroup(live, owner, owner.propRevisions!.find(item => item.request.operationId === row.request.operationId)!);
  }, project);
}
