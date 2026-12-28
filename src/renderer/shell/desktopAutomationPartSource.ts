import { readImageSourceEvidence, readInstancePartSourceEvidence, traceImageDerivation } from '../../domain/services/PartSourceEvidenceService';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { verifyPartSourceFile, type PartSourceImageReader } from '../features/assets/verifyPartSourceFile';
import { editorProjectStore } from '../stores/EditorProjectStore';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'resource.part-source' }>;

export async function readDesktopPartSource(
  request: DesktopAutomationRendererRequest, command: Command, api: PartSourceImageReader,
): Promise<DesktopAutomationResult> {
  const { target, session, use, expectedRevision } = command;
  const snapshot = editorProjectStore.getSnapshot();
  const view = editorProjectStore.getEditingSnapshot();
  const active = target.kind === 'part' && view?.project.shots.some(shot => shot.id === target.shotId) ? view : snapshot;
  const inSession = () => editorProjectStore.getProjectInstanceId() === session.instanceId &&
    editorProjectStore.getSnapshot()?.project.id === session.projectId && request.sessionId === session.sessionId;
  const stale = { ok: false, code: 'STALE_SESSION', message: '工程会话已变化。' } as const;
  const conflict = { ok: false, code: 'REVISION_CONFLICT', message: '工程修订已变化，请重新核对。' } as const;
  const expired = { ok: false, code: 'TIMEOUT', message: '核对原件超时。' } as const;
  if (!active || !inSession()) return stale;
  if (expectedRevision !== active.revision) return conflict;
  if (Date.now() >= request.deadlineMs) return expired;
  try {
    const read = target.kind === 'asset' ? readImageSourceEvidence(active.project, target.assetId, use)
      : readInstancePartSourceEvidence(active.project, target, use);
    const assetId = 'assetId' in read ? read.assetId : undefined;
    const expected = 'source' in read ? read.source?.version : undefined;
    const fileVerified = !!(assetId && expected && await verifyPartSourceFile(api, active.projectRoot, assetId, expected));
    if (!inSession()) return stale;
    if (active !== editorProjectStore.getSnapshot() && active !== editorProjectStore.getEditingSnapshot()) return conflict;
    if (Date.now() >= request.deadlineMs) return expired;
    const { evidence, status, ...rest } = { evidence: undefined, ...read };
    return { ok: true, data: { ...rest, use, fileVerified, status: fileVerified ? status : 'unknown',
      ...(command.includeLineage && assetId ? { lineage: traceImageDerivation(active.project, assetId, use) } : {}),
      ...(fileVerified ? { evidence } : evidence ? { catalogDeclaration: evidence } : {}) } };
  } catch (error) {
    return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : '无法核对部件来源。' };
  }
}
