import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { MeasuredEditRequest } from './desktopFaceBinding';
import { executeDesktopAutomation } from './desktopAutomationCommands';

type BatchCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'batch' }>;
type Receipt = { operationId: string; session: BatchCommand['session']; result: DesktopAutomationResult };

// Bounded evidence from the actual renderer transaction. A missing entry never
// indicates rollback or causes a second execution, and is not a disk save receipt.
const receipts = new Map<string, Receipt>();
const MAX_RECEIPTS = 256;

export function executeDesktopAutomationEdit(request: MeasuredEditRequest,
  previewDraft: Parameters<typeof executeDesktopAutomation>[1], readPreviewGeneration?: () => number | undefined,
  closePreview?: () => void): DesktopAutomationResult {
  const { command, directEditOperationId } = request;
  const result = executeDesktopAutomation(request, previewDraft, undefined, undefined, undefined, undefined, undefined, readPreviewGeneration, closePreview);
  if (directEditOperationId && command.name === 'batch' && (result.ok || !result.outcomeUnknown)) {
    if (receipts.size >= MAX_RECEIPTS) receipts.delete(receipts.keys().next().value!);
    receipts.set(request.requestId, { operationId: directEditOperationId, session: command.session, result });
  }
  return result;
}

export function readDesktopAutomationEditReceipt(request: DesktopAutomationRendererRequest): DesktopAutomationResult | undefined {
  const { command, productionRecoveryRequestId } = request;
  if (command.name !== 'production.reconcile' || !productionRecoveryRequestId) return undefined;
  const original = receipts.get(productionRecoveryRequestId);
  if (!original || original.operationId !== command.operationId) return undefined;
  const { session } = original;
  if (request.sessionId !== session.sessionId || command.session.sessionId !== session.sessionId ||
      command.session.projectId !== session.projectId || command.session.instanceId !== session.instanceId) return undefined;
  return { ok: true, data: { receipt: original.result } };
}
