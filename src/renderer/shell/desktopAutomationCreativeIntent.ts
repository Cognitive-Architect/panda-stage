import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { Project } from '../../domain';
import { verifyCreativeIntentAudio } from '../features/timeline/verifyCreativeIntentAudio';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { executeDesktopAutomation } from './desktopAutomationCommands';

/** Wait for Main's real audio verification without keeping an editing lease or accepting stale changes. */
export async function executeVerifiedCreativeIntentBinding(
  request: DesktopAutomationRendererRequest,
  canCommit: () => boolean,
  previewDraft: (project: Project, shotId: string) => boolean,
): Promise<DesktopAutomationResult> {
  const { command } = request;
  const before = editorProjectStore.getSnapshot();
  if (command.name !== 'arrangement.apply' || command.source.kind !== 'audio' || !before ||
      Date.now() >= request.deadlineMs || command.session.sessionId !== request.sessionId ||
      command.session.projectId !== before.project.id ||
      command.session.instanceId !== editorProjectStore.getProjectInstanceId() ||
      command.expectedRevision !== before.revision) {
    return executeDesktopAutomation(request, previewDraft);
  }
  try {
    const plan = executeDesktopAutomation({ ...request, command: {
      name: 'arrangement.plan', session: command.session, shotId: command.shotId,
      intentId: command.intentId, source: command.source,
    } }, previewDraft);
    if (!plan.ok) return plan;
    await verifyCreativeIntentAudio(before, command.source.assetId);
    if (!canCommit() || editorProjectStore.getSnapshot() !== before) {
      return { ok: false, code: 'COMMAND_FAILED', message: '工程或编辑上下文已变化，请重新预览绑定。' };
    }
    return executeDesktopAutomation(request, previewDraft, command.source.assetId);
  } catch (error) {
    return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : '无法验证音频原件。' };
  }
}
