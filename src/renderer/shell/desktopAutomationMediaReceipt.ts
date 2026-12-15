import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { editorProjectStore } from '../stores/EditorProjectStore';

type MediaCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'asset.import' | 'fla.raster.import' }>;
type Receipt = { requestId: string; session: MediaCommand['session']; result: DesktopAutomationResult };

// Only the latest detached media dispatch can supply proof after the broker deadline.
// This is an acknowledgement of the existing editor/file transaction, not a retry.
let receipt: Receipt | undefined;

export function rememberDesktopProductionMediaReceipt(request: DesktopAutomationRendererRequest, result: DesktopAutomationResult): void {
  const { command } = request;
  if (!request.productionMediaImport || (command.name !== 'asset.import' && command.name !== 'fla.raster.import')) return;
  if (result.ok ? result.data.editorSynced !== true : result.outcomeUnknown) return;
  receipt = { requestId: request.requestId, session: command.session, result };
}

export function readDesktopProductionMediaReceipt(request: DesktopAutomationRendererRequest): DesktopAutomationResult | undefined {
  const { command } = request;
  if (command.name !== 'production.reconcile' || !receipt ||
      request.productionRecoveryRequestId !== receipt.requestId) return undefined;
  const { session } = receipt;
  const current = editorProjectStore.getSnapshot();
  if (request.sessionId !== session.sessionId || command.session.sessionId !== session.sessionId ||
      command.session.projectId !== session.projectId || command.session.instanceId !== session.instanceId ||
      current?.project.id !== session.projectId || editorProjectStore.getProjectInstanceId() !== session.instanceId) return undefined;
  return { ok: true, data: { receipt: receipt.result } };
}
