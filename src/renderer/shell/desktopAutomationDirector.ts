import type { Project } from '../../domain/models/project';
import { applyRehearsalChanges, rehearsalChanges } from '../../domain/services/RehearsalChanges';
import { DirectorReceiptSchema, MAX_DIRECTOR_RECEIPT_BYTES, type DirectorReceipt } from '../../shared/desktop-automation-director-api';

export function prepareDirectorReview(before: Project, after: Project, shotIds: string[], title: string): DirectorReceipt {
  const receipt = DirectorReceiptSchema.parse({
    id: crypto.randomUUID(), title, shotIds, changes: rehearsalChanges(before, after, shotIds),
  });
  if (new TextEncoder().encode(JSON.stringify(receipt)).byteLength > MAX_DIRECTOR_RECEIPT_BYTES) {
    throw new Error('The review unit is too large. Split the work into smaller meaningful units before committing.');
  }
  return receipt;
}

export function reverseDirectorReview(current: Project, receipt: DirectorReceipt) {
  return applyRehearsalChanges(current, [...receipt.changes].reverse().map(change => ({
    path: change.path, before: change.after, after: change.before,
    ...(change.semantics ? { semantics: { before: change.semantics.after, after: change.semantics.before } } : {}),
  })), { requireSemanticBaseline: true });
}
