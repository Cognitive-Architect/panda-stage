import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { Project } from '../models/project';
import type { GenesisScriptSource } from '../models/genesisScriptSource';
import type { MusePropRevisionRequest } from '../models/museAdaptation';
import { planGenesisVisual } from '../services/GenesisVisualService';
import { stableReceiptJson } from './stable-receipt-json';

export const propRevisionDigest = (value: unknown) => bytesToHex(sha256(new TextEncoder().encode(stableReceiptJson(value))));

export function propRevisionIdentity(project: Project, request: MusePropRevisionRequest) {
  return propRevisionDigest([request, project.id, project.assets, project.characters, project.animations, project.shots,
    project.shotTakes, project.shotFinals, project.editorialSequences,
    project.genesisScriptSources?.map(row => ({ ...row, causalBindings: undefined, ...(row.id === request.sourceId && { propRevisions: undefined }) }))]);
}

/** Reconstruct the original comparison basis without touching live state.
 * Every retained native transaction must be exactly reversible in stack order.
 * Unknown/changed hand edits are preserved by refusing to advance the stack. */
export function reconstructPropRevisionBasis(project: Project, source: GenesisScriptSource): Project {
  let current = project;
  const receipts = source.propRevisions ?? [];
  if (new Set(receipts.map(row => row.request.operationId)).size !== receipts.length) throw Error('道具版本操作身份重复。');
  for (const receipt of [...receipts].reverse()) {
    const { request } = receipt;
    const before = current.assets.find(row => row.id === request.review.sourceAssetId);
    const after = current.assets.find(row => row.id === request.review.replacementAssetId);
    if (receipt.projectId !== project.id || request.sourceId !== source.id || receipt.afterDigest !== propRevisionIdentity(current, request) ||
        before?.kind !== 'image' || after?.kind !== 'image' || before.sha256 !== receipt.sourceSha256 ||
        after.sha256 !== receipt.replacementSha256) throw Error('已有道具修订依据已变化；保留手修。');
    current = planGenesisVisual(current, { kind: 'replace', shotId: receipt.shotId, layerId: request.review.targetId,
      assetId: request.review.sourceAssetId, keepPlaceholder: true }).project;
    if (propRevisionIdentity(current, request) !== receipt.beforeDigest) throw Error('无法精确还原已有道具修订。');
  }
  for (const shotId of new Set(receipts.map(row => row.shotId))) {
    const baseline = source.shots.find(row => row.shotId === shotId)?.snapshot;
    const restored = current.shots.find(row => row.id === shotId);
    if (!baseline || !restored || stableReceiptJson(restored) !== baseline) throw Error('道具修订链与原始镜头基线不一致。');
  }
  return current;
}
