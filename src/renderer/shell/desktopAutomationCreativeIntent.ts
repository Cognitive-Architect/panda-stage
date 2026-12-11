import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { planCreativeIntentBinding, type Project } from '../../domain';
import { verifyCreativeIntentMedia } from '../features/timeline/verifyCreativeIntentMedia';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { executeDesktopAutomation } from './desktopAutomationCommands';

export async function executeVerifiedCreativeIntentBinding(
  request: DesktopAutomationRendererRequest,
  canCommit: () => boolean,
  previewDraft: (project: Project, shotId: string) => boolean,
): Promise<DesktopAutomationResult> {
  const { command } = request;
  const before = editorProjectStore.getSnapshot();
  if ((command.name !== 'arrangement.plan' && command.name !== 'arrangement.apply') || !before ||
      Date.now() >= request.deadlineMs || command.session.sessionId !== request.sessionId ||
      command.session.projectId !== before.project.id ||
      command.session.instanceId !== editorProjectStore.getProjectInstanceId() ||
      (command.name === 'arrangement.apply' && command.expectedRevision !== before.revision)) {
    return executeDesktopAutomation(request, previewDraft);
  }
  try {
    const plan = planCreativeIntentBinding(before.project, command.shotId, command.intentId, command.source);
    await verifyCreativeIntentMedia(before, command.session.instanceId, plan);
    if (!canCommit() || editorProjectStore.getSnapshot() !== before) {
      return { ok: false, code: 'COMMAND_FAILED', message: '工程或编辑上下文已变化，请重新预览绑定。' };
    }
    return executeDesktopAutomation(request, previewDraft, new Set(plan.mediaAssetIds));
  } catch (error) {
    return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : '无法验证原件。' };
  }
}
